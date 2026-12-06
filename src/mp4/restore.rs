//! Put a GoPro source's camera metadata back into a clip ffmpeg cut from it.
//!
//! A stream copy keeps every track but none of the container's own metadata.
//! ffmpeg replaces the source's `moov/udta` (`FIRM`, `LENS`, `CAME`, `SETT`,
//! `MUID`, `GPMF`, ...) with its own encoder tag, and writes a `qt  ` brand in
//! place of `mp41`. GoPro Player decides a file is a 360 recording from that
//! `udta`. Without it, a `.360` clip plays as a flat 2-strip video: you see the
//! raw lens strips side by side and can't pan.
//!
//! The fix edits only the box tree. `mdat` stays where it is, so no chunk
//! offset changes. If `moov` is the last box it is rewritten in place.
//! Otherwise the old one is renamed `free` and the new one is appended.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use anyhow::{bail, Context, Result};

/// What [`restore_gopro_metadata`] changed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Restored {
    /// The source's `udta` now sits in the clip's `moov`.
    pub udta: bool,
    /// The clip now carries the source's `ftyp` brand.
    pub ftyp: bool,
}

#[derive(Debug, Clone, Copy)]
struct TopBox {
    kind: [u8; 4],
    offset: u64,
    size: u64,
}

/// The top-level boxes of a file, read from their headers only.
fn top_level(f: &mut File) -> Result<Vec<TopBox>> {
    let len = f.metadata()?.len();
    let mut out = Vec::new();
    let mut pos = 0u64;
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 8];
        f.read_exact(&mut h)?;
        let kind = [h[4], h[5], h[6], h[7]];
        let size = match u32::from_be_bytes([h[0], h[1], h[2], h[3]]) {
            0 => len - pos,
            1 => {
                let mut big = [0u8; 8];
                f.read_exact(&mut big)?;
                u64::from_be_bytes(big)
            }
            s => u64::from(s),
        };
        if size < 8 || pos + size > len {
            bail!(
                "top-level box {} at offset {pos} has an invalid size {size}",
                String::from_utf8_lossy(&kind)
            );
        }
        out.push(TopBox { kind, offset: pos, size });
        pos += size;
    }
    Ok(out)
}

fn read_box(f: &mut File, b: &TopBox) -> Result<Vec<u8>> {
    let size = usize::try_from(b.size).context("box too large")?;
    let mut buf = vec![0u8; size];
    f.seek(SeekFrom::Start(b.offset))?;
    f.read_exact(&mut buf)?;
    Ok(buf)
}

/// The children of a container box, as whole boxes with their headers.
/// `body` is the container without its own header.
fn child_boxes(body: &[u8]) -> Result<Vec<&[u8]>> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at + 8 <= body.len() {
        let s32 = u32::from_be_bytes(body[at..at + 4].try_into().unwrap());
        let size = match s32 {
            0 => body.len() - at,
            1 => {
                if at + 16 > body.len() {
                    bail!("truncated 64-bit box size at offset {at}");
                }
                usize::try_from(u64::from_be_bytes(body[at + 8..at + 16].try_into().unwrap()))?
            }
            s => s as usize,
        };
        if size < 8 || at + size > body.len() {
            bail!("child box at offset {at} has an invalid size {size}");
        }
        out.push(&body[at..at + size]);
        at += size;
    }
    Ok(out)
}

fn kind_of(b: &[u8]) -> &[u8] {
    &b[4..8]
}

/// The body of a box held whole, past its 8 or 16-byte header.
fn body_of(b: &[u8]) -> &[u8] {
    if u32::from_be_bytes(b[0..4].try_into().unwrap()) == 1 {
        &b[16..]
    } else {
        &b[8..]
    }
}

fn boxed(kind: &[u8], children: &[Vec<u8>]) -> Result<Vec<u8>> {
    let len: usize = 8 + children.iter().map(Vec::len).sum::<usize>();
    let size = u32::try_from(len).context("rebuilt box exceeds 4 GiB")?;
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(kind);
    for c in children {
        out.extend_from_slice(c);
    }
    Ok(out)
}

/// The source's `udta`, made safe for a clip.
///
/// `HMMT` lists the HiLight tags in milliseconds from the start of the source,
/// so its times are wrong in a clip. Its count and entries are zeroed and the
/// box keeps its size. Everything else describes the camera, not the timeline,
/// and is kept as it was.
fn clip_udta(udta: &[u8]) -> Result<Vec<u8>> {
    let mut kids: Vec<Vec<u8>> = child_boxes(body_of(udta))?
        .into_iter()
        .map(<[u8]>::to_vec)
        .collect();
    for k in &mut kids {
        if kind_of(k) == b"HMMT" {
            let start = k.len() - body_of(k).len();
            k[start..].fill(0);
        }
    }
    boxed(b"udta", &kids)
}

/// Copy `source`'s GoPro container metadata into `clip`, which ffmpeg cut
/// from it by stream copy.
///
/// Does nothing, and reports so, when the source has no `udta`. An ordinary
/// MP4 has nothing to restore.
pub fn restore_gopro_metadata(source: &Path, clip: &Path) -> Result<Restored> {
    let mut src = File::open(source).with_context(|| format!("opening {}", source.display()))?;
    let src_boxes = top_level(&mut src)?;
    let Some(src_moov) = src_boxes.iter().find(|b| &b.kind == b"moov") else {
        bail!("{}: no moov box", source.display());
    };
    let src_moov = read_box(&mut src, src_moov)?;
    let Some(src_udta) = child_boxes(body_of(&src_moov))?
        .into_iter()
        .find(|b| kind_of(b) == b"udta")
    else {
        return Ok(Restored::default());
    };
    let udta = clip_udta(src_udta)?;
    let src_ftyp = match src_boxes.iter().find(|b| &b.kind == b"ftyp") {
        Some(b) => Some(read_box(&mut src, b)?),
        None => None,
    };

    let mut out = OpenOptions::new()
        .read(true)
        .write(true)
        .open(clip)
        .with_context(|| format!("opening {}", clip.display()))?;
    let boxes = top_level(&mut out)?;
    let Some(moov_at) = boxes.iter().position(|b| &b.kind == b"moov") else {
        bail!("{}: no moov box", clip.display());
    };
    let moov_box = boxes[moov_at];
    let moov = read_box(&mut out, &moov_box)?;

    // ffmpeg's own udta (just its encoder tag) gives way to the camera's.
    let mut kids: Vec<Vec<u8>> = child_boxes(body_of(&moov))?
        .into_iter()
        .filter(|b| kind_of(b) != b"udta")
        .map(<[u8]>::to_vec)
        .collect();
    // Where the camera puts it: straight after mvhd.
    let after_mvhd = kids
        .iter()
        .position(|b| kind_of(b) == b"mvhd")
        .map_or(0, |i| i + 1);
    kids.insert(after_mvhd, udta);
    let new_moov = boxed(b"moov", &kids)?;

    if moov_at == boxes.len() - 1 {
        out.set_len(moov_box.offset)?;
        out.seek(SeekFrom::Start(moov_box.offset))?;
    } else {
        // Renaming the old box keeps every later offset valid.
        out.seek(SeekFrom::Start(moov_box.offset + 4))?;
        out.write_all(b"free")?;
        out.seek(SeekFrom::End(0))?;
    }
    out.write_all(&new_moov)?;

    // The brand is swapped only when it fits the old box exactly. A different
    // size would move mdat and every chunk offset with it.
    let mut ftyp = false;
    if let (Some(src_ftyp), Some(dst)) = (src_ftyp, boxes.iter().find(|b| &b.kind == b"ftyp")) {
        if src_ftyp.len() as u64 == dst.size {
            out.seek(SeekFrom::Start(dst.offset))?;
            out.write_all(&src_ftyp)?;
            ftyp = true;
        }
    }
    out.flush()?;
    Ok(Restored { udta: true, ftyp })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((8 + body.len()) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(body);
        v
    }

    fn cat(parts: &[Vec<u8>]) -> Vec<u8> {
        parts.concat()
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("gmax-restore-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn source() -> Vec<u8> {
        let udta = bx(
            b"udta",
            &cat(&[
                bx(b"FIRM", b"H24.02.01.30.00"),
                bx(b"HMMT", &[0, 0, 0, 1, 0, 0, 0x03, 0xe8]),
                bx(b"GPMF", b"DEVC...."),
            ]),
        );
        cat(&[
            bx(b"ftyp", b"mp41\x13\x10\x18\x18mp41"),
            bx(b"mdat", b"source-media"),
            bx(b"moov", &cat(&[bx(b"mvhd", &[0; 4]), udta, bx(b"trak", b"t1")])),
        ])
    }

    fn ffmpeg_like(moov_last: bool) -> Vec<u8> {
        let moov = bx(
            b"moov",
            &cat(&[
                bx(b"mvhd", &[1; 4]),
                bx(b"trak", b"c1"),
                bx(b"udta", &bx(b"\xa9swr", b"Lavf")),
            ]),
        );
        let ftyp = bx(b"ftyp", b"qt  \x00\x00\x02\x00qt  ");
        let mdat = bx(b"mdat", b"clip-media");
        if moov_last {
            cat(&[ftyp, bx(b"wide", b""), mdat, moov])
        } else {
            cat(&[ftyp, moov, mdat])
        }
    }

    fn check(clip: &Path, mdat_offset: u64) {
        let mut f = File::open(clip).unwrap();
        let boxes = top_level(&mut f).unwrap();
        let ftyp = read_box(&mut f, &boxes[0]).unwrap();
        assert_eq!(&ftyp[8..12], b"mp41");
        let mdat = boxes.iter().find(|b| &b.kind == b"mdat").unwrap();
        assert_eq!(mdat.offset, mdat_offset, "mdat moved");
        let moovs: Vec<_> = boxes.iter().filter(|b| &b.kind == b"moov").collect();
        assert_eq!(moovs.len(), 1);
        let moov = read_box(&mut f, moovs[0]).unwrap();
        let kids = child_boxes(body_of(&moov)).unwrap();
        let kinds: Vec<&[u8]> = kids.iter().map(|k| kind_of(k)).collect();
        assert_eq!(kinds, vec![&b"mvhd"[..], b"udta", b"trak"]);
        // The clip's own mvhd and trak survive untouched.
        assert_eq!(body_of(kids[0]), &[1; 4]);
        assert_eq!(body_of(kids[2]), b"c1");
        let udta: Vec<&[u8]> = child_boxes(body_of(kids[1])).unwrap();
        let ukinds: Vec<&[u8]> = udta.iter().map(|k| kind_of(k)).collect();
        assert_eq!(ukinds, vec![&b"FIRM"[..], b"HMMT", b"GPMF"]);
        assert_eq!(body_of(udta[1]), &[0; 8], "HiLights not cleared");
    }

    #[test]
    fn restores_udta_and_brand_when_moov_is_last() {
        let d = scratch("last");
        let (s, c) = (d.join("s.360"), d.join("c.360"));
        std::fs::write(&s, source()).unwrap();
        std::fs::write(&c, ffmpeg_like(true)).unwrap();
        let r = restore_gopro_metadata(&s, &c).unwrap();
        assert_eq!(r, Restored { udta: true, ftyp: true });
        check(&c, 28);
    }

    #[test]
    fn frees_a_leading_moov_instead_of_moving_mdat() {
        let d = scratch("first");
        let (s, c) = (d.join("s.360"), d.join("c.360"));
        std::fs::write(&s, source()).unwrap();
        let clip = ffmpeg_like(false);
        let mdat_at = clip.len() as u64 - 18;
        std::fs::write(&c, clip).unwrap();
        restore_gopro_metadata(&s, &c).unwrap();
        check(&c, mdat_at);
        let mut f = File::open(&c).unwrap();
        assert_eq!(&top_level(&mut f).unwrap()[1].kind, b"free");
    }

    #[test]
    fn a_source_without_udta_is_left_alone() {
        let d = scratch("plain");
        let (s, c) = (d.join("s.mp4"), d.join("c.mp4"));
        std::fs::write(&s, cat(&[bx(b"ftyp", b"isom"), bx(b"moov", &bx(b"mvhd", &[0; 4]))]))
            .unwrap();
        let before = ffmpeg_like(true);
        std::fs::write(&c, &before).unwrap();
        assert_eq!(restore_gopro_metadata(&s, &c).unwrap(), Restored::default());
        assert_eq!(std::fs::read(&c).unwrap(), before);
    }
}

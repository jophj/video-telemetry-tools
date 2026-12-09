//! What the page needs to stitch a raw `.360` itself.
//!
//! A browser's `<video>` element plays only the first video track of a file,
//! and a `.360` keeps half the sphere in each of two. So for a `.360` the page
//! decodes both tracks with WebCodecs and stitches them in its fragment shader,
//! using the same geometry `gmax convert` uses. This module gives it what it
//! cannot cheaply find for itself: where every sample of both tracks lies in
//! the file, which are keyframes, the decoder configuration, the strip
//! geometry, and the rotation that levels the horizon.
//!
//! The page then reads sample bytes through the ordinary `/video` route with
//! range requests, so nothing here holds the video in memory.

use std::path::Path;

use serde_json::{json, Value};

use crate::mp4::{Mp4, Track};
use crate::render::{self, gpu, Geometry, ROTATION_ORDER};

/// Describe a `.360` for in-browser stitching.
///
/// `Ok(None)` for a file that is not two lens strips -- an ordinary or
/// already-stitched video, which the page plays with `<video>` as before.
/// `Err` for a file that *is* two strips but that the page could not stitch,
/// with the reason, so the viewer can say why it fell back.
pub fn describe(path: &Path) -> anyhow::Result<Option<Value>> {
    let file = Mp4::open(path)?;
    let video: Vec<&Track> = file.tracks_by_handler("vide");
    if video.len() < 2 {
        return Ok(None);
    }
    let (a, b) = (video[0], video[1]);
    let Ok(geometry) = Geometry::derive(a.width, a.height) else {
        return Ok(None);
    };

    for t in [a, b] {
        if !matches!(t.format.as_bytes(), b"hvc1" | b"hev1") {
            anyhow::bail!("track {} is {}, not HEVC", t.id, t.format);
        }
        if t.reordered {
            anyhow::bail!(
                "track {} reorders frames for B-frames, which the page's decoder does not follow",
                t.id
            );
        }
    }
    if (b.width, b.height) != (a.width, a.height) {
        anyhow::bail!(
            "the lens tracks differ in size, {}x{} and {}x{}",
            a.width,
            a.height,
            b.width,
            b.height
        );
    }
    // The page decodes both lenses in lockstep, one sample index at a time,
    // and restarts both at the same keyframe on a seek. That needs the two
    // tracks to agree sample for sample.
    if a.samples.len() != b.samples.len()
        || a.timescale != b.timescale
        || a.samples
            .iter()
            .zip(&b.samples)
            .any(|(x, y)| x.dts != y.dts)
    {
        anyhow::bail!("the two lens tracks are not timed frame for frame alike");
    }
    let keys = keyframes(a);
    if keys != keyframes(b) {
        anyhow::bail!("the two lens tracks have their keyframes in different places");
    }
    if keys.is_empty() {
        anyhow::bail!("the keyframe table (stss) could not be read");
    }
    if keys.first() != Some(&0) {
        anyhow::bail!("the first frame is not a keyframe");
    }
    if keys.last().is_some_and(|&k| k as usize >= a.samples.len()) {
        anyhow::bail!("the keyframe table names frames past the end of the track");
    }
    check_interleaved(a, b, &keys)?;
    let config = a
        .decoder_config
        .as_ref()
        .filter(|c| c.kind.as_bytes() == b"hvcC")
        .ok_or_else(|| anyhow::anyhow!("track {} has no hvcC decoder configuration", a.id))?;
    if b.decoder_config.as_ref().map(|c| &c.body) != Some(&config.body) {
        // Not fatal in principle, but nothing has been seen to do it, and one
        // codec string for both is what the page assumes.
        anyhow::bail!("the two lens tracks are configured differently");
    }
    let codec = hevc_codec_string(a.format.as_bytes(), &config.body)
        .ok_or_else(|| anyhow::anyhow!("the hvcC record is too short to name the codec"))?;

    // Levelled as `gmax convert --level` levels: by the clip's mean gravity.
    // A clip with no usable GRAV still plays, just unlevelled.
    let rotation =
        match render::mean_gravity(path, None).and_then(|(g, _)| render::level_from_gravity(g)) {
            Ok(r) => Some(r),
            Err(e) => {
                eprintln!("gmax: the raw .360 will play unlevelled: {e}");
                None
            }
        };

    let track_json = |t: &Track| {
        json!({
            "id": t.id,
            "offsets": t.samples.iter().map(|s| s.offset).collect::<Vec<_>>(),
            "sizes": t.samples.iter().map(|s| s.size).collect::<Vec<_>>(),
        })
    };
    Ok(Some(json!({
        "codec": codec,
        "description": hex(&config.body),
        "width": a.width,
        "height": a.height,
        "geometry": {
            "face": geometry.face,
            "overlap": geometry.overlap,
            "segment": geometry.segment,
            "panel": geometry.panel,
        },
        // Presentation time of sample i is times[i] / timescale + start.
        "timescale": a.timescale,
        "start": presentation_start(a, file.timescale),
        "times": a.samples.iter().map(|s| s.dts).collect::<Vec<_>>(),
        "keys": keys,
        "tracks": [track_json(a), track_json(b)],
        "rotation": rotation.map(|r| json!({
            "yaw": r.yaw,
            "pitch": r.pitch,
            "roll": r.roll,
            "quaternion": gpu::quaternion(r, ROTATION_ORDER),
        })),
    })))
}

/// Room a GOP's span may take beyond twice its lens samples, for the audio
/// and metadata chunks the camera interleaves between them.
const GOP_SLACK: u64 = 8 << 20;

/// Check that each GOP of both lenses lies in one compact span of the file.
///
/// The page fetches a GOP as the one span from its first byte to its last,
/// in either track. The camera interleaves the lenses frame by frame, so that
/// span is little more than the GOP itself; a file with one track written
/// after the other would make it most of the file.
fn check_interleaved(a: &Track, b: &Track, keys: &[u32]) -> anyhow::Result<()> {
    let n = a.samples.len();
    for (g, &k) in keys.iter().enumerate() {
        // A damaged stss may name samples past the end; it cannot index them.
        let from = (k as usize).min(n);
        let to = keys
            .get(g + 1)
            .map_or(n, |&k| (k as usize).min(n))
            .max(from);
        let (mut lo, mut hi, mut bytes) = (u64::MAX, 0u64, 0u64);
        for s in [a, b].iter().flat_map(|t| &t.samples[from..to]) {
            lo = lo.min(s.offset);
            hi = hi.max(s.offset + u64::from(s.size));
            bytes += u64::from(s.size);
        }
        if hi > lo && hi - lo > 2 * bytes + GOP_SLACK {
            anyhow::bail!(
                "the two lens tracks are not interleaved: keyframe group {g} spreads {} MB \
                 of the file for {} MB of frames",
                (hi - lo) >> 20,
                bytes >> 20
            );
        }
    }
    Ok(())
}

/// Zero-based keyframe indices; every sample when the track has no `stss`.
fn keyframes(t: &Track) -> Vec<u32> {
    match &t.sync_samples {
        Some(s) => s.clone(),
        None => (0..t.samples.len() as u32).collect(),
    }
}

/// Where the track's media timeline sits on the presentation timeline, in
/// seconds: leading empty edits delay it, and the first real edit's
/// `media_time` skips into it. A stream-copy cut, which starts at the
/// keyframe before the asked-for time, carries exactly such an edit.
fn presentation_start(t: &Track, movie_timescale: u32) -> f64 {
    let mut start = 0.0;
    for e in &t.edits {
        if e.media_time < 0 {
            if movie_timescale > 0 {
                start += e.segment_duration as f64 / movie_timescale as f64;
            }
        } else {
            if t.timescale > 0 {
                start -= e.media_time as f64 / t.timescale as f64;
            }
            break;
        }
    }
    start
}

/// The RFC 6381 codec string for an HEVC track, from its `hvcC` record, as
/// WebCodecs and `canPlayType` expect it: `hvc1.1.6.L150` for the Max 2.
///
/// `hvcC` carries profile space, tier and profile in byte 1, the 32 profile
/// compatibility flags in bytes 2-5, six bytes of constraint flags and then
/// the level. The compatibility flags are written bit-reversed, and trailing
/// zero constraint bytes are left off.
pub fn hevc_codec_string(sample_entry: &[u8; 4], hvcc: &[u8]) -> Option<String> {
    if hvcc.len() < 13 {
        return None;
    }
    let space = match hvcc[1] >> 6 {
        0 => "",
        1 => "A",
        2 => "B",
        _ => "C",
    };
    let tier = if hvcc[1] & 0x20 != 0 { 'H' } else { 'L' };
    let profile = hvcc[1] & 0x1f;
    let compat = u32::from_be_bytes([hvcc[2], hvcc[3], hvcc[4], hvcc[5]]).reverse_bits();
    let level = hvcc[12];
    let mut s = format!(
        "{}.{space}{profile}.{compat:X}.{tier}{level}",
        String::from_utf8_lossy(sample_entry)
    );
    let constraints = &hvcc[6..12];
    let used = constraints
        .iter()
        .rposition(|&b| b != 0)
        .map_or(0, |i| i + 1);
    for b in &constraints[..used] {
        s.push_str(&format!(".{b:X}"));
    }
    Some(s)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

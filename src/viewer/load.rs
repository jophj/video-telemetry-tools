//! Turning a video into what the viewer serves: its telemetry as JSON, the
//! ride's ranked moments, and its frame rate.
//!
//! Called once at startup and again each time the page picks another video, so
//! it reports what it chose on stderr rather than returning it quietly.

use std::path::{Path, PathBuf};

use anyhow::Context;

use crate::moments;
use crate::telemetry;

pub struct LoadOptions {
    /// Reject GPS fixes at or above this dilution of precision.
    pub max_dop: f64,
    /// How many moments to rank per metric.
    pub top: usize,
}

/// One video, ready to serve.
pub struct Loaded {
    pub video: PathBuf,
    pub telemetry_json: String,
    /// The file the telemetry came from, named in the page's caption.
    pub telemetry_source: Option<String>,
    /// The ranked moments, or `{"error": ...}` when they could not be ranked.
    /// A ride with no moments is still worth watching, so this never fails a
    /// load.
    pub moments_json: String,
    pub fps: Option<f64>,
    /// For a raw `.360`, what the page needs to decode and stitch both lens
    /// tracks itself (see [`super::lenses`]); `None` for any other video.
    pub lenses_json: Option<String>,
    /// For a `.360` that is two lens strips the page cannot stitch, why not,
    /// so the page can say so instead of a generic message.
    pub lenses_error: Option<String>,
}

/// Load a video and its telemetry.
///
/// Telemetry comes from, in order of preference: an explicit file, a sibling
/// CSV, or the video's own GPMF track.
///
/// The sibling beats the embedded track deliberately. A file someone put
/// there is a considered answer; a GPMF track is only raw sensor data, and on
/// a clip cut out of a longer ride it is data that cannot be calibrated from
/// what is in the clip — `gmax clips` leaves the ride's calibration beside each
/// clip for exactly this reason. Which one was used is always announced, so
/// preferring it is never silent.
///
/// `gps` repairs the positions from an external track, as `gmax telemetry
/// --gps` does, and needs telemetry read from a video's own track.
pub fn load(
    video: &Path,
    telemetry: Option<&Path>,
    gps: Option<&Path>,
    opts: &LoadOptions,
) -> anyhow::Result<Loaded> {
    let (rendered, source) = if let Some(path) = telemetry {
        eprintln!("gmax: telemetry from {}", path.display());
        (render(path, gps, opts.max_dop, video)?, path.to_path_buf())
    } else {
        match sibling_telemetry(video) {
            Some(p) => {
                eprintln!("gmax: telemetry from {}", p.display());
                (render(&p, gps, opts.max_dop, video)?, p)
            }
            None => {
                eprintln!("gmax: telemetry from the track inside {}", video.display());
                let r = render(video, gps, opts.max_dop, video).map_err(|e| {
                    e.context(
                        "no telemetry found: pass --telemetry, or run `gmax telemetry` on \
                         the original .360 first",
                    )
                })?;
                (r, video.to_path_buf())
            }
        }
    };
    // Checked after the telemetry, whose refusal says more: a GPX passed as
    // telemetry is the mistake to report, whatever the video.
    if !video.is_file() {
        anyhow::bail!("{} is not a file", video.display());
    }

    let (lenses_json, lenses_error) = lenses_json(video);
    Ok(Loaded {
        video: video.to_path_buf(),
        telemetry_json: rendered.json,
        telemetry_source: source.file_name().map(|s| s.to_string_lossy().to_string()),
        moments_json: moments_json(rendered.samples, opts.top),
        fps: frame_rate(video),
        lenses_json,
        lenses_error,
    })
}

/// The lens description of a raw `.360`, or `None` for any other video,
/// and for a `.360` that cannot be stitched in the page, why not.
///
/// Such a `.360` is still served: the page then says it cannot show it, why,
/// and how to stitch it. The reason also goes to stderr.
fn lenses_json(video: &Path) -> (Option<String>, Option<String>) {
    match super::lenses::describe(video) {
        Ok(Some(v)) => {
            eprintln!("gmax: raw .360, so the page stitches its two lenses itself");
            (Some(v.to_string()), None)
        }
        Ok(None) => (None, None),
        Err(e) => {
            eprintln!("gmax: this .360 cannot be stitched in the page: {e:#}");
            (None, Some(format!("{e:#}")))
        }
    }
}

/// The telemetry CSV that sits beside a video, if there is one.
///
/// A stitched proxy has no telemetry of its own and its stem carries a suffix
/// the sibling's does not, so this looks under both spellings.
pub fn sibling_telemetry(video: &Path) -> Option<PathBuf> {
    [
        Some(crate::cli::with_extension(video, "telemetry.csv")),
        strip_suffix_variant(video),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.exists())
}

/// `GS010527_proxy.mp4` -> `GS010527.telemetry.csv`.
///
/// A viewer is usually pointed at a stitched or proxy rendering, whose stem
/// carries a suffix the telemetry file does not have.
fn strip_suffix_variant(video: &Path) -> Option<PathBuf> {
    let stem = video.file_stem()?.to_string_lossy().to_string();
    for suffix in ["_equirect", "_proxy", "_stitched", "_hud"] {
        if let Some(base) = stem.strip_suffix(suffix) {
            return Some(video.with_file_name(format!("{base}.telemetry.csv")));
        }
    }
    None
}

/// The video's frame rate, from its own sample table.
///
/// Read from the container rather than assumed, so the viewer's frame step is
/// one frame of *this* video: 29.97 for the Max 2, but 25, 50 or 60 for a
/// proxy or another camera. `None` for a file this reader cannot open, and
/// the page falls back to 29.97.
fn frame_rate(video: &Path) -> Option<f64> {
    let file = crate::mp4::Mp4::open(video).ok()?;
    let track = file.tracks_by_handler("vide").into_iter().next()?;
    track.mean_sample_duration().map(|d| 1.0 / d)
}

/// The viewer's JSON, and the same telemetry as samples for ranking moments.
struct Rendered {
    json: String,
    /// `Err` when the source can be played but not analysed, carrying why.
    samples: Result<Vec<moments::Sample>, String>,
}

/// Render the viewer's JSON from a video or a CSV.
///
/// A GPX is refused by name. The viewer plays per-frame IMU channels against
/// the video, and a GPX has positions at its receiver's own cadence and at
/// most a lean angle -- nothing to fill the lean-rate, pitch and acceleration
/// traces with, and no reliable tie to video frames. Read as a video instead,
/// it failed with a complaint about MP4 boxes that said nothing useful.
fn render(
    path: &Path,
    gps: Option<&Path>,
    max_dop: f64,
    video: &Path,
) -> anyhow::Result<Rendered> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext == "gpx" {
        anyhow::bail!(
            "{} is a GPX, which the viewer cannot play: it needs the camera's per-frame \
             channels. Pass the camera's video, or the CSV `gmax telemetry` writes from it",
            path.display()
        );
    }
    let video_name = video.file_name().map(|s| s.to_string_lossy().to_string());

    if ext == "csv" {
        // A CSV keeps only the fixes that survived, with no record of where
        // the receiver failed or how late it ran, which is what the repair
        // works from. It is done where the CSV is written.
        if let Some(gpx) = gps {
            anyhow::bail!(
                "--gps repairs the camera's own fixes, which {} no longer has. Write the \
                 CSV repaired instead: gmax telemetry <the .360> --gps {}",
                path.display(),
                gpx.display()
            );
        }
        // The viewer's contract is built from the CSV's own columns.
        let text =
            std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let json = telemetry::output::json_from_csv(&text, video_name.as_deref(), None)
            .with_context(|| format!("converting {}", path.display()))?;
        return Ok(Rendered {
            json,
            samples: moments::samples_from_csv(&text).map_err(|e| e.to_string()),
        });
    }

    let mut file =
        crate::mp4::Mp4::open(path).with_context(|| format!("reading {}", path.display()))?;
    let duration = file.duration_secs();
    let gpmf = crate::gpmf::from_mp4(&mut file)?;
    let mut t = telemetry::compute(
        &gpmf,
        &telemetry::Options {
            max_dop,
            ..Default::default()
        },
    )?;
    for w in &t.warnings {
        eprintln!("gmax: warning: {w}");
    }
    if let Some(gpx) = gps {
        let (report, repaired) = crate::merge::repair_from_file(&mut t, gpx)?;
        for w in &report.warnings {
            eprintln!("gmax: warning: {w}");
        }
        eprintln!(
            "gmax: positions repaired from {}: {repaired} fix(es) revived, {} of {} points \
             from it",
            gpx.display(),
            report.points_external,
            report.points_total
        );
    }
    let mut out = Vec::new();
    telemetry::output::write_json_to(
        &t,
        &mut out,
        video_name.as_deref(),
        Some(duration),
        path.file_name()
            .map(|s| s.to_string_lossy().to_string())
            .as_deref(),
    )?;
    Ok(Rendered {
        json: String::from_utf8(out)?,
        samples: Ok(moments::samples_from_telemetry(&t)),
    })
}

/// Rank the moments as `gmax analyse` does, as its JSON.
///
/// With one difference: acceleration and braking come from the IMU whenever
/// the telemetry has it. The viewer reads a CSV more often than not, and a CSV
/// carries GPS speed on every 30 Hz row, holding each 10 Hz fix for three
/// rows; differenced, that is two flat steps and a spike, and every braking
/// moment on the reference ride came out pinned at the 15 m/s² ceiling. The
/// IMU's own channel ranks the same ride the same way from the CSV as from the
/// `.360`.
fn moments_json(samples: Result<Vec<moments::Sample>, String>, top: usize) -> String {
    let analysed = samples.and_then(|s| {
        let imu = s.iter().any(|s| s.accel_lon_g.is_some());
        moments::analyse(
            &s,
            &moments::Options {
                top,
                accel_source: if imu {
                    moments::AccelSource::Imu
                } else {
                    moments::AccelSource::Gps
                },
                ..Default::default()
            },
        )
        .map_err(|e| e.to_string())
    });
    match analysed {
        Ok(a) => moments::output::render_json(&a).to_string(),
        Err(e) => {
            eprintln!("gmax: warning: no moments for the viewer: {e}");
            serde_json::json!({ "error": e }).to_string()
        }
    }
}

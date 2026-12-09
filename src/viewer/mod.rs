//! A local web server for the telemetry viewer.
//!
//! The page and its two assets, the current video's telemetry, ranked moments
//! and a little JSON about it, the video itself with byte-range support, and a
//! folder listing the page can pick another video from. The video route is the
//! one that matters — the browser will not scrub a video it cannot seek
//! within, and these files run to hundreds of megabytes, so serving them whole
//! is not an option.
//!
//! Deliberately synchronous, on `tiny_http`, with a thread per request. One
//! subcommand wanting a socket is not a reason to pull an async runtime into a
//! tool that is otherwise a straight-line pipeline, and a browser opens only a
//! handful of connections to a page like this.

pub mod files;
pub mod lenses;
pub mod load;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

pub use load::{load, LoadOptions, Loaded};

/// The viewer page, compiled in so that a single binary is the whole tool.
pub const INDEX_HTML: &str = include_str!("../../assets/viewer/index.html");
pub const VIEWER_CSS: &str = include_str!("../../assets/viewer/viewer.css");
pub const VIEWER_JS: &str = include_str!("../../assets/viewer/viewer.js");

/// Serving a range larger than this in one response is pointless: the browser
/// asks for what it needs, and a whole-file response defeats seeking.
const MAX_CHUNK: u64 = 1 << 20;

/// The header a request to switch videos must carry.
///
/// A page on another origin can send a plain POST here without asking, but
/// not one with a custom header: that needs a CORS preflight, which this
/// server never grants. So its presence proves the request came from the
/// viewer's own page.
pub const SWITCH_HEADER: &str = "X-Gmax-Viewer";

/// The largest request body accepted, which only ever names a file.
const MAX_BODY: u64 = 64 << 10;

pub struct Options {
    /// The video to start on; `None` opens the page on the picker.
    pub initial: Option<Loaded>,
    /// The telemetry and GPS repair the first video was given explicitly,
    /// kept so that picking that video again loads it the same way.
    pub initial_telemetry: Option<PathBuf>,
    pub initial_gps: Option<PathBuf>,
    /// The folder the page may pick videos from; `None` disables picking.
    pub root: Option<PathBuf>,
    /// How a video picked from the page is loaded.
    pub load: LoadOptions,
    pub port: u16,
    pub open_browser: bool,
}

/// One loaded video, replaced whole when the page picks another.
struct Session {
    /// Changes with every load, so the page can tell a response for the video
    /// it is playing from one for the video it replaced.
    id: u64,
    video: PathBuf,
    video_size: u64,
    mime: &'static str,
    telemetry_json: String,
    telemetry_source: Option<String>,
    moments_json: String,
    fps: Option<f64>,
    lenses_json: Option<String>,
    lenses_error: Option<String>,
}

/// How the first video was loaded, beyond what a pick would find by itself.
struct Pinned {
    video: PathBuf,
    telemetry: Option<PathBuf>,
    gps: Option<PathBuf>,
}

/// Everything a request handler needs, shared across the handler threads.
struct Site {
    port: u16,
    root: Option<files::Root>,
    load: LoadOptions,
    /// The first video, and the telemetry and GPS repair it was given.
    pinned: Option<Pinned>,
    current: RwLock<Option<Arc<Session>>>,
    /// Held while a video loads, so two picks in quick succession load one
    /// after the other instead of racing to be current.
    loading: Mutex<()>,
    next_id: AtomicU64,
}

impl Site {
    fn current(&self) -> Option<Arc<Session>> {
        self.current.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn install(&self, loaded: Loaded) {
        let session = Session {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            video_size: std::fs::metadata(&loaded.video).map(|m| m.len()).unwrap_or(0),
            mime: mime_for(&loaded.video),
            video: loaded.video,
            telemetry_json: loaded.telemetry_json,
            telemetry_source: loaded.telemetry_source,
            moments_json: loaded.moments_json,
            fps: loaded.fps.filter(|f| f.is_finite() && *f > 0.0),
            lenses_json: loaded.lenses_json,
            lenses_error: loaded.lenses_error,
        };
        *self.current.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(session));
    }

    /// What the page needs to know about the current video, and whether it
    /// may pick another.
    fn info_json(&self) -> String {
        let s = self.current();
        serde_json::json!({
            "session": s.as_ref().map(|s| s.id),
            "fps": s.as_ref().and_then(|s| s.fps),
            // A raw .360, which the page stitches itself from lenses.json.
            "lenses": s.as_ref().is_some_and(|s| s.lenses_json.is_some()),
            // Why a .360 that is two lens strips cannot be stitched here.
            "lensesError": s.as_ref().and_then(|s| s.lenses_error.clone()),
            "telemetry": s.as_ref().and_then(|s| s.telemetry_source.clone()),
            "video": s.as_ref()
                .and_then(|s| s.video.file_name())
                .map(|n| n.to_string_lossy().to_string()),
            "path": s.as_ref().zip(self.root.as_ref())
                .and_then(|(s, r)| r.relative(&s.video)),
            "browse": self.root.is_some(),
        })
        .to_string()
    }
}

pub fn serve(opts: Options) -> anyhow::Result<()> {
    let root = opts.root.as_deref().map(files::Root::new).transpose()?;

    // Bound to localhost only. This serves files off the user's disk; it has
    // no business being reachable from the network.
    let address = format!("127.0.0.1:{}", opts.port);
    let server = Server::http(&address).map_err(|e| {
        anyhow::anyhow!("could not listen on {address}: {e}. Try --port with another number.")
    })?;

    let url = format!("http://{address}/");
    println!("viewer at {url}");
    if let Some(v) = &opts.initial {
        println!("serving {}", v.video.display());
    }
    if let Some(r) = &root {
        println!("videos from {}", r.dir().display());
    }
    println!("press ctrl-c to stop");

    let pinned = opts
        .initial
        .as_ref()
        .filter(|_| opts.initial_telemetry.is_some() || opts.initial_gps.is_some())
        .and_then(|v| {
            Some(Pinned {
                video: v.video.canonicalize().ok()?,
                telemetry: opts.initial_telemetry,
                gps: opts.initial_gps,
            })
        });
    let site = Arc::new(Site {
        port: opts.port,
        root,
        load: opts.load,
        pinned,
        current: RwLock::new(None),
        loading: Mutex::new(()),
        next_id: AtomicU64::new(1),
    });
    if let Some(v) = opts.initial {
        site.install(v);
    }

    if opts.open_browser {
        open_in_browser(&url);
    }

    // One thread per request. Served one at a time, a single media response
    // stalled on a slow or abandoned connection held up everything behind it,
    // telemetry and page included, until the socket timed out.
    for request in server.incoming_requests() {
        let site = Arc::clone(&site);
        std::thread::spawn(move || handle(request, &site));
    }
    Ok(())
}

fn handle(request: Request, site: &Site) {
    // A page on any other origin can resolve its own hostname to 127.0.0.1
    // (DNS rebinding) and then read this server as same-origin. The Host
    // header still names the attacker's domain, so anything but this server's
    // own name is refused.
    if !host_allowed(header_value(&request, "Host").as_deref(), site.port) {
        let _ = respond_status(request, 403, "forbidden");
        return;
    }
    let url = request.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let session = || site.current();

    // A dropped connection mid-scrub is normal, not an error worth
    // reporting: the browser abandons ranges it no longer needs.
    let _ = match (request.method(), path) {
        (Method::Post, "/api/open") => respond_open(request, site),
        (Method::Get | Method::Head, _) => match path {
            "/" | "/index.html" => respond_text(request, INDEX_HTML, "text/html; charset=utf-8"),
            "/viewer.css" => respond_text(request, VIEWER_CSS, "text/css; charset=utf-8"),
            "/viewer.js" => respond_text(request, VIEWER_JS, "text/javascript; charset=utf-8"),
            "/info.json" => respond_json(request, &site.info_json()),
            "/telemetry.json" => match session() {
                Some(s) => respond_json(request, &s.telemetry_json),
                None => respond_status(request, 404, "no video loaded"),
            },
            "/lenses.json" => match session().and_then(|s| s.lenses_json.clone()) {
                Some(json) => respond_json(request, &json),
                None => respond_status(request, 404, "not a raw .360"),
            },
            "/moments.json" => match session() {
                Some(s) => respond_json(request, &s.moments_json),
                None => respond_status(request, 404, "no video loaded"),
            },
            "/video" => match session() {
                // A range asked for on behalf of the video this one replaced
                // must not be answered with this one's bytes: spliced into the
                // old stream they decode as garbage.
                Some(s) if query_param(query, "s").is_some_and(|q| q != s.id.to_string()) => {
                    respond_status(request, 409, "that video is no longer loaded")
                }
                Some(s) => respond_video(request, &s.video, s.video_size, s.mime),
                None => respond_status(request, 404, "no video loaded"),
            },
            "/api/files" => match &site.root {
                Some(root) => match root.list(&query_param(query, "dir").unwrap_or_default()) {
                    Some(listing) => respond_json(request, &listing.to_string()),
                    None => respond_status(request, 404, "no such folder"),
                },
                None => respond_status(request, 404, "browsing is off"),
            },
            _ => respond_status(request, 404, "not found"),
        },
        _ => respond_status(request, 405, "method not allowed"),
    };
}

/// Load the video the page picked and make it current.
fn respond_open(mut request: Request, site: &Site) -> std::io::Result<()> {
    if !switch_allowed(
        header_value(&request, SWITCH_HEADER).as_deref(),
        header_value(&request, "Origin").as_deref(),
        site.port,
    ) {
        return respond_status(request, 403, "forbidden");
    }
    let Some(root) = &site.root else {
        return respond_status(request, 404, "browsing is off");
    };

    let mut body = String::new();
    if request
        .as_reader()
        .take(MAX_BODY)
        .read_to_string(&mut body)
        .is_err()
    {
        return respond_error(request, 400, "the request body is not text");
    }
    let rel = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v["path"].as_str().map(str::to_string));
    let Some(rel) = rel else {
        return respond_error(request, 400, "expected {\"path\": ...}");
    };
    let Some(video) = root.resolve(&rel).filter(|p| p.is_file() && files::is_video(p)) else {
        return respond_error(request, 404, "no such video in this folder");
    };

    let _one_at_a_time = site.loading.lock().unwrap_or_else(|e| e.into_inner());
    eprintln!("gmax: loading {}", video.display());
    let pinned = site.pinned.as_ref().filter(|p| p.video == video);
    let telemetry = pinned.and_then(|p| p.telemetry.as_deref());
    let gps = pinned.and_then(|p| p.gps.as_deref());
    match load::load(&video, telemetry, gps, &site.load) {
        Ok(loaded) => {
            site.install(loaded);
            respond_json(request, &site.info_json())
        }
        Err(e) => {
            let mut msg = e.to_string();
            for cause in e.chain().skip(1) {
                msg.push_str(&format!(": {cause}"));
            }
            eprintln!("gmax: could not load {}: {msg}", video.display());
            respond_error(request, 422, &msg)
        }
    }
}

/// Whether a request's `Host` names this server: loopback, on its own port.
pub fn host_allowed(host: Option<&str>, port: u16) -> bool {
    let Some(host) = host else {
        // HTTP/1.1 requires it, and every browser sends it.
        return false;
    };
    let host = host.trim().to_ascii_lowercase();
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host == format!("{name}:{port}"))
}

/// Whether a request may switch the video: it carries the viewer's own header,
/// and if the browser says where it came from, it came from this server.
pub fn switch_allowed(marker: Option<&str>, origin: Option<&str>, port: u16) -> bool {
    if marker.map(str::trim) != Some("1") {
        return false;
    }
    match origin {
        None => true,
        Some(o) => o
            .trim()
            .strip_prefix("http://")
            .is_some_and(|host| host_allowed(Some(host), port)),
    }
}

fn header_value(request: &Request, name: &str) -> Option<String> {
    request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

/// One parameter of a query string, percent-decoded.
pub fn query_param(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('=').or(Some((kv, ""))))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| percent_decode(v))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                (Some(hi), Some(lo)) => {
                    out.push(hi << 4 | lo);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn header(name: &str, value: &str) -> Header {
    // Both halves are literals from this file, so this cannot fail in practice.
    Header::from_bytes(name.as_bytes(), value.as_bytes())
        .expect("static header is well formed")
}

fn respond_text(request: Request, body: &str, content_type: &str) -> std::io::Result<()> {
    request.respond(
        Response::from_string(body)
            // Whole, with its length, however large: the body is already in
            // memory, and tiny_http would otherwise chunk anything over 32 kB.
            .with_chunked_threshold(usize::MAX)
            .with_header(header("Content-Type", content_type))
            // The page is compiled in, so a stale cached copy would be
            // confusing after an upgrade.
            .with_header(header("Cache-Control", "no-store")),
    )
}

fn respond_json(request: Request, body: &str) -> std::io::Result<()> {
    respond_text(request, body, "application/json")
}

fn respond_status(request: Request, code: u16, body: &str) -> std::io::Result<()> {
    request.respond(Response::from_string(body).with_status_code(StatusCode(code)))
}

/// An error the page shows, as JSON.
fn respond_error(request: Request, code: u16, message: &str) -> std::io::Result<()> {
    request.respond(
        Response::from_string(serde_json::json!({ "error": message }).to_string())
            .with_status_code(StatusCode(code))
            .with_header(header("Content-Type", "application/json")),
    )
}

/// Serve the video, honouring a `Range` request.
///
/// Without range support a browser will play from the start and refuse to seek,
/// which makes the viewer useless for finding a moment. The response is capped
/// at a megabyte per request so that a seek to the end of an 800 MB file does
/// not stream everything after it.
fn respond_video(
    request: Request,
    path: &Path,
    size: u64,
    mime: &str,
) -> std::io::Result<()> {
    let range = header_value(&request, "Range");

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return respond_status(request, 404, "video not found"),
    };

    // Built as a list rather than applied with `with_header`, because the two
    // response bodies below have different reader types and a closure would be
    // monomorphised to whichever came first.
    let base = || {
        vec![
            header("Content-Type", mime),
            // Announcing this is what makes a browser willing to seek at all.
            header("Accept-Ranges", "bytes"),
        ]
    };

    let Some(spec) = range else {
        // No range asked for: send the whole thing.
        return request.respond(Response::new(
            StatusCode(200),
            base(),
            file,
            Some(size as usize),
            None,
        ));
    };

    let Some((start, end)) = parse_range(&spec, size) else {
        // A range that cannot be satisfied gets 416 and the actual size, which
        // is how the client learns what it may ask for.
        return request.respond(
            Response::from_string("range not satisfiable")
                .with_status_code(StatusCode(416))
                .with_header(header("Content-Range", &format!("bytes */{size}"))),
        );
    };

    let length = end - start + 1;
    if file.seek(SeekFrom::Start(start)).is_err() {
        return respond_status(request, 500, "seek failed");
    }
    let mut headers = base();
    headers.push(header(
        "Content-Range",
        &format!("bytes {start}-{end}/{size}"),
    ));
    request.respond(Response::new(
        StatusCode(206),
        headers,
        file.take(length),
        Some(length as usize),
        None,
    ))
}

/// Parse a single byte range, returning inclusive bounds.
///
/// Handles the three forms a browser actually sends: `bytes=0-1023`,
/// `bytes=1024-` for "from here on", and `bytes=-1024` for a suffix, which is
/// what a player uses to find the `moov` atom at the end of a file.
pub fn parse_range(spec: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let spec = spec.trim();
    let rest = spec.strip_prefix("bytes=")?.trim();
    // A multipart range request is legal but no browser sends one for video.
    if rest.contains(',') {
        return None;
    }
    let (from, to) = rest.split_once('-')?;
    let (from, to) = (from.trim(), to.trim());

    let (start, end) = match (from.is_empty(), to.is_empty()) {
        // "bytes=-N": the last N bytes.
        (true, false) => {
            let n: u64 = to.parse().ok()?;
            if n == 0 {
                return None;
            }
            (size.saturating_sub(n), size - 1)
        }
        // "bytes=N-": from N to the end.
        (false, true) => (from.parse().ok()?, size - 1),
        // "bytes=N-M".
        (false, false) => (from.parse().ok()?, to.parse::<u64>().ok()?.min(size - 1)),
        (true, true) => return None,
    };

    if start > end || start >= size {
        return None;
    }
    // Cap the response so a seek near the end of a large file does not stream
    // the whole remainder.
    Some((start, end.min(start + MAX_CHUNK - 1)))
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .as_deref()
    {
        Some("mp4") | Some("m4v") | Some("360") | Some("lrv") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        _ => "application/octet-stream",
    }
}

/// Open a URL in the default browser, best effort.
fn open_in_browser(url: &str) {
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else if cfg!(windows) {
        // `start` is a shell builtin, so it needs cmd, and the empty string is
        // the window title `start` would otherwise take the URL for.
        ("cmd", vec!["/C", "start", "", url])
    } else {
        ("xdg-open", vec![url])
    };
    // Failing to open a browser is not a reason to fail; the URL is printed.
    let _ = std::process::Command::new(program)
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

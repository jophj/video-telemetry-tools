//! The folder the viewer's picker may browse, and nothing outside it.
//!
//! The page names files by their path relative to this root. Every such path
//! is resolved through the filesystem — symlinks and `..` included — and
//! refused unless what it lands on is still inside, so a request cannot walk
//! out of the folder the viewer was started on.

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

/// Extensions the picker offers. `.360` is offered because the server can
/// play it, but it is the camera's raw cubemap, and the page says so.
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "mov", "webm", "mkv", "360"];

pub struct Root {
    dir: PathBuf,
}

impl Root {
    pub fn new(dir: &Path) -> anyhow::Result<Root> {
        let dir = dir
            .canonicalize()
            .map_err(|e| anyhow::anyhow!("cannot browse {}: {e}", dir.display()))?;
        if !dir.is_dir() {
            anyhow::bail!("{} is not a folder", dir.display());
        }
        Ok(Root { dir })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The real path a relative one names, if it exists and is inside.
    pub fn resolve(&self, rel: &str) -> Option<PathBuf> {
        let rel = Path::new(rel.trim_start_matches(['/', '\\']));
        // Only plain names and `.`/`..`: a drive prefix or root would replace
        // the base in `join` rather than extend it.
        if rel
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
        {
            return None;
        }
        let real = self.dir.join(rel).canonicalize().ok()?;
        real.starts_with(&self.dir).then_some(real)
    }

    /// A path inside the root as the page names it: relative, `/`-separated.
    pub fn relative(&self, path: &Path) -> Option<String> {
        let real = path.canonicalize().ok()?;
        let rel = real.strip_prefix(&self.dir).ok()?;
        Some(
            rel.components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/"),
        )
    }

    /// One folder's subfolders and videos, for the picker.
    pub fn list(&self, rel: &str) -> Option<Value> {
        let dir = self.resolve(rel)?;
        if !dir.is_dir() {
            return None;
        }
        let here = self.relative(&dir)?;
        let mut folders = Vec::new();
        let mut videos = Vec::new();
        for entry in std::fs::read_dir(&dir).ok()?.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            // Followed, so a symlinked folder lists; `resolve` still refuses
            // it on the next request if it leads outside.
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            let rel = if here.is_empty() {
                name.clone()
            } else {
                format!("{here}/{name}")
            };
            if meta.is_dir() {
                folders.push(json!({ "name": name, "path": rel }));
            } else if is_video(&path) {
                let raw = has_extension(&path, "360");
                videos.push(json!({
                    "name": name,
                    "path": rel,
                    "size": meta.len(),
                    "modified": meta.modified().ok()
                        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs()),
                    "telemetryCsv": super::load::sibling_telemetry(&path).is_some(),
                    "raw360": raw,
                }));
            }
        }
        let by_name = |a: &Value, b: &Value| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
        };
        folders.sort_by(by_name);
        videos.sort_by(by_name);
        let parent = (!here.is_empty()).then(|| match here.rsplit_once('/') {
            Some((p, _)) => p.to_string(),
            None => String::new(),
        });
        Some(json!({
            "root": self.dir.file_name().map(|n| n.to_string_lossy().to_string()),
            "path": here,
            "parent": parent,
            "folders": folders,
            "videos": videos,
        }))
    }
}

pub fn is_video(path: &Path) -> bool {
    VIDEO_EXTENSIONS.iter().any(|e| has_extension(path, e))
}

fn has_extension(path: &Path, ext: &str) -> bool {
    path.extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

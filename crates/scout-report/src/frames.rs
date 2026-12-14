//! Preview frames the scouts took from the videos, so every post and scene shows its video:
//! `<userData>/scout-frames/eroscripts/<topic id>/` (by eroscripts:scout: at 10, 25, 50, 75
//! and 90 % of a post's video as `10.jpg` …, or spread over a post's videos, its n-th video's as
//! `<n>-<point>.jpg`; listed in the post's record of `eroscripts-scout-frames.json`,
//! EROSCRIPTS_FILE) and `<userData>/scout-frames/slr/<scene id>/` (by slr:scout, in the scene's
//! `frames.files` in slr-scout.json). Served at `/frames/<source>/<id>/<name>`, frame names
//! only (is_name); a card lists the files of its record that are on disk before its own
//! images (crate::deck::card_images), as relative URLs (`frames/…`) so they resolve under the
//! app's `/swipe/` proxy too.

use serde_json::Value;
use std::path::{Path, PathBuf};

pub const DIR: &str = "scout-frames";
/// eroscripts:scout's frames file in userData, written by `--frames` only (scripts/scout-frames.mjs
/// FRAMES_FILE): `{"version": 1, "topics": {"<id>": {"frames": {at, source, files, videos}} |
/// {"framesFailed": {at, reason}}}}`.
pub const EROSCRIPTS_FILE: &str = "eroscripts-scout-frames.json";

/// Whether `name` is a frame's file name: `<point>.jpg` (two digits: the % of the video's length)
/// of a post's first video, `<n>-<point>.jpg` of its n-th (2 to 5; scripts/scout-frames.mjs
/// FRAME_NAME_RE).
pub fn is_name(name: &str) -> bool {
    let point = match name.as_bytes() {
        [b'2'..=b'5', b'-', rest @ ..] => rest,
        rest => rest,
    };
    matches!(point, [a, b, b'.', b'j', b'p', b'g'] if a.is_ascii_digit() && b.is_ascii_digit())
}

/// Post `id`'s record in the parsed eroscripts frames file (`Null` when the file or the record is missing).
pub fn post_record(file: &Value, id: u64) -> &Value {
    file.pointer(&format!("/topics/{id}"))
        .unwrap_or(&Value::Null)
}

/// Whose frames: an EroScripts post's (by topic id) or an SLR scene's (by scene id).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Eroscripts,
    Slr,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Eroscripts => "eroscripts",
            Source::Slr => "slr",
        }
    }

    fn parse(s: &str) -> Option<Source> {
        match s {
            "eroscripts" => Some(Source::Eroscripts),
            "slr" => Some(Source::Slr),
            _ => None,
        }
    }
}

/// The file a request path names: `/frames/<eroscripts|slr>/<id>/<name>` with the id in plain
/// digits (no sign, no leading zero) and a frame's name (is_name), else `None`.
pub fn file_for(user_data: &Path, path: &str) -> Option<PathBuf> {
    let mut parts = path.strip_prefix("/frames/")?.split('/');
    let (source, id, name) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let source = Source::parse(source)?;
    let id: u64 = id
        .bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| id.parse().ok())
        .flatten()
        .filter(|n: &u64| n.to_string() == id)?;
    is_name(name).then_some(())?;
    Some(folder(user_data, source, id).join(name))
}

fn folder(user_data: &Path, source: Source, id: u64) -> PathBuf {
    user_data
        .join(DIR)
        .join(source.as_str())
        .join(id.to_string())
}

/// The frame URLs of record `rec` (`frames.files`, frame names only, each once) whose file is
/// on disk, in the record's order.
pub fn urls(user_data: &Path, source: Source, id: u64, rec: &Value) -> Vec<String> {
    let dir = folder(user_data, source, id);
    let mut out: Vec<String> = Vec::new();
    for name in rec
        .pointer("/frames/files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let url = format!("frames/{}/{id}/{name}", source.as_str());
        if is_name(name) && !out.contains(&url) && dir.join(name).is_file() {
            out.push(url);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_only_frame_files() {
        let ud = Path::new("/ud");
        assert_eq!(
            file_for(ud, "/frames/eroscripts/12/25.jpg"),
            Some(PathBuf::from("/ud/scout-frames/eroscripts/12/25.jpg"))
        );
        assert_eq!(
            file_for(ud, "/frames/slr/66249/75.jpg"),
            Some(PathBuf::from("/ud/scout-frames/slr/66249/75.jpg"))
        );
        assert_eq!(
            file_for(ud, "/frames/eroscripts/12/2-33.jpg"),
            Some(PathBuf::from("/ud/scout-frames/eroscripts/12/2-33.jpg"))
        );
        for bad in [
            "/frames/eroscripts/12/6-50.jpg",
            "/frames/eroscripts/12/1-50.jpg",
            "/frames/eroscripts/12/2-5.jpg",
            "/frames/eroscripts/12/250.jpg",
            "/frames/eroscripts/12/2--50.jpg",
            "/frames/eroscripts/12/25.png",
            "/frames/eroscripts/12/25.jpg/",
            "/frames/eroscripts/12/../25.jpg",
            "/frames/eroscripts/../12/25.jpg",
            "/frames/../eroscripts/12/25.jpg",
            "/frames/eroscripts/12/..%2f25.jpg",
            "/frames/eroscripts/%31%32/25.jpg",
            "/frames/x/12/25.jpg",
            "/frames/Eroscripts/12/25.jpg",
            "/frames/eroscripts/abc/25.jpg",
            "/frames/eroscripts/-1/25.jpg",
            "/frames/eroscripts/+1/25.jpg",
            "/frames/eroscripts/012/25.jpg",
            "/frames/eroscripts/1.5/25.jpg",
            "/frames/eroscripts//25.jpg",
            "/frames/eroscripts/99999999999999999999999/25.jpg",
            "/frames/eroscripts/12",
            "/frames/eroscripts/12/",
            "/frames/eroscripts/12/a/25.jpg",
            "/frames//eroscripts/12/25.jpg",
            "/frames/",
            "/frames",
            "//frames/eroscripts/12/25.jpg",
            "/x/frames/eroscripts/12/25.jpg",
        ] {
            assert_eq!(file_for(ud, bad), None, "{bad}");
        }
    }

    #[test]
    fn lists_the_frames_on_disk() {
        let ud = std::env::temp_dir().join(format!("scout-report-frames-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ud);
        let dir = ud.join("scout-frames/eroscripts/7");
        std::fs::create_dir_all(&dir).unwrap();
        for n in ["25.jpg", "75.jpg", "other.jpg", "2-50.jpg", "6-50.jpg"] {
            std::fs::write(dir.join(n), b"x").unwrap();
        }
        let rec = json!({"frames": {"at": "2026-11-14T00:00:00.000Z", "source": "MEGA: a.mp4",
            "files": ["75.jpg", "50.jpg", "25.jpg", "75.jpg", "2-50.jpg", "other.jpg", "6-50.jpg", "../x.jpg", 3]}});
        // 50 isn't on disk; unknown names never count.
        assert_eq!(
            urls(&ud, Source::Eroscripts, 7, &rec),
            [
                "frames/eroscripts/7/75.jpg",
                "frames/eroscripts/7/25.jpg",
                "frames/eroscripts/7/2-50.jpg"
            ]
        );
        assert!(urls(&ud, Source::Slr, 7, &rec).is_empty());
        assert!(urls(&ud, Source::Eroscripts, 8, &rec).is_empty());
        assert!(urls(&ud, Source::Eroscripts, 7, &json!({"frames": null})).is_empty());
        assert!(urls(&ud, Source::Eroscripts, 7, &Value::Null).is_empty());
        let _ = std::fs::remove_dir_all(&ud);
    }
}

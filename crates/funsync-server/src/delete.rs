//! Deletes from disk, only while this server owns the library
//! (`data::owns_library()`): triage (a rating at or below
//! `ratings.deleteAtOrBelow`, not a favourite) and duplicates, ported from
//! the old Electron app and kept in step with `shared/rejected-videos.js`: the video
//! with its scripts, axis companions and subtitles; a scene folder left with
//! only its scout sidecar goes too, and an emptied creator folder. A video
//! rated out (`rated_out`: below `ratings.removeVideoBelow`) loses its video
//! file only: scripts, subtitles and sidecar stay, and it goes to the
//! Removed list (`removed.rs`). EroScripts / FapTap scenes are remembered in
//! `<old userData>/eroscripts-scout-rejected.json` so the scouts never fetch
//! them again.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::data::{Library, write_atomic};
use crate::scan::{AXIS_SUFFIXES, is_apple_double, is_subtitle_of, is_video_ext, unversioned};

pub const REJECTED_FILE: &str = "eroscripts-scout-rejected.json";
const LEFTOVERS: [&str; 3] = ["eroscripts.json", "faptap.json", ".ds_store"];
/// The rejection reason of a rated-out video (scene level: the post's other
/// videos still come).
pub const RATED_OUT: &str = "rated-out";

fn fold(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}

/// `ratingVerdict(entry) === 'delete'`.
pub fn rejected(lib: &Library, path: &str) -> bool {
    let (rating, fav) = crate::remote::rating_entry(lib, path);
    let at = crate::prefs::content_preferences()["ratings"]["deleteAtOrBelow"]
        .as_f64()
        .unwrap_or(0.0);
    rating > 0.0 && rating <= at && !fav
}

/// Rated below `ratings.removeVideoBelow` (4 stars) but above the delete
/// rating, not a favourite: the video file goes, the scripts stay (user,
/// 2026-12-14: "we keep the script and card, just remove the video files";
/// "favourites always remain on disk"). Unrated videos are never touched.
pub fn rated_out(lib: &Library, path: &str) -> bool {
    let (rating, fav) = crate::remote::rating_entry(lib, path);
    let below = crate::prefs::content_preferences()["ratings"]["removeVideoBelow"]
        .as_f64()
        .unwrap_or(0.0);
    rating > 0.0 && rating < below && !fav && !rejected(lib, path)
}

/// Add one entry to the rejection list, replacing one with the same key.
fn record_rejection(user_data: &Path, mut entry: Value) -> Result<(), String> {
    let file = user_data.join(REJECTED_FILE);
    let mut data: Value = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(|d: &Value| d["version"] == 1 && d["entries"].is_array())
        .unwrap_or_else(|| json!({"version": 1, "entries": []}));
    let key = match entry["faptapId"].as_str() {
        Some(id) => format!("faptap|{id}"),
        None => format!(
            "{}|{}",
            entry["topicId"],
            entry["video"].as_str().unwrap_or("")
        ),
    };
    entry["key"] = json!(key);
    let entries = data["entries"].as_array_mut().unwrap();
    entries.retain(|e| e["key"] != key.as_str());
    entries.push(entry);
    let mut text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    text.push('\n');
    write_atomic(&file, text.as_bytes()).map_err(|e| e.to_string())
}

/// A file and its AppleDouble `._` sidecar, in either Unicode form.
fn remove_file(dir: &Path, name: &str) {
    for n in [name.to_string(), format!("._{name}")] {
        for form in [n.clone(), n.nfc().collect()] {
            let _ = fs::remove_file(dir.join(form));
        }
    }
}

/// Remove `dir` when only `keep`-able leftovers remain.
fn remove_dir_if_only(dir: &Path, keep: impl Fn(&str) -> bool) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    let names: Vec<String> = rd
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    if names.iter().any(|n| !is_apple_double(n) && !keep(n)) {
        return false;
    }
    for n in &names {
        remove_file(dir, n);
    }
    if fs::remove_dir(dir).is_err() {
        return false;
    }
    if let (Some(p), Some(n)) = (dir.parent(), dir.file_name()) {
        remove_file(p, &format!("._{}", n.to_string_lossy()));
    }
    true
}

/// `deleteRejectedVideo`: the deleted files; nothing outside a source. With
/// `scripts_stay` only the video file goes (a rated-out video): its
/// scripts, subtitles, sidecar and folder are left as they are.
pub fn delete_video(
    path: &str,
    sources: &[String],
    user_data: &Path,
    now_ms: u64,
    reason: &str,
    scripts_stay: bool,
) -> Result<Vec<PathBuf>, String> {
    let video = Path::new(path);
    let roots: Vec<String> = sources
        .iter()
        .map(|s| s.trim_end_matches('/').to_string())
        .collect();
    if !roots
        .iter()
        .any(|r| fold(path).starts_with(&format!("{}/", fold(r))))
    {
        return Err(format!("not inside a library source: {path}"));
    }
    let ext = video
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if !is_video_ext(&ext) {
        return Err(format!("not a video: {path}"));
    }
    let (Some(dir), Some(name)) = (video.parent(), video.file_name()) else {
        return Err(format!("not a video: {path}"));
    };
    let name = name.to_string_lossy();
    let stem = &name[..name.len() - ext.len()];
    let mut wanted: HashSet<String> = [name.to_string(), format!("{stem}.funscript")]
        .into_iter()
        .chain(AXIS_SUFFIXES.iter().flat_map(|a| {
            [
                format!("{stem}.{a}.funscript"),
                format!("{stem}.generated.{a}.funscript"),
            ]
        }))
        .collect();
    wanted = wanted.iter().map(|n| fold(n)).collect();
    let Ok(rd) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let hits: Vec<String> = rd
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| {
            !is_apple_double(n)
                && (fold(n) == fold(&name)
                    || !scripts_stay
                        && (wanted.contains(&fold(&unversioned(n)))
                            || is_subtitle_of(&fold(n), &fold(stem))))
        })
        .collect();
    if !hits.iter().any(|n| fold(n) == fold(&name)) {
        return Ok(Vec::new());
    }
    let sidecar = |n: &str| -> Value {
        fs::read(dir.join(n))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null)
    };
    let at = video_tags::timefmt::iso_ms(now_ms as i64);
    let es = sidecar("eroscripts.json");
    if !es["topicId"].is_null() && es["video"].as_str().is_some_and(|v| !v.is_empty()) {
        record_rejection(
            user_data,
            json!({"topicId": es["topicId"], "video": es["video"], "title": es.get("title").filter(|t| !t.is_null()),
                "url": es.get("url").filter(|t| !t.is_null()), "reason": reason, "path": path, "at": at}),
        )?;
    } else if es["topicId"].is_null() {
        let ft = sidecar("faptap.json");
        let id = match &ft["faptapId"] {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
        if let Some(id) = id {
            record_rejection(
                user_data,
                json!({"source": "faptap", "faptapId": id, "title": ft.get("title").filter(|t| !t.is_null()),
                    "url": ft.get("url").filter(|t| !t.is_null()), "reason": reason, "path": path, "at": at}),
            )?;
        }
    }
    let mut deleted = Vec::new();
    for n in &hits {
        remove_file(dir, n);
        deleted.push(dir.join(n));
    }
    let is_root = |d: &Path| roots.iter().any(|r| fold(r) == fold(&d.to_string_lossy()));
    if !scripts_stay
        && !is_root(dir)
        && remove_dir_if_only(dir, |n| LEFTOVERS.contains(&fold(n).as_str()))
        && let Some(parent) = dir.parent().filter(|p| !is_root(p))
    {
        remove_dir_if_only(parent, |n| fold(n) == ".ds_store");
    }
    Ok(deleted)
}

/// `forgetDeletedVideo`: out of every playlist, no rating, no association.
pub fn forget(lib: &mut Library, path: &str) {
    for p in lib.top_array_mut("playlists") {
        if let Some(v) = p["videoPaths"].as_array_mut() {
            v.retain(|x| x != path);
        }
    }
    for key in ["ratings", "associations"] {
        if let Some(m) = lib.lib_mut(key).as_object_mut() {
            m.remove(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletes_the_scene_and_remembers_it() {
        let root = tempfile::tempdir().unwrap();
        let ud = tempfile::tempdir().unwrap();
        let src = root.path().join("src");
        let scene = src.join("Artist/Scene");
        fs::create_dir_all(&scene).unwrap();
        for n in [
            "Scene.mp4",
            "Scene.funscript",
            "Scene.twist.funscript",
            "Scene.generated.roll.funscript",
            "Scene.srt",
            "Scene.ja.srt",
            "._Scene.mp4",
        ] {
            fs::write(scene.join(n), b"x").unwrap();
        }
        fs::write(
            scene.join("eroscripts.json"),
            r#"{"topicId": 7, "video": "Scene.mp4", "title": "T"}"#,
        )
        .unwrap();
        let other = src.join("Artist/Other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("Keep.mp4"), b"x").unwrap();
        let sources = vec![src.to_string_lossy().into_owned()];
        let path = scene.join("Scene.mp4").to_string_lossy().into_owned();
        let out = delete_video(&path, &sources, ud.path(), 0, "low-rating", false).unwrap();
        assert_eq!(out.len(), 6, "each language's subtitle goes with the video");
        assert!(!scene.exists(), "scene folder with only its sidecar goes");
        assert!(other.join("Keep.mp4").exists());
        let rej: Value =
            serde_json::from_slice(&fs::read(ud.path().join(REJECTED_FILE)).unwrap()).unwrap();
        assert_eq!(rej["entries"][0]["key"], "7|Scene.mp4");
        assert_eq!(rej["entries"][0]["reason"], "low-rating");
        // The emptied creator folder goes too.
        let keep = other.join("Keep.mp4").to_string_lossy().into_owned();
        delete_video(&keep, &sources, ud.path(), 0, "duplicate", false).unwrap();
        assert!(!src.join("Artist").exists() && src.exists());
        // Outside a source: refused.
        assert!(delete_video("/etc/x.mp4", &sources, ud.path(), 0, "low-rating", false).is_err());
    }

    #[test]
    fn a_rated_out_video_loses_its_file_and_keeps_its_scripts() {
        let root = tempfile::tempdir().unwrap();
        let ud = tempfile::tempdir().unwrap();
        let src = root.path().join("src");
        let scene = src.join("Artist/Scene");
        fs::create_dir_all(&scene).unwrap();
        let kept = [
            "Scene.funscript",
            "Scene.twist.funscript",
            "Scene.generated.roll.funscript",
            "Scene.srt",
            "eroscripts.json",
        ];
        for n in kept.iter().chain(&["Scene.mp4", "._Scene.mp4"]) {
            fs::write(scene.join(n), b"x").unwrap();
        }
        fs::write(
            scene.join("eroscripts.json"),
            r#"{"topicId": 7, "video": "Scene.mp4"}"#,
        )
        .unwrap();
        let sources = vec![src.to_string_lossy().into_owned()];
        let path = scene.join("Scene.mp4").to_string_lossy().into_owned();
        let out = delete_video(&path, &sources, ud.path(), 0, RATED_OUT, true).unwrap();
        assert_eq!(out, [scene.join("Scene.mp4")]);
        assert!(!scene.join("Scene.mp4").exists() && !scene.join("._Scene.mp4").exists());
        for n in kept {
            assert!(scene.join(n).exists(), "{n} stays");
        }
        // The scouts don't fetch the video again.
        let rej: Value =
            serde_json::from_slice(&fs::read(ud.path().join(REJECTED_FILE)).unwrap()).unwrap();
        assert_eq!(rej["entries"][0]["key"], "7|Scene.mp4");
        assert_eq!(rej["entries"][0]["reason"], "rated-out");
        // Already gone: nothing to do.
        assert!(
            delete_video(&path, &sources, ud.path(), 0, RATED_OUT, true)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rated_out_is_a_rating_between_the_delete_rating_and_four() {
        let verdicts = |rating: f64, fav: bool| {
            let mut l = Library::default();
            crate::edits::set_rating(&mut l, "/a", Some(rating), Some(fav));
            (rejected(&l, "/a"), rated_out(&l, "/a"))
        };
        assert_eq!(verdicts(0.0, false), (false, false), "unrated stays");
        assert_eq!(verdicts(2.0, false), (true, false), "deleted whole");
        assert_eq!(verdicts(2.5, false), (false, true));
        assert_eq!(verdicts(3.5, false), (false, true));
        assert_eq!(verdicts(4.0, false), (false, false));
        assert_eq!(verdicts(3.0, true), (false, false), "favourites stay");
        assert_eq!(verdicts(1.0, true), (false, false), "favourites stay");
    }

    #[test]
    fn verdict_and_forget() {
        let mut l = Library::default();
        crate::edits::set_rating(&mut l, "/a", Some(2.0), None);
        assert!(rejected(&l, "/a"));
        crate::edits::set_rating(&mut l, "/a", None, Some(true));
        assert!(!rejected(&l, "/a"));
        crate::edits::edit_playlist(&mut l, "/a", None, Some("P"), true);
        forget(&mut l, "/a");
        assert!(l.lib()["ratings"].get("/a").is_none());
        assert_eq!(l.config["playlists"][0]["videoPaths"], json!([]));
    }
}

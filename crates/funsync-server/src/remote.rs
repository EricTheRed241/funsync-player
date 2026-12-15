//! The web remote's read API (ported from the old backend): the JSON that
//! `web/remote/` reads.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::{FromRequestParts, State};
use axum::http::request::Parts;
use axum::response::Json;
use axum::routing::{get, post};
use serde_json::{Value, json};

use crate::data::Library;
use crate::scan::Video;
use crate::server::AppState;
use crate::server::Snapshot;
use crate::vr;

pub const WATCHED_COLLECTION_ID: &str = ":watched";

/// This server's own `custom-thumbs` (posters saved from EroScripts), set
/// when the data dir loads.
pub static CUSTOM_THUMBS: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// A video's uploaded poster (`library.customThumbnails[path]`, type
/// `image`), only when it is a file inside the old app's `custom-thumbs`
/// or this server's.
pub fn poster(lib: &Library, path: &str) -> Option<std::path::PathBuf> {
    let c = &lib.lib()["customThumbnails"][path];
    if c["type"] != "image" {
        return None;
    }
    let old = crate::data::default_old_user_data().map(|d| d.join("custom-thumbs"));
    let mut roots = old.iter().chain(CUSTOM_THUMBS.get());
    let img = std::path::PathBuf::from(c["imagePath"].as_str()?);
    let clean = img.components().all(|c| {
        matches!(
            c,
            std::path::Component::RootDir | std::path::Component::Normal(_)
        )
    });
    (clean && roots.any(|r| img.starts_with(r)) && img.is_file()).then_some(img)
}

/// The frame the user pinned as a video's thumbnail
/// (`customThumbnails[path].seekPct`, clamped to 0–0.999), `_pin_for`.
pub fn pin(lib: &Library, path: &str) -> Option<f64> {
    let p = lib.lib()["customThumbnails"][path]["seekPct"].as_f64()?;
    p.is_finite().then(|| p.clamp(0.0, 0.999))
}

/// `/api/media/thumb/<id>?v=<version>`:
/// a new poster, VR crop or replaced file is a new URL, so clients may keep
/// each version for good.
pub fn thumb_url(lib: &Library, v: &Video) -> String {
    let ident = match poster(lib, &v.path) {
        Some(p) => {
            let mtime = std::fs::metadata(&p).and_then(|m| m.modified()).ok();
            format!("poster:{}:{mtime:?}", p.display())
        }
        None => format!(
            "frame:{}:{:?}:{}:{}:{:?}",
            crate::media::THUMB_MARKER,
            vr::thumb_crop(vr::detect(lib, v, None)),
            v.size,
            v.date_added,
            pin(lib, &v.path),
        ),
    };
    format!(
        "/api/media/thumb/{}?v={}",
        v.id,
        &format!("{:x}", md5::compute(ident))[..8]
    )
}

/// Post tags worth a chip.
const NOISE_TAGS: [&str; 13] = [
    "the-handy",
    "the-handy-2-pro",
    "osr2",
    "sr6",
    "funsr-pro",
    "syncbot",
    "multi-axis",
    "twist",
    "vr",
    "non-vr",
    "no-free-links",
    "straight",
    "",
];

pub fn chip_tags(tags: &Value) -> Vec<String> {
    let mut out: Vec<String> = tags
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !NOISE_TAGS.contains(&t.as_str()) && !t.starts_with("len-"))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// `(rating, favourite)`; ratings are half stars 0.5 … 5.
pub fn rating_entry(lib: &Library, path: &str) -> (f64, bool) {
    let e = &lib.lib()["ratings"][path];
    let r = e["rating"]
        .as_f64()
        .filter(|r| r.is_finite() && *r > 0.0)
        .map_or(0.0, |r| (r * 2.0).round() / 2.0);
    (r.min(5.0), e["favorite"] == true)
}

/// A video played to this share of its length is watched, rated or not
/// (user, 2026-12-09: "played most of it counts as watched").
pub const PLAYED_AT_FRACTION: f64 = 0.9;

/// When `path` was played through (`library.playedThrough`, ms).
fn played_at(lib: &Library, path: &str) -> Option<f64> {
    lib.lib()["playedThrough"][path].as_f64()
}

/// Watched: rated, or played through.
pub fn is_watched(lib: &Library, path: &str) -> bool {
    rating_entry(lib, path).0 > 0.0 || played_at(lib, path).is_some()
}

/// `path` is playing at `at_s` seconds: remember it as played through once
/// that is `PLAYED_AT_FRACTION` of its length. True when that was news.
pub fn mark_played(lib: &mut Library, path: &str, at_s: f64) -> bool {
    let dur = duration(lib, path);
    if dur <= 0.0 || at_s < PLAYED_AT_FRACTION * dur || played_at(lib, path).is_some() {
        return false;
    }
    let played = lib.lib_mut("playedThrough");
    if !played.is_object() {
        *played = json!({});
    }
    played[path] = json!(crate::data::now_ms());
    true
}

/// The library setting "watched videos last" (on unless turned off).
pub fn watched_last(lib: &Library) -> bool {
    lib.lib()["watchedLast"] != false
}

pub fn duration(lib: &Library, path: &str) -> f64 {
    lib.lib()["durationCache"][path].as_f64().unwrap_or(0.0)
}

/// Every path that is watched, the newest rating or play-through first.
pub fn watched_paths(lib: &Library) -> Vec<String> {
    let l = lib.lib();
    let mut at: HashMap<&str, f64> = HashMap::new();
    for (p, e) in l["ratings"].as_object().into_iter().flatten() {
        if rating_entry(lib, p).0 > 0.0 {
            at.insert(p, e["updatedAt"].as_f64().unwrap_or(0.0));
        }
    }
    for (p, t) in l["playedThrough"].as_object().into_iter().flatten() {
        let t = t.as_f64().unwrap_or(0.0);
        at.entry(p).and_modify(|x| *x = x.max(t)).or_insert(t);
    }
    let mut v: Vec<(f64, &str)> = at.into_iter().map(|(p, t)| (t, p)).collect();
    v.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
    v.into_iter().map(|x| x.1.to_string()).collect()
}

pub fn video_json(lib: &Library, v: &Video, categories: &HashMap<String, Vec<String>>) -> Value {
    let l = lib.lib();
    let stem = v.name.strip_suffix(&v.ext).unwrap_or(&v.name);
    let speed = v
        .funscript_path
        .as_deref()
        .map(|p| &l["speedStatsCache"][p]);
    let (rating, favorite) = rating_entry(lib, &v.path);
    let variants: Vec<Value> = v
        .variants
        .iter()
        .filter(|x| !x.label.trim().is_empty())
        .map(|x| json!({"label": x.label, "scriptUrl": format!("/api/media/script/{}?variant={}", v.id, x.label)}))
        .collect();
    json!({
        "id": v.id,
        "name": stem,
        "path": v.path,
        "hasFunscript": v.funscript_path.is_some(),
        "duration": duration(lib, &v.path),
        "avgSpeed": speed.and_then(|s| s["avgSpeed"].as_f64()),
        "maxSpeed": speed.and_then(|s| s["maxSpeed"].as_f64()),
        "dateAdded": v.date_added,
        "sourceName": v.source_name,
        "streamUrl": format!("/api/media/stream/{}", v.id),
        "scriptUrl": v.funscript_path.as_ref().map(|_| format!("/api/media/script/{}", v.id)),
        "subtitles": v.subtitles.iter().enumerate().map(|(n, s)| json!({
            "url": format!("/api/media/subtitle/{}?track={n}", v.id), "label": s.label(), "lang": s.lang,
        })).collect::<Vec<_>>(),
        "thumbUrl": thumb_url(lib, v),
        "variants": variants,
        "isVR": vr::is_vr(lib, v),
        "tags": chip_tags(&l["scriptTags"][&v.path]["tags"]),
        "categories": categories.get(&v.path).cloned().unwrap_or_default(),
        "rating": rating,
        "favorite": favorite,
        "watched": is_watched(lib, &v.path),
        "score": l["preferenceScores"].get(&v.path),
    })
}

/// A video's category ids (`videoCategories[path]`) → their names, in
/// category order.
fn category_lister(lib: &Library) -> impl Fn(&Value) -> Vec<String> + '_ {
    let names: HashMap<&str, &str> = lib.config["categories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["id"].as_str()?, c["name"].as_str()?.trim())))
        .filter(|(_, n)| !n.is_empty())
        .collect();
    let order: Vec<&str> = lib.config["categories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["id"].as_str())
        .collect();
    move |ids| {
        let ids: Vec<&str> = ids
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        order
            .iter()
            .filter(|id| ids.contains(id))
            .filter_map(|id| names.get(id).map(|n| n.to_string()))
            .collect()
    }
}

/// path → category names, in category order.
pub fn category_names(lib: &Library) -> HashMap<String, Vec<String>> {
    let list = category_lister(lib);
    lib.config["videoCategories"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(path, ids)| (path.clone(), list(ids)))
        .collect()
}

/// One video's category names, in category order.
pub fn categories_of(lib: &Library, path: &str) -> Vec<String> {
    category_lister(lib)(&lib.config["videoCategories"][path])
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/remote/videos", get(videos))
        .route("/api/remote/sources", get(sources))
        .route("/api/remote/playlists", get(playlists))
        .route("/api/remote/collections", get(collections))
        .route("/api/remote/categories", get(categories))
        .route("/api/remote/request-rescan", post(request_rescan))
}

async fn request_rescan(State(st): State<Arc<AppState>>) -> Json<Value> {
    let s = st.clone();
    tokio::spawn(async move { s.rescan().await });
    Json(json!({"seq": crate::data::now_ms()}))
}

/// `?flat=1` on a library request: the web remote's own pages, which leave
/// the VR videos to the headset (user, 2026-12-11: "don't need any vr titles
/// in remote"). The command-line tools and the swipe deck ask without it and
/// get every video.
pub struct Flat(pub bool);

impl<S: Sync> FromRequestParts<S> for Flat {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let query = parts.uri.query().unwrap_or("");
        Ok(Flat(query.split('&').any(|p| p == "flat=1")))
    }
}

/// The videos a request sees: every one, or (`flat`) those the server
/// doesn't take for VR (the headset's decision, `vr::detect` with the
/// cached frame size).
pub fn shown<'a>(st: &AppState, lib: &Library, snap: &'a Snapshot, flat: bool) -> Vec<&'a Video> {
    let is_vr = |v: &Video| {
        let dims = st.media.cached(&v.path).map(|m| (m.width, m.height));
        vr::detect(lib, v, dims).is_3d
    };
    snap.videos.iter().filter(|v| !flat || !is_vr(v)).collect()
}

/// path → id of `videos`.
pub fn ids_of<'a>(videos: &[&'a Video]) -> HashMap<&'a str, &'a str> {
    videos
        .iter()
        .map(|v| (v.path.as_str(), v.id.as_str()))
        .collect()
}

async fn videos(State(st): State<Arc<AppState>>, Flat(flat): Flat) -> Json<Value> {
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let cats = category_names(&lib);
    let mut out: Vec<Value> = shown(&st, &lib, &snap, flat)
        .into_iter()
        .map(|v| video_json(&lib, v, &cats))
        .collect();
    out.sort_by_key(|v| v["name"].as_str().unwrap_or("").to_lowercase());
    Json(json!({"videos": out, "watchedLast": watched_last(&lib)}))
}

async fn sources(State(st): State<Arc<AppState>>) -> Json<Value> {
    let lib = st.library.read().await;
    let mut out: Vec<Value> = lib
        .sources()
        .iter()
        .filter(|s| s.enabled)
        .map(|s| json!({"id": s.id, "name": s.name, "path": s.path}))
        .collect();
    out.sort_by_key(|s| s["name"].as_str().unwrap_or("").to_lowercase());
    Json(json!({"sources": out}))
}

/// `{id, name, videoCount, totalDuration, videoIds, …}` for a list of paths;
/// paths not in the library are dropped.
fn grouping(
    lib: &Library,
    ids: &HashMap<&str, &str>,
    g: &Value,
    paths: &[String],
    sink: bool,
) -> Value {
    let video_ids: Vec<&str> = paths
        .iter()
        .filter_map(|p| ids.get(p.as_str()).copied())
        .collect();
    let total: f64 = paths
        .iter()
        .filter(|p| ids.contains_key(p.as_str()))
        .map(|p| duration(lib, p))
        .sum();
    let mut out = json!({
        "id": g["id"],
        "name": g["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("(unnamed)"),
        "videoCount": video_ids.len(),
        "totalDuration": total,
        "videoIds": video_ids,
        "sinkWatched": sink,
    });
    for k in ["createdAt", "color", "kind"] {
        if let Some(v) = g.get(k) {
            out[k] = v.clone();
        }
    }
    out
}

fn paths_of(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p.as_str().map(str::to_string))
        .collect()
}

fn by_name(mut v: Vec<Value>) -> Vec<Value> {
    v.sort_by_key(|g| g["name"].as_str().unwrap_or("").to_lowercase());
    v
}

async fn playlists(State(st): State<Arc<AppState>>, Flat(flat): Flat) -> Json<Value> {
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let ids = ids_of(&shown(&st, &lib, &snap, flat));
    // Playlists put watched videos last like the other lists (user, 2026-12-09).
    let sink = watched_last(&lib);
    let list = lib.config["playlists"].as_array().into_iter().flatten();
    let out: Vec<Value> = list
        .map(|p| grouping(&lib, &ids, p, &paths_of(&p["videoPaths"]), sink))
        // The web remote has no use for a playlist of VR videos only.
        .filter(|g| !flat || g["videoCount"] != 0)
        .collect();
    Json(json!({"playlists": by_name(out)}))
}

async fn collections(State(st): State<Arc<AppState>>, Flat(flat): Flat) -> Json<Value> {
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let ids = ids_of(&shown(&st, &lib, &snap, flat));
    let sink = watched_last(&lib);
    let list = lib.lib()["collections"].as_array().into_iter().flatten();
    let mut out = by_name(
        list.map(|c| grouping(&lib, &ids, c, &paths_of(&c["videoPaths"]), sink))
            .collect(),
    );
    let watched = watched_paths(&lib);
    if watched.iter().any(|p| ids.contains_key(p.as_str())) {
        let g = json!({"id": WATCHED_COLLECTION_ID, "name": "Watched", "kind": "watched"});
        out.push(grouping(&lib, &ids, &g, &watched, false));
    }
    // Videos whose file went for a rating below 4: a list of their own.
    out.extend(crate::removed::collection(&lib));
    Json(json!({"collections": out}))
}

async fn categories(State(st): State<Arc<AppState>>, Flat(flat): Flat) -> Json<Value> {
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let ids = ids_of(&shown(&st, &lib, &snap, flat));
    let sink = watched_last(&lib);
    let mut members: HashMap<&str, Vec<String>> = HashMap::new();
    for (path, cat_ids) in lib.config["videoCategories"]
        .as_object()
        .into_iter()
        .flatten()
    {
        for id in cat_ids
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            members.entry(id).or_default().push(path.clone());
        }
    }
    let list = lib.config["categories"].as_array().into_iter().flatten();
    let out = list
        .map(|c| {
            let mut g = grouping(
                &lib,
                &ids,
                c,
                members
                    .get(c["id"].as_str().unwrap_or(""))
                    .map_or(&[][..], |v| v),
                sink,
            );
            g["color"] = c.get("color").cloned().unwrap_or(json!("#888"));
            g
        })
        .collect();
    Json(json!({"categories": by_name(out)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chips_drop_noise_and_sort() {
        let t = json!(["Riding", "len-5-10", "osr2", "vr", "pov", "riding", 3]);
        assert_eq!(chip_tags(&t), ["pov", "riding"]);
    }

    #[test]
    fn watched_is_rated_newest_first() {
        let lib = Library {
            config: json!({"settings": {"library": {"ratings": {
                "/a": {"rating": 3, "updatedAt": 1}, "/b": {"rating": 4, "updatedAt": 2},
                "/c": {"favorite": true}}}}}),
            ..Default::default()
        };
        assert_eq!(watched_paths(&lib), ["/b", "/a"]);
        assert_eq!(rating_entry(&lib, "/c"), (0.0, true));
    }

    #[test]
    fn played_through_is_watched_too() {
        let mut lib = Library {
            config: json!({"settings": {"library": {
                "ratings": {"/a": {"rating": 3, "updatedAt": 1}},
                "durationCache": {"/a": 100.0, "/b": 100.0}}}}),
            ..Default::default()
        };
        assert!(!mark_played(&mut lib, "/b", 89.0), "short of 90 %");
        assert!(!mark_played(&mut lib, "/c", 500.0), "length unknown");
        assert!(!is_watched(&lib, "/b"));
        assert!(mark_played(&mut lib, "/b", 90.0));
        assert!(!mark_played(&mut lib, "/b", 95.0), "already");
        assert!(is_watched(&lib, "/b") && is_watched(&lib, "/a"));
        // Played just now, rated long ago.
        assert_eq!(watched_paths(&lib), ["/b", "/a"]);
    }
}

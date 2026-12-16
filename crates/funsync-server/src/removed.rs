//! The Removed list (user, 2026-12-14): a video rated below
//! `ratings.removeVideoBelow` loses its video file (`delete::rated_out`, the
//! sweep in `server.rs`) and stays listed here with its title, picture and
//! rating; its scripts stay on disk. Entries live in
//! `library.removedVideos` (oldest first), their pictures in
//! `<data dir>/removed-thumbs/`. `GET /api/remote/removed` lists them newest
//! first; the web remote shows them as the Removed collection.

use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum::extract::{Path as UrlPath, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use serde_json::{Value, json};

use crate::data::Library;
use crate::scan::Video;
use crate::server::AppState;

pub const KEY: &str = "removedVideos";
/// Videos deleted whole for a rating at or below the delete rating: kept
/// for the Overview's all-time numbers only (`stats.rs`), never listed.
pub const DELETED_KEY: &str = "deletedVideos";
const THUMBS: &str = "removed-thumbs";
/// The virtual collection the web remote opens the list from.
pub const COLLECTION_ID: &str = ":removed";

/// What stays of `v`, with the tags and categories its rating counts for
/// (`stats.rs`); the caller adds its picture (`thumb`, `keep_thumb`).
pub fn entry(lib: &Library, v: &Video, now_ms: u64) -> Value {
    json!({
        "id": v.id,
        "name": v.name.strip_suffix(&v.ext).unwrap_or(&v.name),
        "path": v.path,
        "rating": crate::remote::rating_entry(lib, &v.path).0,
        "removedAt": now_ms,
        "size": v.size,
        "duration": crate::remote::duration(lib, &v.path),
        "isVR": crate::vr::is_vr(lib, v),
        "hasFunscript": v.funscript_path.is_some(),
        "sourceName": v.source_name,
        "score": lib.lib()["preferenceScores"].get(&v.path),
        "tags": crate::remote::chip_tags(&lib.lib()["scriptTags"][&v.path]["tags"]),
        "categories": crate::remote::categories_of(lib, &v.path),
    })
}

/// Copy `v`'s picture to `removed-thumbs/<id>.<ext>` while its file is still
/// there; the copy's name, or none when it has no picture and none can be
/// grabbed.
pub async fn keep_thumb(st: &AppState, v: &Video) -> Option<String> {
    let (file, _, _) = st.thumb_file(v).await.ok()?;
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    let name = format!("{}.{ext}", v.id);
    let dir = st.data_dir.join(THUMBS);
    std::fs::create_dir_all(&dir).ok()?;
    std::fs::copy(&file, dir.join(&name)).ok()?;
    Some(name)
}

/// Add `entry` to the list `key` ([`KEY`], [`DELETED_KEY`]), replacing an
/// older one of the same video.
pub fn record(lib: &mut Library, key: &str, entry: Value) {
    let list = lib.lib_mut(key);
    if !list.is_array() {
        *list = json!([]);
    }
    let list = list.as_array_mut().unwrap();
    list.retain(|e| e["id"] != entry["id"]);
    list.push(entry);
}

fn entries(lib: &Library) -> &[Value] {
    lib.lib()[KEY].as_array().map_or(&[], Vec::as_slice)
}

/// The virtual Removed collection of `/api/remote/collections`, when
/// anything was removed.
pub fn collection(lib: &Library) -> Option<Value> {
    let list = entries(lib);
    (!list.is_empty()).then(|| {
        json!({
            "id": COLLECTION_ID,
            "name": "Removed",
            "kind": "removed",
            "videoCount": list.len(),
            "totalDuration": list.iter().filter_map(|e| e["duration"].as_f64()).sum::<f64>(),
            "videoIds": [],
            "sinkWatched": false,
        })
    })
}

/// `{videos: [...newest first], bytes}`: `bytes` is what the removals freed.
async fn list(State(st): State<Arc<AppState>>) -> Json<Value> {
    let lib = st.library.read().await;
    let videos: Vec<Value> = entries(&lib)
        .iter()
        .rev()
        .map(|e| {
            let mut e = e.clone();
            let thumb = e.as_object_mut().and_then(|o| o.remove("thumb"));
            if thumb.is_some_and(|t| t.is_string()) {
                e["thumbUrl"] = json!(format!(
                    "/api/remote/removed/thumb/{}?v={}",
                    e["id"].as_str().unwrap_or(""),
                    e["removedAt"]
                ));
            }
            e
        })
        .collect();
    let bytes: u64 = videos.iter().filter_map(|e| e["size"].as_u64()).sum();
    Json(json!({"videos": videos, "bytes": bytes}))
}

async fn thumb(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<String>) -> Response {
    let name = entries(&*st.library.read().await)
        .iter()
        .find(|e| e["id"] == id.as_str())
        .and_then(|e| e["thumb"].as_str())
        // Only a bare file name of the pictures folder.
        .filter(|n| Path::new(n).file_name().is_some_and(|f| f == *n))
        .map(str::to_string);
    let Some(name) = name else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let ct = match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    match tokio::fs::read(st.data_dir.join(THUMBS).join(&name)).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, ct),
                (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/remote/removed", get(list))
        .route("/api/remote/removed/thumb/{id}", get(thumb))
}

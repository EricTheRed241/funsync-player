//! The Overview page's all-time numbers (user, 2026-12-15: "total watched
//! all time, average ratings, total rated for each rating, top rated tags
//! and so on"): `GET /api/remote/stats`. A rated video leaves the library
//! when it is rated out or deleted, so the count joins four places: the
//! library's ratings, the Removed list and the deleted ledger (`removed.rs`),
//! and the deletions from before the ledger, which only the scouts'
//! rejection file remembers (`delete::REJECTED_FILE`: no rating kept, known
//! to be at or below the delete rating).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::response::Json;
use axum::routing::get;
use serde_json::{Value, json};

use crate::data::Library;
use crate::remote::{categories_of, chip_tags, rating_entry};
use crate::scan::Video;
use crate::server::AppState;

/// A tag or category is ranked once this many of its videos were rated.
const MIN_RATED: usize = 5;
/// Weeks of activity shown.
const WEEKS: i64 = 8;
const WEEK_MS: f64 = 7.0 * 86_400_000.0;

/// One video that was rated, wherever it is now.
struct Row {
    /// None: deleted before ratings of deleted videos were kept.
    rating: Option<f64>,
    /// When it was rated (ms), 0 when unknown.
    at: f64,
    vr: Option<bool>,
    tags: Vec<String>,
    categories: Vec<String>,
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s.as_str().map(str::to_string))
        .collect()
}

/// A video that left: what its entry says, else what the library still
/// knows of its path.
fn gone(lib: &Library, e: &Value, rating: Option<f64>, at: f64) -> Row {
    let path = e["path"].as_str().unwrap_or("");
    let or_path = |key: &str, of_path: Vec<String>| match e.get(key) {
        Some(v) if v.is_array() => strings(v),
        _ => of_path,
    };
    Row {
        rating,
        at,
        vr: e["isVR"].as_bool(),
        tags: or_path("tags", chip_tags(&lib.lib()["scriptTags"][path]["tags"])),
        categories: or_path("categories", categories_of(lib, path)),
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn average(rows: &[&Row]) -> Option<f64> {
    let known: Vec<f64> = rows.iter().filter_map(|r| r.rating).collect();
    (!known.is_empty()).then(|| round1(known.iter().sum::<f64>() / known.len() as f64))
}

/// Every label with at least [`MIN_RATED`] rated videos: how many, how many
/// kept, their average (of the ratings known); the best kept share first.
fn ranked(rows: &[Row], keep: f64, label: impl Fn(&Row) -> &[String]) -> Vec<Value> {
    let mut by: HashMap<&str, Vec<&Row>> = HashMap::new();
    for r in rows {
        for l in label(r) {
            by.entry(l).or_default().push(r);
        }
    }
    let mut out: Vec<(f64, usize, &str, Value)> = by
        .into_iter()
        .filter(|(_, rows)| rows.len() >= MIN_RATED)
        .map(|(name, rows)| {
            let kept = rows
                .iter()
                .filter(|r| r.rating.is_some_and(|x| x >= keep))
                .count();
            let share = kept as f64 / rows.len() as f64;
            let v = json!({"name": name, "rated": rows.len(), "kept": kept,
                "keptShare": (share * 100.0).round(), "average": average(&rows)});
            (share, rows.len(), name, v)
        })
        .collect();
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(b.2)));
    out.into_iter().map(|x| x.3).collect()
}

/// The numbers; `rejected` is the scouts' rejection file, `is_vr` the
/// server's VR decision for a library video.
pub fn compute(
    lib: &Library,
    videos: &[Video],
    rejected: &Value,
    is_vr: impl Fn(&Video) -> bool,
    now_ms: f64,
) -> Value {
    let l = lib.lib();
    let keep = crate::prefs::content_preferences()["ratings"]["removeVideoBelow"]
        .as_f64()
        .unwrap_or(4.0);
    let mut rows: Vec<Row> = Vec::new();
    let (mut favourites, mut played_unrated) = (0, 0);
    for v in videos {
        let (rating, fav) = rating_entry(lib, &v.path);
        favourites += usize::from(fav);
        if rating > 0.0 {
            rows.push(Row {
                rating: Some(rating),
                at: l["ratings"][&v.path]["updatedAt"].as_f64().unwrap_or(0.0),
                vr: Some(is_vr(v)),
                tags: chip_tags(&l["scriptTags"][&v.path]["tags"]),
                categories: categories_of(lib, &v.path),
            });
        } else if l["playedThrough"].get(&v.path).is_some() {
            played_unrated += 1;
        }
    }
    let in_library = rows.len();
    let list = |key: &str| l[key].as_array().map_or(&[][..], Vec::as_slice);
    let removed = list(crate::removed::KEY);
    let deleted = list(crate::removed::DELETED_KEY);
    for e in removed.iter().chain(deleted) {
        rows.push(gone(
            lib,
            e,
            e["rating"].as_f64().filter(|r| *r > 0.0),
            e["removedAt"].as_f64().unwrap_or(0.0),
        ));
    }
    // Deleted before the ledger: one per rejection the ledger doesn't hold.
    let in_ledger: HashSet<&str> = deleted.iter().filter_map(|e| e["path"].as_str()).collect();
    let mut deleted_unrated = 0;
    for e in rejected["entries"].as_array().into_iter().flatten() {
        let by_rating = matches!(e["reason"].as_str(), Some("low-rating" | "no-thank-you"));
        if !by_rating || in_ledger.contains(e["path"].as_str().unwrap_or("")) {
            continue;
        }
        let at = e["at"]
            .as_str()
            .and_then(video_tags::timefmt::parse_iso)
            .map_or(0.0, |t| t as f64);
        rows.push(gone(lib, e, None, at));
        deleted_unrated += 1;
    }

    let all: Vec<&Row> = rows.iter().collect();
    let of_kind = |vr: bool| -> Vec<&Row> { rows.iter().filter(|r| r.vr == Some(vr)).collect() };
    let kept = rows
        .iter()
        .filter(|r| r.rating.is_some_and(|x| x >= keep))
        .count();
    let distribution: Vec<Value> = (1..=10)
        .map(|half| {
            let rating = half as f64 / 2.0;
            let count = rows.iter().filter(|r| r.rating == Some(rating)).count();
            json!({"rating": rating, "count": count})
        })
        .collect();
    let weeks: Vec<Value> = (0..WEEKS)
        .rev()
        .map(|back| {
            let (from, to) = (
                now_ms - (back + 1) as f64 * WEEK_MS,
                now_ms - back as f64 * WEEK_MS,
            );
            let rated = rows.iter().filter(|r| r.at > from && r.at <= to).count();
            json!({"from": from, "rated": rated})
        })
        .collect();
    let bytes = |list: &[Value]| -> u64 { list.iter().filter_map(|e| e["size"].as_u64()).sum() };
    json!({
        "watched": rows.len() + played_unrated,
        "rated": rows.len(),
        "playedUnrated": played_unrated,
        "average": average(&all),
        "averageVR": average(&of_kind(true)),
        "averageFlat": average(&of_kind(false)),
        "keepRating": keep,
        "kept": kept,
        "keptShare": (!rows.is_empty()).then(|| (100.0 * kept as f64 / rows.len() as f64).round()),
        "favourites": favourites,
        "inLibrary": in_library,
        "removed": removed.len(),
        "removedBytes": bytes(removed),
        "deleted": deleted.len() + deleted_unrated,
        "deletedUnrated": deleted_unrated,
        "deletedBytes": bytes(deleted),
        "distribution": distribution,
        "weeks": weeks,
        "minRated": MIN_RATED,
        "tags": ranked(&rows, keep, |r| &r.tags),
        "categories": ranked(&rows, keep, |r| &r.categories),
    })
}

async fn stats(State(st): State<Arc<AppState>>) -> Json<Value> {
    let user_data = crate::data::default_old_user_data().unwrap_or_else(|| st.data_dir.clone());
    let rejected: Value = std::fs::read(user_data.join(crate::delete::REJECTED_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let is_vr = |v: &Video| {
        let dims = st.media.cached(&v.path).map(|m| (m.width, m.height));
        crate::vr::detect(&lib, v, dims).is_3d
    };
    Json(compute(
        &lib,
        &snap.videos,
        &rejected,
        is_vr,
        crate::data::now_ms() as f64,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/remote/stats", get(stats))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video(path: &str) -> Video {
        serde_json::from_value(
            json!({"id": path, "name": "n.mp4", "path": path, "ext": ".mp4",
            "funscriptPath": null, "fuzzyMatched": false, "variants": [], "axes": [],
            "sourceName": "s", "dateAdded": 0.0, "size": 0}),
        )
        .unwrap()
    }

    #[test]
    fn counts_every_rated_video_wherever_it_went() {
        let now = 100.0 * WEEK_MS;
        let tags = |t: &[&str]| json!({"tags": t});
        let lib = Library {
            config: json!({
                "categories": [{"id": "c1", "name": "POV"}],
                "videoCategories": {"/kept": ["c1"], "/old": ["c1"]},
                "settings": {"library": {
                    "ratings": {
                        "/kept": {"rating": 5, "updatedAt": now - 1.0},
                        "/fav": {"rating": 3, "favorite": true, "updatedAt": now - WEEK_MS - 1.0},
                        "/heart": {"favorite": true}},
                    "playedThrough": {"/played": 1.0, "/kept": 1.0},
                    "scriptTags": {"/kept": tags(&["riding", "len-2-5"]), "/fav": tags(&["riding"]),
                        "/old": tags(&["riding"])},
                    "removedVideos": [{"path": "/r", "rating": 3.5, "removedAt": now - 2.0,
                        "size": 10, "isVR": true, "tags": ["riding"], "categories": ["POV"]}],
                    "deletedVideos": [{"path": "/d", "rating": 1.5, "removedAt": now - 3.0,
                        "size": 7, "isVR": false, "tags": ["riding"], "categories": []}]}}}),
            ..Default::default()
        };
        let videos: Vec<Video> = ["/kept", "/fav", "/heart", "/played", "/new"]
            .map(video)
            .to_vec();
        // `/d` is in the ledger already; `/old` went before it; the scout's
        // own rejection isn't the user's rating.
        let rejected = json!({"entries": [
            {"reason": "low-rating", "path": "/d", "at": "2026-01-01T00:00:00Z"},
            {"reason": "no-thank-you", "path": "/old", "at": "2026-01-01T00:00:00Z"},
            {"reason": "short", "path": "/short"}]});
        let s = compute(&lib, &videos, &rejected, |v| v.path == "/fav", now);
        // kept, fav, removed, deleted, old; plus one played through unrated.
        assert_eq!((&s["rated"], &s["watched"]), (&json!(5), &json!(6)));
        assert_eq!(
            (&s["inLibrary"], &s["removed"], &s["deleted"]),
            (&json!(2), &json!(1), &json!(2))
        );
        assert_eq!(s["deletedUnrated"], 1);
        assert_eq!(
            (&s["removedBytes"], &s["deletedBytes"]),
            (&json!(10), &json!(7))
        );
        assert_eq!(s["favourites"], 2);
        // (5 + 3 + 3.5 + 1.5) / 4: the rating of `/old` isn't known.
        assert_eq!(s["average"], 3.3);
        assert_eq!(
            (&s["averageVR"], &s["averageFlat"]),
            (&json!(3.3), &json!(3.3))
        );
        assert_eq!((&s["kept"], &s["keptShare"]), (&json!(1), &json!(20.0)));
        let at = |r: f64| s["distribution"][(r * 2.0) as usize - 1]["count"].clone();
        assert_eq!(
            (at(5.0), at(3.5), at(3.0), at(1.5), at(4.0)),
            (json!(1), json!(1), json!(1), json!(1), json!(0))
        );
        // This week: kept, removed, deleted; the week before: fav.
        assert_eq!(s["weeks"][7]["rated"], 3);
        assert_eq!(s["weeks"][6]["rated"], 1);
        // All five carry `riding` (the old one by its path's tags); noise
        // tags don't count, and POV has three videos: under the minimum.
        assert_eq!(
            s["tags"],
            json!([{"name": "riding", "rated": 5, "kept": 1, "keptShare": 20.0, "average": 3.3}])
        );
        assert_eq!(s["categories"], json!([]));
    }
}

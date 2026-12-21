//! Categories, playlists and collections the app keeps up to date, each with
//! the renderer's bookkeeping (made once, a video added once, so the user's
//! deletions and removals stick):
//!
//! - auto categories from post tags, VR and the axis kind
//!   (`library.autoCategories`: `{created, assigned}`);
//! - the playlist cleanup;
//! - auto collections (`library.autoCollections`: `{created, added}`) and the
//!   score lists (same `created`), which hold exactly their band;
//! - smart playlists (`library.smartPlaylists`: `{created, drawn}`), which hold
//!   exactly their members, VR or flat, never both; but the random ones hold
//!   a day's draw, and Random (VR) flat videos too once the VR ones run short.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use super::{
    Ctx, RULES, arr_mut, axis_kind, fold, list_title, locale_cmp, name_key, new_id, obj_mut, strs,
    tags::FAPTAP,
};
use crate::data::Library;
use crate::remote::rating_entry;

fn defs(key: &str) -> &'static Vec<Value> {
    RULES.mirror[key].as_array().unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// Whether `list` (a bookkeeping map's entry) holds `key`.
fn has(map: &Map<String, Value>, path: &str, key: &str) -> bool {
    map.get(path)
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|k| k == key))
}

fn push_key(map: &mut Map<String, Value>, path: &str, key: &str) {
    arr_mut(map.entry(path).or_insert(json!([]))).push(json!(key));
}

fn add_created(created: &mut Vec<String>, key: &str) {
    if !created.iter().any(|k| k == key) {
        created.push(key.to_string());
    }
}

/// Append the paths a list doesn't hold yet.
fn append(list: &mut Value, paths: &[String]) {
    let have = arr_mut(&mut list["videoPaths"]);
    for p in paths {
        if !have.iter().any(|h| h == p.as_str()) {
            have.push(json!(p));
        }
    }
}

fn paths_of(list: &Value) -> Vec<String> {
    strs(&list["videoPaths"])
}

/// The last of `items[..end]` named `name` under `key` (a JS Map by name).
fn by_name(items: &[Value], name: &str, key: fn(&str) -> String) -> Option<usize> {
    let k = key(name);
    items.iter().rposition(|x| key(s(&x["name"])) == k)
}

fn new_playlist(name: &str, paths: &[String], now: u64) -> Value {
    let mut pl = json!({"id": new_id(), "name": name, "createdAt": now, "videoPaths": []});
    append(&mut pl, paths);
    pl
}

/// Flat by the user's own choice (VR Format `flat`, else Mark as Flat): the
/// only flat decision taken as final until the frames are looked at.
fn marked_flat(lib: &Library, path: &str) -> bool {
    let l = lib.lib();
    match l["vrFormat"][path]["projection"].as_str() {
        Some(p) => p == "flat",
        None => l["manualVRType"][path] == "flat",
    }
}

/// Post-tag categories, then VR (`vr` the app's, `vr-manual` the user's),
/// then the axis kind.
pub(super) fn categories(lib: &mut Library, cx: &Ctx) {
    let state = lib.lib()["autoCategories"].clone();
    let mut created = strs(&state["created"]);
    let mut assigned = state["assigned"].as_object().cloned().unwrap_or_default();
    let mut vc = std::mem::take(&mut lib.config["videoCategories"]);
    let vc = obj_mut(&mut vc);
    let defs = defs("autoCategories");
    let cats = lib.top_array_mut("categories");
    for d in defs {
        if !created.iter().any(|k| k == s(&d["key"]))
            && by_name(cats, s(&d["name"]), name_key).is_none()
        {
            cats.push(json!({"id": new_id(), "name": d["name"], "color": d["color"]}));
        }
    }
    let ids: Vec<Option<String>> = defs
        .iter()
        .map(|d| by_name(cats, s(&d["name"]), name_key).map(|i| s(&cats[i]["id"]).to_string()))
        .collect();
    for d in defs {
        add_created(&mut created, s(&d["key"]));
    }
    let def_tags: Vec<Vec<String>> = defs
        .iter()
        .map(|d| match d["tagScoreGroup"].as_str() {
            Some(g) => RULES.prefs["tagScoreGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|x| x["name"] == g)
                .map(|x| strs(&x["tags"]))
                .unwrap_or_default(),
            None => strs(&d["tags"]),
        })
        .collect();
    let in_cat = |vc: &Map<String, Value>, path: &str, id: &str| has(vc, path, id);
    let assign = |vc: &mut Map<String, Value>, path: &str, id: &str| {
        if !in_cat(vc, path, id) {
            push_key(vc, path, id);
        }
    };
    let unassign = |vc: &mut Map<String, Value>, path: &str, id: &str| {
        if let Some(a) = vc.get_mut(path).and_then(Value::as_array_mut) {
            a.retain(|x| x != id);
            if a.is_empty() {
                vc.remove(path);
            }
        }
    };
    let script_tags = &lib.lib()["scriptTags"];
    for v in cx.videos {
        let tags: HashSet<String> = strs(&script_tags[&v.path]["tags"]).into_iter().collect();
        if tags.is_empty() {
            continue;
        }
        for (i, d) in defs.iter().enumerate() {
            let key = s(&d["key"]);
            if has(&assigned, &v.path, key) || !def_tags[i].iter().any(|t| tags.contains(t)) {
                continue;
            }
            let Some(id) = &ids[i] else { continue };
            assign(vc, &v.path, id);
            push_key(&mut assigned, &v.path, key);
        }
    }

    let id_of = |key: &str| {
        defs.iter()
            .position(|d| d["key"] == key)
            .and_then(|i| ids[i].clone())
    };
    if let Some(id) = id_of("vr") {
        for v in cx.videos {
            let (path, done) = (v.path.as_str(), |a: &Map<String, Value>, k| {
                has(a, &v.path, k)
            });
            if cx.vr[path] {
                if done(&assigned, "vr") || done(&assigned, "vr-manual") {
                    continue;
                }
                let key = if in_cat(vc, path, &id) {
                    "vr-manual"
                } else {
                    "vr"
                };
                assign(vc, path, &id);
                push_key(&mut assigned, path, key);
            } else if done(&assigned, "vr") && in_cat(vc, path, &id) && marked_flat(lib, path) {
                unassign(vc, path, &id);
                let rest = arr_mut(assigned.get_mut(path).unwrap());
                rest.retain(|k| k != "vr");
                if rest.is_empty() {
                    assigned.remove(path);
                }
            }
        }
    }

    let axis: Vec<(&str, &str, String)> = defs
        .iter()
        .filter_map(|d| Some((s(&d["key"]), d["axisKind"].as_str()?, id_of(s(&d["key"]))?)))
        .collect();
    for v in cx.videos {
        let Some(kind) = axis_kind(v, cx.embedded) else {
            continue;
        };
        let path = v.path.as_str();
        let mut done = strs(assigned.get(path).unwrap_or(&Value::Null));
        for (key, k, id) in &axis {
            let had = done.iter().any(|x| x == key);
            if *k == kind && !had {
                assign(vc, path, id);
                done.push(key.to_string());
            } else if *k != kind && had {
                unassign(vc, path, id);
                done.retain(|x| x != key);
            }
        }
        if done.is_empty() {
            assigned.remove(path);
        } else {
            assigned.insert(path.to_string(), json!(done));
        }
    }

    let vc = std::mem::take(vc);
    lib.config["videoCategories"] = Value::Object(vc);
    let next = json!({"created": created, "assigned": assigned});
    if lib.lib()["autoCategories"] != next {
        *lib.lib_mut("autoCategories") = next;
    }
}

fn is_smart_name(name: &str) -> bool {
    let k = fold(name);
    !k.is_empty()
        && defs("smartPlaylists")
            .iter()
            .any(|d| fold(s(&d["name"])) == k)
}

/// A playlist with no video in the library goes (smart playlists stay).
pub(super) fn playlist_cleanup(lib: &mut Library, cx: &Ctx) {
    let in_library: HashSet<&str> = cx.videos.iter().map(|v| v.path.as_str()).collect();
    lib.top_array_mut("playlists").retain(|pl| {
        is_smart_name(s(&pl["name"]))
            || paths_of(pl).iter().any(|p| in_library.contains(p.as_str()))
    });
}

/// AUTO_COLLECTIONS: by post tag, title words, length (the post's `len-*`
/// tags while the duration is unknown) or FapTap as the source.
pub(super) fn auto_collections(lib: &mut Library, cx: &Ctx) {
    let l = lib.lib();
    let matches = |d: &Value, path: &str| {
        let record = &l["scriptTags"][path];
        let tags: HashSet<String> = strs(&record["tags"]).into_iter().collect();
        if d["fapTap"] == true {
            return record["source"] == FAPTAP;
        }
        let any = |k: &str| strs(&d[k]).iter().any(|t| tags.contains(t));
        if d["length"].is_object() {
            let dur = l["durationCache"][path].as_f64().unwrap_or(0.0);
            return match (dur > 0.0, d["length"]["under"].as_f64()) {
                (false, _) => any("lengthTags"),
                (true, Some(under)) => dur < under,
                (true, None) => dur >= d["length"]["atLeast"].as_f64().unwrap_or(f64::INFINITY),
            };
        }
        any("tags")
            || RULES
                .collection_titles
                .get(s(&d["key"]))
                .is_some_and(|re| re.is_match(&list_title(path)))
    };
    let state = l["autoCollections"].clone();
    let mut created = strs(&state["created"]);
    let mut added = state["added"].as_object().cloned().unwrap_or_default();
    let mut plans: Vec<(&Value, Option<usize>, Vec<String>)> = Vec::new();
    let collections = l["collections"].as_array().cloned().unwrap_or_default();
    for d in defs("autoCollections") {
        let key = s(&d["key"]);
        let existing = by_name(&collections, s(&d["name"]), name_key);
        if existing.is_none() && created.iter().any(|k| k == key) {
            continue;
        }
        let fresh: Vec<String> = cx
            .videos
            .iter()
            .filter(|v| !has(&added, &v.path, key) && matches(d, &v.path))
            .map(|v| v.path.clone())
            .collect();
        if existing.is_none() && fresh.is_empty() {
            continue;
        }
        add_created(&mut created, key);
        for p in &fresh {
            push_key(&mut added, p, key);
        }
        let in_list: HashSet<String> = existing
            .map(|i| paths_of(&collections[i]))
            .unwrap_or_default()
            .into_iter()
            .collect();
        plans.push((
            d,
            existing,
            fresh.into_iter().filter(|p| !in_list.contains(p)).collect(),
        ));
    }
    let cols = arr_mut(lib.lib_mut("collections"));
    for (d, existing, to_add) in plans {
        match existing {
            None => cols.push(json!({"id": new_id(), "name": d["name"], "videoPaths": to_add})),
            Some(i) => {
                arr_mut(&mut cols[i]["videoPaths"]).extend(to_add.into_iter().map(Value::from))
            }
        }
    }
    let next = json!({"created": created, "added": added});
    if lib.lib()["autoCollections"] != next {
        *lib.lib_mut("autoCollections") = next;
    }
}

fn score_of(lib: &Library, path: &str) -> Option<f64> {
    lib.lib()["preferenceScores"][path]
        .as_f64()
        .filter(|x| x.is_finite())
}

/// Highest score first, then title, then path.
fn by_score(paths: &mut [String], scores: &HashMap<String, Option<f64>>) {
    let titles: HashMap<String, String> =
        paths.iter().map(|p| (p.clone(), list_title(p))).collect();
    let sc = |p: &String| scores[p].unwrap_or(f64::NEG_INFINITY);
    paths.sort_by(|a, b| {
        sc(b)
            .partial_cmp(&sc(a))
            .unwrap_or(Ordering::Equal)
            .then_with(|| locale_cmp(&titles[a], &titles[b], false))
            .then_with(|| a.cmp(b))
    });
}

/// A list that holds exactly `want`: an existing one under its name or a
/// former name is taken over (and renamed); otherwise made once, when it
/// has something to hold. Returns the index of the list it wrote, if any.
fn keep_exact(
    lists: &mut Vec<Value>,
    created: &mut Vec<String>,
    d: &Value,
    want: Vec<String>,
    key: fn(&str) -> String,
    make: impl FnOnce(&str, &[String]) -> Value,
) {
    let names =
        std::iter::once(&d["name"]).chain(d["formerNames"].as_array().into_iter().flatten());
    let n = lists.len();
    let existing = names
        .filter_map(|name| by_name(&lists[..n], s(name), key))
        .next();
    let Some(i) = existing else {
        if !created.iter().any(|k| k == s(&d["key"])) && !want.is_empty() {
            add_created(created, s(&d["key"]));
            lists.push(make(s(&d["name"]), &want));
        }
        return;
    };
    add_created(created, s(&d["key"]));
    if key(s(&lists[i]["name"])) != key(s(&d["name"])) {
        lists[i]["name"] = d["name"].clone();
    }
    if paths_of(&lists[i]) != want {
        lists[i]["videoPaths"] = json!(want);
    }
}

/// SCORE_BANDS: `min <= score < below`, each a collection of exactly its
/// band, highest score first.
pub(super) fn score_bands(lib: &mut Library, cx: &Ctx) {
    let scores: HashMap<String, Option<f64>> = cx
        .videos
        .iter()
        .map(|v| (v.path.clone(), score_of(lib, &v.path)))
        .collect();
    let state = lib.lib()["autoCollections"].clone();
    let mut created = strs(&state["created"]);
    let mut cols = std::mem::take(arr_mut(lib.lib_mut("collections")));
    for band in defs("scoreBands") {
        let mut want: Vec<String> = cx
            .videos
            .iter()
            .filter(|v| {
                scores[&v.path].is_some_and(|x| {
                    band["min"].as_f64().is_none_or(|m| x >= m)
                        && band["below"].as_f64().is_none_or(|b| x < b)
                })
            })
            .map(|v| v.path.clone())
            .collect();
        by_score(&mut want, &scores);
        keep_exact(
            &mut cols,
            &mut created,
            band,
            want,
            name_key,
            |name, paths| json!({"id": new_id(), "name": name, "videoPaths": paths}),
        );
    }
    *lib.lib_mut("collections") = Value::Array(cols);
    if strs(&state["created"]) != created {
        let mut next = state;
        next["created"] = json!(created);
        *lib.lib_mut("autoCollections") = next;
    }
}

/// A `random` list's members for `day`: `n` of `pool` (the videos of its kind that qualify)
/// drawn by lot, topped up from `fill` (the other kind's) when the pool is short. `have`: the
/// list as drawn earlier that day, which is kept, less what qualifies no more (watched,
/// deleted): a day's draw only shrinks, nothing takes a watched video's place before the next
/// day. Both parts keep their order, the pool's first.
fn daily(
    day: &str,
    key: &str,
    have: Option<Vec<String>>,
    mut pool: Vec<String>,
    mut fill: Vec<String>,
    n: usize,
) -> Vec<String> {
    match have {
        Some(have) => {
            let have: HashSet<String> = have.into_iter().collect();
            pool.retain(|p| have.contains(p));
            fill.retain(|p| have.contains(p));
        }
        None => {
            // The lot: a hash of the day, the list and the path; the `n` lowest stay.
            let draw = |from: &mut Vec<String>, n: usize| {
                if from.len() > n {
                    let mut by_lot = from.clone();
                    by_lot.sort_by_cached_key(|p| md5::compute(format!("{day}|{key}|{p}")).0);
                    let out: HashSet<String> = by_lot.drain(n..).collect();
                    from.retain(|p| !out.contains(p));
                }
            };
            draw(&mut pool, n);
            draw(&mut fill, n - pool.len());
        }
    }
    pool.extend(fill);
    pool
}

/// SMART_PLAYLISTS: each holds the VR or the flat videos (`vr`) that meet its
/// rules, best score first: `unwatched` (not rated, not played through),
/// `favorite` (the heart), `category` (in that category), `collections` (in
/// one of those collections), `axisKind` (`prefs::axis_kind`). `random`: only
/// that many of them, drawn once a day (`cx.day`, `daily`; the day of each
/// list's draw is kept in the state's `drawn`), with `fill` topped up from
/// the other kind's qualifying videos, after its own. They lead the
/// playlists, in the rules' order (the headset lists playlists in theirs).
pub(super) fn smart_playlists(lib: &mut Library, cx: &Ctx) {
    let state = lib.lib()["smartPlaylists"].clone();
    let scores: HashMap<String, Option<f64>> = cx
        .videos
        .iter()
        .map(|v| (v.path.clone(), score_of(lib, &v.path)))
        .collect();
    let categories = crate::remote::category_names(lib);
    let mut members = Vec::new();
    for d in defs("smartPlaylists") {
        let wanted = strs(&d["collections"]);
        let in_collections: HashSet<&str> = lib.lib()["collections"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|c| {
                wanted
                    .iter()
                    .any(|w| name_key(w) == name_key(s(&c["name"])))
            })
            .flat_map(|c| c["videoPaths"].as_array().into_iter().flatten())
            .filter_map(Value::as_str)
            .collect();
        let mut want: Vec<String> = cx
            .videos
            .iter()
            .filter(|v| {
                let enough = d["minScore"]
                    .as_f64()
                    .is_none_or(|m| scores[&v.path].is_some_and(|x| x >= m));
                if !enough {
                    return false;
                }
                let path = v.path.as_str();
                cx.vr[path] == (d["vr"] == true)
                    && (d["unwatched"] != true || !crate::remote::is_watched(lib, path))
                    && (d["favorite"] != true || rating_entry(lib, path).1)
                    && d["category"].as_str().is_none_or(|c| {
                        categories
                            .get(path)
                            .is_some_and(|names| names.iter().any(|n| n == c))
                    })
                    && (wanted.is_empty() || in_collections.contains(path))
                    && d["axisKind"]
                        .as_str()
                        .is_none_or(|k| axis_kind(v, cx.embedded) == Some(k))
            })
            .map(|v| v.path.clone())
            .collect();
        by_score(&mut want, &scores);
        if let Some(n) = d["random"].as_u64() {
            let mut fill: Vec<String> = cx
                .videos
                .iter()
                .filter(|v| {
                    d["fill"] == true
                        && cx.vr[v.path.as_str()] != (d["vr"] == true)
                        && !crate::remote::is_watched(lib, &v.path)
                })
                .map(|v| v.path.clone())
                .collect();
            by_score(&mut fill, &scores);
            let key = s(&d["key"]);
            let lists = lib.config["playlists"]
                .as_array()
                .map_or(&[][..], Vec::as_slice);
            let have = (state["drawn"][key] == cx.day.as_str())
                .then(|| by_name(lists, s(&d["name"]), fold))
                .flatten()
                .map(|i| paths_of(&lists[i]));
            want = daily(&cx.day, key, have, want, fill, n as usize);
        }
        members.push(want);
    }
    let drawn: Map<String, Value> = defs("smartPlaylists")
        .iter()
        .filter(|d| d["random"].is_u64())
        .map(|d| (s(&d["key"]).to_string(), json!(cx.day)))
        .collect();
    let drawn = Value::Object(drawn);
    let mut created = strs(&state["created"]);
    let now = cx.now;
    let playlists = lib.top_array_mut("playlists");
    for (d, want) in defs("smartPlaylists").iter().zip(members) {
        keep_exact(playlists, &mut created, d, want, fold, |name, paths| {
            new_playlist(name, paths, now)
        });
    }
    let rank = |p: &Value| {
        let name = fold(s(&p["name"]));
        defs("smartPlaylists")
            .iter()
            .position(|d| fold(s(&d["name"])) == name)
            .unwrap_or(usize::MAX)
    };
    if !playlists.is_sorted_by_key(rank) {
        playlists.sort_by_cached_key(rank);
    }
    if strs(&state["created"]).len() != created.len() || state["drawn"] != drawn {
        let mut next = state;
        next["created"] = json!(created);
        next["drawn"] = drawn;
        *lib.lib_mut("smartPlaylists") = next;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::Video;

    fn video(path: &str) -> Video {
        serde_json::from_value(json!({"id": "x", "name": "n", "path": path, "ext": ".mp4",
            "funscriptPath": format!("{path}.funscript"), "fuzzyMatched": false, "variants": [], "axes": [], "sourceName": "s", "dateAdded": 0.0, "size": 0}))
        .unwrap()
    }

    fn library(settings: Value) -> Library {
        Library {
            config: json!({"settings": {"library": settings}}),
            ..Default::default()
        }
    }

    fn cx<'a>(videos: &'a [Video], vr: &[&str], emb: &'a HashSet<String>) -> Ctx<'a> {
        Ctx {
            videos,
            embedded: emb,
            vr: videos
                .iter()
                .map(|v| (v.path.as_str(), vr.contains(&v.path.as_str())))
                .collect(),
            sources: vec!["/L".into()],
            now: 1,
            day: "day 1".into(),
        }
    }

    fn list<'a>(items: &'a Value, name: &str) -> Option<&'a Value> {
        items.as_array()?.iter().find(|x| x["name"] == name)
    }

    fn members(items: &Value, name: &str) -> Vec<String> {
        list(items, name).map(paths_of).unwrap_or_default()
    }

    #[test]
    fn smart_playlists_hold_one_kind_each_and_lead_in_the_rules_order() {
        let mut vs: Vec<Video> = ["/L/a", "/L/b", "/L/c", "/L/d"].map(video).into();
        vs[3].axes =
            serde_json::from_value(json!([{"axis": "twist", "path": "t", "generated": false}]))
                .unwrap();
        // a: hearted, not rated; b: rated and hearted; c, d: VR, new.
        let mut lib = library(json!({
            "preferenceScores": {"/L/a": 1, "/L/b": 9, "/L/c": 20, "/L/d": 5},
            "ratings": {"/L/a": {"favorite": true}, "/L/b": {"rating": 5, "favorite": true}},
            "collections": [{"id": "m", "name": "Music / beat", "videoPaths": ["/L/d", "/L/b"]}],
        }));
        lib.config["categories"] = json!([{"id": "k", "name": "Creampie"}]);
        lib.config["videoCategories"] = json!({"/L/c": ["k"], "/L/a": ["k"]});
        lib.config["playlists"] = json!([
            {"id": "mine", "name": "Mine", "videoPaths": ["/L/a"]},
            {"id": "p", "name": "Favorites", "videoPaths": ["/L/c"]}]);
        let emb = HashSet::new();
        smart_playlists(&mut lib, &cx(&vs, &["/L/c", "/L/d"], &emb));
        let got: Vec<(&str, Vec<String>)> = lib.config["playlists"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| (s(&p["name"]), paths_of(p)))
            .collect();
        let l = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        assert_eq!(
            got,
            [
                // not rated, not played, score 10 or more (d: 5, a: 1)
                ("Candidates (VR)", l(&["/L/c"])),
                // not rated, not played: the VR ones, then flat ones to fill
                ("Random (VR)", l(&["/L/c", "/L/d", "/L/a"])),
                ("Random (Flat)", l(&["/L/a"])),
                ("Music / beat (VR)", l(&["/L/d"])),
                ("Music / beat (Flat)", l(&["/L/b"])),
                // no hearted VR video: Favorites (VR) isn't made while empty
                ("Favorites (Flat)", l(&["/L/b", "/L/a"])),
                ("Creampie (VR)", l(&["/L/c"])),
                ("Creampie (Flat)", l(&["/L/a"])),
                ("Hand-made twist (VR)", l(&["/L/d"])),
                ("Mine", l(&["/L/a"])),
            ]
        );
        let pl = &lib.config["playlists"];
        assert_eq!(
            list(pl, "Favorites (Flat)").unwrap()["id"],
            "p",
            "the old Favorites, renamed"
        );
        // Deleted by the user: not made again.
        lib.config["playlists"] = json!([]);
        smart_playlists(&mut lib, &cx(&vs, &["/L/c", "/L/d"], &emb));
        assert!(list(&lib.config["playlists"], "Candidates (VR)").is_none());
    }

    #[test]
    fn random_playlists_are_drawn_once_a_day_and_vr_fills_up_with_flat() {
        let vr = ["/L/vr0", "/L/vr1", "/L/vr2"];
        let flat: Vec<String> = (0..40).map(|i| format!("/L/f{i:02}")).collect();
        let mut vs: Vec<Video> = vr
            .iter()
            .copied()
            .chain(flat.iter().map(String::as_str))
            .chain(["/L/rated"])
            .map(video)
            .collect();
        let mut lib = library(json!({"ratings": {"/L/rated": {"rating": 5}}}));
        let emb = HashSet::new();
        let of = |lib: &Library, name: &str| members(&lib.config["playlists"], name);
        smart_playlists(&mut lib, &cx(&vs, &vr, &emb));
        let (first_vr, first_flat) = (of(&lib, "Random (VR)"), of(&lib, "Random (Flat)"));
        // 30 each, none watched; the three VR videos lead theirs, flat ones fill it.
        assert_eq!((first_vr.len(), first_flat.len()), (30, 30));
        assert_eq!(first_vr[..3], vr);
        assert!(
            first_vr[3..]
                .iter()
                .chain(&first_flat)
                .all(|p| flat.contains(p))
        );
        // The same day: a watched one leaves and nothing takes its place, a new video
        // doesn't join.
        lib.lib_mut("ratings")[&first_flat[0]] = json!({"rating": 4});
        lib.lib_mut("ratings")["/L/vr1"] = json!({"rating": 4});
        vs.push(video("/L/new"));
        smart_playlists(&mut lib, &cx(&vs, &vr, &emb));
        assert_eq!(of(&lib, "Random (Flat)"), first_flat[1..]);
        let left: Vec<&String> = first_vr
            .iter()
            .filter(|p| *p != "/L/vr1" && **p != first_flat[0])
            .collect();
        assert_eq!(of(&lib, "Random (VR)").iter().collect::<Vec<_>>(), left);
        // The next day: drawn again, 30 again, another lot.
        let mut next = cx(&vs, &vr, &emb);
        next.day = "day 2".into();
        smart_playlists(&mut lib, &next);
        let (second_vr, second_flat) = (of(&lib, "Random (VR)"), of(&lib, "Random (Flat)"));
        assert_eq!((second_vr.len(), second_flat.len()), (30, 30));
        assert_eq!(second_vr[..2], ["/L/vr0", "/L/vr2"]);
        let set = |l: &[String]| l.iter().cloned().collect::<HashSet<_>>();
        assert_ne!(set(&second_flat), set(&first_flat));
        assert!(!second_flat.contains(&first_flat[0]), "watched: not drawn");
    }

    #[test]
    fn score_bands_split_at_their_edges() {
        let paths = ["/L/a", "/L/b", "/L/c", "/L/d", "/L/e", "/L/f", "/L/g"];
        let vs: Vec<Video> = paths.map(video).into();
        let mut lib = library(json!({
            "preferenceScores": {"/L/a": 20, "/L/b": 19.5, "/L/c": 15, "/L/d": 14.5, "/L/e": 10, "/L/f": 9.5, "/L/g": "x"},
            "collections": [{"id": "old", "name": "Score 15+", "videoPaths": ["/L/f"]}],
            "autoCollections": {"created": ["score-low"], "added": {"/L/z": ["music"]}}
        }));
        let emb = HashSet::new();
        score_bands(&mut lib, &cx(&vs, &[], &emb));
        let c = &lib.lib()["collections"];
        assert_eq!(members(c, "Score 20+"), ["/L/a"]);
        assert_eq!(members(c, "Score 15–19.5"), ["/L/b", "/L/c"]);
        assert_eq!(
            list(c, "Score 15–19.5").unwrap()["id"],
            "old",
            "renamed from a former name"
        );
        assert_eq!(members(c, "Score 10–14.5"), ["/L/d", "/L/e"]);
        assert!(
            list(c, "Score below 10").is_none(),
            "deleted by the user: not made again"
        );
        assert_eq!(
            lib.lib()["autoCollections"]["added"]["/L/z"],
            json!(["music"])
        );
    }
    #[test]
    fn cleanup_removes_empty_playlists_but_not_smart_ones() {
        let vs = vec![video("/L/a")];
        let mut lib = library(json!({}));
        lib.config["playlists"] = json!([
            {"id": "1", "name": "Mine", "videoPaths": ["/gone"]},
            {"id": "2", "name": "Kept", "videoPaths": ["/L/a"]},
            {"id": "3", "name": "Candidates (VR)", "videoPaths": []}
        ]);
        let emb = HashSet::new();
        playlist_cleanup(&mut lib, &cx(&vs, &[], &emb));
        let names: Vec<&str> = lib.config["playlists"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| s(&p["name"]))
            .collect();
        assert_eq!(names, ["Kept", "Candidates (VR)"]);
    }

    #[test]
    fn categories_follow_tags_vr_and_twist_once() {
        let mut vs: Vec<Video> = ["/L/a", "/L/b", "/L/c"].map(video).into();
        vs[0].axes =
            serde_json::from_value(json!([{"axis": "twist", "path": "t", "generated": true}]))
                .unwrap();
        vs[2].axes =
            serde_json::from_value(json!([{"axis": "roll", "path": "r", "generated": false}]))
                .unwrap();
        let mut lib = library(json!({
            "scriptTags": {"/L/a": {"tags": ["creampie", "male-pov"]}, "/L/b": {"tags": ["anal"]}},
            "autoCategories": {"created": ["anal"]}
        }));
        let emb: HashSet<String> = ["/L/b".to_string()].into();
        categories(&mut lib, &cx(&vs, &["/L/a"], &emb));
        let cat = |lib: &Library, name: &str| -> Vec<String> {
            let id = list(&lib.config["categories"], name)
                .map(|c| c["id"].clone())
                .unwrap_or_default();
            let vc = lib.config["videoCategories"].as_object().unwrap();
            vc.iter()
                .filter(|(_, ids)| ids.as_array().unwrap().contains(&id))
                .map(|(p, _)| p.clone())
                .collect()
        };
        assert_eq!(cat(&lib, "Creampie"), ["/L/a"]);
        assert_eq!(
            cat(&lib, "POV"),
            ["/L/a"],
            "POV's tags come from the POV tag-score group"
        );
        assert!(
            list(&lib.config["categories"], "Anal").is_none(),
            "deleted by the user: not made again"
        );
        assert_eq!(cat(&lib, "VR"), ["/L/a"]);
        assert_eq!(cat(&lib, "Generated twist"), ["/L/a"]);
        assert_eq!(
            cat(&lib, "Hand-made twist"),
            ["/L/b"],
            "embedded twist is hand-made"
        );
        assert_eq!(
            cat(&lib, "Stroke only"),
            ["/L/c"],
            "a hand-made roll alone plays no twist"
        );

        // Taken out by hand: stays out. Not VR any more but not marked flat: stays.
        let creampie = list(&lib.config["categories"], "Creampie").unwrap()["id"].clone();
        arr_mut(&mut lib.config["videoCategories"]["/L/a"]).retain(|x| *x != creampie);
        categories(&mut lib, &cx(&vs, &[], &emb));
        assert!(cat(&lib, "Creampie").is_empty());
        assert_eq!(cat(&lib, "VR"), ["/L/a"]);
        // Marked flat: the app takes out what it put in.
        lib.config["settings"]["library"]["manualVRType"] = json!({"/L/a": "flat"});
        categories(&mut lib, &cx(&vs, &[], &emb));
        assert!(cat(&lib, "VR").is_empty());
        // Hand-made now: moves from Generated to Hand-made.
        vs[0].axes[0].generated = false;
        categories(&mut lib, &cx(&vs, &[], &emb));
        assert_eq!(cat(&lib, "Hand-made twist"), ["/L/a", "/L/b"]);
        assert!(cat(&lib, "Generated twist").is_empty());
    }

    #[test]
    fn auto_collections_by_length_title_and_source() {
        let vs: Vec<Video> = [
            "/L/a/Mercy_Fun.mp4",
            "/L/b/Mercyful.mp4",
            "/L/c/x.mp4",
            "/L/d/y.mp4",
        ]
        .map(video)
        .into();
        let mut lib = library(json!({
            "scriptTags": {
                "/L/c/x.mp4": {"tags": ["len-2-5"], "source": "faptap-scout"},
                "/L/d/y.mp4": {"tags": ["len-2-5"]}
            },
            "durationCache": {"/L/d/y.mp4": 300, "/L/a/Mercy_Fun.mp4": 299},
            "collections": [{"id": "ow", "name": "overwatch", "videoPaths": []}]
        }));
        let emb = HashSet::new();
        auto_collections(&mut lib, &cx(&vs, &[], &emb));
        let c = &lib.lib()["collections"];
        assert_eq!(
            members(c, "overwatch"),
            ["/L/a/Mercy_Fun.mp4"],
            "whole words, existing name reused"
        );
        assert_eq!(
            members(c, "Quick (under 5 min)"),
            ["/L/a/Mercy_Fun.mp4", "/L/c/x.mp4"],
            "len tags only without a duration"
        );
        assert_eq!(members(c, "FapTap"), ["/L/c/x.mp4"]);
        assert!(
            list(c, "Hentai").is_none(),
            "made only when something matches"
        );
        // Taken out by hand: not added again.
        lib.config["settings"]["library"]["collections"][0]["videoPaths"] = json!([]);
        auto_collections(&mut lib, &cx(&vs, &[], &emb));
        assert!(members(&lib.lib()["collections"], "overwatch").is_empty());
    }
}

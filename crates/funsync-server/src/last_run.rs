//! The Overview page's Last run block (user, 2026-12-18: "how long and how
//! many ratings from last runtime?", then "commits and everything else that
//! we should probably include"): `GET /api/remote/last-run`.
//!
//! A run is the play sessions (`settings.sessions.history` and the one
//! going on) that follow each other within [`GAP_MS`]. The answer has the
//! last run (`run`: its time per screen, videos, ratings, edits, device) and
//! what happened since the run before it ended, or since this one started
//! when no earlier one is on record (`since`: swipes, videos that arrived,
//! downloads that can't come, failed jobs, commits).
//!
//! Ratings join the library's ratings with the Removed list and the deleted
//! ledger, as `stats.rs` does. Edits nothing else dates (hearts, playlists,
//! the queue) are journaled by [`note`].

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::response::Json;
use axum::routing::get;
use serde_json::{Value, json};

use crate::data::Library;
use crate::remote::rating_entry;
use crate::scan::Video;
use crate::server::AppState;

/// Sessions further apart than this are two runs; a run's ratings and edits
/// count until this long after its last session.
pub const GAP_MS: f64 = 30.0 * 60_000.0;
/// Edits kept in `settings.sessions.edits`.
const EDITS_MAX: usize = 1000;
/// This many videos of one folder gone in a run: a pack cleared in bulk.
const PACK_MIN: usize = 5;
/// Arrived videos named.
const LISTED: usize = 8;
/// Commits read.
const COMMITS: &str = "100";
/// The scouts' rejections that are downloads that can't come.
const FAILED: [&str; 3] = ["gone", "broken", "wrong-video"];

/// Journal an edit nothing else dates, as `[ms, kind]` in
/// `settings.sessions.edits`: `heart`, `unheart`, `playlist-add`,
/// `playlist-remove`, `queue-add`, `queue-remove`, `queue-clear`. Callers
/// journal changes only (a headset sends its playlists again with every
/// scene).
pub fn note(lib: &mut Library, kind: &str, now_ms: u64) {
    let edits = lib
        .section_mut("sessions")
        .entry("edits")
        .or_insert_with(|| json!([]));
    if !edits.is_array() {
        *edits = json!([]);
    }
    let edits = edits.as_array_mut().unwrap();
    edits.push(json!([now_ms, kind]));
    let extra = edits.len().saturating_sub(EDITS_MAX);
    edits.drain(..extra);
}

/// What the answer needs from outside the library.
#[derive(Default)]
pub struct Outside {
    /// `(source, its swipes file)`: `swipes` or (the creators' file)
    /// `posts`, by id, of `{dir | choice, at}`.
    pub swipes: Vec<(&'static str, Value)>,
    /// The scouts' rejection file.
    pub rejected: Value,
    /// The jobs whose last run failed: `{job, started, result, why}`.
    pub jobs: Vec<Value>,
    /// The checkout's commits, `{at, subject}`.
    pub commits: Vec<Value>,
}

/// A time in ms: a number, or an ISO string (the scouts' files).
fn ms(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| {
        let iso = video_tags::timefmt::parse_iso(v.as_str()?)?;
        Some(iso as f64)
    })
}

struct Run<'a> {
    start: f64,
    end: f64,
    /// Its last session is going on.
    live: bool,
    sessions: Vec<&'a Value>,
}

/// The sessions' runs, oldest first.
fn runs<'a>(sessions: impl Iterator<Item = &'a Value>, now: f64) -> Vec<Run<'a>> {
    let mut all: Vec<(f64, &Value)> = sessions
        .filter_map(|s| Some((s["startedAt"].as_f64()?, s)))
        .collect();
    all.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut runs: Vec<Run> = Vec::new();
    for (start, s) in all {
        let ended = s["endedAt"].as_f64();
        let end = ended.unwrap_or(now);
        match runs.last_mut() {
            Some(r) if start - r.end <= GAP_MS => {
                r.end = r.end.max(end);
                r.live |= ended.is_none();
                r.sessions.push(s);
            }
            _ => runs.push(Run {
                start,
                end,
                live: ended.is_none(),
                sessions: vec![s],
            }),
        }
    }
    runs
}

/// The folder a video's scene folder is in: its artist, or its pack.
fn pack_of(path: &str) -> Option<&str> {
    Path::new(path).parent()?.parent()?.file_name()?.to_str()
}

fn report(lib: &Library, videos: &[Video], run: &Run, now: f64) -> Value {
    let l = lib.lib();
    let keep = crate::prefs::content_preferences()["ratings"]["removeVideoBelow"]
        .as_f64()
        .unwrap_or(4.0);
    let until = if run.live {
        now
    } else {
        (run.end + GAP_MS).min(now)
    };
    let within = |at: &Value| ms(at).is_some_and(|t| t >= run.start && t <= until);

    // The sessions: the time per screen, every video played, the device.
    let mut screens: Vec<(&Value, &Value, f64, usize)> = Vec::new();
    let mut plays: Vec<(&str, f64)> = Vec::new();
    let (mut drops, mut with_device, mut device_known) = (0, 0, 0);
    let mut axes = BTreeSet::new();
    for s in &run.sessions {
        let end = s["endedAt"].as_f64().unwrap_or(now);
        let time = end - s["startedAt"].as_f64().unwrap_or(end);
        let list = s["videos"].as_array().map_or(&[][..], Vec::as_slice);
        let screen = screens
            .iter_mut()
            .find(|x| *x.0 == s["source"] && *x.1 == s["identifier"]);
        match screen {
            Some(x) => (x.2, x.3) = (x.2 + time, x.3 + list.len()),
            None => screens.push((&s["source"], &s["identifier"], time, list.len())),
        }
        drops += s["drops"].as_u64().unwrap_or(0);
        for v in list {
            let ended = v["endedAt"].as_f64().unwrap_or(end);
            plays.push((
                v["name"].as_str().unwrap_or(""),
                ended - v["startedAt"].as_f64().unwrap_or(ended),
            ));
            // Sessions from before 2026-12-21 don't say.
            let Some(on) = v["device"].as_bool() else {
                continue;
            };
            device_known += 1;
            if on {
                with_device += 1;
                axes.extend(
                    v["axes"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                );
            }
        }
    }
    let names: HashSet<&str> = plays.iter().map(|p| p.0).collect();
    let longest = plays.iter().max_by(|a, b| a.1.total_cmp(&b.1));
    let through = l["playedThrough"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, at)| within(at))
        .count();

    // What was rated: still in the library, video removed, deleted.
    let mut ratings: Vec<f64> = Vec::new();
    let mut kept = 0;
    for v in videos {
        let (r, _) = rating_entry(lib, &v.path);
        if r > 0.0 && within(&l["ratings"][&v.path]["updatedAt"]) {
            ratings.push(r);
            kept += usize::from(r >= keep);
        }
    }
    let in_library = ratings.len();
    let mut folders: HashMap<&str, usize> = HashMap::new();
    let mut freed = 0;
    let mut gone = |key: &str| {
        let list = l[key].as_array().into_iter().flatten();
        let mut n = 0;
        for e in list.filter(|e| within(&e["removedAt"])) {
            n += 1;
            freed += e["size"].as_u64().unwrap_or(0);
            ratings.extend(e["rating"].as_f64().filter(|r| *r > 0.0));
            if let Some(f) = pack_of(e["path"].as_str().unwrap_or("")) {
                *folders.entry(f).or_default() += 1;
            }
        }
        n
    };
    let (removed, deleted) = (gone(crate::removed::KEY), gone(crate::removed::DELETED_KEY));
    let mut packs: Vec<(&str, usize)> = folders.into_iter().filter(|f| f.1 >= PACK_MIN).collect();
    packs.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    let distribution: Vec<Value> = (1..=10)
        .map(|half| {
            let rating = half as f64 / 2.0;
            let count = ratings.iter().filter(|r| **r == rating).count();
            json!({"rating": rating, "count": count})
        })
        .collect();

    let mut edits: BTreeMap<&str, usize> = BTreeMap::new();
    let journal = lib.config["settings"]["sessions"]["edits"].as_array();
    for e in journal.into_iter().flatten().filter(|e| within(&e[0])) {
        *edits.entry(e[1].as_str().unwrap_or("")).or_default() += 1;
    }

    json!({
        "start": run.start,
        "end": run.end,
        "live": run.live,
        "sessions": run.sessions.len(),
        "playMs": screens.iter().map(|s| s.2).sum::<f64>(),
        "screens": screens.iter().map(|s| json!({
            "source": s.0, "identifier": s.1, "ms": s.2, "videos": s.3})).collect::<Vec<_>>(),
        "plays": plays.len(),
        "videos": names.len(),
        "playedThrough": through,
        "longest": longest.map(|p| json!({"name": p.0, "ms": p.1})),
        "rated": in_library + removed + deleted,
        "keepRating": keep,
        "kept": kept,
        "removed": removed,
        "deleted": deleted,
        "freedBytes": freed,
        "distribution": distribution,
        "packs": packs.iter().map(|p| json!({"name": p.0, "count": p.1})).collect::<Vec<_>>(),
        "edits": edits,
        "device": (device_known > 0).then(|| json!({
            "videos": with_device, "of": device_known, "axes": axes, "drops": drops})),
    })
}

/// The answer; `current` is the session going on.
pub fn compute(
    lib: &Library,
    videos: &[Video],
    current: Option<&Value>,
    out: &Outside,
    now: f64,
) -> Value {
    let history = lib.config["settings"]["sessions"]["history"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let runs = runs(history.iter().chain(current), now);
    let Some(run) = runs.last() else {
        return json!({"run": null});
    };
    let previous = runs.len().checked_sub(2).map(|i| &runs[i]);
    let since = previous.map_or(run.start, |p| p.end);
    let after = |at: &Value| ms(at).is_some_and(|t| t > since);

    let swipes: Vec<Value> = out
        .swipes
        .iter()
        .filter_map(|(source, file)| {
            let list = if file["swipes"].is_object() {
                &file["swipes"]
            } else {
                &file["posts"]
            };
            let (mut right, mut left) = (0, 0);
            let list = list.as_object().into_iter().flatten().map(|x| x.1);
            for e in list.filter(|e| after(&e["at"])) {
                match e["dir"].as_str().or(e["choice"].as_str()) {
                    Some("right" | "want") => right += 1,
                    _ => left += 1,
                }
            }
            (right + left > 0).then(|| json!({"source": source, "right": right, "left": left}))
        })
        .collect();
    let mut arrived: Vec<&Video> = videos.iter().filter(|v| v.date_added > since).collect();
    arrived.sort_by(|a, b| b.date_added.total_cmp(&a.date_added));
    let rejected = out.rejected["entries"].as_array().into_iter().flatten();
    let failed: Vec<Value> = rejected
        .filter(|e| FAILED.contains(&e["reason"].as_str().unwrap_or("")) && after(&e["at"]))
        .map(|e| {
            let title = if e["title"].is_string() {
                &e["title"]
            } else {
                &e["video"]
            };
            json!({"title": title, "reason": e["reason"], "error": e["error"]})
        })
        .collect();
    json!({
        "run": report(lib, videos, run, now),
        "previous": previous.map(|p| json!({"start": p.start, "end": p.end})),
        "since": since,
        "swipes": swipes,
        "arrived": {
            "count": arrived.len(),
            "bytes": arrived.iter().map(|v| v.size).sum::<u64>(),
            "names": arrived.iter().take(LISTED).map(|v| &v.name).collect::<Vec<_>>(),
        },
        "failed": failed,
        "jobs": out.jobs.iter().filter(|j| after(&j["started"])).collect::<Vec<_>>(),
        "commits": out.commits.iter().filter(|c| after(&c["at"])).collect::<Vec<_>>(),
    })
}

/// Why a job's run failed: its log's last `✗` line, else its last line
/// (the runner's own lines aside).
fn why(log: &str) -> Option<String> {
    let text = std::fs::read_to_string(log).ok()?;
    let lines = || {
        let own = text.lines().rev().map(str::trim);
        own.filter(|l| !l.is_empty() && !l.starts_with("[job-runner"))
    };
    let failure = lines().find(|l| l.starts_with('✗'));
    let line = failure.or_else(|| lines().next())?;
    Some(line.chars().take(200).collect())
}

/// The swipe files, the rejection file, the jobs' last runs and the
/// checkout's commits.
fn outside(user_data: &Path) -> Outside {
    use scout_report::{creators, scenes::Source, swipes};
    let read = |file: &str| -> Value {
        std::fs::read(user_data.join(file))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null)
    };
    let files = [("eroscripts", swipes::EROSCRIPTS.file)]
        .into_iter()
        .chain(Source::ALL.map(|s| (s.name(), s.swipes().file)))
        .chain([("creators", creators::SWIPES_FILE)]);
    let jobs = job_runner::jobs::parse(job_runner::jobs::BUILT_IN).unwrap_or_default();
    let failing = jobs.iter().filter_map(|j| {
        let run = job_runner::state::read(user_data, &j.name).last?;
        let ok = matches!(run.result.as_str(), "done" | "work left" | "running");
        (!ok).then(|| {
            json!({"job": j.name, "started": run.started * 1000, "result": run.result,
                "why": why(&run.log)})
        })
    });
    let log = std::process::Command::new("git")
        .args([
            "-C",
            crate::sites::REPO,
            "log",
            "--no-merges",
            "-n",
            COMMITS,
        ])
        .arg("--format=%ct%x09%s")
        .output();
    let log = log.map_or(String::new(), |o| {
        String::from_utf8_lossy(&o.stdout).into_owned()
    });
    let commits = log.lines().filter_map(|l| {
        let (at, subject) = l.split_once('\t')?;
        Some(json!({"at": at.parse::<i64>().ok()? * 1000, "subject": subject}))
    });
    Outside {
        swipes: files.map(|(source, file)| (source, read(file))).collect(),
        rejected: read(crate::delete::REJECTED_FILE),
        jobs: failing.collect(),
        commits: commits.collect(),
    }
}

async fn last_run(State(st): State<Arc<AppState>>) -> Json<Value> {
    let user_data = crate::data::default_old_user_data().unwrap_or_else(|| st.data_dir.clone());
    let out = tokio::task::spawn_blocking(move || outside(&user_data))
        .await
        .unwrap_or_default();
    let lib = st.library.read().await;
    let snap = st.snapshot.read().await.clone();
    let current = st.devices.current();
    Json(compute(
        &lib,
        &snap.videos,
        current.as_ref(),
        &out,
        crate::data::now_ms() as f64,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/api/remote/last-run", get(last_run))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: f64 = 60_000.0;

    fn video(path: &str, added: f64, size: u64) -> Video {
        serde_json::from_value(
            json!({"id": path, "name": path.rsplit('/').next(), "path": path, "ext": ".mp4",
            "funscriptPath": null, "fuzzyMatched": false, "variants": [], "axes": [],
            "sourceName": "s", "dateAdded": added, "size": size}),
        )
        .unwrap()
    }

    fn session(source: &str, ip: &str, from: f64, to: Option<f64>, videos: Value) -> Value {
        json!({"source": source, "identifier": ip, "startedAt": from, "endedAt": to,
            "videos": videos})
    }

    #[test]
    fn the_last_run_is_the_sessions_that_follow_each_other() {
        let t = video_tags::timefmt::parse_iso("2026-12-18T12:00:00Z").unwrap() as f64;
        // In the run, and long before it.
        let (iso, old) = ("2026-12-18T12:30:00.000Z", "2001-01-01T00:00:00Z");
        let gone = |pack: &str, n: usize, at: f64| -> Vec<Value> {
            (0..n)
                .map(|i| {
                    json!({"path": format!("/lib/{pack}/s{i}/v.mp4"), "rating": 1.0,
                    "removedAt": at, "size": 10})
                })
                .collect()
        };
        let mut deleted = gone("Pack", 5, t + 20.0 * MIN);
        deleted.extend(gone("Few", 4, t + 21.0 * MIN));
        // Deleted in the run before: not this run's.
        deleted.extend(gone("Pack", 3, t - 100.0 * MIN));
        let lib = Library {
            config: json!({"settings": {
                "sessions": {
                    "history": [
                        // The run before: ended 31 minutes before the next session.
                        session("web-remote", "127.0.0.1", t - 120.0 * MIN, Some(t - 31.0 * MIN), json!([])),
                        session("web-remote", "127.0.0.1", t, Some(t + 10.0 * MIN), json!([
                            {"name": "a.mp4", "startedAt": t, "endedAt": t + 4.0 * MIN,
                                "device": true, "axes": ["L0", "R0"]},
                            {"name": "b.mp4", "startedAt": t + 4.0 * MIN, "endedAt": t + 10.0 * MIN,
                                "device": false, "axes": ["L0"]}])),
                        {"source": "vr", "identifier": "10.0.0.9", "drops": 2,
                            "startedAt": t + 39.0 * MIN, "endedAt": t + 50.0 * MIN, "videos": [
                            {"name": "a.mp4", "startedAt": t + 39.0 * MIN, "endedAt": t + 50.0 * MIN,
                                "device": true, "axes": ["L0"]}]}],
                    "edits": [[t - 1.0, "heart"], [t + 1.0, "heart"], [t + 2.0, "queue-add"],
                        [t + 3.0, "heart"], [t + 200.0 * MIN, "heart"]]},
                "library": {
                    "ratings": {
                        "/lib/A/a/a.mp4": {"rating": 4.5, "updatedAt": t + 5.0 * MIN},
                        // Rated a quarter of an hour after the last session: this run's.
                        "/lib/A/b/b.mp4": {"rating": 3.5, "updatedAt": t + 76.0 * MIN},
                        "/lib/A/c/c.mp4": {"rating": 5, "updatedAt": t - 60.0 * MIN},
                        "/lib/A/d/d.mp4": {"rating": 5, "updatedAt": t + 90.0 * MIN}},
                    "playedThrough": {"/lib/A/a/a.mp4": t + 4.0 * MIN, "/lib/A/c/c.mp4": t - 60.0 * MIN},
                    "removedVideos": [{"path": "/lib/A/r/r.mp4", "rating": 3.0,
                        "removedAt": t + 6.0 * MIN, "size": 7}],
                    "deletedVideos": deleted}}}),
            ..Default::default()
        };
        let videos = [
            video("/lib/A/a/a.mp4", t - 20.0 * MIN, 100),
            video("/lib/A/b/b.mp4", t - 30.0 * MIN, 20),
            video("/lib/A/c/c.mp4", t - 200.0 * MIN, 5),
            video("/lib/A/d/d.mp4", t + 70.0 * MIN, 3),
        ];
        let out = Outside {
            swipes: vec![
                (
                    "eroscripts",
                    json!({"swipes": {
                    "1": {"dir": "right", "at": iso}, "2": {"dir": "left", "at": iso},
                    "3": {"dir": "left", "at": iso}, "4": {"dir": "right", "at": old}}}),
                ),
                (
                    "pmvhaven",
                    json!({"swipes": {"x": {"dir": "left", "at": old}}}),
                ),
                (
                    "creators",
                    json!({"creators": {"c": {"choice": "yes", "at": iso}},
                    "posts": {"p": {"choice": "want", "at": iso}}}),
                ),
            ],
            rejected: json!({"entries": [
                {"reason": "gone", "title": "Lost", "error": "404", "at": iso},
                {"reason": "broken", "video": "file.mp4", "at": iso},
                {"reason": "short", "title": "Short", "at": iso},
                {"reason": "gone", "title": "Before", "at": old}]}),
            jobs: vec![
                json!({"job": "new", "started": t}),
                json!({"job": "old", "started": 5.0}),
            ],
            commits: vec![
                json!({"at": t, "subject": "new"}),
                json!({"at": 5.0, "subject": "old"}),
            ],
        };
        // Everything since the run before ended, 31 minutes before this one.
        let s = compute(&lib, &videos, None, &out, t + 300.0 * MIN);
        let r = &s["run"];
        assert_eq!(
            (&r["start"], &r["end"], &r["live"], &r["sessions"]),
            (&json!(t), &json!(t + 50.0 * MIN), &json!(false), &json!(2))
        );
        assert_eq!(s["previous"]["end"], t - 31.0 * MIN);
        assert_eq!(s["since"], t - 31.0 * MIN);
        assert_eq!(r["playMs"], 21.0 * MIN);
        assert_eq!(
            r["screens"],
            json!([{"source": "web-remote", "identifier": "127.0.0.1", "ms": 10.0 * MIN, "videos": 2},
                {"source": "vr", "identifier": "10.0.0.9", "ms": 11.0 * MIN, "videos": 1}])
        );
        assert_eq!(
            (&r["plays"], &r["videos"], &r["playedThrough"]),
            (&json!(3), &json!(2), &json!(1))
        );
        assert_eq!(r["longest"], json!({"name": "a.mp4", "ms": 11.0 * MIN}));
        // a and b in the library, one removed, nine deleted; c and d outside the run.
        assert_eq!(
            (&r["rated"], &r["kept"], &r["removed"], &r["deleted"]),
            (&json!(12), &json!(1), &json!(1), &json!(9))
        );
        assert_eq!(r["freedBytes"], 97);
        let count = |rating: f64| r["distribution"][(rating * 2.0) as usize - 1]["count"].clone();
        assert_eq!(
            (count(1.0), count(3.0), count(3.5), count(4.5), count(5.0)),
            (json!(9), json!(1), json!(1), json!(1), json!(0))
        );
        assert_eq!(r["packs"], json!([{"name": "Pack", "count": 5}]));
        assert_eq!(r["edits"], json!({"heart": 2, "queue-add": 1}));
        assert_eq!(
            r["device"],
            json!({"videos": 2, "of": 3, "axes": ["L0", "R0"], "drops": 2})
        );

        assert_eq!(
            s["swipes"],
            json!([{"source": "eroscripts", "right": 1, "left": 2},
                {"source": "creators", "right": 1, "left": 0}])
        );
        // Newest first; c was there before.
        assert_eq!(
            s["arrived"],
            json!({"count": 3, "bytes": 123, "names": ["d.mp4", "a.mp4", "b.mp4"]})
        );
        assert_eq!(
            s["failed"],
            json!([{"title": "Lost", "reason": "gone", "error": "404"},
                {"title": "file.mp4", "reason": "broken", "error": null}])
        );
        assert_eq!(s["jobs"], json!([{"job": "new", "started": t}]));
        assert_eq!(s["commits"], json!([{"at": t, "subject": "new"}]));
    }

    #[test]
    fn a_session_going_on_is_the_run_and_the_first_run_counts_from_its_start() {
        let t = 1000.0 * MIN;
        let lib = Library {
            config: json!({"settings": {"library": {"ratings": {
                "/a": {"rating": 4, "updatedAt": t + 100.0 * MIN},
                "/b": {"rating": 4, "updatedAt": t - 1.0}}}}}),
            ..Default::default()
        };
        let videos = [video("/a", t - 1.0, 1), video("/b", t + 1.0, 2)];
        let current = session(
            "web-remote",
            "10.0.0.2",
            t,
            None,
            json!([
            {"name": "a", "startedAt": t + MIN, "endedAt": null}]),
        );
        let out = Outside::default();
        let s = compute(&lib, &videos, Some(&current), &out, t + 120.0 * MIN);
        let r = &s["run"];
        assert_eq!(
            (&r["live"], &r["playMs"], &r["longest"]["ms"]),
            (&json!(true), &json!(120.0 * MIN), &json!(119.0 * MIN))
        );
        // Still going on: a rating two hours in is this run's.
        assert_eq!(r["rated"], 1);
        // Sessions that don't say whether a device was there.
        assert_eq!(r["device"], Value::Null);
        assert_eq!((&s["previous"], &s["since"]), (&Value::Null, &json!(t)));
        assert_eq!(s["arrived"]["names"], json!(["b"]));

        assert_eq!(
            compute(&Library::default(), &[], None, &out, t),
            json!({"run": null})
        );
    }

    #[test]
    fn only_changes_are_journaled() {
        use crate::edits::{edit_playlist, set_rating};
        use crate::queue::{Change, apply};
        let mut l = Library::default();
        // A headset sends the heart and its playlists with every scene.
        for _ in 0..2 {
            set_rating(&mut l, "/a", Some(4.0), Some(true));
            edit_playlist(&mut l, "/a", None, Some("Mine"), true);
            apply(&mut l, Change::Add("/a", false), 9.0);
        }
        set_rating(&mut l, "/a", Some(5.0), None);
        apply(&mut l, Change::Add("/a", true), 9.0);
        apply(&mut l, Change::Remove("/unqueued"), 9.0);
        edit_playlist(&mut l, "/b", None, Some("Mine"), false);
        apply(&mut l, Change::Clear, 9.0);
        apply(&mut l, Change::Clear, 9.0);
        edit_playlist(&mut l, "/a", None, Some("Mine"), false);
        set_rating(&mut l, "/a", None, Some(false));
        let kinds: Vec<&str> = l.config["settings"]["sessions"]["edits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e[1].as_str().unwrap())
            .collect();
        assert_eq!(
            kinds,
            [
                "heart",
                "playlist-add",
                "queue-add",
                "queue-clear",
                "playlist-remove",
                "unheart"
            ]
        );
    }
}

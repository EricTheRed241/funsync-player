//! The Downloads page (`/downloads`, `GET /api/downloads`): everything swiped right and where
//! it stands, from the same files the deck reads, rebuilt on every request.
//!
//! - **Waiting**: swiped right and not in the library yet; the next download run takes it
//!   (an EroScripts post still on the waiting list, a scene not fetched, a creator's post).
//! - **SLR**: the same for whatever downloads from SexLikeReal (SLR scenes, posts and creator
//!   posts whose video is on SLR): those wait for the daily SLR run and the account's quota
//!   (`slr-scout.json`'s `quota` / `quotaError`), in the order that run takes them
//!   (crate::slr_queue), so they're kept apart from Waiting.
//! - **Downloaded**: swiped right and in the library, within the last RECENT_DAYS, newest
//!   first (at most MAX_RECENT). A post's time is its newest library video's modification
//!   time (crate::library::topic_downloaded), a scene's its scout's `fetchedAt`.
//! - **Won't download**: swiped right, but the scout turned it down when it fetched it
//!   (`eroscripts-scout-rejected.json`'s reasons: a post still on the waiting list once
//!   every scene is turned down, e.g. its file gone from the host), or it left the waiting
//!   list or the scout's file, or creators:scout gave up on a creator's post
//!   (`creator-scout-state.json`'s `fetch`, MAX_CREATOR_TRIES tries), or the library holds
//!   its video already under another post or name (HELD_FILE: the note names that video).
//!
//! Plus why downloads are paused (`blocked`: the drive's free space, a
//! used-up SLR video quota; see [`blocked`]), and the download jobs (deploy/jobs.json) as the
//! job runner last saw them, and when each runs next: the hourly ones, one per source so none
//! waits behind another (DOWNLOAD_JOBS), and the daily `slr-downloads`; running now (and its
//! log's last line) or its last run.

use crate::creators::Creators;
use crate::frames;
use crate::library;
use crate::report::{self, id_of, str_of, strings_of};
use crate::scenes::{self, Source};
use crate::swipes::{self, Dir, Swipes};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, SystemTime};

/// "Downloaded" lists what came in this many days back.
pub const RECENT_DAYS: u64 = 30;
pub const MAX_RECENT: usize = 100;
/// The hourly jobs that download the right swipes but SLR's, one per source, with the name the
/// page shows; and the daily one that downloads SLR's (deploy/jobs.json).
pub const DOWNLOAD_JOBS: [(&str, &str); 5] = [
    ("downloads-eroscripts", "EroScripts"),
    ("downloads-vrb", "VRBangers"),
    ("downloads-pmvhaven", "PMVHaven"),
    ("downloads-faptap", "FapTap"),
    ("downloads-creators", "Creators"),
];
pub const SLR_JOB: &str = "slr-downloads";
pub const REJECTED_FILE: &str = "eroscripts-scout-rejected.json";
/// The waiting scenes the EroScripts fetch leaves out because the library holds their video
/// (`scenes`: `<topic>|<video>` → that library video's name; writeHeld in
/// scripts/eroscripts-scout.mjs, written anew by every fetch).
pub const HELD_FILE: &str = "eroscripts-scout-held.json";
pub const CREATOR_STATE_FILE: &str = "creator-scout-state.json";
/// faptap:scout's scan state: `topics.<id>.verdict`.
pub const FAPTAP_STATE_FILE: &str = "faptap-scout-state.json";
/// Fetch tries after which creators:scout gives a post up (creator-scout's `state::MAX_TRIES`;
/// that crate isn't a dependency of this one).
const MAX_CREATOR_TRIES: u64 = 5;
/// Longest host error passed on in a note.
const MAX_ERROR: usize = 100;
/// Longest log line passed on.
const MAX_LOG_LINE: usize = 300;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Downloads {
    pub waiting: Vec<Item>,
    /// Waiting items that download from SexLikeReal (`Item::slr`), in the daily run's order.
    pub slr: Vec<Item>,
    pub recent: Vec<Item>,
    pub wont: Vec<Item>,
    /// slr:scout's last quota read (`{checkedAt, videos, scripts, aiScripts}`), and why the
    /// last read failed.
    pub quota: Value,
    pub quota_error: Option<String>,
    /// DOWNLOAD_JOBS in that order.
    pub jobs: Vec<Job>,
    pub slr_job: Job,
    /// Files that exist but couldn't be read, library sources that can't be.
    pub problems: Vec<String>,
    /// Why the download runs fetch nothing (more) right now; empty when nothing blocks.
    pub blocked: Vec<Blocked>,
}

/// One reason downloads are paused: `drive` (less than `disk.minFreePercent` of the library
/// drive free) or `slr-quota` (the SLR queue waits for the account's weekly video quota).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Blocked {
    pub reason: &'static str,
    pub detail: String,
}

/// Why downloads are paused: the library drive's free space, and an SLR queue waiting for a
/// used-up weekly video quota.
pub fn blocked(drive: &crate::drive::Status, slr: &[Item], quota: &Value) -> Vec<Blocked> {
    let mut out = Vec::new();
    if let (true, Some(d), Some(pct)) = (drive.full, &drive.drive, drive.min_free_percent) {
        out.push(Blocked {
            reason: "drive",
            detail: format!(
                "Library drive {} has {:.1} GB free ({:.1}%), below {pct}% (disk.minFreePercent). Free space to make room.",
                d.mount,
                d.free as f64 / 1e9,
                d.free as f64 * 100.0 / d.total.max(1) as f64
            ),
        });
    }
    let videos = &quota["videos"];
    if !slr.is_empty() && videos["remaining"].as_i64().is_some_and(|r| r <= 0) {
        out.push(Blocked {
            reason: "slr-quota",
            detail: format!(
                "SLR weekly video quota used up (0 of {} left): the SLR queue waits until it refills.",
                videos["total"].as_i64().map_or("?".into(), |t| t.to_string())
            ),
        });
    }
    out
}

/// One right swipe.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// `eroscripts`, a scene source (`slr`, `vrb`, `pmvhaven`, `faptap`) or `creators`.
    pub source: &'static str,
    /// The badge: the source, `vrbangers` / `vrconk` for vrb, the post's kind for creators.
    pub site: String,
    pub id: String,
    pub title: Option<String>,
    pub author: Option<String>,
    /// An https image or a local frame / picture path (relative, as the deck's).
    pub image: Option<String>,
    /// The post or scene page.
    pub url: Option<String>,
    /// The video: its host's page, or the file itself (PMVHaven).
    pub video_url: Option<String>,
    pub vr: bool,
    /// Its video downloads from SexLikeReal (costs the account's quota).
    pub slr: bool,
    /// Size of the video(s) when known, in GB (10^9 bytes).
    pub gb: Option<f64>,
    pub swiped_at: Option<String>,
    pub downloaded_at: Option<String>,
    /// Why it waits or won't come.
    pub note: Option<String>,
    /// Its score (the scout's), for the SLR queue.
    pub score: Option<f64>,
    /// An SLR scene's script source (`eroscripts`, `slr-handcrafted`, `slr-ai`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    /// An SLR scene that also has SLR's AI script (the hand-crafted one's fallback).
    #[serde(skip)]
    pub ai_script: bool,
    /// SLR tab: place in the daily run's queue (1-based), place among the ones put first,
    /// and whether the next run takes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rank: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<usize>,
    pub this_week: bool,
}

/// A download job as the job runner last saw it.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub name: &'static str,
    /// What it downloads, as the page names it (`EroScripts`, `SLR`, …).
    pub label: &'static str,
    pub running: bool,
    /// The last (or current) run: unix seconds, and `done`, `work left`, `failed`, …
    pub started: Option<i64>,
    pub ended: Option<i64>,
    pub result: Option<String>,
    pub exit: Option<i32>,
    /// The run's log's last line while it runs.
    pub last_line: Option<String>,
    /// Its schedule (cron, local time) and next scheduled start (unix seconds).
    pub schedule: Option<String>,
    pub next: Option<i64>,
}

/// Read every file and sort the right swipes.
pub fn load(user_data: &Path) -> Downloads {
    let mut problems = Vec::new();
    let config = report::read_json(user_data, "config.json", &mut problems);
    let links = report::read_json(user_data, library::LINKS_FILE, &mut problems);
    let in_library = library::topic_downloaded(&config, &links, &mut problems);
    let cutoff =
        video_tags::timefmt::iso_utc(SystemTime::now() - Duration::from_secs(RECENT_DAYS * 86400));
    let mut d = Downloads::default();
    let mut posts_seen = HashSet::new();

    // EroScripts posts.
    let state = report::read_json(user_data, report::STATE_FILE, &mut problems);
    let waiting = report::read_json(user_data, report::WAITING_FILE, &mut problems);
    let rejected = report::read_json(user_data, REJECTED_FILE, &mut problems);
    let made = report::read_json(user_data, frames::EROSCRIPTS_FILE, &mut problems);
    let candidates: HashMap<u64, &Value> = waiting
        .get("candidates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| Some((id_of(c.get("id")?)?, c)))
        .collect();
    let (reasons, mut scene_reasons) = rejected_reasons(&rejected);
    // The fetch skips these too, so they count like a scene turned down: a post with nothing
    // else to come won't download, and says which library video it is.
    let held = report::read_json(user_data, HELD_FILE, &mut problems);
    for (key, by) in held
        .get("scenes")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if let Some(by) = by.as_str() {
            scene_reasons
                .entry(key.clone())
                .or_insert_with(|| format!("already in the library as “{by}”"));
        }
    }
    // Posts with a video the user got and then removed (a low rating, a rating below the keep
    // rating, No thank you), or that is a copy of one the library holds: the video was had, so
    // never under Won't download, which lists only what was wanted and couldn't come.
    let had_already: HashSet<u64> = rejected
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|e| {
            matches!(
                str_of(e, "reason").as_deref(),
                Some("low-rating" | "no-thank-you" | "duplicate" | "rated-out")
            )
        })
        .filter_map(|e| e.get("topicId").and_then(id_of))
        .collect();
    let post_swipes = report::read_swipes(user_data, swipes::EROSCRIPTS, &mut problems);
    for (id, at) in rights(&post_swipes) {
        let Ok(topic) = id.parse::<u64>() else {
            continue;
        };
        posts_seen.insert(topic);
        let rec = state
            .pointer(&format!("/topics/{topic}"))
            .unwrap_or(&Value::Null);
        let cand = candidates.get(&topic).copied();
        let mut item = post_item(user_data, topic, rec, cand, &made);
        item.swiped_at = Some(at);
        let downloaded = in_library
            .get(&topic)
            .map(|t| video_tags::timefmt::iso_utc(*t));
        let (note, none_left) =
            cand.map_or((None, None), |c| rejected_scenes(topic, c, &scene_reasons));
        item.note = note;
        let wanted = cand.is_some() && none_left.is_none();
        if downloaded.is_none() && !wanted && had_already.contains(&topic) {
            continue;
        }
        place(&mut d, item, downloaded, wanted, || {
            none_left.unwrap_or_else(|| {
                reasons
                    .get(&topic)
                    .cloned()
                    .unwrap_or_else(|| "not on the waiting list any more".into())
            })
        });
    }

    // Each scene scout's scenes.
    let faptap_state = report::read_json(user_data, FAPTAP_STATE_FILE, &mut problems);
    for src in Source::ALL {
        let file = report::read_json(user_data, src.file(), &mut problems);
        if src == Source::Slr {
            d.quota = file.get("quota").cloned().unwrap_or(Value::Null);
            d.quota_error = str_of(&file, "quotaError");
        }
        let by_id: HashMap<String, &Value> = scenes::scenes(src, &file).collect();
        let swipes = report::read_swipes(user_data, src.swipes(), &mut problems);
        for (id, at) in rights(&swipes) {
            let Some(scene) = by_id.get(&id).copied() else {
                // FapTap's list drops a video once it is downloaded; its scan state calls it
                // `known` from then on (the scout's own sidecar is in the library).
                if src == Source::Faptap && verdict(&faptap_state, &id) == Some("known") {
                    continue;
                }
                let item = Item {
                    source: src.name(),
                    site: src.name().into(),
                    id,
                    swiped_at: Some(at),
                    note: Some(format!("not in {} any more", src.file())),
                    ..Item::default()
                };
                d.wont.push(item);
                continue;
            };
            if str_of(scene, "fetchedAt").is_none() && scenes::is_done(scene) {
                continue; // In the library already, not downloaded for this swipe.
            }
            let mut item = scene_item(src, id, scene);
            item.swiped_at = Some(at);
            place(&mut d, item, str_of(scene, "fetchedAt"), true, String::new);
        }
    }

    // Creators' posts swiped want on the deck's creator cards.
    let creators = Creators::read(user_data, &mut problems);
    let creator_state = report::read_json(user_data, CREATOR_STATE_FILE, &mut problems);
    for w in creators.wanted() {
        let (kind, id) = w.key.split_once(':').unwrap_or(("", ""));
        let topic = (kind == "eroscripts")
            .then(|| id.parse::<u64>().ok())
            .flatten();
        if topic.is_some_and(|t| posts_seen.contains(&t)) {
            continue; // Swiped on its own post card too.
        }
        let post = w.post.unwrap_or(&Value::Null);
        let mut item = Item {
            source: crate::creators::SOURCE,
            site: kind.to_string(),
            id: w.key.clone(),
            title: str_of(post, "title"),
            author: w.who.as_ref().map(|who| who.name.clone()),
            image: w.who.as_ref().and_then(|who| {
                str_of(post, "image").and_then(|f| crate::creator_pictures::url(&who.slug, &f))
            }),
            url: https(str_of(post, "url")),
            video_url: crate::creators::first_video_page(post),
            vr: strings_of(post, "tags")
                .unwrap_or_default()
                .iter()
                .any(|t| t.eq_ignore_ascii_case("vr")),
            slr: crate::creators::on_slr(post),
            swiped_at: w.at.clone(),
            score: post.get("score").and_then(Value::as_f64),
            ..Item::default()
        };
        let downloaded = topic
            .and_then(|t| in_library.get(&t))
            .map(|t| video_tags::timefmt::iso_utc(*t));
        // In the library under another name (the creators' file, or the EroScripts scout that
        // was handed the post found it there): nothing to wait for.
        let held_already = flag(post, "inLibrary")
            || topic.is_some_and(|t| {
                matches!(
                    verdict(&state, &t.to_string()),
                    Some("in-library" | "known")
                )
            });
        if downloaded.is_none() && held_already {
            continue;
        }
        // Handed to the EroScripts waiting list: its scenes turned down there count too.
        let (note, none_left) = topic
            .and_then(|t| Some((t, *candidates.get(&t)?)))
            .map_or((None, None), |(t, c)| rejected_scenes(t, c, &scene_reasons));
        item.note = note;
        let why_not = if w.post.is_none() {
            Some("not in creators.json any more".to_string())
        } else if !flag(post, "downloadable") {
            Some("no downloadable video".into())
        } else {
            none_left.or_else(|| given_up(&creator_state, &w.key))
        };
        place(&mut d, item, downloaded, why_not.is_none(), || {
            why_not.unwrap_or_default()
        });
    }

    d.waiting.sort_by(|a, b| b.swiped_at.cmp(&a.swiped_at));
    let first = crate::slr_queue::read(user_data).unwrap_or_else(|e| {
        problems.push(e);
        crate::slr_queue::Priority::default()
    });
    crate::slr_queue::arrange(&mut d.slr, &first.first, &d.quota);
    d.wont.sort_by(|a, b| b.swiped_at.cmp(&a.swiped_at));
    d.recent.retain(|i| {
        i.downloaded_at
            .as_deref()
            .is_some_and(|t| t >= cutoff.as_str())
    });
    d.recent
        .sort_by(|a, b| b.downloaded_at.cmp(&a.downloaded_at));
    d.recent.truncate(MAX_RECENT);
    d.jobs = DOWNLOAD_JOBS
        .iter()
        .map(|(name, label)| Job {
            label,
            ..job(user_data, name)
        })
        .collect();
    d.slr_job = Job {
        label: "SLR",
        ..job(user_data, SLR_JOB)
    };
    let drive = crate::drive::status(user_data);
    // A video that comes alone keeps the drive's spare room (slr-scout's `disk::gate_spare`).
    if drive.low {
        for i in d.slr.iter_mut().filter(|i| i.note.is_some()) {
            i.this_week = false;
        }
    }
    d.blocked = blocked(&drive, &d.slr, &d.quota);
    d.problems = problems;
    d
}

/// File `item`: downloaded (at that time) → recent; else still wanted → slr (on SLR) or
/// waiting; else → won't, with `why`.
fn place(
    d: &mut Downloads,
    mut item: Item,
    downloaded: Option<String>,
    wanted: bool,
    why: impl FnOnce() -> String,
) {
    if let Some(at) = downloaded {
        item.downloaded_at = Some(at);
        d.recent.push(item);
    } else if wanted && item.slr {
        d.slr.push(item);
    } else if wanted {
        d.waiting.push(item);
    } else {
        item.note = Some(why());
        d.wont.push(item);
    }
}

/// The right swipes of a file: (id, when).
fn rights(s: &Swipes) -> impl Iterator<Item = (String, String)> + '_ {
    s.swipes
        .iter()
        .filter(|(_, sw)| sw.dir == Dir::Right)
        .map(|(id, sw)| (id.clone(), sw.at.clone()))
}

/// eroscripts-scout-rejected.json (shared/rejected-videos.js's reasons): per topic, why its
/// videos were turned down or removed, each reason once, joined; and per scene
/// (`<topic>|<video>`) the reason the fetch skips it for: any but `short` (a swiped scene
/// downloads whatever its length; fetchedScenes in scripts/eroscripts-scout.mjs).
fn rejected_reasons(rejected: &Value) -> (HashMap<u64, String>, HashMap<String, String>) {
    let mut by_topic: HashMap<u64, Vec<String>> = HashMap::new();
    let mut by_scene = HashMap::new();
    for e in rejected
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let (Some(topic), Some(reason)) = (e.get("topicId").and_then(id_of), str_of(e, "reason"))
        else {
            continue;
        };
        let text = match str_of(e, "error") {
            Some(err) => format!("{} ({})", reason_text(&reason), short(&err)),
            None => reason_text(&reason),
        };
        let key = str_of(e, "key").or_else(|| str_of(e, "video").map(|v| format!("{topic}|{v}")));
        if let Some(key) = key.filter(|_| reason != "short") {
            by_scene.insert(key, text.clone());
        }
        let list = by_topic.entry(topic).or_default();
        if !list.contains(&text) {
            list.push(text);
        }
    }
    let by_topic = by_topic
        .into_iter()
        .map(|(t, r)| (t, r.join("; ")))
        .collect();
    (by_topic, by_scene)
}

/// A waiting post's scenes the fetch skips (`by_scene`, rejected_reasons), each reason once:
/// a note when some scenes still come (`2 of 3 videos won't come: …`), or why none will.
/// `by_scene` also holds the scenes whose video the library has under another post or name
/// (HELD_FILE); a post with a library video of its own is under Downloaded already (place).
fn rejected_scenes(
    topic: u64,
    cand: &Value,
    by_scene: &HashMap<String, String>,
) -> (Option<String>, Option<String>) {
    let scenes: &[Value] = cand
        .get("scenes")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let mut skipped = 0;
    let mut why: Vec<&str> = Vec::new();
    for s in scenes {
        let Some(text) = s
            .pointer("/video/name")
            .and_then(Value::as_str)
            .and_then(|v| by_scene.get(&format!("{topic}|{v}")))
        else {
            continue;
        };
        skipped += 1;
        if !why.contains(&text.as_str()) {
            why.push(text);
        }
    }
    let why = why.join("; ");
    match skipped {
        0 => (None, None),
        n if n == scenes.len() => (None, Some(why)),
        n => (
            Some(format!("{n} of {} videos won't come: {why}", scenes.len())),
            None,
        ),
    }
}

fn reason_text(reason: &str) -> String {
    match reason {
        "short" => "too short".into(),
        "duplicate" => "a copy of a video already in the library".into(),
        "low-rating" => "downloaded, then deleted by its low rating".into(),
        "no-thank-you" => "downloaded, then deleted (No thank you)".into(),
        "rated-out" => "downloaded, then its video removed (rated below 4 stars)".into(),
        "gone" => "the file is gone from its host".into(),
        "broken" => "the file is broken (can't be unpacked or verified)".into(),
        "wrong-video" => {
            "the host's video isn't this scene's (length doesn't match the script)".into()
        }
        other => format!("turned down: {other}"),
    }
}

/// A host error's first line, at most MAX_ERROR characters.
fn short(error: &str) -> String {
    let line = error.lines().next().unwrap_or("").trim();
    match line.char_indices().nth(MAX_ERROR) {
        Some((i, _)) => format!("{}…", &line[..i]),
        None => line.to_string(),
    }
}

/// Why creators:scout gave up on a creator post (`key`, `<kind>:<id>`), from
/// creator-scout-state.json's `fetch` record: MAX_CREATOR_TRIES tries, not in the library
/// (`doneAt`) and not handed to the EroScripts waiting list (`handedAt`: the hourly
/// eroscripts:scout fetch takes it from there).
fn given_up(state: &Value, key: &str) -> Option<String> {
    let rec = state.get("fetch")?.get(key)?;
    let tries = rec.get("tries").and_then(Value::as_u64).unwrap_or(0);
    if tries < MAX_CREATOR_TRIES
        || str_of(rec, "doneAt").is_some()
        || str_of(rec, "handedAt").is_some()
    {
        return None;
    }
    Some(match str_of(rec, "error") {
        Some(e) => format!("given up after {tries} tries: {}", short(&e)),
        None => format!("given up after {tries} tries"),
    })
}

/// A scout's verdict on a post or video in its scan state (`topics.<id>.verdict`).
fn verdict<'a>(state: &'a Value, id: &str) -> Option<&'a str> {
    state.get("topics")?.get(id)?.get("verdict")?.as_str()
}

fn post_item(
    user_data: &Path,
    topic: u64,
    rec: &Value,
    cand: Option<&Value>,
    made: &Value,
) -> Item {
    let cand_str = |k: &str| cand.and_then(|c| str_of(c, k));
    let scenes: &[Value] = cand
        .and_then(|c| c.get("scenes"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let image = https(str_of(rec, "image"))
        .or_else(|| {
            crate::deck::record_images(rec)
                .into_iter()
                .map(|(url, _)| url)
                .find(|u| u.starts_with("https://"))
                .map(String::from)
        })
        .or_else(|| {
            frames::urls(
                user_data,
                frames::Source::Eroscripts,
                topic,
                frames::post_record(made, topic),
            )
            .into_iter()
            .next()
        });
    Item {
        source: crate::deck::EROSCRIPTS,
        site: crate::deck::EROSCRIPTS.into(),
        id: topic.to_string(),
        title: str_of(rec, "title").or_else(|| cand_str("title")),
        author: str_of(rec, "author").or_else(|| cand_str("author")),
        image,
        url: Some(format!("{}{topic}", report::FORUM_TOPIC)),
        video_url: scenes.iter().find_map(|s| {
            s.pointer("/video/url")
                .and_then(Value::as_str)
                .and_then(crate::deck::watch_url)
        }),
        vr: cand
            .and_then(|c| c.get("vr"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        slr: scenes
            .iter()
            .any(|s| s.pointer("/video/host").and_then(Value::as_str) == Some("slr")),
        gb: report::total_gb(scenes),
        score: cand.and_then(|c| c.get("score")).and_then(Value::as_f64),
        ..Item::default()
    }
}

fn scene_item(src: Source, id: String, s: &Value) -> Item {
    let site = str_of(s, "site").unwrap_or_else(|| src.name().to_string());
    let url = https(str_of(s, "url"));
    Item {
        source: src.name(),
        note: if site == "vrconk" {
            Some("needs a VRConk membership".to_string())
        } else {
            // An SLR video that came without its script (slr-scout's `scriptPending`).
            str_of(s, "scriptPending")
                .map(|_| "video only so far: its script comes when one can be had".to_string())
        },
        site,
        id,
        title: str_of(s, "title"),
        author: str_of(s, "studio").or_else(|| str_of(s, "author")),
        image: https(str_of(s, "thumbnail").or_else(|| str_of(s, "thumbnailUrl"))),
        video_url: https(str_of(s, "videoUrl")).or_else(|| url.clone()),
        url,
        vr: flag(s, "vr"),
        slr: src == Source::Slr,
        gb: s
            .get("fileSize")
            .and_then(Value::as_f64)
            .map(|b| (b / 1e7).round() / 100.0),
        score: s.get("score").and_then(Value::as_f64),
        script: (src == Source::Slr)
            .then(|| str_of(s, "scriptSource"))
            .flatten(),
        ai_script: flag(s, "aiScript"),
        ..Item::default()
    }
}

/// A job's state (job_runner::state), whether it runs now (its lock's pid) and its next
/// scheduled start (deploy/jobs.json's `schedule`).
fn job(user_data: &Path, name: &'static str) -> Job {
    let last = job_runner::state::read(user_data, name).last;
    let running = job_runner::exec::holder(user_data, name).is_some();
    let last_line = running
        .then(|| last.as_ref().and_then(|r| last_log_line(Path::new(&r.log))))
        .flatten();
    let schedule = job_runner::jobs::parse(job_runner::jobs::BUILT_IN)
        .ok()
        .and_then(|jobs| jobs.into_iter().find(|j| j.name == name))
        .and_then(|j| j.schedule);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    Job {
        name,
        label: name,
        running,
        started: last.as_ref().map(|r| r.started),
        ended: last.as_ref().and_then(|r| r.ended),
        result: last.as_ref().map(|r| r.result.clone()),
        exit: last.as_ref().and_then(|r| r.exit),
        last_line,
        next: schedule.as_ref().and_then(|s| s.next_after(now)),
        schedule: schedule.map(|s| s.text().to_string()),
    }
}

/// The last non-empty line of a log (its last 8 KB), at most MAX_LOG_LINE characters.
fn last_log_line(path: &Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(8192))).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    // Progress bars rewrite their line with `\r`: the last state is what's on screen.
    let line = text
        .lines()
        .rev()
        .map(|l| l.rsplit('\r').next().unwrap_or(l).trim())
        .find(|l| !l.is_empty())?;
    Some(line.chars().take(MAX_LOG_LINE).collect())
}

fn https(u: Option<String>) -> Option<String> {
    u.filter(|u| u.starts_with("https://"))
}

fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user_data(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "scout-report-downloads-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(dir: &Path, name: &str, v: Value) {
        std::fs::write(dir.join(name), v.to_string()).unwrap();
    }

    fn ids(items: &[Item]) -> Vec<String> {
        items
            .iter()
            .map(|i| format!("{}:{}", i.source, i.id))
            .collect()
    }

    #[test]
    fn sorts_right_swipes_into_waiting_downloaded_and_wont() {
        let dir = user_data("sort");
        let lib = dir.join("Library");
        let scene = lib.join("Ann/Scene");
        std::fs::create_dir_all(&scene).unwrap();
        std::fs::write(scene.join("v.mp4"), b"x").unwrap();
        std::fs::write(
            scene.join("eroscripts.json"),
            json!({"topicId": 10, "file": "v.mp4"}).to_string(),
        )
        .unwrap();
        write(
            &dir,
            "config.json",
            json!({"settings": {"library": {"sources": [{"path": lib.to_str().unwrap()}]}}}),
        );
        write(
            &dir,
            report::STATE_FILE,
            json!({"topics": {
            "10": {"title": "In the library"}, "11": {"title": "Waiting", "image": "https://x/11.jpg"},
            "12": {"title": "Short"}, "13": {"title": "Gone"}, "14": {"title": "Hidden"}}}),
        );
        write(
            &dir,
            report::WAITING_FILE,
            json!({"candidates": [
            {"id": 11, "vr": true, "scenes": [{"video": {"url": "https://rule34video.com/video/1/", "size": 2e9}}]},
            {"id": 15, "scenes": [{"video": {"host": "slr", "url": "https://www.sexlikereal.com/scenes/x-15"}}]}]}),
        );
        write(
            &dir,
            REJECTED_FILE,
            json!({"entries": [
            {"topicId": 12, "reason": "short"}, {"topicId": 12, "reason": "short"}, {"topicId": 12, "reason": "wrong-video"}]}),
        );
        write(
            &dir,
            swipes::EROSCRIPTS.file,
            json!({"version": 1, "swipes": {
            "10": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "11": {"dir": "right", "at": "2026-11-21T00:00:00.000Z"},
            "12": {"dir": "right", "at": "2026-11-19T00:00:00.000Z"},
            "13": {"dir": "right", "at": "2026-11-18T00:00:00.000Z"},
            "14": {"dir": "left", "at": "2026-11-22T00:00:00.000Z"},
            "15": {"dir": "right", "at": "2026-11-17T00:00:00.000Z"}}}),
        );
        // A minute ahead, so it sorts above the post whose video was just written (same second).
        let recent = video_tags::timefmt::iso_utc(SystemTime::now() + Duration::from_secs(60));
        write(
            &dir,
            Source::Pmvhaven.file(),
            json!({"scenes": [
            {"id": "p1", "title": "Fetched", "fetchedAt": recent},
            {"id": "p2", "title": "Old", "fetchedAt": "2020-01-01T00:00:00.000Z"},
            {"id": "p3", "title": "Next", "videoUrl": "https://cdn/p3.mp4", "url": "https://pmvhaven.com/video/p3", "fileSize": 1.5e9},
            {"id": "p4", "title": "Had it", "inLibrary": true}]}),
        );
        write(
            &dir,
            swipes::PMVHAVEN.file,
            json!({"version": 1, "swipes": {
            "p1": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "p2": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "p3": {"dir": "right", "at": "2026-11-22T00:00:00.000Z"},
            "p4": {"dir": "right", "at": "2026-11-22T00:00:00.000Z"},
            "p9": {"dir": "right", "at": "2026-11-17T00:00:00.000Z"}}}),
        );
        write(
            &dir,
            Source::Vrb.file(),
            json!({"scenes": [{"id": "c1", "site": "vrconk", "url": "https://vrconk.com/c1"}]}),
        );
        write(
            &dir,
            swipes::VRB.file,
            json!({"version": 1, "swipes": {"c1": {"dir": "right", "at": "2026-11-15T00:00:00.000Z"}}}),
        );

        // What downloads from SexLikeReal waits apart, with the quota: an SLR scene and a post
        // whose video is on SLR.
        write(
            &dir,
            Source::Slr.file(),
            json!({"quota": {"videos": {"remaining": 26, "total": 35}}, "quotaError": "x",
                   "scenes": [{"id": 900, "title": "SLR scene"}]}),
        );
        write(
            &dir,
            swipes::SLR.file,
            json!({"version": 1, "swipes": {"900": {"dir": "right", "at": "2026-11-16T00:00:00.000Z"}}}),
        );
        let d = load(&dir);
        assert_eq!(ids(&d.waiting), ["pmvhaven:p3", "eroscripts:11", "vrb:c1"]);
        assert_eq!(ids(&d.slr), ["eroscripts:15", "slr:900"]);
        assert_eq!(
            (&d.quota["videos"]["remaining"], d.quota_error.as_deref()),
            (&json!(26), Some("x"))
        );
        assert_eq!(ids(&d.recent), ["pmvhaven:p1", "eroscripts:10"]);
        assert_eq!(
            ids(&d.wont),
            ["eroscripts:12", "eroscripts:13", "pmvhaven:p9"]
        );
        let post = &d.waiting[1];
        assert_eq!(
            (
                post.title.as_deref(),
                post.video_url.as_deref(),
                post.gb,
                post.vr
            ),
            (
                Some("Waiting"),
                Some("https://rule34video.com/video/1/"),
                Some(2.0),
                true
            )
        );
        assert_eq!(
            post.url.as_deref(),
            Some("https://discuss.eroscripts.com/t/11")
        );
        // A PMVHaven scene's video is the file itself.
        assert_eq!(
            d.waiting[0].video_url.as_deref(),
            Some("https://cdn/p3.mp4")
        );
        assert_eq!(d.waiting[0].gb, Some(1.5));
        assert_eq!(
            d.waiting[2].note.as_deref(),
            Some("needs a VRConk membership")
        );
        assert_eq!(
            d.wont[0].note.as_deref(),
            Some(
                "too short; the host's video isn't this scene's (length doesn't match the script)"
            )
        );
        assert_eq!(
            d.wont[1].note.as_deref(),
            Some("not on the waiting list any more")
        );
        assert!(d.recent[1].downloaded_at.as_deref().unwrap().ends_with('Z'));
        let names: Vec<_> = d.jobs.iter().map(|j| (j.label, j.running)).collect();
        assert_eq!(
            names,
            [
                ("EroScripts", false),
                ("VRBangers", false),
                ("PMVHaven", false),
                ("FapTap", false),
                ("Creators", false)
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn creator_posts_wait_until_their_post_is_in_the_library() {
        let dir = user_data("creators");
        write(
            &dir,
            crate::creators::FILE,
            json!({"creators": {"ann": {"name": "Ann", "posts": [
            {"kind": "eroscripts", "id": 20, "title": "Hers", "downloadable": true, "url": "https://discuss.eroscripts.com/t/20",
             "videoPages": ["https://pixeldrain.com/u/abc"]},
            {"kind": "faptap", "id": "f1", "title": "Not downloadable", "downloadable": false},
            {"kind": "eroscripts", "id": 21, "title": "Also a post card", "downloadable": true}]}}}),
        );
        write(
            &dir,
            crate::creators::SWIPES_FILE,
            json!({"version": 1, "creators": {}, "posts": {
            "eroscripts:20": {"choice": "want", "at": "2026-11-20T00:00:00.000Z", "creator": "ann"},
            "faptap:f1": {"choice": "want", "at": "2026-11-19T00:00:00.000Z", "creator": "ann"},
            "eroscripts:21": {"choice": "want", "at": "2026-11-18T00:00:00.000Z", "creator": "ann"},
            "eroscripts:22": {"choice": "hide", "at": "2026-11-18T00:00:00.000Z", "creator": "ann"}}}),
        );
        write(
            &dir,
            swipes::EROSCRIPTS.file,
            json!({"version": 1, "swipes": {
            "21": {"dir": "right", "at": "2026-11-17T00:00:00.000Z"}}}),
        );
        let d = load(&dir);
        assert_eq!(ids(&d.waiting), ["creators:eroscripts:20"]);
        assert_eq!(d.waiting[0].author.as_deref(), Some("Ann"));
        assert_eq!(
            d.waiting[0].video_url.as_deref(),
            Some("https://pixeldrain.com/u/abc")
        );
        // 21 counts once, as the post; f1 can't be downloaded.
        assert_eq!(ids(&d.wont), ["creators:faptap:f1", "eroscripts:21"]);
        assert_eq!(d.wont[0].note.as_deref(), Some("no downloadable video"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_waiting_post_with_every_scene_turned_down_wont_download() {
        let dir = user_data("scenes");
        write(
            &dir,
            report::WAITING_FILE,
            json!({"candidates": [
            {"id": 30, "scenes": [{"video": {"name": "a.mp4"}}]},
            {"id": 31, "scenes": [{"video": {"name": "b1.mp4"}}, {"video": {"name": "b2.mp4"}}]},
            {"id": 32, "scenes": [{"video": {"name": "c.mp4"}}]}]}),
        );
        write(
            &dir,
            REJECTED_FILE,
            json!({"entries": [
            {"key": "30|a.mp4", "topicId": 30, "video": "a.mp4", "reason": "gone",
             "error": "ENOENT (-9): Object (typically, node or user) not found. Wrong password?"},
            {"topicId": 31, "video": "b2.mp4", "reason": "broken", "error": "MAC verification failed"},
            // A swiped scene downloads whatever its length: still waiting.
            {"key": "32|c.mp4", "topicId": 32, "video": "c.mp4", "reason": "short"}]}),
        );
        write(
            &dir,
            swipes::EROSCRIPTS.file,
            json!({"version": 1, "swipes": {
            "30": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "31": {"dir": "right", "at": "2026-11-21T00:00:00.000Z"},
            "32": {"dir": "right", "at": "2026-11-19T00:00:00.000Z"}}}),
        );
        let d = load(&dir);
        assert_eq!(ids(&d.wont), ["eroscripts:30"]);
        assert_eq!(
            d.wont[0].note.as_deref(),
            Some(
                "the file is gone from its host (ENOENT (-9): Object (typically, node or user) not found. Wrong password?)"
            )
        );
        assert_eq!(ids(&d.waiting), ["eroscripts:31", "eroscripts:32"]);
        assert_eq!(
            d.waiting[0].note.as_deref(),
            Some(
                "1 of 2 videos won't come: the file is broken (can't be unpacked or verified) (MAC verification failed)"
            )
        );
        assert_eq!(d.waiting[1].note, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_waiting_post_whose_video_the_library_holds_wont_download() {
        let dir = user_data("library-holds");
        write(
            &dir,
            report::WAITING_FILE,
            json!({"candidates": [
            {"id": 70, "scenes": [{"video": {"name": "a.mp4"}}]},
            {"id": 71, "scenes": [{"video": {"name": "b1.mp4"}}, {"video": {"name": "b2.mp4"}}]}]}),
        );
        write(
            &dir,
            HELD_FILE,
            json!({"version": 1, "scenes": {
            "70|a.mp4": "Artist - Scene (Fap Hero)", "71|b2.mp4": "Other - Scene"}}),
        );
        write(
            &dir,
            swipes::EROSCRIPTS.file,
            json!({"version": 1, "swipes": {
            "70": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "71": {"dir": "right", "at": "2026-11-21T00:00:00.000Z"}}}),
        );
        let d = load(&dir);
        assert_eq!(ids(&d.wont), ["eroscripts:70"]);
        assert_eq!(
            d.wont[0].note.as_deref(),
            Some("already in the library as “Artist - Scene (Fap Hero)”")
        );
        // Its other video still comes.
        assert_eq!(ids(&d.waiting), ["eroscripts:71"]);
        assert_eq!(
            d.waiting[0].note.as_deref(),
            Some("1 of 2 videos won't come: already in the library as “Other - Scene”")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn creator_posts_given_up_wont_download() {
        let dir = user_data("given-up");
        write(
            &dir,
            crate::creators::FILE,
            json!({"creators": {"ann": {"name": "Ann", "posts": [
            {"kind": "faptap", "id": "f1", "title": "Given up", "downloadable": true},
            {"kind": "faptap", "id": "f2", "title": "Tried twice", "downloadable": true},
            {"kind": "eroscripts", "id": 40, "title": "Handed over", "downloadable": true},
            {"kind": "eroscripts", "id": 41, "title": "Handed, gone", "downloadable": true}]}}}),
        );
        write(
            &dir,
            crate::creators::SWIPES_FILE,
            json!({"version": 1, "creators": {}, "posts": {
            "faptap:f1": {"choice": "want", "at": "2026-11-20T00:00:00.000Z", "creator": "ann"},
            "faptap:f2": {"choice": "want", "at": "2026-11-19T00:00:00.000Z", "creator": "ann"},
            "eroscripts:40": {"choice": "want", "at": "2026-11-18T00:00:00.000Z", "creator": "ann"},
            "eroscripts:41": {"choice": "want", "at": "2026-11-17T00:00:00.000Z", "creator": "ann"}}}),
        );
        let state_problem =
            |d: &Downloads| d.problems.iter().any(|p| p.starts_with(CREATOR_STATE_FILE));
        // No state file: nothing given up, and no problem.
        let d = load(&dir);
        assert_eq!((d.waiting.len(), d.wont.len()), (4, 0));
        assert!(!state_problem(&d));

        write(
            &dir,
            CREATOR_STATE_FILE,
            json!({"version": 1, "fetch": {
            "faptap:f1": {"tries": 5, "lastTry": "2026-11-22T00:00:00.000Z", "error": "not in the library after the fetch (exit 1)"},
            "faptap:f2": {"tries": 2, "error": "not in the library after the fetch (exit 1)"},
            "eroscripts:40": {"tries": 5, "handedAt": "2026-11-22T00:00:00.000Z"},
            "eroscripts:41": {"tries": 0, "handedAt": "2026-11-22T00:00:00.000Z"}}}),
        );
        // Handed to the EroScripts waiting list, whose fetch found its only video gone.
        write(
            &dir,
            report::WAITING_FILE,
            json!({"candidates": [{"id": 41, "scenes": [{"video": {"name": "x.mp4"}}]}]}),
        );
        write(
            &dir,
            REJECTED_FILE,
            json!({"entries": [{"key": "41|x.mp4", "topicId": 41, "reason": "gone", "error": "pixeldrain: HTTP 404"}]}),
        );
        let d = load(&dir);
        assert_eq!(
            ids(&d.waiting),
            ["creators:faptap:f2", "creators:eroscripts:40"]
        );
        assert_eq!(
            ids(&d.wont),
            ["creators:faptap:f1", "creators:eroscripts:41"]
        );
        assert_eq!(
            d.wont[0].note.as_deref(),
            Some("given up after 5 tries: not in the library after the fetch (exit 1)")
        );
        assert_eq!(
            d.wont[1].note.as_deref(),
            Some("the file is gone from its host (pixeldrain: HTTP 404)")
        );

        // A state file that can't be parsed is a problem, and gives up nothing.
        std::fs::write(dir.join(CREATOR_STATE_FILE), "{").unwrap();
        let d = load(&dir);
        assert_eq!(ids(&d.wont), ["creators:eroscripts:41"]);
        assert!(state_problem(&d));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn videos_the_scouts_found_in_the_library_are_not_listed_as_wont_download() {
        let dir = user_data("held");
        // FapTap: the list holds waiting videos only; a downloaded one is `known` in the state.
        write(&dir, Source::Faptap.file(), json!({"candidates": []}));
        write(
            &dir,
            FAPTAP_STATE_FILE,
            json!({"topics": {"f1": {"verdict": "known"}, "f2": {"verdict": "off-focus"}}}),
        );
        write(
            &dir,
            swipes::FAPTAP.file,
            json!({"version": 1, "swipes": {
            "f1": {"dir": "right", "at": "2026-12-14T00:00:00.000Z"},
            "f2": {"dir": "right", "at": "2026-12-13T00:00:00.000Z"},
            "f3": {"dir": "right", "at": "2026-12-12T00:00:00.000Z"}}}),
        );
        // Creators: posts the EroScripts scout turned down as held already, and one without a video.
        write(
            &dir,
            crate::creators::FILE,
            json!({"creators": {"ann": {"name": "Ann", "posts": [
            {"kind": "eroscripts", "id": 50, "title": "Held", "downloadable": true},
            {"kind": "eroscripts", "id": 51, "title": "Linked", "downloadable": true},
            {"kind": "eroscripts", "id": 52, "title": "No video", "downloadable": true}]}}}),
        );
        write(
            &dir,
            crate::creators::SWIPES_FILE,
            json!({"version": 1, "creators": {}, "posts": {
            "eroscripts:50": {"choice": "want", "at": "2026-11-20T00:00:00.000Z", "creator": "ann"},
            "eroscripts:51": {"choice": "want", "at": "2026-11-19T00:00:00.000Z", "creator": "ann"},
            "eroscripts:52": {"choice": "want", "at": "2026-11-18T00:00:00.000Z", "creator": "ann"}}}),
        );
        write(
            &dir,
            report::STATE_FILE,
            json!({"topics": {"50": {"verdict": "in-library"}, "51": {"verdict": "known"}, "52": {"verdict": "no-video"}}}),
        );
        let gave_up =
            json!({"tries": 5, "error": "eroscripts:scout --add didn't list it (exit 0)"});
        write(
            &dir,
            CREATOR_STATE_FILE,
            json!({"version": 1, "fetch": {
            "eroscripts:50": gave_up, "eroscripts:51": gave_up, "eroscripts:52": gave_up}}),
        );
        let d = load(&dir);
        assert_eq!(
            ids(&d.wont),
            ["faptap:f2", "faptap:f3", "creators:eroscripts:52"]
        );
        assert!(d.waiting.is_empty() && d.recent.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_post_the_user_got_and_removed_is_not_listed_as_wont_download() {
        let dir = user_data("removed");
        write(
            &dir,
            REJECTED_FILE,
            json!({"entries": [
            {"topicId": 60, "reason": "low-rating"}, {"topicId": 61, "reason": "no-thank-you"},
            {"topicId": 62, "reason": "duplicate"}, {"topicId": 62, "reason": "short"},
            {"topicId": 63, "reason": "gone"}]}),
        );
        write(
            &dir,
            swipes::EROSCRIPTS.file,
            json!({"version": 1, "swipes": {
            "60": {"dir": "right", "at": "2026-11-20T00:00:00.000Z"},
            "61": {"dir": "right", "at": "2026-11-19T00:00:00.000Z"},
            "62": {"dir": "right", "at": "2026-11-18T00:00:00.000Z"},
            "63": {"dir": "right", "at": "2026-11-17T00:00:00.000Z"}}}),
        );
        let d = load(&dir);
        assert_eq!(ids(&d.wont), ["eroscripts:63"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_logs_last_line_is_what_a_progress_bar_shows_last() {
        let dir = user_data("log");
        let log = dir.join("run.log");
        std::fs::write(
            &log,
            "step 1\nfetching a.mp4  10%\r fetching a.mp4  55%\r\n\n",
        )
        .unwrap();
        assert_eq!(last_log_line(&log).as_deref(), Some("fetching a.mp4  55%"));
        assert_eq!(last_log_line(&dir.join("none.log")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn says_why_downloads_are_paused() {
        use crate::free_space::Drive;
        let drive = |free: u64| {
            crate::drive::judge(
                vec![Drive {
                    mount: "/Volumes/2TB".into(),
                    free,
                    total: 2_000_000_000_000,
                }],
                crate::drive::limits().ok(),
                Vec::new(),
            )
        };
        let quota = json!({"videos": {"remaining": 0, "total": 35}});
        // Nothing blocks: room on the drive, nothing waiting on SLR.
        assert_eq!(blocked(&drive(500_000_000_000), &[], &quota), []);
        let waiting = [Item::default()];
        let b = blocked(&drive(92_300_000_000), &waiting, &quota);
        assert_eq!(
            b.iter().map(|b| b.reason).collect::<Vec<_>>(),
            ["drive", "slr-quota"]
        );
        assert_eq!(
            b[0].detail,
            "Library drive /Volumes/2TB has 92.3 GB free (4.6%), below 5% (disk.minFreePercent). Free space to make room."
        );
        assert_eq!(
            b[1].detail,
            "SLR weekly video quota used up (0 of 35 left): the SLR queue waits until it refills."
        );
        // Quota left, or not read yet: the SLR queue isn't blocked by it.
        let roomy = drive(500_000_000_000);
        assert_eq!(
            blocked(&roomy, &waiting, &json!({"videos": {"remaining": 3}})),
            []
        );
        assert_eq!(blocked(&roomy, &waiting, &Value::Null), []);
    }
}

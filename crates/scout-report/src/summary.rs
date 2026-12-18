//! The swipe page's status line and its scan jobs.
//!
//! - `GET /api/summary` ([`load`]): `{wanted, byHand, drive}`: the right swipes waiting for a
//!   download run (the Downloads page's Waiting tab, crate::downloads), those posts' pixeldrain
//!   files to save by hand (`eroscripts-scout-hosts.json`'s `pixeldrain.captcha`, written by
//!   `eroscripts:scout --fetch` when pixeldrain asks for a CAPTCHA) and the library drive
//!   (crate::drive).
//! - `GET /api/jobs` ([`jobs`]): the scan jobs that fill the deck's tabs ([`SCAN_JOBS`], from
//!   deploy/jobs.json) as the job runner sees them: running, asked to start, last run and next
//!   scheduled start; and whether the scheduler runs.
//! - `POST /api/jobs/start {job}` ([`start`]): ask the scheduler to run one of them now, as
//!   `npm run jobs -- start <job>` does (job_runner::state::write_request); only [`SCAN_JOBS`].

use crate::hosts::HOSTS_FILE;
use crate::{downloads, drive, report};
use job_runner::{exec, jobs as runner_jobs, state};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

/// The jobs whose runs bring new cards, with the name the page shows: the scouts' scans
/// (eroscripts-scout, vrb-scout, pmvhaven-scout and faptap-scout hourly; creators by its Orca
/// automation), the daily SLR run, which scans SLR before it downloads, and the hourly frames
/// run, which gives waiting posts the pictures a card is dealt at (crate::deck::MIN_PICTURES).
pub const SCAN_JOBS: [(&str, &str); 7] = [
    ("eroscripts-scout", "EroScripts"),
    ("vrb-scout", "VRBangers"),
    ("pmvhaven-scout", "PMVHaven"),
    ("faptap-scout", "FapTap"),
    ("creators", "Creators"),
    ("slr-downloads", "SLR"),
    ("deck-frames", "Frames"),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// Items on the Downloads page's Waiting tab.
    pub wanted: usize,
    /// pixeldrain files waiting to be saved by hand.
    pub by_hand: usize,
    pub drive: drive::Status,
}

pub fn load(user_data: &Path) -> Summary {
    let waiting = downloads::load(user_data).waiting;
    Summary {
        by_hand: by_hand(user_data, &waiting),
        wanted: waiting.len(),
        drive: drive::status(user_data),
    }
}

/// The pixeldrain files to save by hand: HOSTS_FILE's `pixeldrain.captcha` entries (one leaves
/// once the file is downloaded) that are a video of a post waiting to download (`waiting`: a
/// right-swiped post, or a creators' post, on the EroScripts waiting list). A marked file of a
/// post nobody wants isn't counted. 0 without the files.
pub fn by_hand(user_data: &Path, waiting: &[downloads::Item]) -> usize {
    let hosts = report::read_json(user_data, HOSTS_FILE, &mut Vec::new());
    let Some(captcha) = hosts
        .pointer("/pixeldrain/captcha")
        .and_then(Value::as_object)
        .filter(|m| !m.is_empty())
    else {
        return 0;
    };
    let topics: std::collections::HashSet<&str> = waiting
        .iter()
        .filter(|i| i.site == "eroscripts")
        .map(|i| i.id.rsplit(':').next().unwrap_or(&i.id))
        .collect();
    let list = report::read_json(user_data, report::WAITING_FILE, &mut Vec::new());
    let wanted: std::collections::HashSet<&str> = list
        .get("candidates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|c| {
            c.get("id")
                .is_some_and(|id| topics.contains(id.to_string().trim_matches('"')))
        })
        .filter_map(|c| c.get("scenes").and_then(Value::as_array))
        .flatten()
        .filter_map(|s| s.pointer("/video/url").and_then(Value::as_str))
        .filter_map(crate::hosts::pixeldrain_id)
        .collect();
    captcha
        .keys()
        .filter(|id| wanted.contains(id.as_str()))
        .count()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanJob {
    pub name: &'static str,
    pub label: &'static str,
    pub running: bool,
    /// Asked to start (`requests/<job>`), not picked up by the scheduler yet.
    pub requested: bool,
    /// Its schedule (cron, local time) and next scheduled start (unix seconds); None: started
    /// by its Orca automation only.
    pub schedule: Option<String>,
    pub next: Option<i64>,
    /// The last (or current) run: unix seconds, and `done`, `work left`, `failed`, ….
    pub started: Option<i64>,
    pub ended: Option<i64>,
    pub result: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Jobs {
    /// The scheduler runs (its `serve.lock` is held): Scan now works.
    pub scheduler: bool,
    /// SCAN_JOBS in that order.
    pub jobs: Vec<ScanJob>,
}

fn serve_lock(user_data: &Path) -> std::path::PathBuf {
    state::dir(user_data).join("serve.lock")
}

fn request_file(user_data: &Path, job: &str) -> std::path::PathBuf {
    state::dir(user_data).join("requests").join(job)
}

pub fn jobs(user_data: &Path) -> Jobs {
    let defs = runner_jobs::parse(runner_jobs::BUILT_IN).unwrap_or_default();
    let now = exec::now();
    let jobs = SCAN_JOBS
        .iter()
        .map(|&(name, label)| {
            let last = state::read(user_data, name).last;
            let schedule = defs
                .iter()
                .find(|j| j.name == name)
                .and_then(|j| j.schedule.as_ref());
            ScanJob {
                name,
                label,
                running: exec::holder(user_data, name).is_some(),
                requested: request_file(user_data, name).exists(),
                next: schedule.and_then(|s| s.next_after(now)),
                schedule: schedule.map(|s| s.text().to_string()),
                started: last.as_ref().map(|r| r.started),
                ended: last.as_ref().and_then(|r| r.ended),
                result: last.map(|r| r.result),
            }
        })
        .collect();
    Jobs {
        scheduler: exec::holder_at(&serve_lock(user_data)).is_some(),
        jobs,
    }
}

/// `POST /api/jobs/start`: the HTTP status, whether the job runs or will, and what to tell.
/// The checks of `job-runner start`: a scan job, the scheduler up, not running already.
pub fn start(user_data: &Path, job: &str) -> (u16, bool, String) {
    let Some(&(name, _)) = SCAN_JOBS.iter().find(|(n, _)| *n == job) else {
        let names: Vec<&str> = SCAN_JOBS.iter().map(|(n, _)| *n).collect();
        return (
            400,
            false,
            format!("{job:?} isn't a scan job ({})", names.join(", ")),
        );
    };
    if exec::holder_at(&serve_lock(user_data)).is_none() {
        return (
            200,
            false,
            "The job scheduler isn't running (the app starts it with --supervise).".into(),
        );
    }
    if exec::holder(user_data, name).is_some() {
        return (200, true, format!("{name} is already running."));
    }
    match state::write_request(user_data, name) {
        Ok(()) => (
            200,
            true,
            format!("{name}: start requested; the scheduler starts it within 20 s."),
        ),
        Err(e) => (500, false, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::route;
    use serde_json::json;

    fn user_data(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "scout-report-summary-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("job-runner")).unwrap();
        dir
    }

    fn body(r: &crate::server::Response) -> Value {
        serde_json::from_slice(&r.body).unwrap()
    }

    /// A lock file held by this (live) process.
    fn hold(path: &Path) {
        std::fs::write(path, std::process::id().to_string()).unwrap();
    }

    #[test]
    fn counts_the_wanted_posts_pixeldrain_files_to_save_by_hand() {
        let ud = user_data("by-hand");
        let summary = || body(&route("GET", "/api/summary", b"", &ud));
        assert_eq!(summary()["byHand"], 0);
        // Three marked files: one of a right-swiped post, one of a post nobody swiped, one of no post.
        std::fs::write(
            ud.join(HOSTS_FILE),
            json!({"mega": {"until": "2026-11-30T19:56:42.079Z"},
                   "pixeldrain": {"captcha": {"abc": "2026-12-01T10:00:00Z", "def": "2026-12-01T11:00:00Z", "old": "2026-12-01T11:00:00Z"}}})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            ud.join(report::WAITING_FILE),
            json!({"candidates": [
            {"id": 1, "scenes": [{"video": {"name": "a.mp4", "host": "pixeldrain", "url": "https://pixeldrain.com/api/file/abc?download"}}]},
            {"id": 2, "scenes": [{"video": {"name": "d.mp4", "host": "pixeldrain", "url": "https://pixeldrain.com/api/file/def?download"}}]}]})
            .to_string(),
        )
        .unwrap();
        assert_eq!(summary()["byHand"], 0);
        std::fs::write(
            ud.join(crate::swipes::EROSCRIPTS.file),
            json!({"version": 1, "swipes": {"1": {"dir": "right", "at": "2026-12-01T00:00:00.000Z"}}}).to_string(),
        )
        .unwrap();
        let v = summary();
        assert_eq!(v["byHand"], 1);
        assert_eq!(v["wanted"], 1);
        assert!(v["drive"].is_object());
    }

    #[test]
    fn lists_the_scan_jobs_with_their_state() {
        let ud = user_data("jobs");
        hold(&ud.join("job-runner/vrb-scout.lock"));
        std::fs::write(
            ud.join("job-runner/eroscripts-scout.json"),
            json!({"last": {"trigger": "scheduled", "started": 100, "ended": 160, "exit": 0, "result": "done", "log": "x"}})
                .to_string(),
        )
        .unwrap();
        let v = body(&route("GET", "/api/jobs", b"", &ud));
        assert_eq!(v["scheduler"], false);
        let jobs = v["jobs"].as_array().unwrap();
        let names: Vec<&str> = jobs.iter().map(|j| j["name"].as_str().unwrap()).collect();
        assert_eq!(names, SCAN_JOBS.map(|(n, _)| n));
        assert_eq!(jobs[0]["result"], "done");
        assert_eq!(jobs[0]["schedule"], "15 * * * *");
        assert!(jobs[0]["next"].as_i64().unwrap() > exec::now());
        assert_eq!(jobs[0]["running"], false);
        assert_eq!(jobs[1]["running"], true);
        // creators has no schedule: its Orca automation starts it.
        assert_eq!(jobs[4]["schedule"], Value::Null);
        assert_eq!(jobs[4]["next"], Value::Null);
    }

    #[test]
    fn starts_only_scan_jobs_and_only_with_the_scheduler_up() {
        let ud = user_data("start");
        let post = |job: &str| {
            route(
                "POST",
                "/api/jobs/start",
                json!({"job": job}).to_string().as_bytes(),
                &ud,
            )
        };
        let r = post("downloads-eroscripts");
        assert_eq!(r.status, 400);
        assert_eq!(body(&r)["ok"], false);
        assert_eq!(route("POST", "/api/jobs/start", b"{}", &ud).status, 400);

        let r = post("eroscripts-scout");
        assert_eq!((r.status, body(&r)["ok"].clone()), (200, json!(false)));
        assert!(!request_file(&ud, "eroscripts-scout").exists());

        hold(&ud.join("job-runner/serve.lock"));
        let v = body(&post("eroscripts-scout"));
        assert_eq!(v["ok"], true, "{v}");
        assert!(request_file(&ud, "eroscripts-scout").exists());
        let j = body(&route("GET", "/api/jobs", b"", &ud));
        assert_eq!(j["scheduler"], true);
        assert_eq!(j["jobs"][0]["requested"], true);

        hold(&ud.join("job-runner/pmvhaven-scout.lock"));
        let v = body(&post("pmvhaven-scout"));
        assert_eq!(v["ok"], true);
        assert!(v["message"].as_str().unwrap().contains("already running"));
        assert!(!request_file(&ud, "pmvhaven-scout").exists());
    }
}

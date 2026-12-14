//! The swipe page's status line and its scan jobs.
//!
//! - `GET /api/summary` ([`load`]): `{wanted, byHand, drive}`: the right swipes waiting for a
//!   download run (the Downloads page's Waiting tab, crate::downloads), the pixeldrain files
//!   to save by hand (`eroscripts-scout-hosts.json`'s `pixeldrain.captcha`, written by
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
/// (eroscripts-scout, vrb-scout and pmvhaven-scout hourly; faptap-scout and creators by
/// their Orca automation), the weekly SLR run, which scans SLR before it downloads, and the
/// hourly frames run, which gives waiting posts the pictures a card is dealt at
/// (crate::deck::MIN_PICTURES).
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
    Summary {
        wanted: downloads::load(user_data).waiting.len(),
        by_hand: by_hand(user_data),
        drive: drive::status(user_data),
    }
}

/// The pixeldrain files in HOSTS_FILE's `pixeldrain.captcha` (an entry leaves once the file
/// is downloaded); 0 without the file.
pub fn by_hand(user_data: &Path) -> usize {
    let hosts = report::read_json(user_data, HOSTS_FILE, &mut Vec::new());
    hosts
        .pointer("/pixeldrain/captcha")
        .and_then(Value::as_object)
        .map_or(0, |m| m.len())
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
    fn counts_pixeldrain_files_to_save_by_hand() {
        let ud = user_data("by-hand");
        assert_eq!(by_hand(&ud), 0);
        std::fs::write(
            ud.join(HOSTS_FILE),
            json!({"mega": {"until": "2026-11-30T19:56:42.079Z"}}).to_string(),
        )
        .unwrap();
        assert_eq!(by_hand(&ud), 0);
        std::fs::write(
            ud.join(HOSTS_FILE),
            json!({"pixeldrain": {"captcha": {"abc": "2026-12-01T10:00:00Z", "def": "2026-12-01T11:00:00Z"}}})
                .to_string(),
        )
        .unwrap();
        assert_eq!(by_hand(&ud), 2);
        let r = route("GET", "/api/summary", b"", &ud);
        assert_eq!(r.status, 200);
        let v = body(&r);
        assert_eq!(v["byHand"], 2);
        assert_eq!(v["wanted"], 0);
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

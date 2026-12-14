//! `--fetch`: download the SLR queue (scout-report's `slr_queue`, the order the Downloads
//! page's SLR tab shows): the right swipes that download from SexLikeReal, highest score
//! first except the ones put first on that tab. Each costs one of the account's weekly
//! video downloads; the scheduled job (`slr-downloads`) runs this once a day.
//!
//! A scene of slr-scout.json (swiped right in `slr-scout-swipes.json`):
//!
//! - the video: SLR's download options, `maxResolution` when it's within
//!   the caps (`videoCaps`), else `optimalResolution`, never the trailer;
//!   a fresh download URL each time, curl into `<library parent>/_staging`
//!   as a `.part`, then moved into the scene folder;
//! - the script, from `scriptSource`: the free EroScripts post's stroke
//!   script and its axis companions (forum attachments), else SLR's
//!   hand-crafted script, else its AI script (each SLR one only while its
//!   monthly quota lasts).
//!
//! The run goes in three steps (user, 2026-12-14: the video quota went unused while the
//! monthly script quotas were empty):
//!
//! 1. scripts for the videos that came alone earlier (`Scene::script_pending`);
//! 2. the queue, in its order: posts, and the scenes whose script can be had now;
//! 3. the queue's other scenes: the video alone, its script on a later run (step 1). These
//!    keep the drive's spare room (`disk::gate_spare`), so they never take the space of
//!    downloads that come complete.
//!
//! Scenes go to `<Other>/<first performer>/<Performers> - <Title>
//! (<Studio>)<vrSuffix>/` with an `slr.json` sidecar, then get generated
//! twist / roll / pitch once they have a script (`scripts/upgrade-multi-axis.mjs`;
//! hand-made axes win); `fetchedAt` is set in slr-scout.json.
//!
//! An EroScripts post whose video is on SLR (swiped right, or a creator's post swiped want)
//! goes to `npm run eroscripts:scout -- --fetch --ids <id> --slr` (`--add <id>` first when it
//! isn't on the waiting list), which downloads it with the same account; the quota is read
//! again afterwards. While another eroscripts:scout run is downloading (its exit 2 with
//! `<userData>/eroscripts-scout-fetch.lock` held by a live pid), the post waits: a try every
//! minute, three hours at most ([`LOCK_WAIT`]).
//!
//! The video quota is checked before every download; a scene's video only downloads when
//! the library drive keeps `disk.minFreePercent` (5%) of its size free after it
//! (`crate::disk`; a scene that doesn't fit is left for
//! later and the run exits 2; posts are checked by eroscripts:scout). At the end the app is
//! asked to rescan. `--dry-run` prints the plan (and the disk check) and sends no download
//! request.

use crate::disk;
use crate::forum::{self, Attachment};
use crate::http::{Http, NetError, Pacer};
use crate::library;
use crate::prefs::{Prefs, VideoCaps};
use crate::quota::{self, QuotaError};
use crate::slr::{self, API};
use crate::store::{self, Handmade, Quota, Scene, ScoutFile, ScriptSource};
use scout_report::downloads::Item;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use video_tags::host::{self, LockHolder};
use video_tags::timefmt;

pub const SWIPES_FILE: &str = "slr-scout-swipes.json";
/// The library source SLR scenes go to.
pub const FOLDER: &str = "Other";
pub const SIDECAR: &str = "slr.json";
/// Scene stems stay under the 255-byte name limit with
/// `.generated.twist.funscript` (STEM_BYTES in eroscripts-scout-lib.mjs).
pub const STEM_BYTES: usize = 180;
/// eroscripts:scout's downloads lock (`SCOUT_LOCKS.fetch` in scripts/eroscripts-scout-lib.mjs).
pub const ERO_FETCH_LOCK: &str = "eroscripts-scout-fetch.lock";

/// How long a post handed to eroscripts:scout waits for another run's downloads.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LockWait {
    /// Between tries.
    pub every: Duration,
    /// In all; then the post is left for later.
    pub max: Duration,
}

/// A try a minute, three hours at most.
pub const LOCK_WAIT: LockWait = LockWait {
    every: Duration::from_secs(60),
    max: Duration::from_secs(3 * 3600),
};

/// The live holder of eroscripts:scout's downloads lock in `user_data`, if any.
fn ero_fetch_holder(user_data: &Path) -> Option<LockHolder> {
    fs::read_to_string(user_data.join(ERO_FETCH_LOCK))
        .ok()
        .and_then(|s| LockHolder::parse(&s))
        .filter(|h| h.holds(host::pid_alive))
}

/// `500 ms`, `60 s`, `5 min`, `3 h`.
fn span(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0 => format!("{} ms", d.as_millis()),
        1..120 => format!("{s} s"),
        _ if s.is_multiple_of(3600) => format!("{} h", s / 3600),
        _ => format!("{} min", s / 60),
    }
}

/// Run `attempt` (eroscripts:scout `--fetch`) again while it exits 2 and another run holds
/// `<user_data>/eroscripts-scout-fetch.lock` (a live pid): every `wait.every`, a line each,
/// for `wait.max` at most. Its last exit code. `out` is flushed before each attempt (the
/// child writes to the same stdout).
pub fn while_locked(
    user_data: &Path,
    wait: LockWait,
    out: &mut dyn Write,
    mut attempt: impl FnMut() -> Result<i32, String>,
) -> Result<i32, String> {
    let mut waited = Duration::ZERO;
    loop {
        out.flush().map_err(io)?;
        let code = attempt()?;
        if code != 2 {
            return Ok(code);
        }
        let Some(holder) = ero_fetch_holder(user_data) else {
            return Ok(code);
        };
        if waited >= wait.max || wait.every.is_zero() {
            writeln!(
                out,
                "  another eroscripts:scout run ({holder}) still holds {ERO_FETCH_LOCK} after {}",
                span(waited)
            )
            .map_err(io)?;
            return Ok(code);
        }
        writeln!(
            out,
            "  another eroscripts:scout run ({holder}) holds {ERO_FETCH_LOCK}: trying again in {} (waited {} of {})",
            span(wait.every),
            span(waited),
            span(wait.max)
        )
        .map_err(io)?;
        std::thread::sleep(wait.every);
        waited += wait.every;
    }
}

/// Run a command line with sh in `repo` (stdin closed); its exit code.
fn sh(cmd: &str, repo: &Path) -> Result<i32, String> {
    let status = Command::new("/bin/sh")
        .arg("-c")
        .arg(cmd)
        .current_dir(repo)
        .stdin(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("can't run {cmd}: {e}"))?;
    Ok(status.code().unwrap_or(1))
}

/// The repo the npm scripts run in: the working directory under `npm run`, else this
/// crate's checkout.
fn repo_root() -> PathBuf {
    if Path::new("scripts/upgrade-multi-axis.mjs").is_file() {
        PathBuf::from(".")
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }
}

/// The EroScripts topic of an SLR queue item that is a post (`eroscripts:<id>`, or a
/// creator's `creators:eroscripts:<id>`).
fn post_topic(item: &Item) -> Option<u64> {
    match item.source {
        "eroscripts" => item.id.parse().ok(),
        "creators" => item.id.strip_prefix("eroscripts:")?.parse().ok(),
        _ => None,
    }
}

/// The scene ids swiped either way (the deck shows neither again).
pub fn swiped(user_data: &Path) -> Result<Vec<u64>, String> {
    swipe_ids(user_data, |_| true)
}

fn swipe_ids(user_data: &Path, keep: impl Fn(&Value) -> bool) -> Result<Vec<u64>, String> {
    let path = user_data.join(SWIPES_FILE);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let v: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{} is not a swipes file ({e})", path.display()))?;
    let mut ids: Vec<u64> = v["swipes"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, s)| keep(s))
        .filter_map(|(id, _)| id.parse().ok())
        .collect();
    ids.sort_unstable();
    Ok(ids)
}

/// The file-name suffix the headset reads the projection from
/// (`slrVrSuffix` in scripts/slr-host.mjs): `screenType` 6 `_MKX200`, 7
/// `_MKX220`, 8 `_VRCA220`, 10 `_RF52`, 9 / 11 `_FISHEYE190`; flat (3 or
/// `isFlatScreenType`) none; otherwise equirectangular, 360 for a sphere
/// (5) or a 360° view angle, else 180, laid out by `stereomode`: `_180_LR`,
/// `_180_TB`, `_MONO180`.
pub fn vr_suffix(d: &Value) -> String {
    let screen = d["screenType"].as_u64().unwrap_or(0);
    if d["isFlatScreenType"].as_bool() == Some(true) || screen == 3 {
        return String::new();
    }
    let fixed = match screen {
        6 => "_MKX200",
        7 => "_MKX220",
        8 => "_VRCA220",
        10 => "_RF52",
        9 | 11 => "_FISHEYE190",
        _ => "",
    };
    if !fixed.is_empty() {
        return fixed.to_string();
    }
    let angle = if screen == 5 || d["viewAngle"].as_f64().is_some_and(|a| a >= 360.0) {
        360
    } else {
        180
    };
    let mode = d["stereomode"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if mode == "mono" {
        format!("_MONO{angle}")
    } else if mode.starts_with("tb") || mode.starts_with("ou") {
        format!("_{angle}_TB")
    } else {
        format!("_{angle}_LR")
    }
}

/// A name part safe on any volume: `/ \ : * ? " < > |` removed, whitespace
/// collapsed, trimmed.
pub fn safe_name(s: &str) -> String {
    let kept: String = s
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    kept.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `<Performers> - <Title> (<Studio>)`: performers joined by `, ` (the
/// studio when there are none; `SexLikeReal` without a studio), dropped
/// from the end while the stem is over STEM_BYTES (one always stays), then
/// cut to STEM_BYTES on a character boundary without a trailing
/// ` -–—,;.(` or whitespace; an empty title is `Scene`
/// (`slrSceneName` in scripts/slr-host.mjs). The VR suffix goes after it.
pub fn stem(performers: &[String], title: &str, studio: Option<&str>) -> String {
    let title = Some(safe_name(title))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Scene".into());
    let studio = studio.map(safe_name).filter(|s| !s.is_empty());
    let studio = studio.as_deref().unwrap_or("SexLikeReal");
    let mut who: Vec<String> = performers
        .iter()
        .map(|p| safe_name(p))
        .filter(|p| !p.is_empty())
        .collect();
    let make = |who: &[String]| {
        let names = if who.is_empty() {
            studio.to_string()
        } else {
            who.join(", ")
        };
        format!("{names} - {title} ({studio})")
    };
    let mut s = make(&who);
    while s.len() > STEM_BYTES && who.len() > 1 {
        who.pop();
        s = make(&who);
    }
    if s.len() > STEM_BYTES {
        let mut cut = STEM_BYTES;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
        let trimmed = s
            .trim_end_matches(|c: char| {
                c.is_whitespace() || matches!(c, '-' | '–' | '—' | ',' | ';' | '.' | '(')
            })
            .len();
        s.truncate(trimmed);
    }
    s
}

/// The artist folder: the first performer, else the studio.
pub fn artist_folder(performers: &[String], studio: Option<&str>) -> String {
    performers
        .iter()
        .chain(studio.map(str::to_string).as_ref())
        .map(|n| safe_name(n))
        .find(|n| !n.is_empty())
        .unwrap_or_else(|| "SexLikeReal".into())
}

/// One of SLR's download options for a video.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoOption {
    /// `maxResolution`, `optimalResolution`, `original`, `trailer`.
    pub kind: String,
    pub height: Option<u64>,
    pub width: Option<u64>,
    pub size: Option<u64>,
    pub codec: Option<String>,
    /// Offered with the subscription (not only through a purchase).
    pub downloadable: bool,
}

/// The options of a `download-options` answer (`data.options`: a list of
/// `{type, …}`, or an object keyed by type).
pub fn parse_options(v: &Value) -> Vec<VideoOption> {
    let one = |kind: &str, o: &Value| VideoOption {
        kind: kind.to_string(),
        height: o["height"].as_u64(),
        width: o["width"].as_u64(),
        size: o["size"].as_u64(),
        codec: o["codec"].as_str().map(str::to_string),
        downloadable: o["isDownloadable"].as_bool() != Some(false)
            && o["isAvailableThroughPurchase"].as_bool() != Some(true),
    };
    let options = &v["data"]["options"];
    match options {
        Value::Array(list) => list
            .iter()
            .filter_map(|o| Some(one(o["type"].as_str()?, o)))
            .collect(),
        Value::Object(map) => map
            .iter()
            .filter(|(_, o)| o.is_object())
            .map(|(k, o)| one(k, o))
            .collect(),
        _ => Vec::new(),
    }
}

/// The option to download: `maxResolution` when its height is within the
/// cap (VR or flat), else `optimalResolution` within it; never the trailer
/// or the original.
pub fn choose(options: &[VideoOption], vr: bool, caps: &VideoCaps) -> Result<VideoOption, String> {
    let cap = if vr {
        caps.vr_max_height
    } else {
        caps.flat_max_height
    };
    let get = |kind: &str| options.iter().find(|o| o.kind == kind && o.downloadable);
    if let Some(o) = get("maxResolution").filter(|o| o.height.is_some_and(|h| h <= cap)) {
        return Ok(o.clone());
    }
    match get("optimalResolution") {
        Some(o) if o.height.is_none_or(|h| h <= cap) => Ok(o.clone()),
        Some(o) => Err(format!(
            "no download within the {cap}p cap (optimal is {}p)",
            o.height.unwrap_or(0)
        )),
        None => Err("SLR offers no maxResolution / optimalResolution download".into()),
    }
}

/// Where the script comes from.
#[derive(Debug, Clone, PartialEq)]
pub enum ScriptPlan {
    /// A free EroScripts post's stroke script and its axis companions.
    Forum {
        topic_id: u64,
        main: Attachment,
        companions: Vec<(&'static str, Attachment)>,
    },
    /// An SLR script by id.
    Slr { script_id: u64, ai: bool },
}

impl ScriptPlan {
    pub fn source(&self) -> ScriptSource {
        match self {
            ScriptPlan::Forum { .. } => ScriptSource::Eroscripts,
            ScriptPlan::Slr { ai: false, .. } => ScriptSource::SlrHandcrafted,
            ScriptPlan::Slr { ai: true, .. } => ScriptSource::SlrAi,
        }
    }

    fn describe(&self) -> String {
        match self {
            ScriptPlan::Forum {
                topic_id,
                main,
                companions,
            } => {
                let axes: Vec<&str> = companions.iter().map(|(a, _)| *a).collect();
                format!(
                    "EroScripts #{topic_id} \"{}\"{}",
                    main.name,
                    if axes.is_empty() {
                        String::new()
                    } else {
                        format!(" + {}", axes.join(", "))
                    }
                )
            }
            ScriptPlan::Slr { script_id, ai } => format!(
                "SLR {} script #{script_id}",
                if *ai { "AI" } else { "hand-crafted" }
            ),
        }
    }
}

/// SLR's script of a kind in the scene's details: its id.
pub fn slr_script_id(detail: &Value, ai: bool) -> Option<u64> {
    detail["scripts"]
        .as_array()?
        .iter()
        .find(|s| s["scriptAI"].as_bool() == Some(ai))
        .and_then(|s| s["id"].as_u64())
}

/// The order to try script sources in: the scene's own first, then the
/// ones after it.
pub fn source_order(first: ScriptSource) -> Vec<ScriptSource> {
    let all = [
        ScriptSource::Eroscripts,
        ScriptSource::SlrHandcrafted,
        ScriptSource::SlrAi,
    ];
    let at = all.iter().position(|s| *s == first).unwrap_or(0);
    all[at..].to_vec()
}

/// Why a scene's download stops the run or is skipped.
enum Stop {
    /// Skip this scene (reported); `true` when it could come later (a quota).
    Skip(String, bool),
    /// No script to take now (why; `true` when one could come later): the video comes alone.
    NoScript(String, bool),
    /// Stop the run with this exit code.
    Halt(String, i32),
}

/// What became of a scene the run took up.
enum Took {
    /// Downloaded, failed or skipped: counted in the [`Tally`].
    Done,
    /// No script to take now (why).
    NoScript(String),
    /// The run stops.
    Halt,
}

/// What a run did, and its exit code so far.
#[derive(Default)]
struct Tally {
    fetched: usize,
    failed: usize,
    skipped: usize,
    /// Videos that came without their script.
    alone: usize,
    /// Scripts added to videos that came alone earlier.
    scripts: usize,
    code: i32,
}

/// Report why a scene is skipped or stops the run, and count it.
fn stopped(stop: Stop, t: &mut Tally, out: &mut dyn Write) -> Result<Took, String> {
    match stop {
        Stop::Skip(why, later) | Stop::NoScript(why, later) => {
            writeln!(out, "  skipped: {why}").map_err(io)?;
            t.skipped += 1;
            if later {
                t.code = 2;
            }
            Ok(Took::Done)
        }
        Stop::Halt(why, c) => {
            writeln!(out, "  stopped: {why}").map_err(io)?;
            t.code = c;
            Ok(Took::Halt)
        }
    }
}

impl From<NetError> for Stop {
    fn from(e: NetError) -> Stop {
        match e {
            NetError::RateLimited(m) => Stop::Halt(format!("rate limited ({m})"), 2),
            NetError::Failed(m) => Stop::Skip(m, false),
        }
    }
}

impl From<QuotaError> for Stop {
    fn from(e: QuotaError) -> Stop {
        match e {
            QuotaError::NoSession | QuotaError::Expired => Stop::Halt(
                format!(
                    "SLR {}; sign in with npm run slr:scout -- --login",
                    e.message()
                ),
                3,
            ),
            QuotaError::RateLimited(m) => Stop::Halt(format!("rate limited ({m})"), 2),
            QuotaError::Failed(m) => Stop::Skip(m, false),
        }
    }
}

/// Everything a fetch run works with.
pub struct Fetch<'a> {
    pub http: &'a dyn Http,
    pub user_data: &'a Path,
    pub prefs: &'a Prefs,
    pub dry_run: bool,
    pub slr: Pacer,
    pub forum: Pacer,
    /// Canned network (tests): no upgrade run, no rescan, the free space from
    /// `disk::FAKE_FREE_ENV`.
    pub fake: bool,
    /// Runs `eroscripts:scout` for the queue's posts (`npm`).
    pub npm: &'a str,
    /// A handed-over post's wait for another eroscripts:scout run's downloads
    /// ([`LOCK_WAIT`]).
    pub lock_wait: LockWait,
}

struct Ctx {
    token: String,
    quota: Quota,
    cookie: Option<String>,
    other: PathBuf,
    staging: PathBuf,
}

/// A scene ready to download.
struct Planned {
    dir: PathBuf,
    name: String,
    option: VideoOption,
    /// None: the video comes alone.
    script: Option<ScriptPlan>,
}

fn mb(bytes: Option<u64>) -> String {
    bytes.map_or("size unknown".into(), |b| {
        format!("{:.2} GB", b as f64 / 1_073_741_824.0)
    })
}

impl Fetch<'_> {
    /// Run it; returns the exit code.
    pub fn run(&mut self, out: &mut dyn Write) -> Result<i32, String> {
        let file_path = store::file_path(self.user_data);
        let mut file = store::read(&file_path)?.ok_or_else(|| {
            format!(
                "{} doesn't exist yet; run npm run slr:scout first",
                file_path.display()
            )
        })?;
        let queue = scout_report::downloads::load(self.user_data).slr;
        let scenes = queue.iter().filter(|i| i.source == "slr").count();
        let first = queue.iter().filter(|i| i.pinned.is_some()).count();
        writeln!(
            out,
            "SLR queue: {} to fetch ({scenes} scene(s), {} post(s)), {first} put first, then by score.",
            queue.len(),
            queue.len() - scenes
        )
        .map_err(io)?;
        if queue.is_empty() && file.scenes.iter().all(|s| s.script_pending.is_none()) {
            return Ok(0);
        }

        let config = video_tags::config::read_json(self.user_data)?;
        let user = library::from_json(&config);
        let (other, is_source) = library::download_folder(&user.sources, FOLDER)
            .ok_or("config.json lists no library source to put SLR scenes beside")?;
        if !is_source {
            writeln!(
                out,
                "Warning: {} isn't a library source; add it in the app to see these scenes.",
                other.display()
            )
            .map_err(io)?;
        }
        let staging = other
            .parent()
            .map_or_else(|| other.join("_staging"), |p| p.join("_staging"));
        let now = timefmt::now_iso();
        let session = quota::session_token(self.http, self.user_data)
            .and_then(|token| Ok((quota::overview(self.http, &token, &now)?, token)));
        let (quota, token) = match session {
            Ok(q) => q,
            Err(e) => {
                let (msg, code) = match Stop::from(e) {
                    Stop::Halt(m, c) => (m, c),
                    Stop::Skip(m, _) | Stop::NoScript(m, _) => (m, 1),
                };
                writeln!(out, "Nothing fetched: {msg}.").map_err(io)?;
                return Ok(code);
            }
        };
        writeln!(
            out,
            "Quota: videos {}/{}, hand-crafted scripts {}/{}, AI scripts {}/{} left.",
            quota.videos.remaining,
            quota.videos.total,
            quota.scripts.remaining,
            quota.scripts.total,
            quota.ai_scripts.remaining,
            quota.ai_scripts.total
        )
        .map_err(io)?;
        // The SLR tab shows the file's quota: keep it as fresh as this read.
        if !self.dry_run {
            file.quota = Some(quota.clone());
            file.quota_error = None;
            store::write(self.user_data, &file)?;
        }
        let mut ctx = Ctx {
            token,
            quota,
            cookie: forum::session_cookie(&config),
            other,
            staging,
        };
        let mut t = Tally::default();
        let mut halted = self.late_scripts(&mut ctx, &mut file, &mut t, out)?;
        // Scenes with no script to take now (why): their video alone, after the rest.
        let mut alone: Vec<(Scene, String)> = Vec::new();
        for item in queue {
            if halted {
                break;
            }
            if let Some(topic) = post_topic(&item) {
                let title = item.title.as_deref().unwrap_or("");
                writeln!(out, "EroScripts #{topic} {title}").map_err(io)?;
                if ctx.quota.videos.remaining <= 0 {
                    writeln!(out, "  stopped: the weekly video download quota is used up")
                        .map_err(io)?;
                    t.code = 2;
                    halted = true;
                    continue;
                }
                let c = self.hand_over(topic, out)?;
                if self.dry_run {
                    ctx.quota.videos.remaining -= 1;
                    continue;
                }
                // eroscripts:scout spent the quota out of process: read what's left.
                match quota::overview(self.http, &ctx.token, &timefmt::now_iso()) {
                    Ok(q) => ctx.quota = q,
                    Err(_) if c == 0 => ctx.quota.videos.remaining -= 1,
                    Err(_) => {}
                }
                file.quota = Some(ctx.quota.clone());
                store::write(self.user_data, &file)?;
                match c {
                    0 => {
                        t.fetched += 1;
                        writeln!(out, "  ✓ fetched").map_err(io)?;
                    }
                    2 => {
                        writeln!(out, "  left for later (exit 2)").map_err(io)?;
                        t.skipped += 1;
                        t.code = 2;
                    }
                    3 => {
                        writeln!(out, "  stopped: not logged in (exit 3)").map_err(io)?;
                        t.code = 3;
                        halted = true;
                    }
                    c => {
                        writeln!(out, "  ✗ eroscripts:scout exit {c}").map_err(io)?;
                        t.failed += 1;
                    }
                }
                continue;
            }
            let Ok(id) = item.id.parse::<u64>() else {
                continue;
            };
            let Some(scene) = file
                .scenes
                .iter()
                .find(|s| s.id == id && s.fetched_at.is_none())
                .cloned()
            else {
                continue;
            };
            match self.take(&scene, None, &mut ctx, &mut file, &mut t, out)? {
                Took::Done => {}
                Took::NoScript(why) => alone.push((scene, why)),
                Took::Halt => halted = true,
            }
        }
        if !halted && !alone.is_empty() {
            self.videos_alone(alone, &mut ctx, &mut file, &mut t, out)?;
        }
        if self.dry_run {
            writeln!(out, "Dry run: nothing downloaded.").map_err(io)?;
        } else {
            let mut line = format!(
                "Fetched {}, {} failed, {} skipped.",
                t.fetched, t.failed, t.skipped
            );
            if t.alone > 0 {
                line += &format!(" {} video(s) came without a script yet.", t.alone);
            }
            if t.scripts > 0 {
                line += &format!(" {} script(s) added to earlier videos.", t.scripts);
            }
            writeln!(out, "{line}").map_err(io)?;
        }
        if t.fetched + t.alone + t.scripts > 0 {
            self.rescan(&config, out)?;
        }
        Ok(if t.failed > 0 { 1 } else { t.code })
    }

    /// Scripts for the videos that came alone (`Scene::script_pending`), best score first,
    /// before the queue: a monthly SLR script goes to a video that is already here. True
    /// when the run must stop.
    fn late_scripts(
        &mut self,
        ctx: &mut Ctx,
        file: &mut ScoutFile,
        t: &mut Tally,
        out: &mut dyn Write,
    ) -> Result<bool, String> {
        let pending: Vec<Scene> = file
            .scenes
            .iter()
            .filter(|s| s.script_pending.is_some())
            .cloned()
            .collect();
        for scene in pending {
            let video = PathBuf::from(scene.script_pending.as_deref().unwrap_or_default());
            writeln!(out, "#{} {} (script for its video)", scene.id, scene.title).map_err(io)?;
            let done = |file: &mut ScoutFile, quota: &Quota| {
                if let Some(s) = file.scenes.iter_mut().find(|s| s.id == scene.id) {
                    s.script_pending = None;
                }
                file.quota = Some(Quota {
                    checked_at: timefmt::now_iso(),
                    ..quota.clone()
                });
                store::write(self.user_data, file)
            };
            let (Some(dir), Some(stem)) = (
                video.parent().filter(|_| video.is_file()),
                video.file_stem().and_then(|s| s.to_str()),
            ) else {
                // Deleted since (rated down): nothing to script.
                writeln!(out, "  the video is gone: no script taken").map_err(io)?;
                if !self.dry_run {
                    done(file, &ctx.quota)?;
                }
                continue;
            };
            let script = match slr::detail(self.http, &mut self.slr, &scene.label) {
                Ok(detail) => self.plan_script(&scene, &detail, ctx),
                Err(e) => Err(Stop::from(e)),
            };
            let script = match script {
                Ok(s) => s,
                Err(Stop::NoScript(why, _)) => {
                    writeln!(out, "  still none: {why}").map_err(io)?;
                    t.code = 2;
                    continue;
                }
                Err(stop) => match stopped(stop, t, out)? {
                    Took::Halt => return Ok(true),
                    _ => continue,
                },
            };
            writeln!(out, "  script: {}", script.describe()).map_err(io)?;
            spend(&mut ctx.quota, &script);
            if self.dry_run {
                continue;
            }
            match self.download_script(&script, dir, stem, ctx) {
                Ok(()) => {
                    sidecar_script(dir, &script)?;
                    done(file, &ctx.quota)?;
                    self.upgrade(dir, out)?;
                    t.scripts += 1;
                    writeln!(out, "  ✓ script added").map_err(io)?;
                }
                Err(Stop::Halt(why, c)) => {
                    writeln!(out, "  stopped: {why}").map_err(io)?;
                    t.code = c;
                    return Ok(true);
                }
                Err(Stop::Skip(why, _) | Stop::NoScript(why, _)) => {
                    writeln!(out, "  ✗ {why}").map_err(io)?;
                    t.failed += 1;
                }
            }
        }
        Ok(false)
    }

    /// The queue's scenes with no script to take now: the video alone, in the queue's order,
    /// while the drive keeps its spare room ([`disk::gate_spare`]).
    fn videos_alone(
        &mut self,
        alone: Vec<(Scene, String)>,
        ctx: &mut Ctx,
        file: &mut ScoutFile,
        t: &mut Tally,
        out: &mut dyn Write,
    ) -> Result<(), String> {
        // Under the spare line already: not one request for them.
        if let Err(why) = disk::verdict(&ctx.other, None, self.fake, true) {
            writeln!(
                out,
                "{} video(s) without a script yet wait: {why}.",
                alone.len()
            )
            .map_err(io)?;
            t.skipped += alone.len();
            t.code = 2;
            return Ok(());
        }
        for (scene, why) in alone {
            if let Took::Halt = self.take(&scene, Some(&why), ctx, file, t, out)? {
                break;
            }
        }
        Ok(())
    }

    /// One scene of the queue: plan it, check the drive, download and record it. `alone`:
    /// its video without a script (why it has none), keeping the drive's spare room.
    fn take(
        &mut self,
        scene: &Scene,
        alone: Option<&str>,
        ctx: &mut Ctx,
        file: &mut ScoutFile,
        t: &mut Tally,
        out: &mut dyn Write,
    ) -> Result<Took, String> {
        let id = scene.id;
        let only = if alone.is_some() { " (video only)" } else { "" };
        writeln!(out, "#{id} {}{only}", scene.title).map_err(io)?;
        let planned = match self.plan(scene, ctx, alone.is_none()) {
            Ok(p) => p,
            Err(Stop::NoScript(why, _)) => {
                writeln!(
                    out,
                    "  no script to take now ({why}): the video alone, after the rest"
                )
                .map_err(io)?;
                return Ok(Took::NoScript(why));
            }
            Err(stop) => return stopped(stop, t, out),
        };
        writeln!(
            out,
            "  video: {} {}p {}{} → {}",
            planned.option.kind,
            planned.option.height.unwrap_or(0),
            mb(planned.option.size),
            planned
                .option
                .codec
                .as_deref()
                .map_or(String::new(), |c| format!(" {c}")),
            planned.dir.join(&planned.name).display()
        )
        .map_err(io)?;
        match &planned.script {
            Some(s) => writeln!(out, "  script: {}", s.describe()),
            None => writeln!(out, "  script: later ({})", alone.unwrap_or_default()),
        }
        .map_err(io)?;
        // Room on the drive for the video (none needed when it's there already).
        let there = planned.option.size.is_some()
            && fs::metadata(planned.dir.join(&planned.name))
                .map(|m| m.len())
                .ok()
                == planned.option.size;
        let gate = if alone.is_some() {
            disk::gate_spare
        } else {
            disk::gate
        };
        if !there
            && !gate(
                &ctx.other,
                planned.option.size,
                self.fake,
                self.dry_run,
                out,
            )
            .map_err(io)?
        {
            t.skipped += 1;
            t.code = 2;
            return Ok(Took::Done);
        }
        if let Some(s) = &planned.script {
            spend(&mut ctx.quota, s);
        }
        ctx.quota.videos.remaining -= 1;
        if self.dry_run {
            return Ok(Took::Done);
        }
        match self.download(scene, &planned, ctx, out) {
            Ok(()) => {
                let at = timefmt::now_iso();
                if let Some(s) = file.scenes.iter_mut().find(|s| s.id == id) {
                    s.fetched_at = Some(at.clone());
                    s.script_pending = planned
                        .script
                        .is_none()
                        .then(|| planned.dir.join(&planned.name).display().to_string());
                }
                // What's left after this download (the video count as SLR answered it).
                file.quota = Some(Quota {
                    checked_at: at.clone(),
                    ..ctx.quota.clone()
                });
                write_sidecar(scene, &planned, &at)?;
                store::write(self.user_data, file)?;
                if planned.script.is_some() {
                    self.upgrade(&planned.dir, out)?;
                    t.fetched += 1;
                    writeln!(out, "  ✓ fetched").map_err(io)?;
                } else {
                    t.alone += 1;
                    t.code = 2;
                    writeln!(out, "  ✓ video fetched; its script comes later").map_err(io)?;
                }
                Ok(Took::Done)
            }
            Err(Stop::Halt(why, c)) => {
                writeln!(out, "  stopped: {why}").map_err(io)?;
                t.code = c;
                Ok(Took::Halt)
            }
            Err(Stop::Skip(why, _) | Stop::NoScript(why, _)) => {
                writeln!(out, "  ✗ {why}").map_err(io)?;
                t.failed += 1;
                Ok(Took::Done)
            }
        }
    }

    /// Hand an SLR-hosted EroScripts post to `eroscripts:scout` (`--add` first when it isn't on
    /// the waiting list); its exit code. While another run holds the downloads lock the fetch
    /// is tried again ([`while_locked`]). A dry run prints the commands.
    fn hand_over(&self, topic: u64, out: &mut dyn Write) -> Result<i32, String> {
        let mut problems = Vec::new();
        let waiting = scout_report::report::read_json(
            self.user_data,
            scout_report::report::WAITING_FILE,
            &mut problems,
        );
        let user_data = self.user_data.display();
        let base = format!(
            "{} run -s eroscripts:scout -- --user-data '{user_data}'",
            self.npm
        );
        if !scout_report::deck::is_waiting(&waiting, topic) {
            let add = format!("{base} --add {topic}");
            if self.dry_run {
                writeln!(out, "  would run: {add}").map_err(io)?;
            } else {
                out.flush().map_err(io)?;
                let c = sh(&add, &repo_root())?;
                if c != 0 {
                    return Ok(c);
                }
            }
        }
        let fetch = format!("{base} --fetch --ids {topic} --slr");
        if self.dry_run {
            writeln!(out, "  would run: {fetch}").map_err(io)?;
            return Ok(0);
        }
        let repo = repo_root();
        while_locked(self.user_data, self.lock_wait, out, || sh(&fetch, &repo))
    }

    /// Re-read the scene, pick its script (`with_script`) and video download; no download
    /// request.
    fn plan(&mut self, scene: &Scene, ctx: &mut Ctx, with_script: bool) -> Result<Planned, Stop> {
        if ctx.quota.videos.remaining <= 0 {
            return Err(Stop::Halt(
                "the weekly video download quota is used up".into(),
                2,
            ));
        }
        let detail = slr::detail(self.http, &mut self.slr, &scene.label)?;
        let script = match with_script {
            true => Some(self.plan_script(scene, &detail, ctx)?),
            false => None,
        };
        let caps = &self.prefs.video_caps;
        if let Some(fps) = detail["fps"].as_f64().filter(|f| *f > caps.vr_max_fps) {
            return Err(Stop::Skip(
                format!("{fps} fps, over the {} fps cap", caps.vr_max_fps),
                false,
            ));
        }
        self.slr.wait();
        let options = quota::authed_json(
            self.http,
            &quota::authed(
                format!("{API}/content/v1/videos/{}/download-options", scene.id),
                &ctx.token,
            ),
            "download options",
        )?;
        let option = choose(&parse_options(&options), scene.vr, caps)
            .map_err(|why| Stop::Skip(why, false))?;
        let stem = stem(&scene.actors, &scene.title, scene.studio.as_deref());
        let name = format!("{stem}{}", vr_suffix(&detail));
        let dir = ctx
            .other
            .join(artist_folder(&scene.actors, scene.studio.as_deref()))
            .join(&name);
        Ok(Planned {
            dir,
            name: format!("{name}.mp4"),
            option,
            script,
        })
    }

    fn plan_script(
        &mut self,
        scene: &Scene,
        detail: &Value,
        ctx: &Ctx,
    ) -> Result<ScriptPlan, Stop> {
        let Some(first) = scene.script_source.or_else(|| store::script_source(scene)) else {
            return Err(Stop::NoScript("no script source".into(), false));
        };
        let mut why = Vec::new();
        let mut later = false;
        for source in source_order(first) {
            match source {
                ScriptSource::Eroscripts => {
                    let topic = scene.handmade.iter().find_map(|h| match h {
                        Handmade::Eroscripts {
                            topic_id,
                            free: true,
                            ..
                        } => Some(*topic_id),
                        _ => None,
                    });
                    let (Some(topic_id), Some(cookie)) = (topic, ctx.cookie.as_deref()) else {
                        if topic.is_some() {
                            why.push("no EroScripts session in config.json".to_string());
                        }
                        continue;
                    };
                    let scripts =
                        forum::topic_scripts(self.http, &mut self.forum, cookie, topic_id)?;
                    match forum::pick_scripts(&scripts, &scene.title) {
                        Some((main, companions)) => {
                            return Ok(ScriptPlan::Forum {
                                topic_id,
                                main: main.clone(),
                                companions: companions
                                    .into_iter()
                                    .map(|(a, x)| (a, x.clone()))
                                    .collect(),
                            });
                        }
                        None => why.push(format!(
                            "EroScripts #{topic_id} has no .funscript attachment for this scene"
                        )),
                    }
                }
                ScriptSource::SlrHandcrafted | ScriptSource::SlrAi => {
                    let ai = source == ScriptSource::SlrAi;
                    let Some(script_id) = slr_script_id(detail, ai) else {
                        continue;
                    };
                    let left = if ai {
                        ctx.quota.ai_scripts.remaining
                    } else {
                        ctx.quota.scripts.remaining
                    };
                    if left <= 0 {
                        why.push(format!(
                            "the monthly {} script quota is used up",
                            if ai { "AI" } else { "hand-crafted" }
                        ));
                        later = true;
                        continue;
                    }
                    return Ok(ScriptPlan::Slr { script_id, ai });
                }
            }
        }
        if why.is_empty() {
            why.push("no script source".into());
        }
        Err(Stop::NoScript(why.join("; "), later))
    }

    fn download(
        &mut self,
        scene: &Scene,
        p: &Planned,
        ctx: &mut Ctx,
        out: &mut dyn Write,
    ) -> Result<(), Stop> {
        let fail = |what: &str, e: std::io::Error| Stop::Skip(format!("{what}: {e}"), false);
        let video = p.dir.join(&p.name);
        let have = fs::metadata(&video).map(|m| m.len()).ok();
        if have.is_some() && have == p.option.size {
            let _ = writeln!(out, "  video already there");
        } else {
            self.slr.wait();
            let v = quota::authed_json(
                self.http,
                &quota::authed(
                    format!(
                        "{API}/content/v1/videos/{}/download?type={}",
                        scene.id, p.option.kind
                    ),
                    &ctx.token,
                ),
                "video download",
            )?;
            let url = v["data"]["url"]
                .as_str()
                .or_else(|| v["file"]["url"].as_str())
                .ok_or_else(|| Stop::Skip("SLR gave no download URL".into(), false))?;
            if let Some(n) = v["data"]["availableDownloadsCount"].as_i64() {
                ctx.quota.videos.remaining = n;
            }
            fs::create_dir_all(&ctx.staging).map_err(|e| fail("staging", e))?;
            let part = ctx.staging.join(format!("{}.part", p.name));
            let _ = writeln!(out, "  downloading {} ...", mb(p.option.size));
            self.http
                .download(&crate::http::Request::get(url), &part)
                .map_err(|e| Stop::Skip(format!("video download: {e}"), false))?;
            fs::create_dir_all(&p.dir).map_err(|e| fail("scene folder", e))?;
            move_file(&part, &video).map_err(|e| fail("moving the video", e))?;
        }
        if let Some(script) = &p.script {
            self.download_script(script, &p.dir, p.name.trim_end_matches(".mp4"), ctx)?;
        }
        Ok(())
    }

    /// Put `script` beside the video `<dir>/<stem>.mp4`.
    fn download_script(
        &mut self,
        script: &ScriptPlan,
        dir: &Path,
        stem: &str,
        ctx: &Ctx,
    ) -> Result<(), Stop> {
        let fail = |what: &str, e: std::io::Error| Stop::Skip(format!("{what}: {e}"), false);
        match script {
            ScriptPlan::Forum {
                main, companions, ..
            } => {
                let cookie = ctx.cookie.clone().unwrap_or_default();
                forum::download_upload(
                    self.http,
                    &mut self.forum,
                    &cookie,
                    &main.url,
                    &dir.join(format!("{stem}.funscript")),
                )?;
                for (axis, a) in companions {
                    forum::download_upload(
                        self.http,
                        &mut self.forum,
                        &cookie,
                        &a.url,
                        &dir.join(format!("{stem}.{axis}.funscript")),
                    )?;
                }
            }
            ScriptPlan::Slr { script_id, .. } => {
                self.slr.wait();
                let v = quota::authed_json(
                    self.http,
                    &quota::authed(
                        format!("{API}/content/v1/scripts/{script_id}/download"),
                        &ctx.token,
                    ),
                    "script download",
                )?;
                let link = v["data"]["link"]
                    .as_str()
                    .ok_or_else(|| Stop::Skip("SLR gave no script link".into(), false))?;
                fs::create_dir_all(&ctx.staging).map_err(|e| fail("staging", e))?;
                let part = ctx.staging.join(format!("{stem}.script.part"));
                self.http
                    .download(&crate::http::Request::get(link), &part)
                    .map_err(|e| Stop::Skip(format!("script download: {e}"), false))?;
                let placed = place_script(&part, dir, stem, &ctx.staging);
                let _ = fs::remove_file(&part);
                placed.map_err(|e| Stop::Skip(e, false))?;
            }
        }
        Ok(())
    }

    /// Generated twist / roll / pitch for the new scene (hand-made axes win).
    fn upgrade(&self, dir: &Path, out: &mut dyn Write) -> Result<(), String> {
        if self.fake {
            return Ok(());
        }
        let script = repo_root().join("scripts/upgrade-multi-axis.mjs");
        let status = Command::new("node")
            .arg(&script)
            .arg(dir)
            .stdout(std::process::Stdio::null())
            .status();
        match status {
            Ok(s) if s.success() => Ok(()),
            Ok(s) => writeln!(
                out,
                "  generated axes failed ({s}); run npm run upgrade:axes"
            )
            .map_err(io),
            Err(e) => writeln!(out, "  generated axes not run: {e}").map_err(io),
        }
    }

    fn rescan(&self, config: &Value, out: &mut dyn Write) -> Result<(), String> {
        if self.fake {
            return writeln!(out, "Rescan not requested (canned network).").map_err(io);
        }
        let port = video_tags::config::from_json(self.user_data, config)
            .map(|c| c.backend_port)
            .unwrap_or(video_tags::config::DEFAULT_BACKEND_PORT);
        let base = format!("http://127.0.0.1:{port}");
        match video_tags::rescan::request_rescan(&base, video_tags::rescan::TIMEOUT) {
            Ok(_) => writeln!(out, "Asked the app to rescan ({base}).").map_err(io),
            Err(e) => writeln!(
                out,
                "The app wasn't asked to rescan ({e}); it picks the scenes up at its next scan."
            )
            .map_err(io),
        }
    }
}

/// Count a planned script against its quota.
fn spend(quota: &mut Quota, script: &ScriptPlan) {
    match script {
        ScriptPlan::Slr { ai: true, .. } => quota.ai_scripts.remaining -= 1,
        ScriptPlan::Slr { ai: false, .. } => quota.scripts.remaining -= 1,
        ScriptPlan::Forum { .. } => {}
    }
}

/// Rename, or copy and remove across volumes.
pub fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    fs::copy(from, to)?;
    fs::remove_file(from)
}

/// Put a downloaded SLR script in the scene folder as `<stem>.funscript`:
/// a funscript as is; a zip's scripts by their axis (stroke →
/// `<stem>.funscript`, `x.twist.funscript` → `<stem>.twist.funscript`).
pub fn place_script(file: &Path, dir: &Path, stem: &str, staging: &Path) -> Result<(), String> {
    let bytes = fs::read(file).map_err(|e| format!("script: {e}"))?;
    if bytes.starts_with(b"PK") {
        let tmp = staging.join(format!("{stem}.unzip"));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| format!("script: {e}"))?;
        let ok = Command::new("unzip")
            .args(["-o", "-j", "-q"])
            .arg(file)
            .arg("*.funscript")
            .arg("-d")
            .arg(&tmp)
            .status()
            .is_ok_and(|s| s.success());
        let mut placed = 0;
        if ok {
            let mut names: Vec<String> = fs::read_dir(&tmp)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| !n.starts_with('.'))
                .collect();
            names.sort();
            for n in names {
                let Some((_, axis)) = forum::script_axis(&n) else {
                    continue;
                };
                let to = match axis {
                    Some(a) => dir.join(format!("{stem}.{a}.funscript")),
                    None => dir.join(format!("{stem}.funscript")),
                };
                if !to.exists() && fs::rename(tmp.join(&n), &to).is_ok() {
                    placed += 1;
                }
            }
        }
        let _ = fs::remove_dir_all(&tmp);
        return if placed > 0 && dir.join(format!("{stem}.funscript")).exists() {
            Ok(())
        } else {
            Err("SLR's script archive holds no stroke .funscript".into())
        };
    }
    let v: Value =
        serde_json::from_slice(&bytes).map_err(|_| "SLR's script isn't a funscript".to_string())?;
    if !v["actions"].is_array() {
        return Err("SLR's script isn't a funscript (no actions)".into());
    }
    fs::write(dir.join(format!("{stem}.funscript")), &bytes).map_err(|e| format!("script: {e}"))
}

/// The sidecar's `script` for a plan.
fn script_json(script: &ScriptPlan) -> Value {
    match script {
        ScriptPlan::Forum { topic_id, main, .. } => {
            json!({"topicId": topic_id, "url": format!("{}/t/{topic_id}", forum::FORUM), "file": main.name})
        }
        ScriptPlan::Slr { script_id, ai } => json!({"scriptId": script_id, "ai": ai}),
    }
}

fn write_json(path: &Path, v: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    fs::write(path, text + "\n").map_err(|e| format!("{}: {e}", path.display()))
}

fn write_sidecar(scene: &Scene, p: &Planned, at: &str) -> Result<(), String> {
    let v = json!({
        "sceneId": scene.id,
        "url": scene.url,
        "title": scene.title,
        "studio": scene.studio,
        "performers": scene.actors,
        "file": p.name,
        "scriptSource": p.script.as_ref().map(ScriptPlan::source),
        "script": p.script.as_ref().map(script_json),
        "video": {"type": p.option.kind, "height": p.option.height, "size": p.option.size},
        "fetchedAt": at,
    });
    write_json(&p.dir.join(SIDECAR), &v)
}

/// Note the script a video that came alone got later in its sidecar.
fn sidecar_script(dir: &Path, script: &ScriptPlan) -> Result<(), String> {
    let path = dir.join(SIDECAR);
    let mut v: Value = fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| json!({}));
    v["scriptSource"] = json!(script.source());
    v["script"] = script_json(script);
    write_json(&path, &v)
}

fn io(e: std::io::Error) -> String {
    format!("output: {e}")
}

/// Carry `fetchedAt` and `scriptPending` over from the previous file.
pub fn keep_fetched(previous: Option<&ScoutFile>, scenes: &mut [Scene]) {
    let Some(p) = previous else { return };
    for s in scenes {
        if let Some(old) = p.scenes.iter().find(|o| o.id == s.id) {
            s.fetched_at = old.fetched_at.clone();
            s.script_pending = old.script_pending.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caps() -> VideoCaps {
        crate::prefs::load().unwrap().video_caps
    }

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_handed_over_post_waits_while_another_run_downloads() {
        let dir = std::env::temp_dir().join(format!("slr-scout-lock-wait-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let lock = dir.join(ERO_FETCH_LOCK);
        let me = std::process::id().to_string();
        let wait = LockWait {
            every: Duration::from_millis(5),
            max: Duration::from_millis(50),
        };

        // A live pid holds the lock for two tries; the third gets through.
        fs::write(&lock, &me).unwrap();
        let mut tries = 0;
        let mut out = Vec::new();
        let code = while_locked(&dir, wait, &mut out, || {
            tries += 1;
            if tries < 3 {
                return Ok(2);
            }
            fs::remove_file(&lock).unwrap();
            Ok(0)
        })
        .unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!((code, tries), (0, 3), "{text}");
        assert_eq!(
            text.matches(&format!(
                "another eroscripts:scout run (pid {me}) holds eroscripts-scout-fetch.lock: trying again in 5 ms"
            ))
            .count(),
            2,
            "{text}"
        );

        // Held all along: left for later once the wait is over.
        fs::write(&lock, &me).unwrap();
        let mut tries = 0;
        let mut out = Vec::new();
        let code = while_locked(&dir, wait, &mut out, || {
            tries += 1;
            Ok(2)
        })
        .unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!((code, tries), (2, 11), "{text}");
        assert!(
            text.ends_with("still holds eroscripts-scout-fetch.lock after 50 ms\n"),
            "{text}"
        );

        // A dead pid's lock, or none: exit 2 stands at once; other codes too.
        for (holder, exit) in [(Some("4294967295"), 2), (None, 2), (Some(me.as_str()), 1)] {
            match holder {
                Some(pid) => fs::write(&lock, pid).unwrap(),
                None => {
                    let _ = fs::remove_file(&lock);
                }
            }
            let mut tries = 0;
            let mut out = Vec::new();
            let code = while_locked(&dir, wait, &mut out, || {
                tries += 1;
                Ok(exit)
            })
            .unwrap();
            assert_eq!((code, tries, out.len()), (exit, 1, 0), "{holder:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spans_read_naturally() {
        assert_eq!(span(Duration::from_millis(20)), "20 ms");
        assert_eq!(span(Duration::from_secs(60)), "60 s");
        assert_eq!(span(Duration::from_secs(300)), "5 min");
        assert_eq!(span(LOCK_WAIT.max), "3 h");
    }

    #[test]
    fn names_the_vr_projection() {
        let d = |v: Value| vr_suffix(&v);
        assert_eq!(
            d(json!({"projection": 0, "screenType": 0, "viewAngle": 180, "stereomode": "sbs2l"})),
            "_180_LR"
        );
        assert_eq!(
            d(json!({"screenType": 11, "viewAngle": 190, "stereomode": "sbs2l"})),
            "_FISHEYE190"
        );
        assert_eq!(d(json!({"screenType": 9})), "_FISHEYE190");
        assert_eq!(d(json!({"screenType": 6, "viewAngle": 200})), "_MKX200");
        assert_eq!(d(json!({"screenType": 7})), "_MKX220");
        assert_eq!(d(json!({"screenType": 8})), "_VRCA220");
        assert_eq!(d(json!({"screenType": 10})), "_RF52");
        assert_eq!(d(json!({"screenType": 5, "stereomode": "tb"})), "_360_TB");
        assert_eq!(
            d(json!({"screenType": 4, "viewAngle": 360, "stereomode": "mono"})),
            "_MONO360"
        );
        assert_eq!(
            d(json!({"screenType": 0, "stereomode": "weird"})),
            "_180_LR"
        );
        assert_eq!(
            d(json!({"screenType": 0, "isFlatScreenType": true, "stereomode": "mono"})),
            ""
        );
        assert_eq!(d(json!({"screenType": 3})), "");
    }

    #[test]
    fn names_scenes() {
        assert_eq!(
            stem(
                &strings(&["Miss Lexa", "Lexi: Luna"]),
                "Oiled up / creampied?",
                Some("Miss Lexa VR")
            ),
            "Miss Lexa, Lexi Luna - Oiled up creampied (Miss Lexa VR)"
        );
        assert_eq!(stem(&[], "T", Some("Studio")), "Studio - T (Studio)");
        assert_eq!(stem(&[], "T", None), "SexLikeReal - T (SexLikeReal)");
        // Too long: performers go from the end (eight fit), then the cut
        // when one alone is still too long.
        let many: Vec<String> = (0..20).map(|i| format!("Performer Number {i}")).collect();
        let s = stem(&many, "Title", Some("Studio"));
        assert!(s.starts_with("Performer Number 0, ") && s.len() <= STEM_BYTES);
        assert!(s.ends_with("Performer Number 7 - Title (Studio)"));
        let s = stem(&strings(&["P".repeat(200).as_str(), "Q"]), "T", Some("S"));
        assert_eq!(s, "P".repeat(STEM_BYTES));
        let long = "Ü".repeat(120);
        let s = stem(&strings(&["A"]), &long, Some("S"));
        assert!(s.len() <= STEM_BYTES && s.starts_with("A - ÜÜ"));
        let s = stem(
            &strings(&["A"]),
            &format!("{} - x", "y".repeat(175)),
            Some("S"),
        );
        assert!(!s.ends_with(' ') && !s.ends_with('-') && s.len() <= STEM_BYTES);
        assert_eq!(
            artist_folder(&strings(&["Miss Lexa"]), Some("S")),
            "Miss Lexa"
        );
        assert_eq!(artist_folder(&[], Some("S|x")), "Sx");
        assert_eq!(artist_folder(&[], None), "SexLikeReal");
    }

    fn opt(kind: &str, height: u64) -> Value {
        json!({"type": kind, "height": height, "width": height * 2, "size": height * 1_000_000,
               "codec": "h265", "isDownloadable": true, "isAvailableThroughPurchase": false})
    }

    #[test]
    fn chooses_the_download_within_the_caps() {
        let caps = caps();
        let v = json!({"data": {"options": [opt("trailer", 1080), opt("maxResolution", 4096),
            opt("optimalResolution", 2880),
            {"type": "original", "height": 4096, "isAvailableThroughPurchase": true}]}});
        let options = parse_options(&v);
        assert_eq!(options.len(), 4);
        assert!(!options[3].downloadable);
        assert_eq!(choose(&options, true, &caps).unwrap().kind, "maxResolution");
        // Over the VR cap: the optimal one.
        let v = json!({"data": {"options": [opt("maxResolution", 5760), opt("optimalResolution", 3840)]}});
        let c = choose(&parse_options(&v), true, &caps).unwrap();
        assert_eq!(
            (c.kind.as_str(), c.height),
            ("optimalResolution", Some(3840))
        );
        // Flat has its own cap.
        let v = json!({"data": {"options": [opt("maxResolution", 2880), opt("optimalResolution", 1080)]}});
        assert_eq!(
            choose(&parse_options(&v), false, &caps).unwrap().kind,
            "optimalResolution"
        );
        // Nothing within the caps, or only the trailer: no download.
        let v = json!({"data": {"options": [opt("maxResolution", 5760), opt("optimalResolution", 5760)]}});
        assert!(choose(&parse_options(&v), true, &caps).is_err());
        let v = json!({"data": {"options": [opt("trailer", 1080)]}});
        assert!(choose(&parse_options(&v), true, &caps).is_err());
        // The older shape: an object keyed by type.
        let v = json!({"data": {"options": {"maxResolution": {"height": 4096, "size": 9},
            "trailer": {"height": 1080}}}});
        assert_eq!(
            choose(&parse_options(&v), true, &caps).unwrap().size,
            Some(9)
        );
    }

    #[test]
    fn falls_back_through_script_sources() {
        assert_eq!(
            source_order(ScriptSource::Eroscripts),
            [
                ScriptSource::Eroscripts,
                ScriptSource::SlrHandcrafted,
                ScriptSource::SlrAi
            ]
        );
        assert_eq!(source_order(ScriptSource::SlrAi), [ScriptSource::SlrAi]);
        let d = json!({"scripts": [{"id": 1, "scriptAI": true}, {"id": 2, "scriptAI": false}]});
        assert_eq!(slr_script_id(&d, true), Some(1));
        assert_eq!(slr_script_id(&d, false), Some(2));
        assert_eq!(slr_script_id(&json!({}), false), None);
    }

    #[test]
    fn queue_posts_name_their_topic() {
        let item = |source, id: &str| Item {
            source,
            id: id.into(),
            ..Item::default()
        };
        assert_eq!(post_topic(&item("eroscripts", "349897")), Some(349897));
        assert_eq!(post_topic(&item("creators", "eroscripts:123")), Some(123));
        assert_eq!(post_topic(&item("creators", "faptap:123")), None);
        assert_eq!(post_topic(&item("slr", "51579")), None);
    }

    #[test]
    fn reads_swipes_either_way() {
        let dir = std::env::temp_dir().join(format!("slr-scout-swipes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(swiped(&dir).unwrap().is_empty());
        fs::write(
            dir.join(SWIPES_FILE),
            r#"{"version": 1, "swipes": {"66249": {"dir": "right", "at": "x"},
                "65840": {"dir": "right"}, "7": {"dir": "left"}, "bad": {"dir": "right"}}}"#,
        )
        .unwrap();
        assert_eq!(swiped(&dir).unwrap(), [7, 65840, 66249]);
        fs::write(dir.join(SWIPES_FILE), "nope").unwrap();
        assert!(swiped(&dir).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn places_slr_scripts() {
        let dir = std::env::temp_dir().join(format!("slr-scout-place-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("dl.part");
        fs::write(&file, r#"{"actions": [{"at": 0, "pos": 0}]}"#).unwrap();
        place_script(&file, &dir, "Scene_180_LR", &dir).unwrap();
        assert!(dir.join("Scene_180_LR.funscript").exists());
        fs::write(&file, "<html>").unwrap();
        assert!(place_script(&file, &dir, "Other", &dir).is_err());
        fs::write(&file, r#"{"version": 1}"#).unwrap();
        assert!(place_script(&file, &dir, "Other", &dir).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}

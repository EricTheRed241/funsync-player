//! `npm run deck:pictures`: look at every picture the swipe deck's download tabs could show
//! (Twist, VR, Flat and SLR, every card of every year, the cards still short of the deck's
//! four pictures and the pictures past a card's first five too) and record what each is in
//! `<userData>/deck-picture-checks.json` (scout_report::picture_checks), which the deck reads
//! on every deal to leave out the broken, blank, strip and repeated ones. Each picture is
//! checked once, by the URL its card lists: a host's picture is downloaded with `curl` (a GIF
//! only its first GIF_BYTES, enough for its size), a scout frame or creator picture is read
//! from disk, and `ffprobe` / `ffmpeg` give its size and its first frame as 64 × 64 grey
//! levels, the fingerprint (not for a GIF: it plays, so its first frame isn't what shows). A
//! 404 or 410 marks it broken; another failure (no network, a 403, a 5xx) leaves it for the
//! next run; a file ffmpeg can't read (an animated WebP, a web page) is recorded without a
//! fingerprint and keeps showing (the page drops it if it fails to load). A host's picture
//! ffmpeg can read also gets its card-sized copy (scout_report::thumbs: its first frame, a
//! JPEG at most 960 px to a side), which cards then show instead; a picture checked before
//! copies were made is downloaded once more for its copy. Pictures no card shows any more
//! leave the file, and their copies the disk. At most `--limit N` pictures a run,
//! `--parallel N` at a time.

use scout_report::deck::{self, Deal, Stack};
use scout_report::picture_checks::{self, Check, Checks, SIDE};
use scout_report::{creator_pictures, frames, thumbs};
use std::collections::HashSet;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use video_tags::host::{self, LockError};
use video_tags::timefmt;

pub const USAGE: &str = "\
deck-pictures: check the swipe deck's card pictures, so cards leave out the broken,
blank, strip and repeated ones

Usage:
  npm run deck:pictures [-- --limit N] [-- --parallel N] [-- --user-data <dir>]

Options:
  --limit N            Pictures checked this run, at most (default 3000)
  --parallel N         Pictures checked at once, 1-16 (default 6)
  --user-data <dir>    FunSync's userData folder
                       (default $FUNSYNC_USER_DATA, else ~/Library/Application Support/funsync-player)
  -h, --help           This text

Every picture of every card on the Twist, VR, Flat and SLR tabs (the cards still short
of the four pictures the deck deals a card at, and the pictures past the five a card
shows, too) is checked once and recorded in <userData>/deck-picture-checks.json
(scout-report reads it for every deal):
its size, whether it is broken (the host answered 404 or 410), blank (one colour) and
its fingerprint. A card leaves out the broken and blank pictures, strips (more than 4
times wider than tall or taller than wide: script heatmaps, banners) and pictures that
look the same as one before them on the card (a looping video's frames). A picture
that failed for another reason (no network, 403, 5xx) is tried again next run.
Each host's picture also gets a card-sized copy, its first frame as a JPEG at most
960 px to a side, in <userData>/deck-thumbs/ (cards show the copy, not the host's
multi-MB GIF or original); pictures checked before copies were made are downloaded once
more for theirs, the deck's first cards first. Copies of pictures no card shows any
more are deleted.
Pictures from hosts are fetched with curl, frames and creator pictures read from disk;
ffprobe and ffmpeg read them. One run at a time (deck-pictures.lock).

Exit codes: 0 done, 1 error, 2 pictures left for the next run (--limit) or another
run holds the lock.
";

pub const LOCK: &str = "deck-pictures.lock";
pub const DEFAULT_LIMIT: usize = 3000;
pub const DEFAULT_PARALLEL: usize = 6;
pub const MAX_PARALLEL: usize = 16;
/// The checks file is written after this many checks, so a stopped run keeps its work.
const SAVE_EVERY: usize = 500;
/// A GIF is read up to this many bytes: its size is all the check takes from it, and card
/// GIFs run 2–8 MB.
pub const GIF_BYTES: u64 = 1 << 20;
/// The stacks whose cards are checked: the download tabs.
const STACKS: [Stack; 4] = [Stack::Twist, Stack::Vr, Stack::Flat, Stack::Slr];
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

#[derive(Debug, PartialEq, Eq)]
pub struct Options {
    pub user_data: Option<PathBuf>,
    pub limit: usize,
    pub parallel: usize,
    pub help: bool,
}

pub fn parse(args: &[OsString]) -> Result<Options, String> {
    let mut o = Options {
        user_data: None,
        limit: DEFAULT_LIMIT,
        parallel: DEFAULT_PARALLEL,
        help: false,
    };
    let mut it = args.iter().map(|a| a.to_string_lossy().into_owned());
    while let Some(a) = it.next() {
        let mut value = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match a.as_str() {
            "-h" | "--help" => o.help = true,
            "--user-data" => o.user_data = Some(PathBuf::from(value("--user-data")?)),
            "--limit" => {
                o.limit = value("--limit")?
                    .parse()
                    .map_err(|_| "--limit takes a whole number".to_string())?;
            }
            "--parallel" => {
                o.parallel = value("--parallel")?
                    .parse()
                    .ok()
                    .filter(|n| (1..=MAX_PARALLEL).contains(n))
                    .ok_or(format!("--parallel takes 1 to {MAX_PARALLEL}"))?;
            }
            _ => return Err(format!("unknown argument {a:?} (see --help)")),
        }
    }
    Ok(o)
}

/// How a picture is read: downloaded, and looked at.
pub trait Tools: Sync {
    /// Download `url` into `dest`, only its first `max_bytes` when given; the HTTP status.
    /// Err when no answer came.
    fn fetch(&self, url: &str, max_bytes: Option<u64>, dest: &Path) -> Result<u16, String>;
    /// A picture file's width and height, and its first frame as SIDE × SIDE grey levels.
    fn gray(&self, file: &Path) -> Result<(u32, u32, Vec<u8>), String>;
    /// Write the card-sized copy of picture file `file` to `out` (scout_report::thumbs).
    fn copy(&self, file: &Path, out: &Path) -> Result<(), String>;
}

/// curl, ffprobe and ffmpeg on PATH.
pub struct System;

impl Tools for System {
    fn fetch(&self, url: &str, max_bytes: Option<u64>, dest: &Path) -> Result<u16, String> {
        let mut cmd = Command::new("curl");
        cmd.args(["-sS", "-L", "--connect-timeout", "15", "--max-time", "120"])
            .args(["-A", USER_AGENT, "-w", "%{http_code}", "-o"])
            .arg(dest);
        if let Some(n) = max_bytes {
            cmd.args(["-r", &format!("0-{}", n.saturating_sub(1))]);
        }
        let out = cmd
            .arg(encode_url(url))
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("curl: {e}"))?;
        let code = String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u16>()
            .unwrap_or(0);
        if code == 0 {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("curl: {}", err.trim()));
        }
        Ok(code)
    }

    fn gray(&self, file: &Path) -> Result<(u32, u32, Vec<u8>), String> {
        let probe = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0"])
            .args(["-show_entries", "stream=width,height", "-of", "csv=p=0:s=x"])
            .arg(file)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ffprobe: {e}"))?;
        let size = String::from_utf8_lossy(&probe.stdout);
        let (w, h) = size
            .trim()
            .split_once('x')
            .and_then(|(w, h)| Some((w.parse().ok()?, h.trim_end_matches('x').parse().ok()?)))
            .ok_or("ffprobe: no picture size")?;
        let out = Command::new("ffmpeg")
            .args(["-v", "error", "-nostdin", "-i"])
            .arg(file)
            .args(["-frames:v", "1", "-vf"])
            .arg(format!("scale={SIDE}:{SIDE}:flags=area,format=gray"))
            .args(["-f", "rawvideo", "-"])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ffmpeg: {e}"))?;
        if out.stdout.len() != SIDE * SIDE {
            return Err(format!(
                "ffmpeg: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok((w, h, out.stdout))
    }

    fn copy(&self, file: &Path, out: &Path) -> Result<(), String> {
        let r = Command::new("ffmpeg")
            .args(thumbs::ffmpeg_args(file, out))
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ffmpeg: {e}"))?;
        if r.status.success() {
            Ok(())
        } else {
            Err(format!(
                "ffmpeg: {}",
                String::from_utf8_lossy(&r.stderr).trim()
            ))
        }
    }
}

/// `url` with the characters curl refuses percent-encoded (spaces and the like in PMVHaven
/// file names), as a browser sends them.
fn encode_url(url: &str) -> String {
    let mut out = String::with_capacity(url.len());
    for b in url.bytes() {
        if b <= b' ' || b >= 0x7f || b"\"<>\\^`{|}".contains(&b) {
            out.push_str(&format!("%{b:02X}"));
        } else {
            out.push(char::from(b));
        }
    }
    out
}

/// The outcome of checking one picture.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Checked(Check),
    /// Not now (no answer, 403, 5xx, a file gone): the next run tries again.
    Later(String),
}

fn is_gif(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    path.len() > 4 && path[path.len() - 4..].eq_ignore_ascii_case(".gif")
}

/// The file on disk a card's local picture URL names (`frames/…`, `pictures/…`).
fn local_file(user_data: &Path, url: &str) -> Option<PathBuf> {
    let path = format!("/{url}");
    frames::file_for(user_data, &path)
        .or_else(|| creator_pictures::file_for(user_data, &path).map(|(p, _)| p))
        .filter(|p| p.is_file())
}

/// Check picture `url` (downloaded to `tmp` when it's a host's) at time `at`.
pub fn check_one(tools: &dyn Tools, user_data: &Path, url: &str, tmp: &Path, at: &str) -> Outcome {
    let file = if url.starts_with("https://") || url.starts_with("http://") {
        match tools.fetch(url, is_gif(url).then_some(GIF_BYTES), tmp) {
            Err(e) => return Outcome::Later(e),
            Ok(s @ (404 | 410)) => {
                return Outcome::Checked(Check {
                    at: at.into(),
                    broken: Some(format!("http {s}")),
                    ..Check::default()
                });
            }
            Ok(200 | 206) => tmp.to_path_buf(),
            Ok(s) => return Outcome::Later(format!("http {s}")),
        }
    } else {
        match local_file(user_data, url) {
            Some(p) => p,
            None => return Outcome::Later("not on disk".into()),
        }
    };
    let mut check = Check {
        at: at.into(),
        ..Check::default()
    };
    if let Ok((w, h, gray)) = tools.gray(&file) {
        check.width = w;
        check.height = h;
        // A GIF plays: its first frame (a fade-in, a title) isn't what the card shows, so it
        // is neither blank nor a repeat of anything.
        if !is_gif_file(&file)
            && let Some((hash, gray, blank)) = picture_checks::fingerprint(&gray)
        {
            check.blank = blank;
            check.hash = Some(hash);
            check.gray = Some(gray);
        }
    }
    Outcome::Checked(check)
}

fn is_gif_file(file: &Path) -> bool {
    let mut head = [0u8; 6];
    std::fs::File::open(file)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut head))
        .is_ok()
        && (&head == b"GIF87a" || &head == b"GIF89a")
}

/// Every picture the download tabs' cards could show, unfiltered (scout_report::deck's
/// load_unchecked: the cards waiting for pictures and each card's every picture, so the deck
/// counts only pictures that were looked at), by the host's URL (not its copy), each once, in
/// deck order.
pub fn deck_pictures(user_data: &Path) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for stack in STACKS {
        let deal = Deal {
            limit: usize::MAX,
            years: Some(0),
            today: Some(deck::today()),
            stack,
            ..Deal::default()
        };
        for card in deck::load_unchecked(user_data, &deal).cards {
            for img in card.images() {
                if seen.insert(img.url.clone()) {
                    out.push(img.url.clone());
                }
            }
        }
    }
    out
}

/// Write the copy of the host's picture `url`, downloaded to `file`, into the copies folder
/// (through a temporary file); true when it's there.
fn make_copy(tools: &dyn Tools, user_data: &Path, url: &str, file: &Path) -> bool {
    let out = thumbs::file(user_data, url);
    let Some(dir) = out.parent() else {
        return false;
    };
    let tmp = dir.join(format!(
        "{}.{}.tmp",
        thumbs::url_key(url),
        std::process::id()
    ));
    let ok = std::fs::create_dir_all(dir).is_ok()
        && tools.copy(file, &tmp).is_ok()
        && std::fs::metadata(&tmp).is_ok_and(|m| m.len() > 0)
        && std::fs::rename(&tmp, &out).is_ok();
    let _ = std::fs::remove_file(&tmp);
    ok
}

/// Delete the copies (scout_report::thumbs) of pictures not in `pictures`, and leftovers of a
/// stopped run; how many went.
pub fn prune_copies(user_data: &Path, pictures: &[String]) -> usize {
    let keep: HashSet<String> = pictures
        .iter()
        .filter(|u| thumbs::is_remote(u))
        .map(|u| format!("{}.jpg", thumbs::url_key(u)))
        .collect();
    let Ok(entries) = std::fs::read_dir(user_data.join(thumbs::DIR)) else {
        return 0;
    };
    let mut gone = 0;
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !keep.contains(&name) && std::fs::remove_file(e.path()).is_ok() {
            gone += 1;
        }
    }
    gone
}

/// What a run did.
#[derive(Debug, Default, PartialEq)]
pub struct Summary {
    pub pictures: usize,
    pub checked: usize,
    pub broken: usize,
    pub blank: usize,
    pub strips: usize,
    /// Checked for size only: GIFs.
    pub size_only: usize,
    /// ffmpeg couldn't read them (they keep showing).
    pub unreadable: usize,
    pub later: usize,
    pub left: usize,
    pub dropped: usize,
    /// Card-sized copies written (thumbs).
    pub copies: usize,
    /// Copies of pictures no card shows any more, deleted.
    pub copies_dropped: usize,
}

struct Shared {
    checks: Checks,
    since_save: usize,
    summary: Summary,
    save_error: Option<String>,
}

/// Check up to `limit` pictures of `pictures`, `parallel` at a time, into
/// `<user_data>/deck-picture-checks.json` (entries for pictures not in `pictures` are dropped):
/// the unchecked ones, then hosts' pictures checked readable (a size) whose card-sized copy is
/// missing; each readable host's picture gets its copy (make_copy).
pub fn check_all(
    tools: &dyn Tools,
    user_data: &Path,
    pictures: &[String],
    limit: usize,
    parallel: usize,
) -> Result<Summary, String> {
    let mut problems = Vec::new();
    let mut checks = Checks::read(user_data, &mut problems);
    if let Some(p) = problems.first() {
        return Err(p.clone());
    }
    let wanted: HashSet<&str> = pictures.iter().map(String::as_str).collect();
    let before = checks.pictures.len();
    checks
        .pictures
        .retain(|url, _| wanted.contains(url.as_str()));
    let todo: Vec<&String> = pictures
        .iter()
        .filter(|u| !checks.pictures.contains_key(*u))
        .chain(pictures.iter().filter(|u| {
            checks
                .pictures
                .get(*u)
                .is_some_and(|c| c.broken.is_none() && c.width > 0)
                && thumbs::is_remote(u)
                && !thumbs::file(user_data, u).is_file()
        }))
        .collect();
    let summary = Summary {
        pictures: pictures.len(),
        left: todo.len().saturating_sub(limit),
        dropped: before - checks.pictures.len(),
        copies_dropped: prune_copies(user_data, pictures),
        ..Summary::default()
    };
    let todo = &todo[..todo.len().min(limit)];
    let shared = Mutex::new(Shared {
        checks,
        since_save: 0,
        summary,
        save_error: None,
    });
    let next = AtomicUsize::new(0);
    let at = timefmt::now_iso();
    // Each run's downloads have their own names: runs in one process (tests) never share one.
    static RUNS: AtomicUsize = AtomicUsize::new(0);
    let run = RUNS.fetch_add(1, Ordering::Relaxed);
    std::thread::scope(|s| {
        for worker in 0..parallel.clamp(1, MAX_PARALLEL) {
            let (shared, next, at) = (&shared, &next, &at);
            s.spawn(move || {
                let tmp = std::env::temp_dir().join(format!(
                    "deck-pictures-{}-{run}-{worker}",
                    std::process::id()
                ));
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(url) = todo.get(i) else { break };
                    let outcome = check_one(tools, user_data, url, &tmp, at);
                    let copied = matches!(&outcome, Outcome::Checked(c) if c.broken.is_none() && c.width > 0)
                        && thumbs::is_remote(url)
                        && make_copy(tools, user_data, url, &tmp);
                    let _ = std::fs::remove_file(&tmp);
                    let mut sh = shared.lock().unwrap_or_else(|e| e.into_inner());
                    let Shared {
                        checks,
                        since_save,
                        summary,
                        save_error,
                    } = &mut *sh;
                    match outcome {
                        Outcome::Later(_) => summary.later += 1,
                        Outcome::Checked(c) => {
                            summary.checked += 1;
                            summary.copies += usize::from(copied);
                            summary.broken += usize::from(c.broken.is_some());
                            summary.blank += usize::from(c.blank);
                            summary.strips +=
                                usize::from(c.broken.is_none() && !c.blank && c.useless());
                            let ok = c.broken.is_none();
                            summary.size_only += usize::from(ok && c.width > 0 && c.hash.is_none());
                            summary.unreadable += usize::from(ok && c.width == 0);
                            checks.pictures.insert((*url).clone(), c);
                            *since_save += 1;
                        }
                    }
                    if *since_save >= SAVE_EVERY {
                        *since_save = 0;
                        if let Err(e) = save(user_data, checks) {
                            *save_error = Some(e);
                        }
                    }
                }
            });
        }
    });
    let sh = shared.into_inner().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = sh.save_error {
        return Err(e);
    }
    save(user_data, &sh.checks)?;
    Ok(sh.summary)
}

fn save(user_data: &Path, checks: &Checks) -> Result<(), String> {
    video_tags::store::write_json_atomic(
        user_data,
        picture_checks::FILE,
        picture_checks::BACKUP,
        checks,
    )
    .map(|_| ())
}

/// Run the CLI; returns the exit code.
pub fn run(args: &[OsString], out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    run_with(&System, args, out, err)
}

pub fn run_with(
    tools: &dyn Tools,
    args: &[OsString],
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    match run_inner(tools, args, out, err) {
        Ok(code) => code,
        Err(e) => {
            let _ = writeln!(err, "deck-pictures: {e}");
            1
        }
    }
}

fn run_inner(
    tools: &dyn Tools,
    args: &[OsString],
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<i32, String> {
    let io = |e: std::io::Error| e.to_string();
    let opts = parse(args)?;
    if opts.help {
        out.write_all(USAGE.as_bytes()).map_err(io)?;
        return Ok(0);
    }
    let user_data = opts
        .user_data
        .or_else(host::default_user_data)
        .ok_or("no userData folder: pass --user-data or set FUNSYNC_USER_DATA")?;
    if !user_data.is_dir() {
        return Err(format!("{} is not a folder", user_data.display()));
    }
    let _lock = match host::take_lock(&user_data.join(LOCK)) {
        Ok(lock) => lock,
        Err(LockError::Held(h)) => {
            writeln!(
                err,
                "deck-pictures: another run ({h}) holds {LOCK}; try later."
            )
            .map_err(io)?;
            return Ok(2);
        }
        Err(LockError::Io(m)) => return Err(m),
    };
    let pictures = deck_pictures(&user_data);
    let s = check_all(tools, &user_data, &pictures, opts.limit, opts.parallel)?;
    writeln!(
        out,
        "{} pictures on the deck's cards; checked {}: {} broken, {} blank, {} strips, {} GIFs (size only), {} unreadable here (they stay); {} card-sized copies made, {} of pictures no longer on a card deleted; {} for the next run ({} failed now, {} over --limit); {} no longer on a card dropped.",
        s.pictures, s.checked, s.broken, s.blank, s.strips, s.size_only, s.unreadable, s.copies, s.copies_dropped, s.later + s.left, s.later, s.left, s.dropped
    )
    .map_err(io)?;
    Ok(if s.left > 0 { 2 } else { 0 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;

    fn temp(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("deck-pictures-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// Answers by URL: a status, or no answer; files by their contents' first byte: 0 = one
    /// colour, 1 = a scene, 2 = another scene, 3 = unreadable.
    struct Fake {
        status: HashMap<&'static str, Result<u16, String>>,
        sizes: (u32, u32),
        fetched: Mutex<Vec<(String, Option<u64>)>>,
    }

    impl Fake {
        fn new(status: &[(&'static str, Result<u16, String>)]) -> Fake {
            Fake {
                status: status.iter().cloned().collect(),
                sizes: (1280, 720),
                fetched: Mutex::new(Vec::new()),
            }
        }
    }

    fn scene(kind: u8) -> Vec<u8> {
        (0..SIDE * SIDE)
            .map(|i| {
                let (x, y) = (i % SIDE, i / SIDE);
                match kind {
                    0 => 9,
                    1 => u8::try_from((x * 3 + y) % 256).unwrap(),
                    _ => {
                        if (x / 16 + y / 16) % 2 == 0 {
                            220
                        } else {
                            30
                        }
                    }
                }
            })
            .collect()
    }

    impl Tools for Fake {
        fn fetch(&self, url: &str, max: Option<u64>, dest: &Path) -> Result<u16, String> {
            self.fetched.lock().unwrap().push((url.into(), max));
            let status = self.status.get(url).cloned().unwrap_or(Ok(200));
            if let Ok(200) = status {
                let kind = if url.contains("black") {
                    0
                } else if url.contains("other") {
                    2
                } else if url.contains("anim") {
                    3
                } else {
                    1
                };
                if url.to_ascii_lowercase().contains(".gif") {
                    // A GIF whose first frame is black (it fades in).
                    fs::write(dest, b"GIF89a\0").unwrap();
                } else {
                    fs::write(dest, [kind]).unwrap();
                }
            }
            status
        }

        fn gray(&self, file: &Path) -> Result<(u32, u32, Vec<u8>), String> {
            match fs::read(file).unwrap()[0] {
                3 => Err("ffmpeg: animated".into()),
                b'G' => Ok((480, 270, scene(0))),
                k => Ok((self.sizes.0, self.sizes.1, scene(k))),
            }
        }

        fn copy(&self, file: &Path, out: &Path) -> Result<(), String> {
            // A copy of what was downloaded: what the test checks is that it's there.
            fs::copy(file, out).map(|_| ()).map_err(|e| e.to_string())
        }
    }

    #[test]
    fn each_picture_gets_its_verdict() {
        let ud = temp("one");
        let tmp = ud.join("tmp");
        let fake = Fake::new(&[
            ("https://x/gone.jpg", Ok(404)),
            ("https://x/removed.jpg", Ok(410)),
            ("https://x/hotlink.jpg", Ok(403)),
            ("https://x/down.jpg", Err("curl: timed out".into())),
        ]);
        let check = |url: &str| check_one(&fake, &ud, url, &tmp, "t");
        let Outcome::Checked(gone) = check("https://x/gone.jpg") else {
            panic!()
        };
        assert_eq!(gone.broken.as_deref(), Some("http 404"));
        assert!(gone.useless());
        let Outcome::Checked(removed) = check("https://x/removed.jpg") else {
            panic!()
        };
        assert_eq!(removed.broken.as_deref(), Some("http 410"));
        assert_eq!(
            check("https://x/hotlink.jpg"),
            Outcome::Later("http 403".into())
        );
        assert_eq!(
            check("https://x/down.jpg"),
            Outcome::Later("curl: timed out".into())
        );
        let Outcome::Checked(black) = check("https://x/black.jpg") else {
            panic!()
        };
        assert!(black.blank && black.useless());
        let Outcome::Checked(ok) = check("https://x/a.jpg") else {
            panic!()
        };
        assert!(!ok.useless() && ok.hash.is_some() && (ok.width, ok.height) == (1280, 720));
        // ffmpeg can't read it: recorded, nothing known, it keeps showing.
        let Outcome::Checked(anim) = check("https://x/anim.webp") else {
            panic!()
        };
        assert!(anim.hash.is_none() && !anim.useless());
        // A GIF is read only far enough for its first frame, and only its size counts: that
        // frame isn't what plays.
        let Outcome::Checked(gif) = check("https://x/loop.GIF?x=1") else {
            panic!()
        };
        assert!(!gif.blank && gif.hash.is_none() && (gif.width, gif.height) == (480, 270));
        let fetched = fake.fetched.lock().unwrap().clone();
        assert_eq!(fetched.last().unwrap().1, Some(GIF_BYTES));
        assert_eq!(fetched[fetched.len() - 2].1, None);
        // Local pictures come from disk; one that isn't there waits.
        let frame = ud.join("scout-frames/eroscripts/7");
        fs::create_dir_all(&frame).unwrap();
        fs::write(frame.join("25.jpg"), [1]).unwrap();
        assert!(
            matches!(check("frames/eroscripts/7/25.jpg"), Outcome::Checked(c) if c.hash.is_some())
        );
        assert_eq!(
            check("frames/eroscripts/7/50.jpg"),
            Outcome::Later("not on disk".into())
        );
        assert_eq!(
            check("pictures/ann/ig-1.jpg"),
            Outcome::Later("not on disk".into())
        );
        let _ = fs::remove_dir_all(&ud);
    }

    #[test]
    fn urls_are_sent_as_a_browser_sends_them() {
        assert_eq!(
            encode_url("https://c/t/GOON | HMV [A]_1.jpg"),
            "https://c/t/GOON%20%7C%20HMV%20[A]_1.jpg"
        );
        assert_eq!(
            encode_url("https://c/a%20b.jpg?x=1"),
            "https://c/a%20b.jpg?x=1"
        );
    }

    #[test]
    fn a_run_checks_new_pictures_keeps_old_ones_and_drops_gone_ones() {
        let ud = temp("run");
        let mut old = Checks::default();
        for url in ["https://x/kept.jpg", "https://x/off-the-deck.jpg"] {
            old.pictures.insert(
                url.into(),
                Check {
                    at: "before".into(),
                    ..Check::default()
                },
            );
        }
        save(&ud, &old).unwrap();
        let fake = Fake::new(&[
            ("https://x/gone.jpg", Ok(404)),
            ("https://x/down.jpg", Ok(503)),
        ]);
        let pictures: Vec<String> = [
            "https://x/kept.jpg",
            "https://x/a.jpg",
            "https://x/gone.jpg",
            "https://x/down.jpg",
            "https://x/black.jpg",
            "https://x/other.jpg",
        ]
        .map(String::from)
        .to_vec();
        // At most 4: the last one waits; the 503 is tried again next time.
        let s = check_all(&fake, &ud, &pictures, 4, 3).unwrap();
        assert_eq!(
            s,
            Summary {
                pictures: 6,
                checked: 3,
                broken: 1,
                blank: 1,
                later: 1,
                left: 1,
                dropped: 1,
                // The two readable ones: the 404 and the old check (no size known) get none.
                copies: 2,
                ..Summary::default()
            }
        );
        let mut problems = Vec::new();
        let checks = Checks::read(&ud, &mut problems);
        assert!(problems.is_empty());
        let urls: Vec<&str> = checks.pictures.keys().map(String::as_str).collect();
        assert_eq!(
            urls,
            [
                "https://x/a.jpg",
                "https://x/black.jpg",
                "https://x/gone.jpg",
                "https://x/kept.jpg"
            ]
        );
        assert_eq!(checks.pictures["https://x/kept.jpg"].at, "before");
        // The next run takes the rest; the one that failed is tried again.
        let s = check_all(&fake, &ud, &pictures, 10, 2).unwrap();
        assert_eq!((s.checked, s.later, s.left), (1, 1, 0));
        let _ = fs::remove_dir_all(&ud);
    }

    #[test]
    fn hosts_pictures_get_card_sized_copies_the_deck_lists_and_lose_them_off_the_deck() {
        let ud = temp("copies");
        // Checked before copies were made (a size known): downloaded once more, for its copy.
        let mut old = Checks::default();
        old.pictures.insert(
            "https://x/older.gif".into(),
            Check {
                at: "before".into(),
                width: 480,
                height: 270,
                ..Check::default()
            },
        );
        save(&ud, &old).unwrap();
        let frame = ud.join("scout-frames/eroscripts/7");
        fs::create_dir_all(&frame).unwrap();
        fs::write(frame.join("25.jpg"), [1]).unwrap();
        let fake = Fake::new(&[("https://x/gone.jpg", Ok(404))]);
        let pictures: Vec<String> = [
            "https://x/a.jpg",
            "https://x/gone.jpg",
            "frames/eroscripts/7/25.jpg",
            "https://x/older.gif",
        ]
        .map(String::from)
        .to_vec();
        let s = check_all(&fake, &ud, &pictures, 10, 2).unwrap();
        assert_eq!((s.checked, s.copies), (4, 2));
        let copy = |u: &str| thumbs::file(&ud, u).is_file();
        assert!(copy("https://x/a.jpg") && copy("https://x/older.gif"));
        assert!(!copy("https://x/gone.jpg") && !copy("frames/eroscripts/7/25.jpg"));
        let fetched = fake.fetched.lock().unwrap().clone();
        assert!(fetched.contains(&("https://x/older.gif".to_string(), Some(GIF_BYTES))));
        // Every copy made: a run downloads nothing more.
        let s = check_all(&fake, &ud, &pictures, 10, 2).unwrap();
        assert_eq!((s.checked, s.copies, s.copies_dropped), (0, 0, 0));
        // The deck lists a picture with a copy as its copy (scout_report::deck::load).
        assert_eq!(
            thumbs::served(&ud, "https://x/a.jpg"),
            Some(format!("thumbs/{}.jpg", thumbs::url_key("https://x/a.jpg")))
        );
        // A picture no card shows any more loses its copy.
        let s = check_all(&fake, &ud, &pictures[1..], 10, 2).unwrap();
        assert_eq!(s.copies_dropped, 1);
        assert!(!copy("https://x/a.jpg") && copy("https://x/older.gif"));
        let _ = fs::remove_dir_all(&ud);
    }

    #[test]
    fn every_picture_a_card_could_show_is_looked_at() {
        let ud = temp("deck");
        let pics = |tag: &str, n: usize| -> Vec<String> {
            (0..n).map(|i| format!("https://x/{tag}{i}.jpg")).collect()
        };
        // Post 1 has seven pictures (a card shows five), post 2 two (the deck doesn't deal it
        // before it has four).
        fs::write(
            ud.join("eroscripts-scout-state.json"),
            serde_json::json!({"topics": {"1": {"images": pics("a", 7)}, "2": {"images": pics("b", 2)}}})
                .to_string(),
        )
        .unwrap();
        fs::write(
            ud.join("eroscripts-scout.json"),
            serde_json::json!({"candidates": [{"id": 1, "score": 2}, {"id": 2, "score": 1}]})
                .to_string(),
        )
        .unwrap();
        let expected: Vec<String> = pics("a", 7).into_iter().chain(pics("b", 2)).collect();
        assert_eq!(deck_pictures(&ud), expected);
        let _ = fs::remove_dir_all(&ud);
    }

    #[test]
    fn flags() {
        let p = |a: &[&str]| parse(&a.iter().map(OsString::from).collect::<Vec<_>>());
        let o = p(&["--limit", "10", "--parallel", "2", "--user-data", "/u"]).unwrap();
        assert_eq!(
            (o.limit, o.parallel, o.user_data),
            (10, 2, Some(PathBuf::from("/u")))
        );
        assert_eq!(p(&[]).unwrap().limit, DEFAULT_LIMIT);
        assert!(p(&["--parallel", "0"]).is_err());
        assert!(p(&["--parallel", "17"]).is_err());
        assert!(p(&["--limit"]).is_err());
        assert!(p(&["--bogus"]).is_err());
        assert!(p(&["-h"]).unwrap().help);
    }
}

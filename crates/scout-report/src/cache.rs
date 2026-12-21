//! The deck's inputs kept between requests (crate::deck::load), so a request reads and parses
//! only what changed. Each userData file is held parsed with its stamp (size, modification
//! time, inode): a request stats them all and reads again only those whose stamp moved (a
//! swipe rewrites its swipes file, a scan the scout's file). Each tab's scored, sorted deck
//! (crate::deck::build) with its cards' pictures (crate::deck::picture: which frame and creator
//! picture files are on disk is looked up then, and again when a file it comes from changes:
//! a scout writes its frames before the record that lists them) is kept until one of its
//! inputs changes; the seed, the years window and `exclude` are applied per request
//! (crate::deck::Deck::dealt).
//!
//! Which posts are in the library (crate::library::topic_videos) walks the library sources,
//! a slow external drive: it is taken once (the first request waits for it), then taken again
//! in the background when older than LIBRARY_FRESH or when `config.json` or
//! `eroscripts-links.json` changed, while requests go on with the previous one.

use crate::creators::{self, Creators};
use crate::deck::{self, Deck, Files, Stack};
use crate::hosts::{self, Hosts, Rejected};
use crate::picture_checks::{self, Checks};
use crate::swipes::{Store, Swipes};
use crate::{frames, library, report, scenes};
use serde_json::Value;
use std::collections::HashMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

/// How long a library walk stands before the next request starts another in the background.
pub const LIBRARY_FRESH: Duration = Duration::from_secs(30);

/// A file's identity: size, modification time, inode (atomic writes replace it); None when
/// missing.
type Stamp = Option<(u64, SystemTime, u64)>;

fn stamp(path: &Path) -> Stamp {
    let m = std::fs::metadata(path).ok()?;
    Some((
        m.len(),
        m.modified().unwrap_or(SystemTime::UNIX_EPOCH),
        m.ino(),
    ))
}

/// Each parse gets the next generation; a built deck remembers its inputs' generations.
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn next_generation() -> u64 {
    GENERATION.fetch_add(1, Ordering::Relaxed)
}

/// One input parsed, with the problems reading it gave.
struct Slot<T> {
    stamps: Vec<Stamp>,
    generation: u64,
    value: Arc<T>,
    problems: Vec<String>,
}

/// The slot for the files `names`, read again (`read`) when any of their stamps moved.
fn fresh<'a, T>(
    slot: &'a mut Option<Slot<T>>,
    user_data: &Path,
    names: &[&str],
    read: impl FnOnce(&mut Vec<String>) -> T,
) -> &'a Slot<T> {
    let stamps: Vec<Stamp> = names.iter().map(|n| stamp(&user_data.join(n))).collect();
    let kept = match slot.take() {
        Some(s) if s.stamps == stamps => s,
        _ => {
            let mut problems = Vec::new();
            let value = Arc::new(read(&mut problems));
            Slot {
                stamps,
                generation: next_generation(),
                value,
                problems,
            }
        }
    };
    slot.insert(kept)
}

fn json_slot<'a>(
    slot: &'a mut Option<Slot<Value>>,
    user_data: &Path,
    name: &str,
) -> &'a Slot<Value> {
    fresh(slot, user_data, &[name], |p| {
        report::read_json(user_data, name, p)
    })
}

fn swipes_slot<'a>(
    slot: &'a mut Option<Slot<Swipes>>,
    user_data: &Path,
    store: Store,
) -> &'a Slot<Swipes> {
    fresh(slot, user_data, &[store.file], |p| {
        report::read_swipes(user_data, store, p)
    })
}

/// One userData folder's inputs.
#[derive(Default)]
struct Inputs {
    state: Option<Slot<Value>>,
    waiting: Option<Slot<Value>>,
    post_swipes: Option<Slot<Swipes>>,
    scenes: [Option<Slot<Value>>; scenes::Source::ALL.len()],
    scene_swipes: [Option<Slot<Swipes>>; scenes::Source::ALL.len()],
    creators: Option<Slot<Creators>>,
    frames: Option<Slot<Value>>,
    hosts: Option<Slot<Hosts>>,
    rejected: Option<Slot<Rejected>>,
    checks: Option<Slot<Checks>>,
    /// Each tab's built deck and the generations it was built from.
    decks: HashMap<Stack, (Vec<u64>, Arc<Deck>)>,
}

/// What a deck request deals from.
pub struct Snapshot {
    /// The tab's cards with MIN_PICTURES pictures, in score order, with their pictures
    /// (crate::deck::build, crate::deck::picture).
    pub deck: Arc<Deck>,
    pub files: Files,
    /// eroscripts-scout-frames.json.
    pub frames: Arc<Value>,
    pub hosts: Arc<Hosts>,
    pub rejected: Arc<Rejected>,
    /// Every input's problems, in the order the files are read.
    pub problems: Vec<String>,
}

static INPUTS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<Inputs>>>>> =
    LazyLock::new(Mutex::default);

/// The inputs of `user_data`, current, and `stack`'s deck built from them.
pub fn snapshot(user_data: &Path, stack: Stack) -> Snapshot {
    let inputs = INPUTS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(user_data.to_path_buf())
        .or_default()
        .clone();
    let mut guard = inputs.lock().unwrap_or_else(PoisonError::into_inner);
    let i = &mut *guard;
    let lib = library(user_data);
    let state = json_slot(&mut i.state, user_data, report::STATE_FILE);
    let waiting = fresh(&mut i.waiting, user_data, &[report::WAITING_FILE], |p| {
        report::read_waiting(user_data, p)
    });
    let post_swipes = swipes_slot(&mut i.post_swipes, user_data, crate::swipes::EROSCRIPTS);
    let mut problems: Vec<String> = [&state.problems, &waiting.problems, &lib.config_problems]
        .into_iter()
        .chain([&post_swipes.problems, &lib.walk_problems])
        .flatten()
        .cloned()
        .collect();
    let mut generations = vec![
        state.generation,
        waiting.generation,
        post_swipes.generation,
        lib.generation,
    ];
    let mut scene_files = Vec::with_capacity(scenes::Source::ALL.len());
    for ((src, file), swipes) in scenes::Source::ALL
        .into_iter()
        .zip(&mut i.scenes)
        .zip(&mut i.scene_swipes)
    {
        let file = json_slot(file, user_data, src.file());
        let swipes = swipes_slot(swipes, user_data, src.swipes());
        problems.extend(file.problems.iter().chain(&swipes.problems).cloned());
        generations.extend([file.generation, swipes.generation]);
        scene_files.push((src, file.value.clone(), swipes.value.clone()));
    }
    let creators = fresh(
        &mut i.creators,
        user_data,
        &[creators::FILE, creators::SWIPES_FILE],
        |p| Creators::read(user_data, p),
    );
    generations.push(creators.generation);
    problems.extend(creators.problems.iter().cloned());
    let files = Files {
        state: state.value.clone(),
        waiting: waiting.value.clone(),
        videos: lib.videos.clone(),
        post_swipes: post_swipes.value.clone(),
        scenes: scene_files,
        creators: creators.value.clone(),
    };
    let made = json_slot(&mut i.frames, user_data, frames::EROSCRIPTS_FILE);
    let hosts = fresh(&mut i.hosts, user_data, &[hosts::HOSTS_FILE], |p| {
        Hosts::parse(&report::read_json(user_data, hosts::HOSTS_FILE, p))
    });
    let rejected = fresh(&mut i.rejected, user_data, &[hosts::REJECTED_FILE], |p| {
        Rejected::parse(&report::read_json(user_data, hosts::REJECTED_FILE, p))
    });
    let checks = fresh(&mut i.checks, user_data, &[picture_checks::FILE], |p| {
        Checks::read(user_data, p)
    });
    problems.extend(
        [
            &made.problems,
            &hosts.problems,
            &rejected.problems,
            &checks.problems,
        ]
        .into_iter()
        .flatten()
        .cloned(),
    );
    generations.extend([made.generation, checks.generation]);
    let (frames, hosts, rejected, checks) = (
        made.value.clone(),
        hosts.value.clone(),
        rejected.value.clone(),
        checks.value.clone(),
    );
    let deck = match i.decks.get(&stack) {
        Some((built_from, deck)) if *built_from == generations => deck.clone(),
        _ => {
            let mut deck = deck::build(&files, stack);
            let rule = (deck::MIN_PICTURES, deck::MAX_IMAGES);
            deck::picture(&mut deck, user_data, &files, &frames, &checks, rule);
            let deck = Arc::new(deck);
            i.decks.insert(stack, (generations, deck.clone()));
            deck
        }
    };
    Snapshot {
        deck,
        files,
        frames,
        hosts,
        rejected,
        problems,
    }
}

/// Read every input and build the three download tabs' decks, so the first request finds them
/// ready (the server does this on its own thread as it starts).
pub fn warm(user_data: &Path) {
    for stack in [Stack::Twist, Stack::Vr, Stack::Flat] {
        snapshot(user_data, stack);
    }
}

/// One walk of the library: the library's videos per topic id.
struct Library {
    /// config.json and eroscripts-links.json.
    stamps: Vec<Stamp>,
    at: Instant,
    generation: u64,
    videos: Arc<HashMap<u64, usize>>,
    /// Reading config.json and eroscripts-links.json.
    config_problems: Vec<String>,
    /// The walk (sources not found).
    walk_problems: Vec<String>,
}

#[derive(Default)]
struct LibraryEntry {
    current: Option<Arc<Library>>,
    refreshing: bool,
}

static LIBRARIES: LazyLock<Mutex<HashMap<PathBuf, LibraryEntry>>> = LazyLock::new(Mutex::default);

fn library_stamps(user_data: &Path) -> Vec<Stamp> {
    ["config.json", library::LINKS_FILE]
        .map(|n| stamp(&user_data.join(n)))
        .to_vec()
}

fn walk_library(user_data: &Path) -> Library {
    let stamps = library_stamps(user_data);
    let mut config_problems = Vec::new();
    let config = report::read_json(user_data, "config.json", &mut config_problems);
    let links = report::read_json(user_data, library::LINKS_FILE, &mut config_problems);
    let mut walk_problems = Vec::new();
    let videos = library::topic_videos(&config, &links, &mut walk_problems);
    Library {
        stamps,
        at: Instant::now(),
        generation: next_generation(),
        videos: Arc::new(videos),
        config_problems,
        walk_problems,
    }
}

/// The library's videos per topic: the last walk, and a new one started in the background when
/// it's stale; the first request walks it itself.
fn library(user_data: &Path) -> Arc<Library> {
    let lock = || LIBRARIES.lock().unwrap_or_else(PoisonError::into_inner);
    let current = lock().get(user_data).and_then(|e| e.current.clone());
    let Some(current) = current else {
        let lib = Arc::new(walk_library(user_data));
        lock().entry(user_data.to_path_buf()).or_default().current = Some(lib.clone());
        return lib;
    };
    if current.at.elapsed() >= LIBRARY_FRESH || current.stamps != library_stamps(user_data) {
        let mut map = lock();
        let entry = map.entry(user_data.to_path_buf()).or_default();
        if !entry.refreshing {
            entry.refreshing = true;
            let dir = user_data.to_path_buf();
            std::thread::spawn(move || {
                let lib = Arc::new(walk_library(&dir));
                let mut map = lock();
                let entry = map.entry(dir).or_default();
                entry.current = Some(lib);
                entry.refreshing = false;
            });
        }
    }
    current
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp(tag: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("scout-report-cache-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_changed_file_is_read_again_and_the_deck_rebuilt() {
        let dir = temp("invalidate");
        let waiting = |ids: &[u64]| json!({"candidates": ids.iter().map(|id| json!({"id": id, "score": *id as f64})).collect::<Vec<_>>()});
        let keys = |s: &Snapshot| {
            s.deck
                .cards
                .iter()
                .map(deck::DeckCard::key)
                .collect::<Vec<_>>()
        };
        // Every card with the pictures a deal takes (deck::MIN_PICTURES).
        let pics = |tag: &str| {
            (0..deck::MIN_PICTURES)
                .map(|n| format!("https://x/{tag}-{n}.jpg"))
                .collect::<Vec<_>>()
        };
        let state = json!({"topics": {"1": {"images": pics("1")}, "2": {"images": pics("2")}, "3": {"images": pics("3")}}});
        std::fs::write(dir.join(report::STATE_FILE), state.to_string()).unwrap();
        std::fs::write(dir.join(report::WAITING_FILE), waiting(&[1, 2]).to_string()).unwrap();
        let a = snapshot(&dir, Stack::Flat);
        assert_eq!(keys(&a), ["eroscripts:2", "eroscripts:1"]);
        // Nothing changed: the same deck, not rebuilt.
        let b = snapshot(&dir, Stack::Flat);
        assert!(Arc::ptr_eq(&a.deck, &b.deck));
        assert!(Arc::ptr_eq(&a.files.waiting, &b.files.waiting));
        // A swipe: that file read again, the deck rebuilt, the waiting list kept.
        crate::swipes::EROSCRIPTS
            .set(&dir, "2", crate::swipes::Dir::Left, "t".into())
            .unwrap();
        let c = snapshot(&dir, Stack::Flat);
        assert!(!Arc::ptr_eq(&b.deck, &c.deck));
        assert!(Arc::ptr_eq(&b.files.waiting, &c.files.waiting));
        assert_eq!(keys(&c), ["eroscripts:1"]);
        // The scout's file rewritten: read again.
        std::fs::write(dir.join(report::WAITING_FILE), waiting(&[1, 3]).to_string()).unwrap();
        assert_eq!(
            keys(&snapshot(&dir, Stack::Flat)),
            ["eroscripts:3", "eroscripts:1"]
        );
        // A scene scout's file too, and a broken one is a problem.
        std::fs::write(
            dir.join(scenes::Source::Pmvhaven.file()),
            json!({"scenes": [{"id": "p9", "score": 9.0, "images": pics("p9")}]}).to_string(),
        )
        .unwrap();
        assert_eq!(
            keys(&snapshot(&dir, Stack::Flat)),
            ["pmvhaven:p9", "eroscripts:3", "eroscripts:1"]
        );
        std::fs::write(dir.join(scenes::Source::Pmvhaven.file()), b"{oops").unwrap();
        let d = snapshot(&dir, Stack::Flat);
        assert_eq!(keys(&d), ["eroscripts:3", "eroscripts:1"]);
        assert!(
            d.problems[0].starts_with("pmvhaven-scout.json"),
            "{:?}",
            d.problems
        );
        // A post's frames made (the frames file written): the deck is rebuilt, and a card that
        // was short of pictures comes in.
        std::fs::write(
            dir.join(report::WAITING_FILE),
            waiting(&[1, 3, 4]).to_string(),
        )
        .unwrap();
        let short = snapshot(&dir, Stack::Flat);
        assert_eq!(keys(&short), ["eroscripts:3", "eroscripts:1"]);
        assert_eq!(short.deck.short.len(), 1);
        let files = ["10.jpg", "25.jpg", "50.jpg", "75.jpg"];
        let frames_dir = dir.join("scout-frames/eroscripts/4");
        std::fs::create_dir_all(&frames_dir).unwrap();
        for f in files {
            std::fs::write(frames_dir.join(f), b"jpeg").unwrap();
        }
        std::fs::write(
            dir.join(frames::EROSCRIPTS_FILE),
            json!({"version": 1, "topics": {"4": {"frames": {"at": "t", "source": "s", "files": files}}}}).to_string(),
        )
        .unwrap();
        assert_eq!(
            keys(&snapshot(&dir, Stack::Flat)),
            ["eroscripts:4", "eroscripts:3", "eroscripts:1"]
        );
        // Another tab builds its own deck from the same inputs.
        assert!(snapshot(&dir, Stack::Vr).deck.cards.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

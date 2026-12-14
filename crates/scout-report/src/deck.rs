//! The swipe deck: its tabs (Stack), each mixing every source. Its cards are the EroScripts
//! waiting list's posts with no video in the library and no swipe yet, and the site scouts'
//! scenes (crate::scenes: SexLikeReal, VRBangers / VRConk, PMVHaven, FapTap) not downloaded,
//! not in the library, not swiped and not a video a waiting post brings (the post wins: its
//! script is free), and the yes creators' posts no other card shows (crate::creators). A
//! card's tab: a hand-made twist (`names_twist`: one of a post's `scenes[].axes`, a scene's
//! `script.axes`) → Twist, else VR or Flat by its `vr`, whatever other axes its script has.
//!
//! Ordered by score plus a recency bonus (`swipeDeck.recency` in the shared preferences: newest
//! posts and scenes up to `maxBonus` points, halving every `halfLifeDays` of age, by a post's
//! creation date or a scene's release date), so the best and the newest come first; with a
//! `seed`, each card on a swipe tab is shifted by up to JITTER either way, so the order wanders a
//! little. Every swipe tab (Twist, VR, Flat, SLR) deals the last DECK_YEARS year(s) first
//! and, while that window holds fewer than DECK_MIN cards, goes on with the best of the older
//! ones, so a tab has DECK_MIN cards to deal as long as it holds that many. A request that
//! names its window (`years`) gets exactly that window; the deck says what an older window
//! would add to what it deals (`older`). Scores, tag scores and
//! creampie come from the scouts' files (`score`, `tagScores`, `creampie`); Rust only adds
//! the yes-creator bonus (`swipeDeck.yesCreatorBonus`) to a yes creator's cards. Every card
//! names the creators in it (`people`, crate::creators::Creators::add_people), each with her
//! best picture, which also joins the card's images; dealt posts say what the next download
//! would do with each of their videos (`download`, crate::hosts).
//!
//! A swipe tab deals a card only once it has MIN_PICTURES pictures that pass the picture
//! checks (user, 2026-12-14: "only add a card to the stack after it has at least 4 thumbnails,
//! derived from any source"): frames, the post's or scene's own, its replies', the creators'
//! (`picture`). A card with fewer waits: it isn't dealt or counted in `remaining`, the deal
//! says how many of its window wait (`waitingPictures`), and it comes in by itself once its
//! pictures exist (eroscripts:scout --frames, the scene scouts' stills).
//!
//! Each tab's scored deck, with its cards' pictures, is kept between requests until one of
//! its files changes (crate::cache); a request only applies its seed, years window and
//! `exclude`.

use crate::creators::{Creators, Person};
use crate::hosts::{self, Download};
use crate::picture_checks::Checks;
use crate::report::{self, id_of, str_of, strings_of};
use crate::scenes::{self, Covered, SceneCard};
use crate::swipes::{Dir, Swipes};
use crate::{cache, frames};
use serde::Serialize;
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use video_tags::timefmt::{day_of, now_ms};

pub const DEFAULT_LIMIT: usize = 20;
pub const MAX_LIMIT: usize = 100;
/// Most cards one deck request may leave out (`exclude`: the cards the page holds).
pub const MAX_EXCLUDE: usize = 1000;
/// Score points a seeded deal moves each card of a swipe tab (Twist, VR, Flat, SLR) by, at
/// most, either way (user, 2026-12-02: "max jitter of 2 everywhere"; Free space and
/// Duplicates aren't shuffled).
pub const JITTER: f64 = 2.0;
/// Years back the swipe tabs (Twist, VR, Flat, SLR) deal first (`years`; user, 2026-11-26 for
/// Flat; every tab since 2026-12-02: "most recent posts first" on VR and SLR too).
pub const DECK_YEARS: u32 = 1;
/// Cards a swipe tab has to deal whenever it holds that many: a default window with fewer goes
/// on with older cards, in deck order, until the deal holds this many or the tab has no more
/// (user, 2026-12-11: "we can always allow 100 cards to be loaded"; before, a tab ran dry
/// while hundreds of older cards waited). Swipes make room, so older cards keep coming.
pub const DECK_MIN: usize = 100;
/// Most years a deck request may ask for (`years=N`; 0 = every card, undated ones too).
pub const MAX_YEARS: u32 = 100;
const DAYS_PER_YEAR: i64 = 365;
/// Images per card.
pub const MAX_IMAGES: usize = 5;
/// Pictures a card needs before a swipe tab (Twist, VR, Flat, SLR) deals it: the ones that
/// pass the picture checks (crate::picture_checks), whatever they come from (user,
/// 2026-12-14: "lots of cards with only one still"). scripts/scout-frames.mjs MIN_PICTURES
/// and crates/slr-scout frames.rs take enough frames for a card to get there by them alone.
pub const MIN_PICTURES: usize = 4;
/// Scenes listed per card; the rest only count (`moreScenes`).
pub const MAX_SCENES: usize = 20;
const TOP_TAGS: usize = 3;
/// The source name of a post card (and of its `exclude` entries).
pub const EROSCRIPTS: &str = "eroscripts";

/// The axis a hand-made script has to have to count, for a post and a scene alike (user,
/// 2026-12-12: the device plays stroke and twist, so "a multi axis without a twist is the
/// same as a single axis"). The scouts' axis name, as in shared/preference-score.js
/// hasHandmadeTwist.
pub const TWIST: &str = "twist";

/// Whether a list of hand-made axis names (a post scene's `axes`, a scout scene's
/// `script.axes`) names the twist: the one rule behind the Twist tab and the card's
/// Hand-made twist chip. Axes nobody knows (a packed archive, a creator post) are none.
pub fn names_twist(axes: Option<&Value>) -> bool {
    axes.and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|x| x.as_str() == Some(TWIST)))
}

/// Which cards a deck request deals: anything whose video comes from SexLikeReal (an SLR
/// scene, a post whose video is on SLR) → Slr, since those downloads cost the account's
/// quota; else scripts with a hand-made twist (posts and scenes alike) → Twist, else VR, else
/// flat. `Free` is the Free space tab: library videos to delete (crate::free_space); `Dupes`
/// the Duplicates tab: pairs of library videos (crate::duplicates). Neither is ever a post or
/// scene, so `build` deals them nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Stack {
    #[default]
    Twist,
    Vr,
    Flat,
    Slr,
    Free,
    Dupes,
}

impl Stack {
    pub fn parse(s: &str) -> Option<Stack> {
        match s {
            "twist" => Some(Stack::Twist),
            "vr" => Some(Stack::Vr),
            "flat" => Some(Stack::Flat),
            "slr" => Some(Stack::Slr),
            "free" => Some(Stack::Free),
            "dupes" => Some(Stack::Dupes),
            _ => None,
        }
    }

    /// Most score points a seeded deal of this stack moves a card, either way.
    fn jitter(self) -> f64 {
        match self {
            Stack::Twist | Stack::Vr | Stack::Flat | Stack::Slr => JITTER,
            Stack::Free | Stack::Dupes => 0.0,
        }
    }

    /// The tab a card goes to: SLR first (quota), then a hand-made twist, then VR or flat.
    pub fn of(slr: bool, twist: bool, vr: bool) -> Stack {
        if slr {
            Stack::Slr
        } else if twist {
            Stack::Twist
        } else if vr {
            Stack::Vr
        } else {
            Stack::Flat
        }
    }
}

/// What one deck request asks for.
#[derive(Debug, Clone, PartialEq)]
pub struct Deal {
    pub limit: usize,
    /// Shuffle a little (by the stack's jitter); the same seed deals the same order, so the
    /// pages of one visit agree. None = strictly by score.
    pub seed: Option<u64>,
    /// Cards the page holds already (on screen, or skipped for later), as `<source>:<id>`
    /// (DeckCard::key): ids of different sources may be equal.
    pub exclude: HashSet<String>,
    pub stack: Stack,
    /// Deal only cards dated within this many years (0 = all, undated included), however few.
    /// None = the stack's default: DECK_YEARS first, topped up to DECK_MIN, on the swipe tabs;
    /// all on Free space and Duplicates.
    pub years: Option<u32>,
    /// Today as days since 1970-01-01, for the recency bonus and the years window; None (tests
    /// of score order) leaves both out.
    pub today: Option<i64>,
}

impl Default for Deal {
    fn default() -> Self {
        Deal {
            limit: DEFAULT_LIMIT,
            seed: None,
            exclude: HashSet::new(),
            stack: Stack::default(),
            years: None,
            today: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deck {
    /// Cards left to swipe in this deal (all it can reach, not just the ones returned): the
    /// tab's cards within the years window, plus the older ones a short default window goes
    /// on with. Only cards with MIN_PICTURES pictures.
    pub remaining: usize,
    /// Cards of this deal's years window (of the whole tab without one) that aren't dealt or
    /// counted in `remaining` because they have fewer than MIN_PICTURES pictures yet.
    pub waiting_pictures: usize,
    /// A built deck's cards short of MIN_PICTURES (`picture`): the day each dates from (None:
    /// undated), which is all a deal needs of them.
    #[serde(skip)]
    pub short: Vec<Option<i64>>,
    /// Right swipes in this tab still to download, every source: waiting posts not in the
    /// library (the next `eroscripts:scout --fetch --auto`) and scenes not fetched or in the
    /// library (each scout's `--fetch`).
    pub wanted: usize,
    /// When the EroScripts scout last scanned the forum (`lastScanAt` in its state file).
    pub last_scan_at: Option<String>,
    /// When each scene scout last wrote its file (`generatedAt`), by source name.
    pub generated_at: BTreeMap<&'static str, Option<String>>,
    /// slr:scout's last quota read: `{checkedAt, scripts, aiScripts, videos}`, each
    /// `{remaining, total, usageExpiresAt}`; null when never read. The page shows it on VR.
    pub quota: Value,
    /// Why the last quota read failed (`no session`, `session expired`, …).
    pub quota_error: Option<String>,
    /// Files that exist but couldn't be read or parsed.
    pub problems: Vec<String>,
    /// The years window this deal used (None: every card). A default deal may reach past it
    /// (DECK_MIN).
    pub years: Option<u32>,
    /// What the next older window adds to this deal's cards, when it leaves any out.
    pub older: Option<Older>,
    /// The first `limit` cards, in deck order.
    pub cards: Vec<DeckCard>,
}

/// The next window back: ask `years=<years>` (0 = every card, the undated too) for `count`
/// cards this deal doesn't reach.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Older {
    pub years: u32,
    pub count: usize,
}

/// `swipeDeck.recency`: a card's bonus for being new.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recency {
    /// Points a card dated today gets.
    pub max_bonus: f64,
    /// Days after which the bonus has halved.
    pub half_life_days: f64,
}

impl Recency {
    /// The shared preferences' (`shared/content-preferences.json`).
    pub fn shared() -> Recency {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Shared {
            swipe_deck: SwipeDeck,
        }
        #[derive(serde::Deserialize)]
        struct SwipeDeck {
            recency: Recency,
        }
        serde_json::from_str::<Shared>(crate::creators::SHARED)
            .expect("shared/content-preferences.json: swipeDeck.recency")
            .swipe_deck
            .recency
    }

    /// The bonus for a card `age` days old (a future date counts as today).
    pub fn bonus(self, age: i64) -> f64 {
        self.max_bonus * 0.5f64.powf(age.max(0) as f64 / self.half_life_days)
    }
}

/// Today, as days since 1970-01-01 (UTC).
pub fn today() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| (d.as_secs() / 86_400) as i64)
}

/// One card; its `source` says where its swipe goes.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum DeckCard {
    /// A waiting EroScripts post (`source: "eroscripts"`): `/api/swipe`.
    Post(Card),
    /// A scout's scene: `/api/scenes/<source>/swipe`.
    Scene(SceneCard),
}

impl DeckCard {
    pub fn source(&self) -> &'static str {
        match self {
            DeckCard::Post(p) => p.source,
            DeckCard::Scene(s) => s.source,
        }
    }

    /// The card's id within its source.
    pub fn id(&self) -> String {
        match self {
            DeckCard::Post(p) => p.id.to_string(),
            DeckCard::Scene(s) => s.id.clone(),
        }
    }

    /// `<source>:<id>`: the card's identity across sources (`exclude` takes these).
    pub fn key(&self) -> String {
        format!("{}:{}", self.source(), self.id())
    }

    pub fn images(&self) -> &[Image] {
        match self {
            DeckCard::Post(p) => &p.images,
            DeckCard::Scene(s) => &s.images,
        }
    }

    pub fn score(&self) -> f64 {
        match self {
            DeckCard::Post(p) => p.score,
            DeckCard::Scene(s) => s.score,
        }
        .unwrap_or(f64::NEG_INFINITY)
    }

    /// The day the card dates from: a post's creation, a scene's release (or a creator post's
    /// creation); None when unknown.
    fn day(&self) -> Option<i64> {
        match self {
            DeckCard::Post(p) => p.created.as_deref(),
            DeckCard::Scene(s) => s.date.as_deref(),
        }
        .and_then(day_of)
    }

    fn new_bonus(&self) -> f64 {
        match self {
            DeckCard::Post(p) => p.new_bonus,
            DeckCard::Scene(s) => s.new_bonus,
        }
        .unwrap_or(0.0)
    }

    fn set_new_bonus(&mut self, bonus: Option<f64>) {
        match self {
            DeckCard::Post(p) => p.new_bonus = bonus,
            DeckCard::Scene(s) => s.new_bonus = bonus,
        }
    }

    /// What the seeded jitter is drawn from: a post's topic id (as before scenes joined the
    /// tabs), else a hash of the key, so equal ids of two sources move independently.
    fn jitter_id(&self) -> u64 {
        match self {
            DeckCard::Post(p) => p.id,
            DeckCard::Scene(_) => fnv1a(self.key().as_bytes()),
        }
    }

    /// Ties in score: posts first, then SLR, VRBangers, PMVHaven, FapTap; within a source
    /// the newest (highest) id first.
    fn tie(&self, other: &DeckCard) -> Ordering {
        let rank =
            |s: &SceneCard| scenes::Source::parse(s.source).map_or(usize::MAX, |src| src as usize);
        match (self, other) {
            (DeckCard::Post(a), DeckCard::Post(b)) => b.id.cmp(&a.id),
            (DeckCard::Post(_), DeckCard::Scene(_)) => Ordering::Less,
            (DeckCard::Scene(_), DeckCard::Post(_)) => Ordering::Greater,
            (DeckCard::Scene(a), DeckCard::Scene(b)) => rank(a)
                .cmp(&rank(b))
                .then_with(|| (b.id.len(), &b.id).cmp(&(a.id.len(), &a.id))),
        }
    }
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    /// Always `eroscripts`.
    pub source: &'static str,
    pub id: u64,
    pub url: String,
    pub title: Option<String>,
    pub author: Option<String>,
    /// Up to MAX_IMAGES (card_images): the post's preview frames on disk (`frames/eroscripts/…`,
    /// crate::frames), then the state's https `images` (else its `image`), the first post's
    /// before the replies', then the creators' pictures; each with where it comes from.
    pub images: Vec<Image>,
    pub score: Option<f64>,
    /// The recency bonus this deal ranked it with (Recency; not part of `score`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_bonus: Option<f64>,
    pub vr: bool,
    /// One of its scenes scripts the twist by hand (`handmade_twist`): the Hand-made twist chip.
    pub handmade_twist: bool,
    /// Scenes (one video each; a packed archive counts as one).
    pub videos: usize,
    pub creampie: bool,
    pub top_tags: Vec<TagScore>,
    /// Every tag of the post with its tag score (`tagScores`, else 0): highest first, ties by name.
    pub tags: Vec<TagScore>,
    /// The first video's length: its main script's (`durationMs`, set by the scout),
    /// else the host's listed video length.
    pub runtime_ms: Option<u64>,
    /// The first video's main-script speed per time bin, in position units per second
    /// (`heat`, set by the scout from shared/heatmap-strip.js computeBins); empty = unknown.
    pub heat: Vec<u32>,
    pub likes: Option<i64>,
    /// Hosts of the post's videos.
    pub hosts: Vec<String>,
    /// Total size of the videos whose size is known, in GB (10^9 bytes).
    pub gb: Option<f64>,
    /// When the topic was created and last active (the state's `created`, `bumped`).
    pub created: Option<String>,
    pub bumped: Option<String>,
    /// The first MAX_SCENES scenes.
    pub scenes: Vec<SceneInfo>,
    /// Scenes left out of `scenes`.
    pub more_scenes: usize,
    /// The first scene whose video is on SexLikeReal (`eroscripts:scout --fetch` downloads it
    /// from there with the account's quota).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slr_video: Option<SlrVideo>,
    /// The yes creator (crate::creators) whose post it is: the Creator badge; the score
    /// includes the creator bonus.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    /// The creators in the post (crate::creators::Person), at most two, each with her picture.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<Person>,
    /// Each video's download state now (crate::hosts): MEGA out of bandwidth, a pixeldrain
    /// file to save by hand, gone, broken, …; set on dealt cards.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub download: Vec<Download>,
    /// The post's subtitles (`subtitles`): the Subtitles chip.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitles: Option<Subtitles>,
}

/// What the scout knows of a post's subtitles.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Subtitles {
    /// Subtitle files the scout paired with the post's scenes (`scenes[].subtitles`); with
    /// one or more the card shows the Subtitles chip.
    pub files: usize,
    /// Their language codes (`lang`: `en`, `ja`, …), distinct, in order; a file whose name
    /// names no language adds none.
    pub languages: Vec<String>,
    /// The score's `subtitles` part (the scout's `subtitleScore`): what the post's JAV tags
    /// cost, given back.
    pub score: f64,
}

/// A post's video on SexLikeReal (the scout's `scene.video` with `host: "slr"`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlrVideo {
    pub scene_id: Option<u64>,
    /// The scene's page (https only).
    pub url: Option<String>,
}

/// One scene (video) of a post, as the card lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneInfo {
    /// The video's file name, else the scene's base name.
    pub name: Option<String>,
    pub host: Option<String>,
    /// The video on its host (rule34video, pixeldrain, MEGA, SLR, …; https only): the card's
    /// Watch link.
    pub url: Option<String>,
    /// Bytes, when the host lists them.
    pub size: Option<u64>,
    pub runtime_ms: Option<u64>,
    /// Axes the scene scripts besides stroke (unknown for a packed archive).
    pub axes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TagScore {
    pub tag: String,
    pub score: f64,
}

/// Everything a deck is built from, parsed (missing files are `Null` / empty); crate::cache
/// keeps them between requests.
#[derive(Debug, Default)]
pub struct Files {
    /// eroscripts-scout-state.json: titles, authors, images, dates, lastScanAt.
    pub state: Arc<Value>,
    /// eroscripts-scout.json: the waiting posts.
    pub waiting: Arc<Value>,
    /// The library's videos per topic id (crate::library::topic_videos).
    pub videos: Arc<HashMap<u64, usize>>,
    /// eroscripts-scout-swipes.json.
    pub post_swipes: Arc<Swipes>,
    /// Each scene scout's file with its swipes.
    pub scenes: Vec<(scenes::Source, Arc<Value>, Arc<Swipes>)>,
    /// creators.json, creator-swipes.json and the yes-creator bonus.
    pub creators: Arc<Creators>,
}

impl Files {
    fn scene_file(&self, source: scenes::Source) -> &Value {
        self.scenes
            .iter()
            .find(|(s, _, _)| *s == source)
            .map_or(&Value::Null, |(_, f, _)| f)
    }
}

/// Deal the cards `deal` asks for from the files (crate::cache), whose decks come with every
/// card's pictures and without the cards short of MIN_PICTURES (`picture`). Every dealt post
/// gets its videos' download states (`download`), and a host's picture with a card-sized copy
/// is listed as that copy (crate::thumbs).
pub fn load(user_data: &Path, deal: &Deal) -> Deck {
    let snap = cache::snapshot(user_data, deal.stack);
    let mut deck = snap.deck.dealt(deal);
    let dealt_posts: HashSet<u64> = deck
        .cards
        .iter()
        .filter_map(|c| match c {
            DeckCard::Post(p) => Some(p.id),
            DeckCard::Scene(_) => None,
        })
        .collect();
    let post_scenes: HashMap<u64, &[Value]> = candidates(&snap.files.waiting)
        .filter(|(id, _)| dealt_posts.contains(id))
        .map(|(id, cand)| (id, cand_scenes(cand)))
        .collect();
    let now = now_ms();
    for card in &mut deck.cards {
        let images = match card {
            DeckCard::Post(p) => {
                p.download = hosts::status(
                    p.id,
                    post_scenes.get(&p.id).copied().unwrap_or_default(),
                    &snap.hosts,
                    &snap.rejected,
                    now,
                );
                &mut p.images
            }
            DeckCard::Scene(s) => &mut s.images,
        };
        for img in images.iter_mut() {
            if let Some(local) = crate::thumbs::served(user_data, &img.url) {
                img.url = local;
            }
        }
    }
    deck.problems = snap.problems.clone();
    deck
}

/// Every card `deal` reaches with every picture it could show, by the hosts' URLs: no picture
/// checks, no MAX_IMAGES and no MIN_PICTURES. deck:pictures looks at them all, so a card's
/// pictures are checked before it is dealt and the ones past its first five too.
pub fn load_unchecked(user_data: &Path, deal: &Deal) -> Deck {
    let snap = cache::snapshot(user_data, deal.stack);
    let mut deck = build(&snap.files, deal.stack);
    picture(
        &mut deck,
        user_data,
        &snap.files,
        &snap.frames,
        &Checks::default(),
        (0, usize::MAX),
    );
    let mut deck = deck.dealt(deal);
    deck.problems = snap.problems.clone();
    deck
}

/// Give every card of a built deck its pictures: its frames first (those on disk of a post's
/// record in `made`, frames::EROSCRIPTS_FILE, or of an SLR scene's `frames` in
/// slr-scout.json), then its own, less those `checks` found useless or repeated
/// (card_images), then the pictures of the creators it names (`people`). `(min, max)`: a card
/// keeps at most `max` pictures, and one left with fewer than `min` leaves the deck (`short`
/// keeps its day; `remaining` counts the rest): a tab's deck takes (MIN_PICTURES, MAX_IMAGES).
pub fn picture(
    deck: &mut Deck,
    user_data: &Path,
    files: &Files,
    made: &Value,
    checks: &Checks,
    (min, max): (usize, usize),
) {
    let slr = scenes::Source::Slr;
    let slr_scenes: HashMap<String, &Value> = if deck.cards.iter().any(|c| c.source() == slr.name())
    {
        scenes::scenes(slr, files.scene_file(slr)).collect()
    } else {
        HashMap::new()
    };
    let mut ready = Vec::with_capacity(deck.cards.len());
    for mut card in deck.cards.drain(..) {
        let (images, made_frames) = match &mut card {
            DeckCard::Post(p) => {
                let rec = frames::post_record(made, p.id);
                let made = frames::urls(user_data, frames::Source::Eroscripts, p.id, rec);
                (&mut p.images, made)
            }
            DeckCard::Scene(s) => {
                let slr_frames = match (s.id.parse::<u64>(), slr_scenes.get(&s.id)) {
                    (Ok(id), Some(rec)) if s.source == slr.name() => {
                        frames::urls(user_data, frames::Source::Slr, id, rec)
                    }
                    _ => Vec::new(),
                };
                (&mut s.images, slr_frames)
            }
        };
        let made_frames = made_frames
            .into_iter()
            .map(|url| Image::new(url, Origin::Frame))
            .collect();
        card_images(made_frames, images, checks, max);
        files.creators.add_people(user_data, &mut card, max);
        if card.images().len() < min {
            deck.short.push(card.day());
        } else {
            ready.push(card);
        }
    }
    deck.cards = ready;
    deck.remaining = deck.cards.len();
    deck.waiting_pictures = deck.short.len();
}

impl Deck {
    /// The cards `deal` asks for, from this (a tab's every card in score order). With `today`:
    /// each card gets its recency bonus, and cards older than the years window are left out,
    /// except that a swipe tab's default window with fewer than DECK_MIN cards goes on with
    /// the older ones until the deal holds DECK_MIN (`remaining` counts the deal; `older` says
    /// what the next window back adds to it). Order: score + recency bonus (+ the seeded
    /// jitter), the window's cards before the older ones. Then leave out `exclude`
    /// (`remaining` still counts them), and keep the first `limit`. Only those are copied.
    /// `waitingPictures` counts the cards short of pictures (`short`) the same window holds.
    pub fn dealt(&self, deal: &Deal) -> Deck {
        self.dealt_with(deal, Recency::shared())
    }

    fn dealt_with(&self, deal: &Deal, recency: Recency) -> Deck {
        // Each card's age in days (None: undated), and from it the bonus it's dealt with.
        let ages: Option<Vec<Option<i64>>> = deal.today.map(|today| {
            self.cards
                .iter()
                .map(|c| c.day().map(|d| today - d))
                .collect()
        });
        let bonus = |i: usize| {
            let age = ages.as_ref()?[i]?;
            Some((recency.bonus(age) * 10.0).round() / 10.0)
        };
        // Indexes into `cards`, best first.
        let order = |cards: &mut Vec<usize>| {
            let amp = deal.stack.jitter();
            let mut keyed: Vec<(f64, usize)> = cards
                .iter()
                .map(|&i| {
                    let c = &self.cards[i];
                    let new = if ages.is_some() {
                        bonus(i).unwrap_or(0.0)
                    } else {
                        c.new_bonus()
                    };
                    let shift = deal.seed.map_or(0.0, |s| jitter(s, c.jitter_id(), amp));
                    (c.score() + new + shift, i)
                })
                .collect();
            keyed.sort_by(|(ka, a), (kb, b)| {
                kb.total_cmp(ka)
                    .then_with(|| self.cards[*a].tie(&self.cards[*b]))
            });
            cards.clear();
            cards.extend(keyed.into_iter().map(|(_, i)| i));
        };
        let mut picked: Vec<usize> = (0..self.cards.len()).collect();
        // The cards older than the years window.
        let mut late: Vec<usize> = Vec::new();
        let (mut remaining, mut years_used, mut older) = (self.remaining, self.years, None);
        let default_years = matches!(
            deal.stack,
            Stack::Twist | Stack::Vr | Stack::Flat | Stack::Slr
        )
        .then_some(DECK_YEARS);
        let window = ages
            .as_ref()
            .zip(deal.years.or(default_years).filter(|y| *y > 0));
        if let Some((ages, years)) = window {
            let days = i64::from(years) * DAYS_PER_YEAR;
            (picked, late) = picked
                .into_iter()
                .partition(|&i| ages[i].is_some_and(|age| age < days));
            years_used = Some(years);
        }
        if deal.seed.is_some() || deal.today.is_some() {
            order(&mut picked);
        }
        if let Some((ages, _)) = window {
            if deal.years.is_none() && picked.len() < DECK_MIN && !late.is_empty() {
                order(&mut late);
                let top_up = (DECK_MIN - picked.len()).min(late.len());
                picked.extend(late.drain(..top_up));
            }
            let left_out: Vec<Option<i64>> = late.iter().map(|&i| ages[i]).collect();
            older = next_window(&left_out);
            remaining = picked.len();
        }
        let waiting_pictures = match (window, deal.today) {
            (Some((_, years)), Some(today)) => {
                let days = i64::from(years) * DAYS_PER_YEAR;
                let within = |day: &&Option<i64>| day.is_some_and(|d| today - d < days);
                self.short.iter().filter(within).count()
            }
            _ => self.short.len(),
        };
        let cards = picked
            .into_iter()
            .filter(|&i| deal.exclude.is_empty() || !deal.exclude.contains(&self.cards[i].key()))
            .take(deal.limit)
            .map(|i| {
                let mut c = self.cards[i].clone();
                if deal.today.is_some() {
                    c.set_new_bonus(bonus(i));
                }
                c
            })
            .collect();
        Deck {
            remaining,
            waiting_pictures,
            short: Vec::new(),
            wanted: self.wanted,
            last_scan_at: self.last_scan_at.clone(),
            generated_at: self.generated_at.clone(),
            quota: self.quota.clone(),
            quota_error: self.quota_error.clone(),
            problems: self.problems.clone(),
            years: years_used,
            older: older.or_else(|| self.older.clone()),
            cards,
        }
    }
}

/// The next years window back from the ages in days of the cards a deal left out (None:
/// undated): the smallest one that adds a dated card, else (only undated cards left) every card.
fn next_window(ages: &[Option<i64>]) -> Option<Older> {
    if ages.is_empty() {
        return None;
    }
    match ages.iter().flatten().min() {
        Some(&youngest) => {
            let years = (youngest / DAYS_PER_YEAR + 1).min(i64::from(MAX_YEARS)) as u32;
            let limit = i64::from(years) * DAYS_PER_YEAR;
            Some(Older {
                years,
                count: ages.iter().flatten().filter(|a| **a < limit).count(),
            })
        }
        None => Some(Older {
            years: 0,
            count: ages.len(),
        }),
    }
}

/// Highest `key` first (each card's key computed once); ties by DeckCard::tie.
fn sort(cards: &mut Vec<DeckCard>, key: impl Fn(&DeckCard) -> f64) {
    let mut keyed: Vec<(f64, DeckCard)> = cards.drain(..).map(|c| (key(&c), c)).collect();
    keyed.sort_by(|(ka, a), (kb, b)| kb.total_cmp(ka).then_with(|| a.tie(b)));
    cards.extend(keyed.into_iter().map(|(_, c)| c));
}

/// Card `id`'s score shift for `seed`, in [-amplitude, amplitude] (splitmix64 of both):
/// the same for a seed and id on every request.
pub fn jitter(seed: u64, id: u64, amplitude: f64) -> f64 {
    let mut z = (seed ^ id.wrapping_mul(0x9E37_79B9_7F4A_7C15)).wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    let unit = (z >> 11) as f64 / (1u64 << 53) as f64; // [0, 1)
    (unit * 2.0 - 1.0) * amplitude
}

fn candidates(waiting: &Value) -> impl Iterator<Item = (u64, &Value)> {
    waiting
        .get("candidates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| Some((id_of(c.get("id")?)?, c)))
}

/// Whether `id` is on the waiting list.
pub fn is_waiting(waiting: &Value, id: u64) -> bool {
    candidates(waiting).any(|(c, _)| c == id)
}

/// The scout's videos on SexLikeReal: the scenes' `video` objects with `host: "slr"`.
fn slr_videos(cand: &Value) -> impl Iterator<Item = &Value> {
    cand.get("scenes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| s.get("video"))
        .filter(|v| v.get("host").and_then(Value::as_str) == Some("slr"))
}

/// Whether a waiting post has a hand-made twist: one of its scenes' `axes` names it
/// (`names_twist`). Read from the axes every time: lists saved before 2026-12-12 carry an
/// `axisType` that said "multi" for any hand-made axis and for packed archives.
pub fn handmade_twist(cand: &Value) -> bool {
    cand_scenes(cand).iter().any(|s| names_twist(s.get("axes")))
}

/// A waiting post's tab: its video on SexLikeReal (a scene's `video.host` "slr") → Slr,
/// else a hand-made twist (`handmade_twist`) → Twist, else VR or Flat by `vr` (other
/// hand-made axes and packed archives, whose axes aren't known, too).
pub fn post_stack(cand: &Value) -> Stack {
    Stack::of(
        slr_videos(cand).next().is_some(),
        handmade_twist(cand),
        cand.get("vr").and_then(Value::as_bool).unwrap_or(false),
    )
}

/// Every card of `stack`, in deck order (no frames; `problems` empty). Yes creators' cards
/// carry her name and the creator bonus, and her other posts come as creator cards
/// (crate::creators).
pub fn build(f: &Files, stack: Stack) -> Deck {
    let shared = image_counts(&f.state);
    let mut wanted = 0;
    let mut cards = Vec::new();
    for (id, cand) in candidates(&f.waiting) {
        if f.videos.get(&id).is_some_and(|&n| n > 0) || post_stack(cand) != stack {
            continue;
        }
        // A creator post swiped on its creator card is on the waiting list once creators:scout
        // hands it over (`--add`): it counts as swiped here too.
        let creator_choice = f.creators.post_choice(&format!("eroscripts:{id}"));
        match (f.post_swipes.dir(&id.to_string()), creator_choice) {
            (Some(Dir::Right), _) | (None, Some("want")) => wanted += 1,
            (Some(Dir::Left), _) | (None, Some(_)) => {}
            (None, None) => cards.push(DeckCard::Post(card(
                id,
                cand,
                f.state.pointer(&format!("/topics/{id}")),
                &shared,
            ))),
        }
    }
    let covered = Covered::of(&f.waiting);
    let mut generated_at = BTreeMap::new();
    for (source, file, swipes) in &f.scenes {
        generated_at.insert(source.name(), str_of(file, "generatedAt"));
        for (id, scene) in scenes::scenes(*source, file) {
            if scenes::is_done(scene)
                || covered.covers(*source, &id, scene)
                || scenes::stack_of(*source, scene) != stack
            {
                continue;
            }
            match swipes.dir(&id) {
                Some(Dir::Right) => wanted += 1,
                Some(Dir::Left) => {}
                None => cards.push(DeckCard::Scene(scenes::card(*source, id, scene))),
            }
        }
    }
    for c in &mut cards {
        f.creators.tag(c);
    }
    // Posts another card shows (or showed: swiped, in the library) never come as creator cards.
    let shown: HashSet<String> = candidates(&f.waiting)
        .map(|(id, _)| format!("eroscripts:{id}"))
        .chain(
            scenes::scenes(scenes::Source::Faptap, f.scene_file(scenes::Source::Faptap))
                .map(|(id, _)| format!("faptap:{id}")),
        )
        .collect();
    let (creator_cards, creator_wanted) = f.creators.cards(stack, &shown, &f.videos);
    wanted += creator_wanted;
    cards.extend(creator_cards.into_iter().map(DeckCard::Scene));
    sort(&mut cards, DeckCard::score);
    let slr = f.scene_file(scenes::Source::Slr);
    Deck {
        remaining: cards.len(),
        waiting_pictures: 0,
        short: Vec::new(),
        wanted,
        last_scan_at: str_of(&f.state, "lastScanAt"),
        generated_at,
        quota: slr.get("quota").cloned().unwrap_or(Value::Null),
        quota_error: str_of(slr, "quotaError"),
        problems: Vec::new(),
        years: None,
        older: None,
        cards,
    }
}

/// A waiting post's subtitles: the files on its scenes and the score part the scout gave it
/// (`subtitleScore`, set for a post with subtitle files or the forum's `subtitles` tag); None
/// for a post with neither.
pub fn subtitles(cand: &Value) -> Option<Subtitles> {
    let files: Vec<&Value> = cand_scenes(cand)
        .iter()
        .filter_map(|s| s.get("subtitles").and_then(Value::as_array))
        .flatten()
        .collect();
    let score = cand.get("subtitleScore").and_then(Value::as_f64);
    if files.is_empty() && score.is_none() {
        return None;
    }
    let mut languages: Vec<String> = Vec::new();
    for lang in files.iter().filter_map(|f| f.get("lang")?.as_str()) {
        if !lang.is_empty() && !languages.iter().any(|l| l == lang) {
            languages.push(lang.to_string());
        }
    }
    Some(Subtitles {
        files: files.len(),
        languages,
        score: score.unwrap_or(0.0),
    })
}

/// A waiting post's scenes (one video each).
fn cand_scenes(cand: &Value) -> &[Value] {
    cand.get("scenes")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn card(id: u64, cand: &Value, rec: Option<&Value>, shared: &HashMap<&str, usize>) -> Card {
    let rec = rec.unwrap_or(&Value::Null);
    let scenes = cand_scenes(cand);
    let tags = post_tags(cand);
    Card {
        source: EROSCRIPTS,
        id,
        url: format!("{}{id}", report::FORUM_TOPIC),
        title: str_of(rec, "title").or_else(|| str_of(cand, "title")),
        author: str_of(rec, "author").or_else(|| str_of(cand, "author")),
        images: images(rec, shared),
        score: cand.get("score").and_then(Value::as_f64),
        new_bonus: None,
        vr: cand.get("vr").and_then(Value::as_bool).unwrap_or(false),
        handmade_twist: handmade_twist(cand),
        videos: scenes.len(),
        creampie: cand
            .get("creampie")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        top_tags: top_tags(&tags),
        tags,
        runtime_ms: scenes.first().and_then(runtime_ms),
        heat: scenes.first().map(heat).unwrap_or_default(),
        likes: cand.get("likes").and_then(Value::as_i64),
        hosts: strings_of(cand, "hosts").unwrap_or_default(),
        gb: report::total_gb(scenes),
        created: str_of(rec, "created"),
        bumped: str_of(rec, "bumped"),
        scenes: scenes.iter().take(MAX_SCENES).map(scene_info).collect(),
        more_scenes: scenes.len().saturating_sub(MAX_SCENES),
        slr_video: slr_videos(cand).next().map(|v| SlrVideo {
            scene_id: v.get("slrSceneId").and_then(id_of),
            url: str_of(v, "url").filter(|u| u.starts_with("https://")),
        }),
        creator: None,
        people: Vec::new(),
        download: Vec::new(),
        subtitles: subtitles(cand),
    }
}

fn scene_info(scene: &Value) -> SceneInfo {
    let video = scene.get("video").unwrap_or(&Value::Null);
    SceneInfo {
        name: str_of(video, "name").or_else(|| str_of(scene, "base")),
        host: str_of(video, "host"),
        url: str_of(video, "url").and_then(|u| watch_url(&u)),
        size: video.get("size").and_then(Value::as_u64),
        runtime_ms: runtime_ms(scene),
        axes: strings_of(scene, "axes").unwrap_or_default(),
    }
}

/// A video link to open in a browser (https only): pixeldrain's file API (`/api/file/<id>…`,
/// which downloads) becomes its viewer page (`/u/<id>`); other hosts' pages as they are.
pub fn watch_url(url: &str) -> Option<String> {
    if !url.starts_with("https://") {
        return None;
    }
    if let Some(rest) = url.strip_prefix("https://pixeldrain.com/api/file/") {
        let id: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        if !id.is_empty() {
            return Some(format!("https://pixeldrain.com/u/{id}"));
        }
    }
    Some(url.to_string())
}

fn runtime_ms(scene: &Value) -> Option<u64> {
    let ms = scene
        .get("durationMs")
        .and_then(Value::as_f64)
        .or_else(|| {
            scene
                .pointer("/video/duration")
                .and_then(Value::as_f64)
                .map(|s| s * 1000.0)
        })?;
    (ms.is_finite() && ms > 0.0).then_some(ms.round() as u64)
}

/// Longest heat strip passed on (the scout stores 100 bins).
const MAX_HEAT_BINS: usize = 200;

fn heat(scene: &Value) -> Vec<u32> {
    scene
        .get("heat")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_HEAT_BINS)
        .map(|v| {
            v.as_f64()
                .filter(|f| f.is_finite() && *f > 0.0)
                .map_or(0, |f| f.round() as u32)
        })
        .collect()
}

/// An upload shown by this many judged posts or more is the poster's branding (Patreon
/// banner, host logo, signature), not a scene preview: the deck leaves it out.
pub const SHARED_IMAGE_POSTS: usize = 3;

/// Where a card's picture comes from: the page draws its icon in a corner of the picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// A frame the scouts took of the video (crate::frames).
    Frame,
    /// The post's first post (an EroScripts post, a creator's post).
    Post,
    /// A reply in the post's topic.
    Reply,
    /// The site's own still of a scene (SLR, VRBangers, PMVHaven, FapTap).
    Scene,
    /// A creator's picture (crate::creators::Person).
    Creator,
}

/// One picture of a card: `{url, from}`, the URL the page loads (a host's https picture, or a
/// relative `frames/…`, `pictures/…` or `thumbs/…` one) and where it comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Image {
    pub url: String,
    pub from: Origin,
}

impl Image {
    pub fn new(url: impl Into<String>, from: Origin) -> Image {
        Image {
            url: url.into(),
            from,
        }
    }
}

impl AsRef<str> for Image {
    fn as_ref(&self) -> &str {
        &self.url
    }
}

/// A card's pictures in the order it shows them: `frames` first (a card's pictures are mostly
/// its video's), then `own` (a post's first post's, then its replies'; a scene's stills), less
/// what `checks` (crate::picture_checks) found useless or repeated, at most `max`. The
/// creators' pictures come last (crate::creators::Creators::add_people makes room for them).
pub fn card_images(frames: Vec<Image>, own: &mut Vec<Image>, checks: &Checks, max: usize) {
    let mut all = frames;
    all.append(own);
    checks.keep(&mut all);
    all.truncate(max);
    *own = all;
}

/// An upload's identity: the SHA-1 Discourse puts in its file name (the original and its
/// optimized copies share it), else the whole URL.
fn image_key(url: &str) -> &str {
    let name = url.rsplit('/').next().unwrap_or(url);
    let hex = name.bytes().take_while(u8::is_ascii_hexdigit).count();
    if hex == 40 { &name[..40] } else { url }
}

/// The images a state record lists, with where the topic shows each: `images` (since
/// eroscripts:scout's IMAGES_VERSION 3 `{url, from: "post" | "reply"}`; before, plain URLs,
/// all the first post's), else (records from before images were kept) its single `image`.
pub fn record_images(rec: &Value) -> Vec<(&str, Origin)> {
    match rec.get("images").and_then(Value::as_array) {
        Some(list) => list
            .iter()
            .filter_map(|v| match v {
                Value::String(url) => Some((url.as_str(), Origin::Post)),
                Value::Object(o) => Some((
                    o.get("url")?.as_str()?,
                    if o.get("from").and_then(Value::as_str) == Some("reply") {
                        Origin::Reply
                    } else {
                        Origin::Post
                    },
                )),
                _ => None,
            })
            .collect(),
        None => rec
            .get("image")
            .and_then(Value::as_str)
            .map(|url| (url, Origin::Post))
            .into_iter()
            .collect(),
    }
}

/// How many judged posts show each upload (image_key), first post or reply alike.
fn image_counts(state: &Value) -> HashMap<&str, usize> {
    let mut counts = HashMap::new();
    for rec in state
        .get("topics")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|t| t.values())
    {
        let keys: BTreeSet<&str> = record_images(rec)
            .into_iter()
            .map(|(url, _)| image_key(url))
            .collect();
        for key in keys {
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    counts
}

/// The record's images (record_images): https only, deduped, without uploads that
/// SHARED_IMAGE_POSTS or more posts show, the first post's before the replies' (the scout keeps
/// up to eight; card_images cuts to MAX_IMAGES after the picture checks). An empty `images`
/// stays empty: the scout found nothing worth showing.
fn images(rec: &Value, shared: &HashMap<&str, usize>) -> Vec<Image> {
    let mut found = record_images(rec);
    found.sort_by_key(|(_, from)| *from);
    let mut out: Vec<Image> = Vec::new();
    for (url, from) in found {
        let key = image_key(url);
        if !url.starts_with("https://")
            || shared.get(key).is_some_and(|&n| n >= SHARED_IMAGE_POSTS)
            || out.iter().any(|u| image_key(&u.url) == key)
        {
            continue;
        }
        out.push(Image::new(url, from));
    }
    out
}

/// Every tag of the post (`tags`, plus any other `tagScores` key) with its tag score, else 0:
/// highest first, ties by name.
pub(crate) fn post_tags(cand: &Value) -> Vec<TagScore> {
    let scores = cand.get("tagScores").and_then(Value::as_object);
    let names = strings_of(cand, "tags")
        .unwrap_or_default()
        .into_iter()
        .chain(scores.into_iter().flat_map(|m| m.keys().cloned()));
    let mut seen = HashSet::new();
    let mut tags: Vec<TagScore> = names
        .filter(|t| !t.is_empty() && seen.insert(t.clone()))
        .map(|tag| {
            let score = scores
                .and_then(|m| m.get(&tag))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            TagScore { tag, score }
        })
        .collect();
    tags.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.tag.cmp(&b.tag)));
    tags
}

/// The post's best TOP_TAGS tags (`tags` comes sorted from post_tags): positive scores only.
pub(crate) fn top_tags(tags: &[TagScore]) -> Vec<TagScore> {
    tags.iter()
        .filter(|t| t.score > 0.0)
        .take(TOP_TAGS)
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenes::Source;
    use crate::swipes::{self, Swipe};
    use serde_json::json;

    fn waiting() -> Value {
        json!({"candidates": [
            {"id": 10, "title": "Ten", "author": "a", "score": 5.0, "vr": true,
             "creampie": true, "likes": 42, "hosts": ["pixeldrain", "MEGA"],
             "tags": ["pov", "vr", "anal", "solo", "", "pov"],
             "tagScores": {"pov": 2, "vr": 1, "anal": -3, "toys": 0.5},
             "scenes": [{"axes": ["twist", "roll"], "durationMs": 754321, "heat": [0, 120.4, -5, "x", 480],
                         "video": {"duration": 9, "name": "Ten.mp4", "host": "pixeldrain", "size": 1_500_000_000u64,
                                   "url": "https://pixeldrain.com/api/file/ten?download"}},
                        {"base": "Ten B", "axes": ["roll", "surge"], "video": {"url": "http://plain/ten-b"}}]},
            {"id": 11, "title": "Eleven", "score": 5.0,
             "scenes": [{"axes": [], "video": {"duration": 91.4}}]},
            {"id": 12, "title": "In library", "score": 99.0},
            {"id": 13, "title": "Wanted", "score": 1.0},
            {"id": 14, "title": "Hidden", "score": 50.0},
            {"id": "15", "title": "No score"},
            // A list saved before 2026-12-12: the old label called a packed archive "multi".
            {"id": 16, "title": "Low", "score": -2.5, "axisType": "multi", "scenes": [{"packed": true, "axes": []}]},
            {"id": "x", "title": "Bad id", "score": 7.0},
            {"id": 17, "title": "On SLR", "score": 80.0, "vr": true, "tagScores": {"pov": 2},
             "scenes": [{"axes": ["twist"], "video": {"name": "A - B (C)_180_LR.mp4", "host": "slr", "slrSceneId": 66249,
                         "slrLabel": "b-66249", "url": "https://www.sexlikereal.com/scenes/b-66249", "size": null, "height": 2880}}]},
            {"id": 18, "title": "SLR and MEGA", "score": 3.0,
             "scenes": [{"video": {"name": "m.mp4", "host": "MEGA"}},
                        {"video": {"host": "slr", "slrSceneId": "51207", "url": "http://insecure/x"}}]},
            {"id": 19, "title": "SLR in library", "score": 9.0, "vr": true,
             "scenes": [{"video": {"host": "slr", "slrSceneId": 70000}}]},
            {"id": 20, "title": "VRBangers post", "score": 4.0, "vr": true,
             "scenes": [{"axes": [], "video": {"host": "vrbangers", "slug": "full-body-massage",
                         "url": "https://vrbangers.com/video/full-body-massage/"}}]}
        ]})
    }

    fn state() -> Value {
        json!({"lastScanAt": "2026-11-17T00:00:00.000Z", "topics": {
            "10": {"title": "Ten from state", "image": "https://x/a.jpg",
                   "created": "2026-01-02T00:00:00Z", "bumped": "2026-03-04T00:00:00Z",
                   "images": ["https://x/a.jpg", "http://x/insecure.jpg", "https://x/a.jpg", "https://x/b.jpg",
                              "https://x/c.jpg", "https://x/d.jpg", "https://x/e.jpg", "https://x/f.jpg"]},
            "11": {"image": "https://x/only.jpg"},
            "16": {"image": "javascript:alert(1)"}
        }})
    }

    /// slr-scout.json: 66249 and 51207 come with posts 17 and 18; 901 is downloaded, 902
    /// swiped right.
    fn slr() -> Value {
        json!({"generatedAt": "2026-11-16T00:00:00.000Z",
        "quota": {"videos": {"remaining": 30, "total": 35}}, "quotaError": "session expired",
        "scenes": [
            {"id": 66249, "title": "Same as post 17", "score": 90, "vr": true},
            {"id": 51207, "title": "Same as post 18", "score": 90, "vr": true},
            {"id": 900, "title": "SLR scene", "score": 6, "vr": true},
            {"id": 901, "title": "Downloaded", "score": 50, "vr": true, "fetchedAt": "2026-11-16T00:00:00.000Z"},
            {"id": 902, "title": "Wanted", "score": 50, "vr": true}
        ]})
    }

    /// vrb-scout.json: a1 comes with post 20 (same slug), a2 has a hand-made twist, a3 is in the
    /// library, a5 hidden.
    fn vrb() -> Value {
        json!({"version": 1, "generatedAt": "2026-11-17T18:00:00.000Z", "scenes": [
            {"id": "a1", "site": "vrbangers", "url": "https://vrbangers.com/video/full-body-massage/", "score": 70, "vr": true},
            {"id": "a2", "site": "vrconk", "url": "https://vrconk.com/video/two/", "score": 7, "vr": true,
             "script": {"url": "https://x/a2.funscript", "axes": ["twist"]}},
            {"id": "a3", "site": "vrbangers", "url": "https://vrbangers.com/video/three/", "score": 60, "vr": true, "inLibrary": true},
            {"id": "a4", "site": "vrbangers", "url": "https://vrbangers.com/video/four/", "score": 2, "vr": true,
             "script": {"axes": []}},
            {"id": "a5", "site": "vrbangers", "url": "https://vrbangers.com/video/five/", "score": 60, "vr": true}
        ]})
    }

    fn pmvhaven() -> Value {
        json!({"version": 1, "scenes": [
            {"id": "p1", "site": "pmvhaven", "score": 3, "vr": false, "pmv": true},
            {"id": "p2", "site": "pmvhaven", "score": 1, "vr": true},
            {"id": "p3", "site": "pmvhaven", "score": 40, "vr": false, "fetchedAt": "2026-11-17T00:00:00.000Z"}
        ]})
    }

    /// faptap-scout.json's candidates; 12 is also a topic id (in the library there).
    fn faptap() -> Value {
        json!({"generatedAt": "2026-11-15T00:00:00.000Z", "candidates": [
            {"id": "f1", "title": "Flat FapTap", "score": 4, "vr": false},
            {"id": "f2", "title": "VR FapTap", "score": 9, "vr": true, "projection": "VR180_SBS"},
            {"id": "f3", "title": "Wanted", "score": 1, "vr": false},
            {"id": 12, "title": "Topic twelve's twin", "score": 0.5}
        ]})
    }

    fn swipes(entries: &[(&str, Dir)]) -> Arc<Swipes> {
        let mut s = Swipes::default();
        for (id, dir) in entries {
            s.swipes.insert(
                id.to_string(),
                Swipe {
                    dir: *dir,
                    at: "2026-11-13T00:00:00.000Z".into(),
                },
            );
        }
        s.into()
    }

    fn files() -> Files {
        Files {
            state: state().into(),
            waiting: waiting().into(),
            videos: HashMap::from([(12, 1), (11, 0), (19, 1)]).into(),
            post_swipes: swipes(&[
                ("13", Dir::Right),
                ("14", Dir::Left),
                ("12", Dir::Right),
                ("18", Dir::Right),
            ]),
            scenes: vec![
                (
                    Source::Slr,
                    slr().into(),
                    swipes(&[
                        ("902", Dir::Right),
                        ("66249", Dir::Right),
                        ("901", Dir::Right),
                    ]),
                ),
                (Source::Vrb, vrb().into(), swipes(&[("a5", Dir::Left)])),
                (
                    Source::Pmvhaven,
                    pmvhaven().into(),
                    swipes(&[("p3", Dir::Right)]),
                ),
                (
                    Source::Faptap,
                    faptap().into(),
                    swipes(&[("f3", Dir::Right)]),
                ),
            ],
            creators: Arc::default(),
        }
    }

    /// MIN_PICTURES picture URLs, `<stem>-<n>.jpg`: what a card needs to be dealt.
    fn four(stem: &str) -> Vec<String> {
        (1..=MIN_PICTURES)
            .map(|n| format!("{stem}-{n}.jpg"))
            .collect()
    }

    fn keys(d: &Deck) -> Vec<String> {
        d.cards.iter().map(DeckCard::key).collect()
    }

    fn post(d: &Deck, id: u64) -> &Card {
        d.cards
            .iter()
            .find_map(|c| match c {
                DeckCard::Post(p) if p.id == id => Some(p),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no post {id}"))
    }

    #[test]
    fn every_source_lands_in_its_tab_best_first() {
        // SLR: whatever downloads from SexLikeReal, whatever its axes or VR: post 17 (a twist,
        // its video on SLR) and the SLR scene; post 18 (swiped right) and 902 are its wanted.
        let d = build(&files(), Stack::Slr);
        assert_eq!(keys(&d), ["eroscripts:17", "slr:900"]);
        assert_eq!((d.remaining, d.wanted), (2, 2));
        // Twist: posts and scenes with a hand-made twist, none of them on SLR.
        let d = build(&files(), Stack::Twist);
        assert_eq!(keys(&d), ["vrb:a2", "eroscripts:10"]);
        assert_eq!((d.remaining, d.wanted), (2, 0));
        // VR: single-axis VR posts and VR scenes of every source but SLR.
        let d = build(&files(), Stack::Vr);
        assert_eq!(
            keys(&d),
            ["faptap:f2", "eroscripts:20", "vrb:a4", "pmvhaven:p2"]
        );
        assert_eq!((d.remaining, d.wanted), (4, 0));
        // Flat: the rest; a topic and a FapTap video may share an id.
        let d = build(&files(), Stack::Flat);
        assert_eq!(
            keys(&d),
            [
                "eroscripts:11",
                "faptap:f1",
                "pmvhaven:p1",
                "faptap:12",
                "eroscripts:16",
                "eroscripts:15"
            ]
        );
        // Post 13 and FapTap f3 are wanted; 12 is in the library, p3 downloaded.
        assert_eq!((d.remaining, d.wanted), (6, 2));
        assert_eq!(d.last_scan_at.as_deref(), Some("2026-11-17T00:00:00.000Z"));
        assert_eq!(
            serde_json::to_value(&d.generated_at).unwrap(),
            json!({"slr": "2026-11-16T00:00:00.000Z", "vrb": "2026-11-17T18:00:00.000Z",
                   "pmvhaven": null, "faptap": "2026-11-15T00:00:00.000Z"})
        );
        // The SLR quota rides along on every tab (the page shows it on SLR).
        assert_eq!(d.quota["videos"]["remaining"], 30);
        assert_eq!(d.quota_error.as_deref(), Some("session expired"));
    }

    #[test]
    fn a_waiting_post_wins_over_its_scene() {
        // SLR 66249 and 51207 come with posts 17 and 18, VRBangers a1 with post 20 (same slug):
        // in no tab, whatever their swipes.
        for stack in [Stack::Twist, Stack::Vr, Stack::Flat, Stack::Slr] {
            let k = keys(&build(&files(), stack));
            for gone in ["slr:66249", "slr:51207", "vrb:a1"] {
                assert!(!k.contains(&gone.to_string()), "{stack:?} {gone}");
            }
        }
        // Without the posts they stand on their own.
        let mut f = files();
        f.waiting = json!({"candidates": []}).into();
        assert_eq!(&keys(&build(&f, Stack::Slr))[..2], ["slr:51207", "slr:900"]);
        assert_eq!(keys(&build(&f, Stack::Vr))[0], "vrb:a1");
        // 66249's right swipe counts once no post brings it.
        assert_eq!(build(&f, Stack::Slr).wanted, 2);
    }

    #[test]
    fn fetched_in_library_and_swiped_scenes_stay_hidden() {
        let all: Vec<String> = [Stack::Twist, Stack::Vr, Stack::Flat, Stack::Slr]
            .into_iter()
            .flat_map(|s| keys(&build(&files(), s)))
            .collect();
        for gone in [
            "slr:901",
            "slr:902",
            "vrb:a3",
            "vrb:a5",
            "pmvhaven:p3",
            "faptap:f3",
        ] {
            assert!(!all.contains(&gone.to_string()), "{gone}");
        }
        // Swipes of one source never hide another's card with the same id.
        let mut f = files();
        f.post_swipes = swipes(&[("12", Dir::Left)]);
        assert!(keys(&build(&f, Stack::Flat)).contains(&"faptap:12".to_string()));
        f.scenes[3].2 = swipes(&[("11", Dir::Left)]);
        assert!(keys(&build(&f, Stack::Flat)).contains(&"eroscripts:11".to_string()));
    }

    #[test]
    fn posts_on_slr_keep_their_video_link() {
        let d = build(&files(), Stack::Slr);
        let c = serde_json::to_value(&d.cards[0]).unwrap();
        assert_eq!(
            (c["source"].as_str(), c["id"].as_u64()),
            (Some("eroscripts"), Some(17))
        );
        assert_eq!(
            c["slrVideo"],
            json!({"sceneId": 66249, "url": "https://www.sexlikereal.com/scenes/b-66249"})
        );
        assert_eq!(c["scenes"][0]["host"], "slr");
        // Only https links.
        let mut f = files();
        f.post_swipes = Arc::default();
        let d = build(&f, Stack::Slr);
        assert_eq!(
            post(&d, 18).slr_video,
            Some(SlrVideo {
                scene_id: Some(51207),
                url: None
            })
        );
        // A scene card: its id a string, its source where the swipe goes.
        let d = build(&files(), Stack::Slr);
        let c = serde_json::to_value(&d.cards[1]).unwrap();
        assert_eq!(
            (c["source"].as_str(), c["id"].as_str(), c.get("slrVideo")),
            (Some("slr"), Some("900"), None)
        );
    }

    #[test]
    fn posts_go_by_slr_then_twist_then_vr() {
        let on_slr =
            json!([{"axes": ["twist"], "video": {"host": "MEGA"}}, {"video": {"host": "slr"}}]);
        let twist = json!([{"axes": []}, {"axes": ["roll", "twist"]}]);
        let other = json!([{"axes": ["roll", "pitch"]}, {"axes": ["surge", "sway"]}]);
        let packed = json!([{"packed": true, "axes": []}]);
        for (cand, stack) in [
            (json!({"vr": true, "scenes": on_slr}), Stack::Slr),
            (json!({"scenes": on_slr}), Stack::Slr),
            (json!({"vr": true, "scenes": twist}), Stack::Twist),
            (json!({"scenes": twist}), Stack::Twist),
            // Other hand-made axes are like none: VR or Flat by `vr`.
            (json!({"vr": true, "scenes": other}), Stack::Vr),
            (json!({"scenes": other}), Stack::Flat),
            // A packed archive's axes aren't known.
            (json!({"vr": true, "scenes": packed}), Stack::Vr),
            (json!({"scenes": packed}), Stack::Flat),
            (json!({"vr": true, "scenes": [{"axes": []}]}), Stack::Vr),
            (json!({"vr": true}), Stack::Vr),
            (json!({"scenes": [{"axes": []}]}), Stack::Flat),
            (json!({}), Stack::Flat),
        ] {
            assert_eq!(post_stack(&cand), stack, "{cand}");
            // The label lists saved before 2026-12-12 carry changes nothing, either way.
            for old in ["multi", "single"] {
                let mut cand = cand.clone();
                cand["axisType"] = json!(old);
                assert_eq!(post_stack(&cand), stack, "{cand}");
            }
        }
    }

    #[test]
    fn card_fields() {
        let d = build(&files(), Stack::Twist);
        assert_eq!(
            serde_json::to_value(post(&d, 10)).unwrap(),
            json!({
                "source": "eroscripts",
                "id": 10, "url": "https://discuss.eroscripts.com/t/10", "title": "Ten from state",
                "author": "a",
                "images": (["a", "b", "c", "d", "e", "f"].map(|n| json!({"url": format!("https://x/{n}.jpg"), "from": "post"}))),
                "score": 5.0, "vr": true, "handmadeTwist": true, "videos": 2, "creampie": true,
                "topTags": [{"tag": "pov", "score": 2.0}, {"tag": "vr", "score": 1.0}, {"tag": "toys", "score": 0.5}],
                "tags": [{"tag": "pov", "score": 2.0}, {"tag": "vr", "score": 1.0}, {"tag": "toys", "score": 0.5},
                         {"tag": "solo", "score": 0.0}, {"tag": "anal", "score": -3.0}],
                "runtimeMs": 754321, "heat": [0, 120, 0, 0, 480],
                "likes": 42, "hosts": ["pixeldrain", "MEGA"], "gb": 1.5,
                "created": "2026-01-02T00:00:00Z", "bumped": "2026-03-04T00:00:00Z",
                "scenes": [
                    {"name": "Ten.mp4", "host": "pixeldrain", "url": "https://pixeldrain.com/u/ten",
                     "size": 1_500_000_000u64, "runtimeMs": 754321, "axes": ["twist", "roll"]},
                    // Only https links.
                    {"name": "Ten B", "host": null, "url": null, "size": null, "runtimeMs": null, "axes": ["roll", "surge"]}
                ],
                "moreScenes": 0
            })
        );
        let d = build(&files(), Stack::Flat);
        // Older lists: no tagScores / creampie / images; the single image stands in.
        let c = post(&d, 11);
        assert_eq!(c.images, [Image::new("https://x/only.jpg", Origin::Post)]);
        assert_eq!(
            (c.handmade_twist, c.videos, c.creampie, c.vr),
            (false, 1, false, false)
        );
        assert!(c.top_tags.is_empty());
        // No script length: the host's listed length; no heat strip.
        assert_eq!((c.runtime_ms, c.heat.is_empty()), (Some(91400), true));
        assert_eq!(c.author, None);
        // No tags, likes, hosts, sizes or dates: empty, not an error.
        assert!(c.tags.is_empty() && c.hosts.is_empty());
        assert_eq!(
            (c.likes, c.gb, &c.created, &c.bumped),
            (None, None, &None, &None)
        );
        assert_eq!(
            c.scenes,
            [SceneInfo {
                name: None,
                host: None,
                url: None,
                size: None,
                runtime_ms: Some(91400),
                axes: vec![],
            }]
        );
        let c = post(&d, 15);
        assert!(c.images.is_empty());
        assert_eq!((c.handmade_twist, c.videos, c.score), (false, 0, None));
        assert_eq!(c.runtime_ms, None);
        assert!(c.scenes.is_empty() && c.more_scenes == 0);
        let c = serde_json::to_value(post(&d, 16)).unwrap();
        // A packed archive: no twist anyone knows of, and no axis label of any kind.
        assert_eq!(c["handmadeTwist"], false);
        assert!(c.get("axisType").is_none() && c.get("axes").is_none());
        assert_eq!(c["images"], json!([]));
    }

    #[test]
    fn subtitles_come_from_the_scenes_files_and_the_score_part() {
        let cand = json!({"subtitleScore": 3, "scenes": [
            {"subtitles": [{"name": "A.en.srt", "lang": "en"}, {"name": "A.ja.srt", "lang": "ja"}]},
            {"subtitles": [{"name": "B.srt", "lang": ""}, {"name": "B.en.ass", "lang": "en"}]},
            {"axes": []}]});
        let s = subtitles(&cand).unwrap();
        assert_eq!((s.files, s.score), (4, 3.0));
        assert_eq!(s.languages, ["en", "ja"]);
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            json!({"files": 4, "languages": ["en", "ja"], "score": 3.0})
        );
        // The forum's `subtitles` tag alone: a score part, no file (no chip).
        let tagged = subtitles(&json!({"subtitleScore": 1, "scenes": [{}]})).unwrap();
        assert_eq!((tagged.files, tagged.score), (0, 1.0));
        // A file whose name names no language, on a post without JAV tags.
        let plain = subtitles(&json!({"scenes": [{"subtitles": [{"name": "x.srt"}]}]})).unwrap();
        assert_eq!(
            (plain.files, plain.languages.len(), plain.score),
            (1, 0, 0.0)
        );
        assert_eq!(subtitles(&json!({"scenes": [{"subtitles": []}]})), None);
        assert_eq!(subtitles(&json!({"id": 1})), None);
    }

    #[test]
    fn scene_list_is_capped() {
        let scenes: Vec<Value> = (0..MAX_SCENES + 3)
            .map(|i| json!({"base": format!("s{i}"), "video": {"size": 1_000_000_000u64}}))
            .collect();
        let c = card(1, &json!({"scenes": scenes}), None, &HashMap::new());
        assert_eq!(c.videos, MAX_SCENES + 3);
        assert_eq!((c.scenes.len(), c.more_scenes), (MAX_SCENES, 3));
        assert_eq!(c.scenes[0].name.as_deref(), Some("s0"));
        // The size counts every scene, listed or not.
        assert_eq!(c.gb, Some((MAX_SCENES + 3) as f64));
    }

    #[test]
    fn leaves_out_uploads_many_posts_share() {
        let sha = |c: char| c.to_string().repeat(40);
        let (banner, logo, preview) = (sha('a'), sha('b'), sha('c'));
        let up = "https://cdn/original/4X/a/b/c";
        // The banner is in 3 posts (once as an optimized copy), the logo in 2.
        let state = json!({"topics": {
            "1": {"images": [format!("{up}/{preview}.gif"), format!("{up}/{banner}.png"), format!("{up}/{logo}.png"),
                             format!("https://cdn/optimized/4X/a/b/c/{preview}_2_690x388.gif")]},
            "2": {"images": [format!("https://cdn/optimized/4X/a/b/c/{banner}_2_690x172.png"), format!("{up}/{logo}.png")]},
            "3": {"image": format!("{up}/{banner}.png")},
            "4": {"images": []}
        }});
        let shared = image_counts(&state);
        let rec = |id: &str| state.pointer(&format!("/topics/{id}")).unwrap();
        // The preview stays (once), the logo too; the banner goes.
        assert_eq!(
            images(rec("1"), &shared),
            [
                Image::new(format!("{up}/{preview}.gif"), Origin::Post),
                Image::new(format!("{up}/{logo}.png"), Origin::Post)
            ]
        );
        // Records from before images were kept show their one image unless it's shared;
        // an empty list means the scout found nothing worth showing.
        assert!(images(rec("3"), &shared).is_empty());
        assert!(images(rec("4"), &shared).is_empty());
        assert_eq!(
            image_key("https://cdn/x/plain.png"),
            "https://cdn/x/plain.png"
        );
        // A reply's banner counts like a first post's: shared by three posts, it goes too.
        let state = json!({"topics": {
            "1": {"images": [{"url": format!("{up}/{preview}.gif"), "from": "post"}, {"url": format!("{up}/{banner}.png"), "from": "reply"}]},
            "2": {"images": [{"url": format!("{up}/{banner}.png"), "from": "reply"}]},
            "3": {"images": [format!("{up}/{banner}.png")]}
        }});
        let shared = image_counts(&state);
        assert_eq!(
            images(state.pointer("/topics/1").unwrap(), &shared),
            [Image::new(format!("{up}/{preview}.gif"), Origin::Post)]
        );
    }

    #[test]
    fn a_card_shows_frames_then_the_first_post_then_replies_then_creators() {
        // A record since IMAGES_VERSION 3 says where each image is; the first post's come
        // before the replies' whatever the order saved, and one from before reads as the
        // first post's.
        let rec = json!({"images": [
            {"url": "https://x/r1.jpg", "from": "reply"},
            {"url": "https://x/p1.jpg", "from": "post"},
            "https://x/old.jpg",
            {"url": "http://x/insecure.jpg", "from": "post"},
            {"url": "https://x/r2.jpg", "from": "reply"},
            {"from": "post"}, 7
        ]});
        let mut own = images(&rec, &HashMap::new());
        let urls = |v: &[Image]| {
            v.iter()
                .map(|i| (i.url.clone(), i.from))
                .collect::<Vec<_>>()
        };
        let p = |u: &str, o| (u.to_string(), o);
        assert_eq!(
            urls(&own),
            [
                p("https://x/p1.jpg", Origin::Post),
                p("https://x/old.jpg", Origin::Post),
                p("https://x/r1.jpg", Origin::Reply),
                p("https://x/r2.jpg", Origin::Reply)
            ]
        );
        let frames: Vec<Image> = ["25", "50", "75"]
            .map(|n| Image::new(format!("frames/eroscripts/1/{n}.jpg"), Origin::Frame))
            .to_vec();
        let mut checks = Checks::default();
        checks.pictures.insert(
            "https://x/p1.jpg".into(),
            crate::picture_checks::Check {
                broken: Some("http 404".into()),
                ..Default::default()
            },
        );
        card_images(frames, &mut own, &checks, MAX_IMAGES);
        // Frames first; the broken one left out; capped at MAX_IMAGES.
        assert_eq!(
            urls(&own),
            [
                p("frames/eroscripts/1/25.jpg", Origin::Frame),
                p("frames/eroscripts/1/50.jpg", Origin::Frame),
                p("frames/eroscripts/1/75.jpg", Origin::Frame),
                p("https://x/old.jpg", Origin::Post),
                p("https://x/r1.jpg", Origin::Reply)
            ]
        );
        assert_eq!(
            serde_json::to_value(&own[3]).unwrap(),
            json!({"url": "https://x/old.jpg", "from": "post"})
        );
    }

    fn ids(d: &Deck) -> Vec<u64> {
        d.cards.iter().map(|c| c.id().parse().unwrap()).collect()
    }

    /// `n` posts of `stack`'s kind scored 0, 1, … n-1 (id = score), dealt with `deal`.
    fn dealt(n: u64, deal: &Deal) -> Deck {
        let cands: Vec<Value> = (0..n)
            .map(|i| {
                let mut c = json!({"id": i, "score": i as f64});
                match deal.stack {
                    Stack::Twist => c["scenes"] = json!([{"axes": ["twist"]}]),
                    Stack::Vr => c["vr"] = json!(true),
                    Stack::Slr => c["scenes"] = json!([{"video": {"host": "slr"}}]),
                    Stack::Flat | Stack::Free | Stack::Dupes => {}
                }
                c
            })
            .collect();
        let f = Files {
            waiting: json!({"candidates": cands}).into(),
            ..Files::default()
        };
        build(&f, deal.stack).dealt(deal)
    }

    const STACKS: [Stack; 4] = [Stack::Twist, Stack::Vr, Stack::Flat, Stack::Slr];

    #[test]
    fn jitter_stays_within_bounds_and_repeats_per_seed() {
        let shifts: Vec<f64> = (0..10_000).map(|id| jitter(7, id, JITTER)).collect();
        assert!(shifts.iter().all(|s| (-JITTER..=JITTER).contains(s)));
        // Spread over the whole range, both ways.
        assert!(
            shifts.iter().any(|&s| s < -JITTER * 0.9) && shifts.iter().any(|&s| s > JITTER * 0.9)
        );
        assert_eq!(jitter(7, 42, 4.0), jitter(7, 42, 4.0));
        assert_ne!(jitter(7, 42, 4.0), jitter(8, 42, 4.0));
    }

    #[test]
    fn a_seed_shuffles_a_little_and_pages_agree() {
        for stack in STACKS {
            let amp = JITTER;
            let all = Deal {
                limit: MAX_LIMIT,
                stack,
                ..Deal::default()
            };
            // No seed: strictly best first.
            assert_eq!(ids(&dealt(30, &all)), (0..30).rev().collect::<Vec<_>>());
            let seeded = Deal {
                seed: Some(3),
                ..all.clone()
            };
            let order = ids(&dealt(30, &seeded));
            assert_ne!(order, (0..30).rev().collect::<Vec<_>>());
            // Never further than the jitter allows: a card only passes ones within 2 × amp points.
            assert!(most_passed(&order) as f64 <= 2.0 * amp, "{stack:?}");
            // The second page (the first 10 left out) continues the same order.
            let page2 = Deal {
                limit: 10,
                exclude: order[..10]
                    .iter()
                    .map(|id| format!("eroscripts:{id}"))
                    .collect(),
                ..seeded.clone()
            };
            let d = dealt(30, &page2);
            assert_eq!(ids(&d), order[10..20]);
            assert_eq!(d.remaining, 30);
        }
    }

    /// The most score points a card of `order` (ids = scores) got ahead of a better one.
    fn most_passed(order: &[u64]) -> u64 {
        let mut most = 0;
        for (i, a) in order.iter().enumerate() {
            for b in &order[i + 1..] {
                most = most.max(b.saturating_sub(*a));
            }
        }
        most
    }

    #[test]
    fn excludes_by_source_and_id_and_mixes_sources_when_seeded() {
        // eroscripts:11 isn't faptap:11.
        let mut f = files();
        f.scenes[3].1 = json!({"candidates": [{"id": 11, "score": 5.0}]}).into();
        let d = build(&f, Stack::Flat).dealt(&Deal {
            exclude: HashSet::from(["eroscripts:11".to_string(), "pmvhaven:p1".to_string()]),
            stack: Stack::Flat,
            ..Deal::default()
        });
        assert_eq!(keys(&d), ["faptap:11", "eroscripts:16", "eroscripts:15"]);
        assert_eq!(d.remaining, 5, "remaining counts the whole tab");
        // Equal scores: the post first, then the sources in order, newest id first.
        assert_eq!(
            keys(&build(&f, Stack::Flat))[..3],
            ["eroscripts:11", "faptap:11", "pmvhaven:p1"]
        );
        let mut tie = build(&files(), Stack::Vr);
        sort(&mut tie.cards, |_| 1.0);
        assert_eq!(
            keys(&tie),
            ["eroscripts:20", "vrb:a4", "pmvhaven:p2", "faptap:f2"]
        );
        // The jitter: a card only passes ones within 2 × JITTER points, and
        // some seed reorders the sources.
        let base = build(&files(), Stack::Vr);
        let scores: HashMap<String, f64> =
            base.cards.iter().map(|c| (c.key(), c.score())).collect();
        let mut moved = false;
        for seed in 0..50 {
            let d = build(&files(), Stack::Vr).dealt(&Deal {
                seed: Some(seed),
                stack: Stack::Vr,
                ..Deal::default()
            });
            moved |= keys(&d) != keys(&base);
            for (i, a) in d.cards.iter().enumerate() {
                for b in &d.cards[i + 1..] {
                    assert!(
                        scores[&b.key()] - scores[&a.key()] <= 2.0 * JITTER,
                        "seed {seed}"
                    );
                }
            }
        }
        assert!(moved);
    }

    #[test]
    fn stacks_parse() {
        assert_eq!(Stack::parse("twist"), Some(Stack::Twist));
        assert_eq!(Stack::parse("vr"), Some(Stack::Vr));
        assert_eq!(Stack::parse("flat"), Some(Stack::Flat));
        assert_eq!(Stack::parse("slr"), Some(Stack::Slr));
        // `multi` was the Twist tab's name until 2026-12-12.
        for bad in ["multi", "single", "SLR", "Twist", "VR", "both", ""] {
            assert_eq!(Stack::parse(bad), None, "{bad}");
        }
        assert_eq!(Stack::default(), Stack::Twist);
    }

    #[test]
    fn only_a_twist_among_the_axes_counts() {
        assert!(names_twist(Some(&json!(["twist"]))));
        assert!(names_twist(Some(&json!(["roll", "twist", "pitch"]))));
        for none in [
            json!([]),
            json!(["roll", "pitch", "surge", "sway"]),
            json!(["Twist"]),
            json!([""]),
            json!("twist"),
            json!(null),
        ] {
            assert!(!names_twist(Some(&none)), "{none}");
        }
        assert!(!names_twist(None));
        // A post: any scene's twist; a packed scene has no axes yet.
        assert!(handmade_twist(
            &json!({"scenes": [{"axes": []}, {"axes": ["twist"]}]})
        ));
        assert!(!handmade_twist(
            &json!({"axisType": "multi", "scenes": [{"packed": true, "axes": []}, {"axes": ["roll"]}]})
        ));
        assert!(!handmade_twist(&json!({"axisType": "multi"})));
    }

    #[test]
    fn top_tags_boundaries() {
        let tags = |scores: Value| -> Vec<(String, f64)> {
            top_tags(&post_tags(&json!({"tagScores": scores})))
                .into_iter()
                .map(|t| (t.tag, t.score))
                .collect()
        };
        // Top 3 of more, ties by name; zero and negative scores never show.
        assert_eq!(
            tags(json!({"b": 2, "a": 2, "c": 5, "d": 1, "e": 0, "f": -9})),
            [("c".into(), 5.0), ("a".into(), 2.0), ("b".into(), 2.0)]
        );
        assert_eq!(tags(json!({"x": 0.5})), [("x".into(), 0.5)]);
        assert!(tags(json!({"x": -1, "y": 0})).is_empty());
        assert!(tags(json!({"x": "3"})).is_empty());
        assert!(tags(json!(null)).is_empty());
        assert!(top_tags(&post_tags(&json!({}))).is_empty());
    }

    #[test]
    fn post_tags_score_every_tag() {
        let tags = |cand: Value| -> Vec<(String, f64)> {
            post_tags(&cand)
                .into_iter()
                .map(|t| (t.tag, t.score))
                .collect()
        };
        // Unscored tags count 0; a scored tag missing from `tags` still shows; non-numbers are 0.
        assert_eq!(
            tags(
                json!({"tags": ["b", "a", "neg", "s", 3], "tagScores": {"neg": -1, "x": 2, "s": "3"}})
            ),
            [
                ("x".into(), 2.0),
                ("a".into(), 0.0),
                ("b".into(), 0.0),
                ("s".into(), 0.0),
                ("neg".into(), -1.0)
            ]
        );
        assert!(tags(json!({"tags": null, "tagScores": []})).is_empty());
        assert!(tags(Value::Null).is_empty());
    }

    #[test]
    fn waiting_ids() {
        assert!(is_waiting(&waiting(), 10));
        assert!(is_waiting(&waiting(), 15));
        assert!(!is_waiting(&waiting(), 99));
        assert!(!is_waiting(&Value::Null, 10));
    }

    #[test]
    fn load_limits_and_reports_problems() {
        let dir = std::env::temp_dir().join(format!("scout-report-deck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = load(&dir, &Deal::default());
        assert_eq!((d.remaining, d.wanted, d.cards.len()), (0, 0, 0));
        assert!(d.problems.is_empty());
        assert!(d.quota.is_null());

        std::fs::write(dir.join(report::WAITING_FILE), waiting().to_string()).unwrap();
        std::fs::write(dir.join(report::STATE_FILE), state().to_string()).unwrap();
        let mut scenes = vrb();
        scenes["scenes"][1]["images"] = json!(four("https://v/a2"));
        std::fs::write(dir.join(Source::Vrb.file()), scenes.to_string()).unwrap();
        let d = load(
            &dir,
            &Deal {
                limit: 2,
                ..Deal::default()
            },
        );
        // The default Twist tab: post 10 and scene a2 (post 17 is on SLR), both dealt.
        assert_eq!((d.remaining, d.waiting_pictures), (2, 0));
        assert_eq!(keys(&d), ["vrb:a2", "eroscripts:10"]);
        // A dealt card keeps MAX_IMAGES of its pictures.
        assert_eq!(post(&d, 10).images.len(), MAX_IMAGES);

        // Broken files are problems; the rest still deals.
        std::fs::write(dir.join(swipes::EROSCRIPTS.file), b"nope").unwrap();
        std::fs::write(dir.join(Source::Pmvhaven.file()), b"{oops").unwrap();
        std::fs::write(dir.join(swipes::FAPTAP.file), b"[]").unwrap();
        let d = load(
            &dir,
            &Deal {
                limit: 0,
                ..Deal::default()
            },
        );
        assert_eq!((d.remaining, d.cards.len()), (2, 0));
        for file in [
            swipes::EROSCRIPTS.file,
            Source::Pmvhaven.file(),
            swipes::FAPTAP.file,
        ] {
            assert!(
                d.problems.iter().any(|p| p.starts_with(file)),
                "{file}: {:?}",
                d.problems
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dealt_posts_say_how_each_video_downloads() {
        let dir = std::env::temp_dir().join(format!("scout-report-deck-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let scene = |name: &str, host: &str, url: &str| json!({"base": name, "video": {"name": name, "host": host, "url": url}});
        std::fs::write(
            dir.join(report::WAITING_FILE),
            json!({"candidates": [{"id": 40, "score": 1.0, "scenes": [
                scene("m.mp4", "mega", "https://mega.nz/file/m"),
                scene("p.mp4", "pixeldrain", "https://pixeldrain.com/api/file/Cap1?download"),
                scene("g.mp4", "rule34video", "https://rule34video.com/video/1/"),
                scene("f.mp4", "forum", "https://discuss.eroscripts.com/uploads/f.mp4")
            ]}]})
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join(report::STATE_FILE),
            json!({"topics": {"40": {"images": four("https://x/40")}}}).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join(hosts::REJECTED_FILE),
            json!({"version": 1, "entries": [{"key": "40|g.mp4", "reason": "gone"}]}).to_string(),
        )
        .unwrap();
        let write_hosts = |until: &str| {
            std::fs::write(
                dir.join(hosts::HOSTS_FILE),
                json!({"mega": {"until": until},
                    "pixeldrain": {"captcha": {"Cap1": "2026-12-01T10:00:00.000Z"}}})
                .to_string(),
            )
            .unwrap();
        };
        let states = || -> Value {
            let d = load(
                &dir,
                &Deal {
                    stack: Stack::Flat,
                    ..Deal::default()
                },
            );
            let card = serde_json::to_value(&d.cards[0]).unwrap();
            card["download"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| json!([v["video"], v["host"], v["state"], v["until"]]))
                .collect()
        };
        let future = "2999-01-01T00:00:00.000Z";
        write_hosts(future);
        assert_eq!(
            states(),
            json!([
                ["m.mp4", "mega", "mega-wait", future],
                ["p.mp4", "pixeldrain", "by-hand", null],
                ["g.mp4", "rule34video", "gone", null],
                ["f.mp4", "forum", "ok", null]
            ])
        );
        // MEGA's bandwidth back (the file rewritten): its video is ok again.
        write_hosts("2000-01-01T00:00:00.000Z");
        assert_eq!(states()[0], json!(["m.mp4", "mega", "ok", null]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn with_creators() -> Files {
        let mut f = files();
        f.creators = Arc::new(Creators::new(
            json!({"creators": {
                "ann": {"name": "Ann", "sources": ["favourite"],
                    "pictures": [{"file": "es-9.jpg", "source": "eroscripts"}, {"file": "ig-1.jpg", "source": "instagram"}],
                    "posts": [
                        {"kind": "eroscripts", "id": 11, "downloadable": true},
                        {"kind": "faptap", "id": "f1", "downloadable": true},
                        {"kind": "eroscripts", "id": "500", "title": "Ann's own", "score": 6.0, "downloadable": true,
                         "image": "es-500.jpg", "url": "https://discuss.eroscripts.com/t/500", "tags": ["pov"], "durationS": 90},
                        {"kind": "eroscripts", "id": 501, "score": 2.0, "downloadable": false},
                        {"kind": "faptap", "id": "700", "score": 1.0, "downloadable": true, "inLibrary": true},
                        {"kind": "eroscripts", "id": 19, "score": 1.0, "downloadable": true},
                        {"kind": "eroscripts", "id": 502, "score": 3.0, "downloadable": true},
                        {"kind": "eroscripts", "id": 503, "score": 3.0, "downloadable": true, "multiAxis": true}]},
                "bea": {"name": "Bea", "posts": [{"kind": "eroscripts", "id": 600, "score": 50.0, "downloadable": true}]},
                "cat": {"name": "Cat", "sources": ["pornstar"],
                    "posts": [{"kind": "eroscripts", "id": 601, "score": 1.0, "downloadable": true}]}
            }}),
            json!({"version": 1, "creators": {"cat": {"choice": "no", "at": "t"}},
                "posts": {"eroscripts:502": {"choice": "want", "at": "t", "creator": "ann"}}}),
            4.0,
        ));
        f
    }

    #[test]
    fn yes_creators_cards_get_her_badge_the_bonus_and_her_other_posts() {
        let plain = build(&files(), Stack::Flat);
        let d = build(&with_creators(), Stack::Flat);
        // Her waiting post and FapTap scene: tagged, 4 points up.
        let p11 = post(&d, 11);
        assert_eq!(
            (p11.creator.as_deref(), p11.score),
            (Some("Ann"), Some(9.0))
        );
        let f1 = d
            .cards
            .iter()
            .find_map(|c| match c {
                DeckCard::Scene(s) if s.id == "f1" => Some(s),
                _ => None,
            })
            .unwrap();
        assert_eq!((f1.creator.as_deref(), f1.score), (Some("Ann"), Some(8.0)));
        assert_eq!(f1.score_parts["yes creator"], 4.0);
        // Her posts no other card shows come as creator cards; not the undownloadable one,
        // the one in the library (topic 19 has a video), the swiped one, nor anything of Bea
        // (not yes) or Cat (swiped no).
        let mine: Vec<_> = d
            .cards
            .iter()
            .filter(|c| c.source() == crate::creators::SOURCE)
            .map(DeckCard::key)
            .collect();
        assert_eq!(mine, ["creators:eroscripts-500", "creators:eroscripts-503"]);
        let DeckCard::Scene(own) = d.cards.iter().find(|c| c.source() == "creators").unwrap()
        else {
            unreachable!()
        };
        assert_eq!(own.score, Some(10.0));
        assert_eq!(own.site, "eroscripts");
        assert_eq!(own.runtime_ms, Some(90_000));
        // Only her post's picture: neither her own pictures nor her other posts'.
        assert_eq!(
            own.images,
            [Image::new("pictures/ann/es-500.jpg", Origin::Post)]
        );
        assert_eq!(d.remaining, plain.remaining + 2);
        // The swiped want counts until it's in the library.
        assert_eq!(d.wanted, plain.wanted + 1);
        // Higher score, earlier card: the creator card now outranks post 11.
        let at = |k: &str| keys(&d).iter().position(|x| x == k).unwrap();
        assert!(at("creators:eroscripts-500") < at("eroscripts:11"));
        // A post the forum tags multi-axis (`multiAxis`): which axes isn't known, so it stays
        // on Flat or VR by its `vr`, without a twist chip.
        assert!(
            build(&with_creators(), Stack::Twist)
                .cards
                .iter()
                .all(|c| c.source() != crate::creators::SOURCE)
        );
        let flagged = d.cards.iter().find(|c| c.id() == "eroscripts-503").unwrap();
        assert_eq!(
            serde_json::to_value(flagged).unwrap()["handmadeTwist"],
            false
        );
        let v = serde_json::to_value(own).unwrap();
        assert_eq!(
            (&v["source"], &v["creator"]),
            (&json!("creators"), &json!("Ann"))
        );
    }

    #[test]
    fn a_creator_post_handed_to_the_waiting_list_counts_as_swiped() {
        let before = build(&with_creators(), Stack::Flat);
        let mut f = with_creators();
        f.creators = Arc::new(Creators::new(
            json!({"creators": {"ann": {"name": "Ann", "sources": ["favourite"],
                "posts": [{"kind": "eroscripts", "id": 11, "downloadable": true}]}}}),
            json!({"version": 1, "posts": {"eroscripts:11": {"choice": "want", "at": "t", "creator": "ann"}}}),
            4.0,
        ));
        let d = build(&f, Stack::Flat);
        assert!(before.cards.iter().any(|c| c.key() == "eroscripts:11"));
        assert!(!d.cards.iter().any(|c| c.key() == "eroscripts:11"));
        assert_eq!(d.wanted, build(&files(), Stack::Flat).wanted + 1);
    }

    #[test]
    fn newer_cards_get_a_bigger_bonus() {
        let r = Recency {
            max_bonus: 8.0,
            half_life_days: 120.0,
        };
        assert_eq!(
            (r.bonus(0), r.bonus(-5), r.bonus(120), r.bonus(240)),
            (8.0, 8.0, 4.0, 2.0)
        );
        // The shared preferences parse.
        assert!(Recency::shared().max_bonus > 0.0);
    }

    fn dated(id: &str, score: f64, date: Option<&str>) -> DeckCard {
        DeckCard::Scene(SceneCard {
            source: "pmvhaven",
            id: id.into(),
            score: Some(score),
            date: date.map(String::from),
            ..SceneCard::default()
        })
    }

    fn deck_of(cards: Vec<DeckCard>) -> Deck {
        Deck {
            remaining: cards.len(),
            waiting_pictures: 0,
            short: Vec::new(),
            wanted: 0,
            last_scan_at: None,
            generated_at: BTreeMap::new(),
            quota: Value::Null,
            quota_error: None,
            problems: Vec::new(),
            years: None,
            older: None,
            cards,
        }
    }

    #[test]
    fn new_cards_rise_and_every_swipe_tab_deals_the_last_year_first() {
        let today = day_of("2026-11-26").unwrap();
        let recency = Recency {
            max_bonus: 8.0,
            half_life_days: 120.0,
        };
        let cards = || {
            vec![
                dated("old-best", 12.0, Some("2025-06-01")),
                dated("new", 6.0, Some("2026-11-20")),
                dated("mid", 9.0, Some("2026-07-01")),
                dated("two-years", 20.0, Some("2024-08-01")),
                dated("three-years", 20.0, Some("2023-05-01")),
                dated("undated", 30.0, None),
            ]
        };
        let keys = |d: &Deck| d.cards.iter().map(DeckCard::id).collect::<Vec<_>>();
        // Every card (years=0): a week-old 6 (+7.7) and a 5-month-old 9 (+3.4) pass a
        // 1½-year-old 12 (+0.3); undated cards get no bonus.
        let d = deck_of(cards()).dealt_with(
            &Deal {
                today: Some(today),
                years: Some(0),
                ..Deal::default()
            },
            recency,
        );
        assert_eq!(
            keys(&d),
            [
                "undated",
                "two-years",
                "three-years",
                "new",
                "mid",
                "old-best"
            ]
        );
        assert_eq!((d.years, &d.older, d.remaining), (None, &None, 6));
        // An asked-for window deals only its cards; the next window back (2 years) adds old-best.
        let tab = |stack, years| {
            deck_of(cards()).dealt_with(
                &Deal {
                    stack,
                    today: Some(today),
                    years,
                    ..Deal::default()
                },
                recency,
            )
        };
        let flat = |years| tab(Stack::Flat, years);
        let d = flat(Some(1));
        assert_eq!(keys(&d), ["new", "mid"]);
        assert_eq!(
            (d.years, d.older.clone(), d.remaining),
            (Some(1), Some(Older { years: 2, count: 1 }), 2)
        );
        let d = flat(Some(2));
        assert_eq!(keys(&d), ["new", "mid", "old-best"]);
        assert_eq!(d.older, Some(Older { years: 3, count: 1 }));
        // Only undated cards left behind: the next window is every card.
        let d = flat(Some(4));
        assert_eq!(d.older, Some(Older { years: 0, count: 1 }));
        let d = flat(Some(0));
        assert_eq!((d.years, &d.older, d.remaining), (None, &None, 6));
        // Every swipe tab's own deal: the last year first, then (two cards being far fewer than
        // DECK_MIN) the older ones in deck order, undated included.
        for stack in [Stack::Twist, Stack::Vr, Stack::Flat, Stack::Slr] {
            let d = tab(stack, None);
            assert_eq!(
                keys(&d),
                [
                    "new",
                    "mid",
                    "undated",
                    "two-years",
                    "three-years",
                    "old-best"
                ],
                "{stack:?}"
            );
            assert_eq!((d.years, &d.older, d.remaining), (Some(1), &None, 6));
        }
        assert_eq!(
            (
                tab(Stack::Free, None).years,
                tab(Stack::Free, None).remaining
            ),
            (None, 6),
            "no window on Free space"
        );
    }

    /// A Flat deck on 2026-11-26: `window` cards from the last year (ids `w…`, score 1), 300
    /// from the year before (`b…`, score 10), 170 plain (`c…`, score 1) and 30 good (`g…`,
    /// score 50) three-year-old ones; dealt by `deal` (its `today` and `stack` are set here).
    fn short_window(window: usize, deal: Deal) -> Deck {
        let group = |prefix: &'static str, n: usize, score: f64, date: &'static str| {
            (0..n).map(move |i| dated(&format!("{prefix}{i}"), score, Some(date)))
        };
        let cards = group("w", window, 1.0, "2026-10-01")
            .chain(group("b", 300, 10.0, "2025-08-01"))
            .chain(group("c", 170, 1.0, "2024-08-01"))
            .chain(group("g", 30, 50.0, "2024-08-01"))
            .collect();
        deck_of(cards).dealt_with(
            &Deal {
                stack: Stack::Flat,
                today: day_of("2026-11-26"),
                ..deal
            },
            Recency {
                max_bonus: 8.0,
                half_life_days: 120.0,
            },
        )
    }

    /// How many of `cards` have an id starting with `prefix`.
    fn count_of(cards: &[DeckCard], prefix: &str) -> usize {
        cards.iter().filter(|c| c.id().starts_with(prefix)).count()
    }

    #[test]
    fn a_short_window_goes_on_with_older_cards_up_to_the_deck_minimum() {
        let all = || Deal {
            limit: MAX_LIMIT,
            ..Deal::default()
        };
        // 18 cards in the window, 500 older: 100 to deal, the 18 first, then the best of the
        // older ones whatever their year (the 30 good three-year-old ones, 52 two-year-old ones).
        // The next window back adds the 248 two-year-old cards the deal doesn't reach.
        let d = short_window(18, all());
        assert_eq!((d.cards.len(), d.remaining, d.years), (100, 100, Some(1)));
        assert_eq!(count_of(&d.cards[..18], "w"), 18);
        assert_eq!(count_of(&d.cards[18..48], "g"), 30);
        assert_eq!(count_of(&d.cards[48..], "b"), 52);
        assert_eq!(
            d.older,
            Some(Older {
                years: 2,
                count: 248
            })
        );
        // A shuffled deal keeps to the same rule, and its pages agree: the page holding the
        // first 20 gets the next 20, the page holding all 100 gets nothing more.
        let seeded = || Deal {
            seed: Some(3),
            ..all()
        };
        let d = short_window(18, seeded());
        let order: Vec<String> = d.cards.iter().map(DeckCard::key).collect();
        assert_eq!(
            (count_of(&d.cards[..18], "w"), count_of(&d.cards, "g")),
            (18, 30)
        );
        let page = |held: usize| {
            short_window(
                18,
                Deal {
                    limit: 20,
                    exclude: order[..held].iter().cloned().collect(),
                    ..seeded()
                },
            )
        };
        let keys = |d: &Deck| d.cards.iter().map(DeckCard::key).collect::<Vec<_>>();
        assert_eq!(
            (keys(&page(20)), page(20).remaining),
            (order[20..40].to_vec(), 100)
        );
        assert_eq!((page(100).cards.len(), page(100).remaining), (0, 100));
        // A swipe takes a card out of the deck: the next older card takes its place.
        let d = short_window(17, all());
        assert_eq!((d.remaining, count_of(&d.cards, "b")), (100, 53));
        assert_eq!(
            d.older,
            Some(Older {
                years: 2,
                count: 247
            })
        );
    }

    #[test]
    fn a_window_with_enough_cards_deals_only_its_own() {
        // 100 cards in the window: none of the better older ones is dealt.
        let d = short_window(
            100,
            Deal {
                limit: MAX_LIMIT,
                ..Deal::default()
            },
        );
        assert_eq!((count_of(&d.cards, "w"), d.remaining), (100, 100));
        assert_eq!(
            (d.years, d.older),
            (
                Some(1),
                Some(Older {
                    years: 2,
                    count: 300
                })
            )
        );
        let d = short_window(140, Deal::default());
        assert_eq!((count_of(&d.cards, "w"), d.remaining), (DEFAULT_LIMIT, 140));
    }

    #[test]
    fn an_empty_window_deals_every_older_card_when_they_are_few() {
        let cards = (0..40)
            .map(|i| {
                let date = (i % 2 == 0).then_some("2023-05-01");
                dated(&format!("old{i}"), f64::from(i), date)
            })
            .collect();
        let d = deck_of(cards).dealt(&Deal {
            limit: MAX_LIMIT,
            stack: Stack::Twist,
            today: day_of("2026-11-26"),
            ..Deal::default()
        });
        assert_eq!(
            (d.cards.len(), d.remaining, d.years, d.older),
            (40, 40, Some(1), None)
        );
    }

    #[test]
    fn an_asked_for_window_is_never_topped_up() {
        // `years=1` with 18 cards in the window deals the 18, as before.
        let d = short_window(
            18,
            Deal {
                limit: MAX_LIMIT,
                years: Some(1),
                ..Deal::default()
            },
        );
        assert_eq!(
            (count_of(&d.cards, "w"), d.cards.len(), d.remaining),
            (18, 18, 18)
        );
        assert_eq!(
            (d.years, d.older),
            (
                Some(1),
                Some(Older {
                    years: 2,
                    count: 300
                })
            )
        );
        let d = short_window(
            18,
            Deal {
                years: Some(2),
                ..Deal::default()
            },
        );
        assert_eq!(
            (d.remaining, d.older),
            (
                318,
                Some(Older {
                    years: 3,
                    count: 200
                })
            )
        );
    }

    /// `picture` with a tab's rule: MIN_PICTURES to be dealt, MAX_IMAGES kept.
    fn pictured(mut deck: Deck, dir: &Path, f: &Files, made: &Value, checks: &Checks) -> Deck {
        picture(&mut deck, dir, f, made, checks, (MIN_PICTURES, MAX_IMAGES));
        deck
    }

    #[test]
    fn a_card_is_dealt_once_it_has_four_pictures_from_any_source() {
        let dir =
            std::env::temp_dir().join(format!("scout-report-deck-min-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let frame = |id: u64, name: &str| {
            let d = dir.join(format!("scout-frames/eroscripts/{id}"));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join(name), b"jpeg").unwrap();
        };
        let her = dir.join("creator-pictures/ann");
        std::fs::create_dir_all(&her).unwrap();
        std::fs::write(her.join("ig-1.jpg"), b"jpeg").unwrap();
        let own = |n: usize, tag: &str| -> Vec<Value> {
            (0..n)
                .map(|i| json!({"url": format!("https://x/{tag}-{i}.jpg"), "from": "post"}))
                .collect()
        };
        let reply = |tag: &str| json!({"url": format!("https://x/{tag}-r.jpg"), "from": "reply"});
        let with = |mut own: Vec<Value>, more: Value| {
            own.push(more);
            own
        };
        let f = Files {
            waiting: Arc::new(json!({"candidates": (1..=8u64)
                .map(|id| json!({"id": id, "score": 10 - id, "title": if id == 5 { "Ann Fox rides" } else { "x" }}))
                .collect::<Vec<_>>()})),
            state: Arc::new(json!({"topics": {
                // Three pictures: one short.
                "1": {"images": own(3, "a")},
                // Four.
                "2": {"images": own(4, "b")},
                // Four, one of them dead: it doesn't count.
                "3": {"images": own(4, "c")},
                // Three of the first post and one a reply shows.
                "4": {"images": with(own(3, "d"), reply("d"))},
                // Three and the picture of the creator its title names.
                "5": {"images": own(3, "e")},
                // One and three frames on disk.
                "6": {"images": own(1, "f")},
                // One and three frames, one of them not on disk.
                "7": {"images": own(1, "g")},
                // None at all.
                "8": {}
            }})),
            creators: Arc::new(Creators::new(
                json!({"creators": {"ann": {"name": "Ann Fox",
                    "pictures": [{"file": "ig-1.jpg", "source": "instagram"}]}}}),
                Value::Null,
                4.0,
            )),
            ..Files::default()
        };
        let frames = json!({"at": "t", "source": "s", "files": ["25.jpg", "50.jpg", "75.jpg"]});
        let made = json!({"topics": {"6": {"frames": frames}, "7": {"frames": frames}}});
        for name in ["25.jpg", "50.jpg", "75.jpg"] {
            frame(6, name);
        }
        frame(7, "25.jpg");
        frame(7, "75.jpg");
        let mut checks = Checks::default();
        checks.pictures.insert(
            "https://x/c-2.jpg".into(),
            crate::picture_checks::Check {
                broken: Some("http 404".into()),
                ..Default::default()
            },
        );
        let built = build(&f, Stack::Flat);
        assert_eq!(built.cards.len(), 8);
        let deck = pictured(built, &dir, &f, &made, &checks);
        let d = deck.dealt(&Deal {
            stack: Stack::Flat,
            limit: MAX_LIMIT,
            ..Deal::default()
        });
        // 2, 4 (a reply's picture), 5 (the creator's) and 6 (frames) are dealt; 1, 3, 7 and 8
        // wait, counted apart: every card is in one count or the other.
        assert_eq!(ids(&d), [2, 4, 5, 6]);
        assert_eq!((d.remaining, d.waiting_pictures), (4, 4));
        let from =
            |id: u64| -> Vec<Origin> { post(&d, id).images.iter().map(|i| i.from).collect() };
        assert_eq!(from(4)[3], Origin::Reply);
        assert_eq!(from(5)[3], Origin::Creator);
        assert_eq!(from(6)[..3], [Origin::Frame; 3]);
        // With the checks gone, 3 has its four.
        let d = pictured(build(&f, Stack::Flat), &dir, &f, &made, &Checks::default());
        assert_eq!((d.remaining, d.waiting_pictures), (5, 3));
        assert!(d.cards.iter().any(|c| c.key() == "eroscripts:3"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_top_up_and_the_counts_take_only_cards_with_pictures() {
        // `n` cards `prefix<i>` dated `date`, each with `pictures` of its own.
        let group = |prefix: &'static str, n: usize, pictures: usize, date: &'static str| {
            (0..n).map(move |i| {
                let mut c = dated(&format!("{prefix}{i}"), 1.0, Some(date));
                if let DeckCard::Scene(s) = &mut c {
                    s.images = (0..pictures)
                        .map(|p| {
                            Image::new(format!("https://x/{prefix}{i}-{p}.jpg"), Origin::Scene)
                        })
                        .collect();
                }
                c
            })
        };
        // The last year: 10 cards with four pictures, 30 with three. Older: 200 and 50, and 5
        // undated ones with none.
        let cards: Vec<DeckCard> = group("w", 10, 4, "2026-10-01")
            .chain(group("x", 30, 3, "2026-10-01"))
            .chain(group("o", 200, 4, "2025-08-01"))
            .chain(group("p", 50, 3, "2025-08-01"))
            .chain((0..5).map(|i| dated(&format!("u{i}"), 1.0, None)))
            .collect();
        let deck = pictured(
            deck_of(cards),
            Path::new("/nowhere"),
            &Files::default(),
            &Value::Null,
            &Checks::default(),
        );
        assert_eq!((deck.cards.len(), deck.short.len()), (210, 85));
        let deal = |years: Option<u32>| {
            deck.dealt_with(
                &Deal {
                    stack: Stack::Flat,
                    today: day_of("2026-11-26"),
                    limit: MAX_LIMIT,
                    years,
                    ..Deal::default()
                },
                Recency {
                    max_bonus: 8.0,
                    half_life_days: 120.0,
                },
            )
        };
        // The default deal: the window's 10, topped up to DECK_MIN with 90 older cards that have
        // their pictures; the window's 30 short ones wait.
        let d = deal(None);
        assert_eq!((d.remaining, d.waiting_pictures), (DECK_MIN, 30));
        assert_eq!(
            (
                count_of(&d.cards, "w"),
                count_of(&d.cards, "o"),
                d.cards.len()
            ),
            (10, 90, DECK_MIN)
        );
        // What the next window back adds counts only cards a deal takes.
        assert_eq!(
            d.older,
            Some(Older {
                years: 2,
                count: 110
            })
        );
        // An asked-for window: its cards, in one count or the other.
        let d = deal(Some(1));
        assert_eq!((d.remaining, d.waiting_pictures), (10, 30));
        let d = deal(Some(2));
        assert_eq!((d.remaining, d.waiting_pictures), (210, 80));
        // Every card: the undated ones too.
        let d = deal(Some(0));
        assert_eq!((d.remaining, d.waiting_pictures), (210, 85));
        assert_eq!(d.remaining + d.waiting_pictures, 295);
    }
}

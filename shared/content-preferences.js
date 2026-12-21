// Content preferences: every choice about which videos and scripts the
// library takes, ranks and keeps, as the JS CLIs read them.
//
// Read by the scouts (scripts/eroscripts-scout-lib.mjs,
// scripts/faptap-scout-lib.mjs, scripts/scout-live.mjs) and the duplicate
// cleanup (scripts/scene-dedupe-lib.mjs). Those modules hold the logic; the
// values live here.
// Changing a screening rule here means bumping RULES_VERSION in
// scripts/eroscripts-scout-lib.mjs (and FAPTAP_RULES_VERSION in
// scripts/faptap-scout-lib.mjs) so judged posts are judged again.
//
// Tags are EroScripts slugs (FapTap tags are aliased to them first). Title
// and text patterns match whole words only: `(?<![\p{L}\p{N}])…(?![\p{L}\p{N}])`.
//
// Values the Rust CLIs read too live in content-preferences.json next to this
// file (the shared part of the preferences: Rust embeds it at compile time,
// crates/age-screen, crates/pornstar-tags, crates/slr-scout, crates/pmvhaven-scout,
// crates/scout-report). The ones the JS CLIs use are exported here like the rest (`pornstarTags`,
// `slrScout` and `pmvhavenScout` are read by Rust only); change them there: the ratings thresholds, the underage
// screener, DISK, the VR / flat caps, FAVOURITES, RANKING,
// TAG_SCORE_GROUPS (whose tag lists MUSIC_TAGS, POV_TAGS, MONSTER_TAGS,
// FEET_TAGS and FFM_TAGS are), ANIMATION_TAGS, the JAV VR rule (JAV_TAGS, JAV_TITLE, JAV_VR_KEEP)
// and the screening values (EXCLUDED_TEXT's words, BLOCKED_CREATORS, BLOCKED_TAGS, BLOCKED_TITLE's
// words, FURRY_TAGS, SFW_TAGS, MIN_VIDEO_MS).
// The server keeps its own copy of the library values it needs that aren't in the JSON
// (artist aliases and playlists, score bands, smart playlists, auto categories and collections:
// crates/funsync-server/src/prefs/mirror.json).
// `disk` (DISK here; read by crates/scout-report and the Rust scouts too): the library drive keeps
// minFreePercent of its size free (every scout download that would leave less is skipped, scripts/disk-space.mjs
// and slr_scout::disk; the swipe deck's download tabs stop swiping below it) and warns below warnFreePercent.
// `swipeDeck.yesCreatorBonus` (JSON only, read by crates/scout-report): score points the swipe
// deck adds to cards of the creators you said yes to on the Creators site (swiped yes,
// favourites, pornstar list).
// `swipeDeck.recency` (read by crates/scout-report; DECK_RECENCY here, for the order
// eroscripts:scout --frames works in): the swipe deck's bonus for new cards, `maxBonus` points
// for one dated today, halving every `halfLifeDays` (by a post's creation or a scene's release
// date), so every tab leads with the best and the newest.

import data from './content-preferences.json' with { type: 'json' };

/** A TAG_SCORE_GROUPS group's tags. */
const groupTags = (name) => data.tagScoreGroups.find((g) => g.name === name).tags;
/** Any of `words` as a whole word (no letter or digit either side), case-insensitive. */
const wordsPattern = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(${words.join('|')})(?![\\p{L}\\p{N}])`, 'iu');

// ── Discovery: what never comes in ──────────────────────────────────────

// The screening values below live in content-preferences.json (`screening`), which the Rust
// scouts (crates/slr-scout screen.rs, pmvhaven-scout) read too.

/** Excluded content, by tag, title or first post / description. Hyphenated tags (`futa-on-male`) match, `Futaba` doesn't. */
export const EXCLUDED_TEXT = wordsPattern(data.screening.excludedWords);
/** Creators never taken by either scout (picks included): named in the title, as the poster / uploader, or as a performer. Case, spaces and punctuation don't matter. */
export const BLOCKED_CREATORS = data.screening.blockedCreators;
/**
 * Tags never taken by either scout (picks and favourites included): MMD
 * animations by the `mmd` tag (FapTap's slug too), and dildo riding (user,
 * 2026-11-04: "no dildo riding videos") …
 */
export const BLOCKED_TAGS = new Set(data.screening.blockedTags);
/** … or MMD / dildo as a word in the title. */
export const BLOCKED_TITLE = wordsPattern(data.screening.blockedTitleWords);
/** FapTap tags that are furry without saying so. */
export const FURRY_TAGS = new Set(data.screening.furryTags);
/** Monsters, by tag or title word (`X WW` = werewolf; EroScripts also by these words in the first post): not preferred, they rank lower (the Monster group of TAG_SCORE_GROUPS) but still come in. Succubi, demon girls and elves aren't monsters. */
export const MONSTER_TAGS = new Set(groupTags('Monster'));
export const MONSTER_TITLE = /(?<![\p{L}\p{N}])(monsters?|monster ?girls?|tentacles?|w[ae]rewol(?:f|ves)|horse ?guys?|horse ?cocks?|orcs?|goblins?|minotaurs?|ogres?|trolls?|aliens?|beasts?|bestiality)(?![\p{L}\p{N}])|触手/iu;
/** `Mercy X WW`: Solace2K and Rekin3D's short for werewolf, a standalone capital token. */
export const WEREWOLF_TOKEN = /(?<![\p{L}\p{N}])WW(?![\p{L}\p{N}])/u;
/** Feet, by tag or title word (EroScripts also in the first post): not preferred, they rank lower (the Feet group of TAG_SCORE_GROUPS) but still come in. */
export const FEET_TAGS = new Set(groupTags('Feet'));
export const FEET_TITLE = /(?<![\p{L}\p{N}])(feet|foot|footjobs?|toes|soles|footsie)(?![\p{L}\p{N}])|足コキ/iu;
/** FFM (two women, one man), by tag or title word (EroScripts also in the first post): not preferred, ranks lower (the FFM group of TAG_SCORE_GROUPS) but still comes in. */
export const FFM_TAGS = new Set(groupTags('FFM'));
export const FFM_TITLE = /(?<![\p{L}\p{N}])ffm(?![\p{L}\p{N}])/iu;
/** Tags that say a post has no porn in it: never taken. */
export const SFW_TAGS = new Set(data.screening.sfwTags);
/** FapTap audio roleplays (erotic audio / ASMR over a still or a loop): never taken. */
export const AUDIO_TITLE = /(?<![\p{L}\p{N}])(erotic audio|asmr|audio role ?play|f4m)(?![\p{L}\p{N}])/iu;
/** Audio roleplay tags: `asmr-audio-roleplay`, `erotic-audio-for-men`, `lewdlexiaudio`. */
export const isAudioRoleplayTag = (t) => t.includes('asmr') || t.includes('audio-roleplay') || (t.endsWith('audio') && t !== 'audio');
/** Shortest video worth downloading, by its main script's last action (FapTap also by listed length). 1:50 since 2026-11-09 (was 2:00). */
export const MIN_VIDEO_MS = data.screening.minVideoMs;

// ── Discovery: animated or live action ──────────────────────────────────

/** Animation tags: a post with one (and no `real` tag) is animated; anything else is live action. AI video counts. slr:scout drops them from SLR's categories (live action; its `3D` means stereoscopic). */
export const ANIMATION_TAGS = new Set(data.animationTags);
/** More animation tags, as FapTap uses them. */
export const FAPTAP_ANIMATION_TAGS = new Set(['2d', 'ai-video', 'iwara']);
/** FapTap tags that make a video live action even with an animation tag (also any `amateur…` tag, and FapTap models / pornstars as performers). */
export const LIVE_TAGS = new Set([
  'real', 'real-sex', 'real-couple-homemade', 'real-orgasm', 'reality', 'homemade', 'pornstar', 'onlyfans', 'brazzers',
  'blacked', 'chaturbate', 'webcam', 'verified-amateurs', 'jav', 'celebrity', 'tiktok', 'cosplay', 'anime-cosplay', 'kbj',
  'egirl', 'sislovesme', 'dadcrush',
]);

// ── Discovery: scripts and axes ─────────────────────────────────────────

/**
 * EroScripts feeds the scout lists (Free Scripts tagged …). No hentai feed: hentai comes in through the others; no mmd feed: MMD is blocked (BLOCKED_TAGS).
 * `real` lists live action (user, 2026-12-11: "we can allow live action again"; it is judged like any post, liveNotPov included).
 */
export const FEED_TAGS = ['multi-axis', 'animation', '3d', 'vam', 'sfm', 'real'];
/**
 * Feeds whose backfill stops at a date (feed → YYYY-MM-DD, posts last active before it are left alone) on every scan
 * without `--since`, so the hourly scan doesn't walk years of history; an explicit `--since` wins. `real` gets the
 * date the animation feed was walked back to by hand (`--feeds animation --since 2025-01-01`, kept in the scan state).
 */
export const FEED_BACKFILL_SINCE = { real: '2025-01-01' };
/**
 * Feeds the forum has no tag for, listed by a search of Free Scripts first posts instead (feed → search words).
 * Not in a default scan: `--feeds vrbangers` (posts naming VRBangers; one counts only with a video on a host the
 * scout reads: MEGA, pixeldrain, gofile, a forum upload …, never vrbangers.com itself); `--feeds slr`
 * (posts whose video is on SexLikeReal, all performers; downloaded with the user's SLR account).
 */
export const SEARCH_FEEDS = { vrbangers: 'vrbangers', slr: 'sexlikereal' };
/** PMV / HMV / Cock Hero / Fap Hero, by tag … */
export const PMV_TAGS = new Set(data.pmv.tags);
/** … or by title (`cock hero`, `Cock-Hero`, `cock_hero`). */
export const PMV_TITLE = wordsPattern(data.pmv.titleWords.map((w) => w.replace(/ /g, '[\\s_-]*')));
// Both scouts take scenes whatever their axes (user, 2026-11-07: hand-made
// axes are a preference, not a requirement). Every scene without a hand-made
// twist gets a generated one; hand-made beats generated per axis. Only a
// hand-made twist counts for ranking and download order (user, 2026-12-12:
// the device plays stroke and twist): such posts rank RANKING.multiAxis
// higher and download first (hasHandmadeTwist in preference-score.js).
// FapTap has no multi-axis scripts, so none of its scenes has one.
/** The library drive's free space rule, in percent of its size: downloads keep `minFreePercent` free, below `warnFreePercent` the swipe page and downloads box warn. */
export const DISK = data.disk;

/** The swipe deck's bonus for new cards (`swipeDeck.recency`: `maxBonus`, `halfLifeDays`), which `eroscripts:scout --frames` orders its work by. */
export const DECK_RECENCY = data.swipeDeck.recency;
/**
 * Focus themes (user, 2026-12-14: "for pornhub and faptap … a focus on creampie and pmv and hmv and cock hero
 * posts, some POV is okay too"): a FapTap video, and an EroScripts post whose videos are all on Pornhub, needs at
 * least FOCUS_MIN of them, each by tag or title (focusOf / inFocus in scripts/eroscripts-scout-lib.mjs). Cock Hero
 * and Fap Hero are part of the music theme, whose tags and title words are PMV_TAGS / PMV_TITLE (one list). POV,
 * VR and reverse cowgirl are no themes: welcome on top (their scores), never enough alone. On FapTap favourites
 * and picks need none; on both, what the user already swiped right stays.
 */
export const FOCUS_THEMES = [
  { name: 'PMV / HMV / Cock Hero', tags: [...PMV_TAGS], title: PMV_TITLE },
  { name: 'creampie', tags: ['creampie', 'anal-creampie', 'oral-creampie'], title: /(?<![\p{L}\p{N}])creampies?(?![\p{L}\p{N}])/iu },
];
export const FOCUS_MIN = 1;

// ── Discovery: favourites and live action ───────────────────────────────

/**
 * Starting favourite creators and actresses: they skip the live-not-POV rule
 * and FapTap's focus rule and they rank RANKING.favouriteArtist higher. Matched
 * in titles, tags, uploaders and performers (scripts/scout-live.mjs
 * favouriteIn). The user adds and removes favourites in the web remote's
 * Artists view; `library.favouriteArtists` holds only those changes
 * (shared/favourite-artists.js effectiveFavourites).
 */
export const FAVOURITES = data.favourites;
/**
 * Flat live action is turned down only when something shows it isn't POV
 * (user, 2026-11-03: favourites exempt; "let's not bother if we don't have
 * any indication a flat real post is not POV or a PMV or HMV or similar music
 * compilation"): a NON_POV_TAGS tag, or a music compilation (PMV_TAGS, the
 * `compilation` tag, PMV_TITLE or COMPILATION_TITLE). POV (POV_TAGS or POV as
 * a title word) always passes, and so do VR, favourites and posts the user
 * picks by id (`--add`). No indication either way passes.
 */
export const POV_TAGS = new Set(groupTags('POV'));
export const POV_TITLE = /(?<![\p{L}\p{N}])pov(?![\p{L}\p{N}])/iu;
export const NON_POV_TAGS = new Set(['non-pov', 'no-pov', 'not-pov']);
export const COMPILATION_TITLE = /(?<![\p{L}\p{N}])compilations?(?![\p{L}\p{N}])/iu;

// ── Discovery: JAV VR ───────────────────────────────────────────────────

/**
 * JAV VR is turned down unless it has a creampie and English subtitles (user, 2026-12-14: "remove
 * the density of JAV VR cards; lots of them have part 1-2-3 … we only care about those which have
 * a creampie + English subtitles"). Values in content-preferences.json (`javVr`); the rule is
 * isJavVr / javVrOut in scripts/eroscripts-scout-lib.mjs. A live-action VR post is JAV VR with a
 * JAV_TAGS tag (`tags`: `jav`, and `jav-vr`, the forum's own tag, which 171 of the 180 JAV VR
 * posts waiting on 2026-12-14 carried, 84 of them without `jav`) or a JAV code in its title
 * (JAV_TITLE, any of `titleCodes`, whole tokens, any case: FC2 numbers, VR studio codes such as
 * `SIVR-204`, `3dsvr-1786`, `URVRSP-496`, `VRKM-625`, and the general `ABP-554`, which needs its
 * hyphen and leaves out encode words and years: `VR-180`, `MKX-200`, `SLR-2023`). `japanese`,
 * `asian` and `censored` aren't signs: Western studios' scenes with Asian performers and censored
 * hentai carry them. JAV_VR_KEEP (`keep`): what a JAV VR post needs to stay, a tag of the
 * TAG_SCORE_GROUPS group `tagGroup` and subtitles in `subtitleLanguage` (a SUBTITLE_LANGUAGES code).
 * Flat JAV is untouched (its tag scores and SUBTITLE_OFFSET_TAGS rank it).
 */
export const JAV_TAGS = new Set(data.javVr.tags);
export const JAV_TITLE = new RegExp(`(?<![a-z0-9])(?:${data.javVr.titleCodes.join('|')})(?![a-z0-9])`, 'i');
export const JAV_VR_KEEP = data.javVr.keep;

// ── Discovery: ranking ──────────────────────────────────────────────────

/** Music tags (the Music tag-score group). */
export const MUSIC_TAGS = new Set(groupTags('Music'));
/**
 * Candidate score for what isn't a single tag; higher downloads first. Likes
 * add likes / likesPer, up to likesMax; 2D hentai only loses hentaiOnly.
 * multiAxis is the hand-made twist bonus (the key keeps its old name): a post
 * with a scene that scripts the twist by hand gets it, other hand-made axes
 * don't (EroScripts only: FapTap has no multi-axis scripts); in the library's
 * preference score it goes to videos with a hand-made twist too.
 * A favourite artist's post counts as artistInLibrary and also gets
 * favouriteArtist on top (the user changes it in the web remote's Artists
 * view: `library.favouriteArtistScore`, same range and steps as a tag score).
 * Tag preferences are TAG_SCORE_GROUPS. The app scores every library scene
 * the same way (preference-score.js, library-scores.js).
 */
export const RANKING = data.ranking;
/**
 * Tag scores the preference score starts from: every tag of a group starts at
 * the group's score, and a scene counts each group once (its highest positive
 * and its lowest negative tag score), so synonyms don't add up; groups do.
 * The user changes any tag's score in the web remote's Tags view
 * (`library.tagScores` holds only the changes). `named`: the group also
 * counts, at its first tag's score, when the title (EroScripts: or first
 * post) names it without a tag (lessPreferred in preference-score.js).
 * A tag belongs to one group at most.
 */
export const TAG_SCORE_GROUPS = data.tagScoreGroups;
/**
 * Subtitles (user, 2026-12-12: "JAV usually had a negative bonus, but if there's subtitles … give
 * equivalent plus"). A post or library video that has subtitles gets back the negative tag scores
 * of its SUBTITLE_OFFSET_TAGS (`subtitleOffsetTags`), so a subtitled JAV ranks like any other
 * scene (subtitleScore in preference-score.js; never below 0). It has subtitles with a subtitle
 * file (the scout found one for a scene, one sits next to the library video) or one of
 * SUBTITLE_TAGS (`subtitleTags`: the forum's `subtitles` tag; on 10 of 10 posts read on
 * 2026-12-12 it meant subtitle files in the post). SUBTITLE_LANGUAGES (`subtitleLanguages`):
 * the language codes a subtitle file's name may carry (`<stem>.en.srt`), each with its name and
 * the other spellings posts use. JSON, so the Rust side reads the same lists.
 */
export const SUBTITLE_OFFSET_TAGS = data.subtitleOffsetTags;
export const SUBTITLE_TAGS = new Set(data.subtitleTags);
export const SUBTITLE_LANGUAGES = data.subtitleLanguages;
/** 2D hentai only: animation tags among these, no THREE_D_TAGS and no THREE_D_TITLE. */
export const FLAT_HENTAI_TAGS = new Set(['hentai', '2d', 'anime']);
export const THREE_D_TAGS = new Set(['3d', 'sfm', 'vam', 'mmd', 'cgi', 'blender', 'koikatsu', 'honey-select']);
export const THREE_D_TITLE = /(?<![\p{L}\p{N}])(3d|sfm|vam|mmd)(?![\p{L}\p{N}])/iu;

// ── Video quality ───────────────────────────────────────────────────────

/** VR playback caps (heavier files stutter in the headset): ≤ 8K, ≤ 60 fps, the low bitrate when offered. */
export const VR_MAX_HEIGHT = data.videoCaps.vrMaxHeight;
export const VR_MAX_FPS = data.videoCaps.vrMaxFps;
/** Flat: ≤ 4K, otherwise the highest quality. */
export const FLAT_MAX_HEIGHT = data.videoCaps.flatMaxHeight;
/** Lowest FapTap stream worth downloading (lower ones are preview uploads). */
export const MIN_STREAM_HEIGHT = { flat: 720, vr: 1080 };

// ── Duplicates: which copy stays ────────────────────────────────────────

/**
 * One copy per video (user, 2026-11-04: "always keep biggest video and
 * fastest script"). The video that stays: within the VR caps, then the
 * biggest file. The scripts it keeps: the copy with hand-made axes (they
 * always win), then the fastest main script; when that's another copy's, its
 * script set moves next to the kept video. The first difference decides
 * (names are the reasons scripts/scene-dedupe-lib.mjs prints).
 */
export const DEDUPE_KEEP_ORDER = ['within VR caps', 'bigger video'];
export const DEDUPE_SCRIPT_ORDER = ['hand-made axes', 'faster script'];

// ── Names: words that don't tell videos apart ───────────────────────────
// Shared (content-preferences.json `names`): the swipe deck's Duplicates tab
// (crates/scout-report) compares titles by the same words.

/**
 * Words in a video, script or post name that describe the encode, the cut or
 * a script variant, not what the video shows. Dropped before names are
 * compared: duplicate scenes (scripts/scene-dedupe-lib.mjs titleWords), the
 * scouts' library checks and their video / script pairing
 * (scripts/eroscripts-scout-lib.mjs coreName, sameVideo). Projection words
 * are dropped too (PROJECTION_WORD).
 */
export const NAME_NOISE_WORDS = new Set(data.names.noiseWords);
/**
 * … and encode tokens, also run together: `1080p`, `4k`, `60fps`, `4k120fps`,
 * `1080p60`, `4k60`, a bare `1080` / `720` (`Title (1080)`), `v2`, `10bit`, `75mbps`.
 */
export const NAME_NOISE_TOKEN = new RegExp(data.names.noiseToken);
/**
 * One projection word (`vr`, `sbs`, `180`, `3dh`, `fisheye190` …), as a regex
 * alternation: scene-dedupe-lib's VR_MARKER looks for it in names.
 */
export const PROJECTION_WORD = data.names.projectionWord;
/**
 * Genre words: they stay in a title but never tell two videos apart, so a
 * title needs another word to match anything (`newnew - VAM`, `Sulbas VR
 * Compilation`, an EroScripts post called `Fap Hero`). `fap hero` and `cock
 * hero` count as one word (`faphero`, `cockhero`).
 */
export const GENRE_WORDS = new Set(data.names.genreWords);

// ── Ratings and triage ──────────────────────────────────────────────────

/** Rated this or lower (and not a favourite): deleted from disk, scripts and axes too, and the scouts skip the post. Shared (content-preferences.json): the age screener skips these videos. */
export const DELETE_AT_OR_BELOW = data.ratings.deleteAtOrBelow;

// ── Artist aliases ──────────────────────────────────────────────────────

/**
 * Other spellings of an artist folder → the artist's own name (user, 2026-11-10). Compared like
 * artist folders (NFC, trimmed, any case; artist-playlists.js canonicalArtist): the scouts file
 * new downloads under the artist's folder. Folders on disk keep their names. `S022` / `S069` are
 * miffn's series codes an older scout took for artist folders.
 */
export const ARTIST_ALIASES = {
  'Rondoudou Media': 'Rondoudou',
  RondoudouMedia: 'Rondoudou',
  'Horny Herring Studios': 'Horny Herring',
  shantiaoxiaozhi: 'shantianxiaozhi',
  S022: 'miffn',
  S069: 'miffn',
};

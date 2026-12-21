// Discovery scout: find free EroScripts posts worth adding to the library,
// and plan which scripts and which video file to download.
//
// Logic for `npm run eroscripts:scout` (scripts/eroscripts-scout.mjs), kept
// apart from the CLI so it can be tested without a forum, MEGA or pixeldrain.
//
// Rules (the tags, words, lengths, caps and weights are in
// shared/content-preferences.js; this module applies them)
//   • Free Scripts only (the CLI lists that category).
//   • Never excluded content (tags, title or first post). Scenes already in
//     the library stay.
//   • Monsters, feet and FFM (tags, title words or first post) aren't
//     preferred: they come in, ranked lower (lessPreferred, their
//     TAG_SCORE_GROUPS group).
//   • Animated and live action alike (user, 2026-11-07: the live quota is
//     gone). Flat live action that shows it isn't POV (a non-POV tag, or a
//     PMV / HMV / music compilation without POV) is turned down
//     (liveNotPov, contentRuleBreak `live-not-pov`); favourites (title, tags
//     or poster; scripts/scout-live.mjs) and picks skip that.
//   • JAV VR (user, 2026-12-14) is turned down unless it has a creampie and
//     English subtitles (isJavVr, javVrOut, contentRuleBreak `jav-vr`):
//     without a creampie at the listing, else once its files are read.
//     Favourites and picks too; only a post the user already swiped right
//     or wants keeps waiting and downloads. Flat JAV is untouched.
//   • Pornhub only with a focus theme (user, 2026-12-14): a post whose
//     videos are all on Pornhub needs a FOCUS_THEMES theme (creampie, PMV /
//     HMV / Cock Hero) in its tags, its title or a video's Pornhub title
//     (pornhubOffFocus, contentRuleBreak `pornhub-off-focus`, once its
//     videos are known). Favourites and picks too; only a post already
//     swiped right or wanted stays. A post with a video on another host
//     is untouched.
//   • No sex rule (user, 2026-11-13): posts without sex tags or words come
//     in too (a hand-made script can be worth it untagged) and the ranking
//     orders them (tag scores). Never a post tagged sfw / non-porn
//     (`excluded`). `--fetch` and every scan drop saved candidates that now
//     break the content rules (contentRuleBreak).
//   • Swipes decide downloads (user, 2026-11-13): `--fetch --auto` (the
//     daily run) takes only posts swiped right in `npm run scout:report`'s
//     deck, whatever their score or axes; there's no score threshold any
//     more. A left swipe only hides a post from the deck (readSwipes).
//   • A swiped scene downloads whatever its length (user, 2026-11-23: "once
//     we swipe, we assume downloaded"); MIN_VIDEO_MS no longer stops one.
//   • Any axes (user, 2026-11-07: hand-made axes are a preference, not a
//     requirement). Only a hand-made twist counts (user, 2026-12-12: the
//     device plays stroke and twist; "a multi axis without a twist is the
//     same as a single axis"): such posts rank higher (RANKING.multiAxis)
//     and download first (hasHandmadeTwist); every axis file of a post is
//     still downloaded.
//   • Ranking: RANKING weights (VR, library creator, favourite artist,
//     hand-made twist, likes; 2D hentai only ranks lower) plus the tag scores
//     (TAG_SCORE_GROUPS: creampie, riding, music, POV up; monster, feet, FFM
//     down; the user's changes from `library.tagScores`); the favourite
//     artist bonus and the favourites are the user's too
//     (`library.favouriteArtistScore`, `library.favouriteArtists`).
//     There's no hentai feed; hentai comes in through the other feeds.
//   • Skip posts the library already links and scenes whose video is
//     already in the library.
//   • Video variant: within the VR caps, low bitrate when offered; flat
//     within its cap. Previews and trailers never.
//   • Single-axis scenes get generated twist / roll / pitch companions after
//     download (scripts/upgrade-multi-axis.mjs); hand-made axes always win.
//   • Subtitle files a post offers (.srt, .vtt, .ass, .ssa) pair with their
//     scene by name (pairSubtitles) and download with it, under the names
//     the library reads (subtitleTargets); a post with subtitles gets back
//     what its JAV tags cost (subtitleScore).

import path from 'node:path';
import { createRequire } from 'node:module';
import { currentFavourite, favouriteIn } from './scout-live.mjs';
import { fold as foldName, isDistinctive, isNoiseWord, titleWords, titlesMatch } from './scene-dedupe-lib.mjs';
import {
  ANIMATION_TAGS, BLOCKED_CREATORS, BLOCKED_TAGS, BLOCKED_TITLE, COMPILATION_TITLE, EXCLUDED_TEXT, FEED_BACKFILL_SINCE, FEED_TAGS, FLAT_MAX_HEIGHT,
  FOCUS_MIN, FOCUS_THEMES, JAV_TAGS, JAV_TITLE, JAV_VR_KEEP, MIN_VIDEO_MS, MUSIC_TAGS, NON_POV_TAGS, PMV_TAGS, PMV_TITLE, POV_TAGS, POV_TITLE, SEARCH_FEEDS, SFW_TAGS,
  SUBTITLE_LANGUAGES, SUBTITLE_TAGS, VR_MAX_FPS, VR_MAX_HEIGHT,
} from '../shared/content-preferences.js';
import { isHentaiOnly, lessPreferred, candidateScore, hasHandmadeTwist, hasSubtitles, inTagGroup, postTagScores, subtitleScore } from '../shared/preference-score.js';
import { canonicalArtist } from '../shared/artist-playlists.js';
import { computeBins } from '../shared/heatmap-strip.js';
import { capBytes, durationMatches, PMVHAVEN_HOST, RULE34VIDEO_HOST, rule34videoPosterUrl, safeName, STEM_BYTES } from './stream-hosts.mjs';
import { SLR_ACCOUNT_DOWNLOAD, SLR_HOST, slrSceneName } from './slr-host.mjs';
import { PORNHUB_HOST } from './pornhub-host.mjs';
import { HANIME1_HOST, IWARA_HOST } from './ytdlp-hosts.mjs';
import { GOFILE_HOST } from './gofile-host.mjs';
import { createPacer, RateLimitedError, SessionExpiredError, SEARCH_INTERVAL_MS } from './eroscripts-sync-lib.mjs';

const { postImages } = createRequire(import.meta.url)('../shared/eroscripts-api.js');

// The ranking (shared/preference-score.js, shared with the app's library
// score) is part of this module's API for the scouts.
export {
  candidateScore, effectiveTagScores, hasFeet, hasHandmadeTwist, hasMonster, hasSubtitles, isHentaiOnly, lessPreferred, scoreCandidate, subtitleScore,
} from '../shared/preference-score.js';
// So are artist aliases (shared/artist-playlists.js, ARTIST_ALIASES).
export { canonicalArtist };

const VIDEO_EXT_RE = /\.(mp4|m4v|mkv|webm|mov)$/i;
const SCRIPT_AXES = new Set(['surge', 'sway', 'twist', 'roll', 'pitch', 'vib', 'lube', 'pump', 'suction', 'valve']);
// TCode channel suffixes some posts use instead of names (`Scene.R0.funscript`).
const TCODE_AXES = { L0: '', L1: 'surge', L2: 'sway', R0: 'twist', R1: 'roll', R2: 'pitch' };

// ── Names ───────────────────────────────────────────────────────────────

export const isVideoName = (name) => VIDEO_EXT_RE.test(String(name || ''));

/** Letters and digits of any script (CJK included), folded (scene-dedupe-lib fold: NFKC, lower case, no accents), single-spaced. */
export function normName(name) {
  return foldName(name).replace(VIDEO_EXT_RE, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** normName without encode, variant and projection words (`1080p`, `8K60FPS`, `VR`, `low bitrate`, `alt` …; NAME_NOISE_WORDS). */
export function coreName(name) {
  return normName(name).split(' ').filter((w) => w && !isNoiseWord(w)).join(' ');
}

/** True when the words of `small` appear in `large` in a row (`work that body` in `jjulez work that body`, not `art` in `artoria`). */
export function containsWords(large, small) {
  return !!small && ` ${large} `.includes(` ${small} `);
}

/**
 * `Scene.twist.funscript` → `{ base: 'Scene', axis: 'twist' }`; the main
 * script has axis ''. TCode suffixes map to names (R0 → twist, L0 → main).
 * A video extension left inside the base (`Scene.mp4.funscript`) is dropped.
 * null for anything that isn't a funscript.
 */
export function scriptParts(name) {
  const m = String(name || '').match(/^(.*?)(?:\.([A-Za-z0-9]+))?\.funscript$/i);
  if (!m) return null;
  const [, stem, suffix] = m;
  const clean = (s) => s.replace(VIDEO_EXT_RE, '');
  if (suffix && SCRIPT_AXES.has(suffix.toLowerCase())) return { base: clean(stem), axis: suffix.toLowerCase() };
  if (suffix && suffix.toUpperCase() in TCODE_AXES) return { base: clean(stem), axis: TCODE_AXES[suffix.toUpperCase()] };
  return { base: clean(suffix ? `${stem}.${suffix}` : stem), axis: '' };
}

const digitWords = (s) => s.split(' ').filter((w) => /^\d+$/.test(w));

/**
 * How well a video file name matches a script base, 0..1 (0 = not this
 * video). Same core name is 1, spacing aside (`[meme]Shoulder Boulders` is
 * `memeShoulder Boulders`); numbers must agree (Part 1 is not Part 2,
 * 7 is not 17); then containment of a long enough name, then ≥ 75 % of the
 * base's words.
 */
export function matchScore(base, videoName) {
  const b = coreName(base);
  const v = coreName(videoName);
  if (!b || !v) return 0;
  if (b === v || b.replaceAll(' ', '') === v.replaceAll(' ', '')) return 1;
  const vWords = new Set(v.split(' '));
  if (digitWords(b).some((n) => !vWords.has(n))) return 0;
  if (Math.min(b.length, v.length) >= 6 && (v.includes(b) || b.includes(v))) return 0.95;
  const words = b.split(' ');
  const hit = words.filter((w) => vWords.has(w)).length;
  return hit >= 2 && hit / words.length >= 0.75 ? 0.9 * (hit / words.length) : 0;
}

/** True when two core names are the same video (library duplicate check). */
export function sameVideo(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const bWords = new Set(b.split(' '));
  const aWords = a.split(' ');
  if (digitWords(a).some((n) => !bWords.has(n))) return false;
  if (Math.min(a.length, b.length) >= 8 && (containsWords(a, b) || containsWords(b, a))) return true;
  return aWords.length >= 3 && aWords.filter((w) => bWords.has(w)).length / aWords.length >= 0.75;
}

// ── Screening ───────────────────────────────────────────────────────────

/** True when text names excluded content (whole words, any script). */
export function hasExcludedText(text) {
  return EXCLUDED_TEXT.test(String(text || ''));
}

/**
 * True when a post or video is by a BLOCKED_CREATORS name: in its title, as
 * its poster / uploader (`author`), its artist, or one of its performers.
 * Names compare without case, spaces or punctuation (`[Aiden Het]`, `aidenhet`).
 *
 * @param {{title?: string, author?: string, artist?: string, performers?: string[]}} post
 */
export function isBlockedCreator({ title = '', author = '', artist = '', performers = [] }) {
  const compact = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const people = new Set([author, artist, ...performers].map(compact).filter(Boolean));
  const inTitle = compact(title);
  return BLOCKED_CREATORS.map(compact).some((n) => people.has(n) || inTitle.includes(n));
}

/** True when a post or video carries a BLOCKED_TAGS tag or BLOCKED_TITLE in its title (MMD). */
export function hasBlockedTag({ tags = [], title = '' }) {
  return tags.some((t) => BLOCKED_TAGS.has(t)) || BLOCKED_TITLE.test(String(title || ''));
}

/** True when a post or video is POV: a POV_TAGS tag or POV as a title word. */
export function isPov({ tags = [], title = '' }) {
  return tags.some((t) => POV_TAGS.has(t)) || POV_TITLE.test(String(title || ''));
}

/**
 * True when live action breaks the live rule: flat, not a favourite's, not
 * picked, not POV, and something shows it isn't POV: a NON_POV_TAGS tag, or a
 * music compilation (PMV_TAGS, `compilation`, PMV_TITLE, COMPILATION_TITLE).
 * Without any indication it passes.
 *
 * @param {{tags?: string[], title?: string, live?: boolean, vr?: boolean, picked?: boolean, favourite?: string|null}} post
 */
export function liveNotPov({ tags = [], title = '', live, vr, picked, favourite }) {
  if (!live || vr || picked || favourite || isPov({ tags, title })) return false;
  const t = String(title || '');
  return tags.some((x) => NON_POV_TAGS.has(x) || PMV_TAGS.has(x) || x === 'compilation') || PMV_TITLE.test(t) || COMPILATION_TITLE.test(t);
}

/**
 * True for a JAV VR release: live action in VR (the scout's `live` and `vr`) with a JAV_TAGS tag
 * (`jav`, or the forum's own `jav-vr`) or a JAV code in its title (JAV_TITLE: `SIVR-204`,
 * `3dsvr-1786`, `FC2-PPV-1234567`, `ABP-554`). Never animation, and not a PMV / HMV of JAV clips
 * (PMV_TAGS, PMV_TITLE). `japanese`, `asian` and `censored` tags say nothing: Western scenes
 * with Asian performers and censored hentai carry them too.
 *
 * @param {{tags?: string[], title?: string, live?: boolean, vr?: boolean}} post
 */
export function isJavVr({ tags = [], title = '', live, vr }) {
  if (!vr || !live) return false;
  const t = String(title || '');
  return (tags.some((x) => JAV_TAGS.has(x)) || JAV_TITLE.test(t)) && !tags.some((x) => PMV_TAGS.has(x)) && !PMV_TITLE.test(t);
}

/**
 * True when the JAV VR rule turns a judged post or saved candidate down (user, 2026-12-14: "we
 * only care about those which have a creampie + English subtitles, the rest we can ignore"): JAV
 * VR (isJavVr) without a creampie (a tag of the JAV_VR_KEEP.tagGroup group, the scout's
 * `creampie`) or without subtitles in JAV_VR_KEEP.subtitleLanguage (hasSubtitlesIn, from its
 * scenes' subtitle files). A favourite's and a picked post too.
 *
 * @param {{tags?: string[], title?: string, live?: boolean, vr?: boolean, scenes?: object[], subtitleLanguages?: string[]}} post
 */
export function javVrOut(post) {
  return isJavVr(post) && !(inTagGroup(post, JAV_VR_KEEP.tagGroup) && hasSubtitlesIn(post, JAV_VR_KEEP.subtitleLanguage));
}

/**
 * The focus themes (FOCUS_THEMES) a post or video has, by its tags (the library's spelling) or its title.
 *
 * @param {{tags?: string[], title?: string}} post
 * @returns {string[]} theme names
 */
export function focusOf({ tags = [], title = '' }) {
  const t = String(title || '');
  return FOCUS_THEMES.filter((f) => f.tags.some((x) => tags.includes(x)) || f.title.test(t)).map((f) => f.name);
}

/** True when a post or video has the themes the focus rule asks for (FOCUS_MIN of FOCUS_THEMES). */
export const inFocus = (post) => focusOf(post).length >= FOCUS_MIN;

/**
 * True when the focus rule turns a judged post or saved candidate down (user, 2026-12-14: Pornhub
 * posts need creampie, PMV / HMV or Cock Hero; POV alone isn't enough): every one of its videos is
 * on Pornhub, and neither its tags, its title nor a video's own Pornhub title names a theme
 * (inFocus). A post with a video on another host, or with no scene, isn't judged by this.
 *
 * @param {{tags?: string[], title?: string, scenes?: {video?: {host?: string, title?: string}}[]}} post
 */
export function pornhubOffFocus({ tags = [], title = '', scenes = [] }) {
  return scenes.length > 0 && scenes.every((sc) => sc.video?.host === PORNHUB_HOST)
    && !inFocus({ tags, title }) && !scenes.some((sc) => inFocus({ title: sc.video.title }));
}

/**
 * Why a post or video breaks the content rules every scout list obeys
 * (favourites and picks included, except where noted), judged by its tags,
 * title and scenes, so a saved candidate can be checked again: `blocked`
 * (isBlockedCreator, hasBlockedTag), `live-not-pov` (liveNotPov; favourites
 * and picks skip this one), `jav-vr` (javVrOut) and `pornhub-off-focus`
 * (pornhubOffFocus; only a `wanted` post skips these two: one the user
 * swiped right or wants keeps waiting and downloads), or
 * null when it doesn't. Monsters and feet only rank lower (lessPreferred).
 *
 * @param {{tags?: string[], title?: string, author?: string, artist?: string, live?: boolean, vr?: boolean,
 *   picked?: boolean, favourite?: string|null, scenes?: object[], subtitleLanguages?: string[]}} post
 * @param {boolean} [wanted] the user swiped the post right in the deck or wants it on the Creators site
 */
export function contentRuleBreak(post, wanted = false) {
  const { tags = [], title = '', author = '', artist = '', live, vr, picked, favourite } = post;
  if (isBlockedCreator({ title, author, artist }) || hasBlockedTag({ tags, title })) return 'blocked';
  if (liveNotPov({ tags, title, live, vr, picked, favourite })) return 'live-not-pov';
  if (!wanted && javVrOut(post)) return 'jav-vr';
  if (!wanted && pornhubOffFocus(post)) return 'pornhub-off-focus';
  return null;
}

/**
 * First pass on a listed topic, before any request for its files. Posts
 * tagged sfw / non-porn count as excluded.
 *
 * @param {{id: number, title: string, tags: string[]}} topic
 * @param {object} ctx
 * @param {Set<number>} ctx.knownTopics posts the library already links
 * @param {string[]} ctx.creators creator names in the library (lower case)
 * @param {string[]} ctx.sceneNames normName of every library scene folder
 * @param {string[]} [ctx.favourites] favourite creators and actresses (scripts/scout-live.mjs)
 * @param {boolean} [ctx.picked] the user asked for this post by id: the live-not-POV rule doesn't apply
 * @param {boolean} [ctx.wanted] the user swiped this post right or wants it on the Creators site: the JAV VR rule doesn't apply
 * @returns {{ok: false, reason: string} | {ok: true, music: boolean, vr: boolean, artist: string|null,
 *   live: boolean, favourite: string|null, hentaiOnly: boolean}}
 *   reasons: known, excluded, blocked, live-not-pov, jav-vr, in-library (`pornhub-off-focus` needs the post's
 *   videos: contentRuleBreak on the judged post)
 */
export function screenTopic(topic, { knownTopics = new Set(), creators = [], sceneNames = [], favourites = [], picked = false, wanted = false } = {}) {
  const tags = topic.tags || [];
  if (knownTopics.has(topic.id)) return { ok: false, reason: 'known' };
  if (tags.some((t) => hasExcludedText(t) || SFW_TAGS.has(t)) || hasExcludedText(topic.title)) return { ok: false, reason: 'excluded' };
  if (isBlockedCreator({ title: topic.title }) || hasBlockedTag({ tags, title: topic.title })) return { ok: false, reason: 'blocked' };
  const title = normName(topic.title);
  const artist = creators.find((c) => c.length > 3 && title.includes(normName(c))) || null;
  const live = !(tags.some((t) => ANIMATION_TAGS.has(t)) && !tags.includes('real'));
  const vr = tags.includes('vr');
  const favourite = favouriteIn([topic.title, ...tags], favourites);
  if (liveNotPov({ tags, title: topic.title, live, vr, picked, favourite })) return { ok: false, reason: 'live-not-pov' };
  // JAV VR without a creampie is out before any request; with one, its subtitle files decide (contentRuleBreak on the judged post).
  if (!wanted && isJavVr({ tags, title: topic.title, live, vr }) && !inTagGroup({ tags }, JAV_VR_KEEP.tagGroup)) return { ok: false, reason: 'jav-vr' };
  const music = tags.some((t) => MUSIC_TAGS.has(t));
  // In the library: a scene folder's name in the title or the title in it, as whole words. Only a
  // title that says which video it is (two distinctive words, or 8+ letters of them; not `Pain`,
  // `Fap Hero` or an emoji-only title) counts.
  const distinct = [...titleWords(topic.title)].filter(isDistinctive);
  const telling = distinct.length >= 2 || distinct.join(' ').length >= 8;
  if (telling && sceneNames.some((s) => s.length > 8 && (containsWords(title, s) || containsWords(s, title)))) return { ok: false, reason: 'in-library' };
  return {
    ok: true, music, vr, artist, live, favourite,
    hentaiOnly: isHentaiOnly({ tags, title: topic.title }),
  };
}

/**
 * Second pass, on the first post's text (tags stripped): the exclusions in
 * the text, then what it names that ranks lower (`monster` / `feet` / `ffm`,
 * lessPreferred), saved on the candidate.
 *
 * @param {{tags?: string[], title?: string}} topic
 * @param {string} text
 * @returns {{ok: false, reason: 'excluded'} | {ok: true, monster: boolean, feet: boolean, ffm: boolean}}
 */
export function judgeFirstPost({ tags = [], title = '' }, text) {
  if (hasExcludedText(text)) return { ok: false, reason: 'excluded' };
  return { ok: true, ...lessPreferred({ tags, title, text }) };
}

/** Discourse category of Free Scripts (Paid Scripts posts link to a store instead of files). */
export const FREE_SCRIPTS_CATEGORY = 14;

/**
 * Screen a post the user picked by id (`--add`): the exclusions, the
 * content rules (also on the first post, judgeFirstPost), posts the library
 * already links or the user turned down, and scenes the library already has
 * count. The live-not-POV rule doesn't apply; the JAV VR rule does (unless `ctx.wanted`).
 */
export function screenPick(topic, ctx) {
  const s = screenTopic(topic, { ...ctx, picked: true });
  return s.ok ? { ...s, picked: true } : s;
}

/** Archives the scout unpacks after downloading (unar, else bsdtar). */
export const ARCHIVE_RE = /\.(rar|zip|7z)$/i;
export const isArchiveName = (name) => ARCHIVE_RE.test(String(name || ''));

/**
 * A post that packs its scripts and videos in archives (RAR / ZIP / 7z on
 * pixeldrain, MEGA or the forum) as scenes: one per archive, `packed`, with
 * the archive as its `video` (so a fetched archive counts as done) and no
 * scripts or axes until it is unpacked (unpackedScenes).
 *
 * @param {{name: string, size?: number, host: string}[]} files the post's files
 */
export function archiveScenes(files) {
  const seen = new Set();
  return files.filter((f) => isArchiveName(f.name) && !seen.has(f.name) && seen.add(f.name))
    .map((f) => ({ base: f.name.replace(ARCHIVE_RE, ''), packed: true, axes: [], scripts: [], video: f, match: 0 }));
}

/**
 * The scenes in an unpacked archive (`files`: every file in it, `{name,
 * path, size}`), planned like a post's files (planScenes): scripts paired
 * with videos, axes from their names, subtitle files on their scenes.
 *
 * @param {{name: string, path: string, size?: number}[]} files
 * @param {{vr?: boolean}} [o]
 */
export function unpackedScenes(files, { vr = false } = {}) {
  const local = files.filter((f) => !f.name.startsWith('._')).map((f) => ({ ...f, host: 'local' }));
  return planScenes({
    scripts: local.filter((f) => /\.funscript$/i.test(f.name)),
    videos: local.filter((f) => isVideoName(f.name)),
    subtitles: local.filter((f) => isSubtitleName(f.name)),
    vr,
  }).scenes;
}

/** Last action time of a parsed funscript in ms; 0 when it has none. */
export function scriptDurationMs(script) {
  const actions = Array.isArray(script?.actions) ? script.actions : [];
  return actions.reduce((max, a) => (Number.isFinite(a?.at) && a.at > max ? a.at : max), 0);
}

/** Bins of a scene's heat strip (the swipe deck in `npm run scout:report`). */
export const HEAT_BINS = 100;

/**
 * What the swipe deck shows of a scene's main script: its length (`durationMs`, null without
 * actions) and `heat`, the average speed per time bin in position units per second, rounded
 * (heatmap-strip.js computeBins; [] without two actions). `null` script = unreadable: both empty,
 * so the scene isn't read again.
 */
export function scriptPreview(script, bins = HEAT_BINS) {
  const actions = (Array.isArray(script?.actions) ? script.actions : [])
    .filter((a) => Number.isFinite(a?.at) && Number.isFinite(a?.pos))
    .sort((a, b) => a.at - b.at);
  return {
    durationMs: scriptDurationMs(script) || null,
    heat: Array.from(computeBins(actions, bins), (v) => Math.round(v * 1000)),
  };
}

/** A scene's main (stroke) script file, else its first; null for a packed scene. */
export function mainScriptOf(scene) {
  const scripts = Array.isArray(scene?.scripts) ? scene.scripts : [];
  return scripts.find((s) => !s.axis) || scripts[0] || null;
}

/**
 * Waiting candidates whose first scene has no preview yet (no `heat` key) and a script to read,
 * best score first (the deck's order).
 */
export function candidatesMissingPreview(candidates) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c?.scenes?.[0] && !('heat' in c.scenes[0]) && mainScriptOf(c.scenes[0]))
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || b.id - a.id);
}

// ── Video variant ───────────────────────────────────────────────────────

// "K" of a file name (8K = 4320 lines, 4K = 2160); a height cap in the same unit.
const kOf = (height) => height / 540;

function resolutionOf(n) {
  if (/16k/.test(n)) return 16;
  if (/12k/.test(n)) return 12;
  if (/8k|4320/.test(n)) return 8;
  if (/6k|5k|2880/.test(n)) return 6;
  if (/4k|2160/.test(n)) return 4;
  if (/1440|2k/.test(n)) return 2.5;
  if (/1080/.test(n)) return 2;
  if (/720/.test(n)) return 1;
  // Only with the `p`: a bare 360 is a VR projection (`_360`).
  if (/(^|[^0-9])(480|540|576)p/.test(n)) return 0.75;
  if (/(^|[^0-9])(240|360)p/.test(n)) return 0.5;
  return 3;
}

/**
 * Preference among a scene's video files; the highest wins. VR: within
 * VR_MAX_HEIGHT and VR_MAX_FPS, low bitrate (heavier files stutter in the
 * headset). Flat: within FLAT_MAX_HEIGHT, and otherwise the highest quality
 * (more fps is better).
 */
export function videoPreference(name, size, vr) {
  const n = String(name).toLowerCase();
  const res = resolutionOf(n);
  const fps = Number((n.match(/(\d{2,3})\s*fps/) || [])[1] || 60);
  const isVr = /(^|[^a-z])(vr|sbs|180|fisheye|180x180|3dh|3dv)([^a-z]|$)/.test(n);
  let score = 0;
  if (vr) {
    score += (isVr ? 100 : 0) + (res <= kOf(VR_MAX_HEIGHT) ? res * 5 : -50);
    if (fps > VR_MAX_FPS) score -= 40;
    if (/low[- _]?bitrate|lowbit/.test(n)) score += 8;
    if (/high[- _]?bitrate/.test(n)) score -= 8;
  } else {
    score += (isVr ? -30 : 0) + (res <= kOf(FLAT_MAX_HEIGHT) ? res * 5 : -20) + Math.min(fps, 240) / 60;
  }
  if (/preview|trailer|sample/.test(n)) score -= 200;
  return score + Math.min((size || 0) / 1e10, 1);
}

// ── Subtitles ───────────────────────────────────────────────────────────

/** Subtitle files the scout takes: SubRip and WebVTT as they are, ASS / SSA converted to SubRip at the fetch. */
export const SUBTITLE_EXT_RE = /\.(srt|vtt|ass|ssa)$/i;
export const isSubtitleName = (name) => SUBTITLE_EXT_RE.test(String(name || ''));

/** Every spelling of a language (SUBTITLE_LANGUAGES: code and aliases, lower case) → its code. */
const LANGUAGE_OF = new Map(SUBTITLE_LANGUAGES.flatMap((l) => [l.code, ...l.aliases].map((a) => [a.toLowerCase(), l.code])));
const spellings = (min) => [...LANGUAGE_OF.keys()].filter((a) => a.length >= min).sort((a, b) => b.length - a.length).join('|');
const SUB_WORD = '(?:[ _-]?sub(?:s|bed|titles?)?)?';
// `Scene.en`, `Scene [ENG]`, `Scene (English subs)`; three letters or more also after `_` or `-` (`Scene_eng`), a
// spelled-out language also as a last word (`Scene - Japanese`; never `Day Spa` as Spanish).
const LANGUAGE_TAIL = new RegExp(`^(.+?)(?:\\.(${spellings(2)})|[ _.-]*[\\[(](${spellings(2)})${SUB_WORD}[\\])]|[_-](${spellings(3)})${SUB_WORD}|[ _-]+(${spellings(4)})${SUB_WORD})$`, 'i');
// `ENG Sub Scene`, `[JP] Subtitles - Scene`.
const LANGUAGE_HEAD = new RegExp(`^[\\[(]?(${spellings(2)})[\\])]?[ _.-]*sub(?:s|titles?)?[\\])]?[ _.-]+(.+)$`, 'i');

// A post's words before a subtitle link that name its language: `ENG Sub`, `English subtitles`, `Subtitles (JP)`.
const LABEL_LANGUAGE = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:(${spellings(2)})[ _-]*sub(?:s|bed|titles?)?|sub(?:s|titles?)?[ :_-]*[\\[(]?(${spellings(2)}))(?![\\p{L}\\p{N}])`, 'iu');

/** The language a post's words before a subtitle link name (`label`: `KR Sub`), else ''. */
export function labelLanguage(label) {
  const m = String(label || '').match(LABEL_LANGUAGE);
  return m ? LANGUAGE_OF.get((m[1] || m[2]).toLowerCase()) : '';
}

// The languages a title or post names for its subtitles, lists included: `ENG&KOR&CHN Sub`, `Eng,Kor Subtitle`,
// `Subtitles: English / Korean`, `Korean srt`. `min`: the shortest spelling that counts.
const namedLanguages = (min) => {
  const one = `(?:${spellings(min)})`;
  const list = `${one}(?:(?:\\s*[,/&+]\\s*|\\s+and\\s+)${one})*`;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:(${list})[ _-]*(?:sub(?:s|bed|titled?|titles)?|srt)|sub(?:s|titled?|titles)?(?: in)?[ :_-]*[\\[(]?(${list}))(?![\\p{L}\\p{N}])`, 'giu');
};
const NAMED_LANGUAGES = { title: namedLanguages(2), text: namedLanguages(3) };

/**
 * The languages (codes) a post's title names for its subtitles (`[8K | ENG Subtitles]` → `['en']`, `ENG&KOR&CHN Sub`
 * → en, ko, zh; `+Subtitles` → none), or with `text` its first post's words: there a language needs three letters
 * (`Korean subtitles`, `Subs: ENG`; never `it sub…`).
 *
 * @param {string} words a title, or a first post's text
 * @param {{text?: boolean}} [o]
 * @returns {string[]}
 */
export function namedSubtitleLanguages(words, { text = false } = {}) {
  const found = new Set();
  for (const m of String(words || '').matchAll(text ? NAMED_LANGUAGES.text : NAMED_LANGUAGES.title)) {
    for (const w of (m[1] || m[2]).split(/\s*[,/&+]\s*|\s+and\s+/i)) found.add(LANGUAGE_OF.get(w.toLowerCase()));
  }
  return [...found];
}

/**
 * True when a judged post or saved candidate offers subtitles in language `lang` (a SUBTITLE_LANGUAGES code): one of
 * its scenes' subtitle files is in it (`scenes[].subtitles[].lang`), or one has no known language (neither its name
 * nor the words before its link give one) and the post doesn't name another language for its subtitles
 * (`subtitleLanguages`, the title's and first post's: judgePost; a list saved without them goes by the title,
 * namedSubtitleLanguages). Files in other languages only: false. No file at all but a SUBTITLE_TAGS tag (the
 * subtitles are somewhere the scout didn't read): like one file of unknown language.
 *
 * @param {{tags?: string[], title?: string, scenes?: {subtitles?: {lang?: string}[]}[], subtitleLanguages?: string[]}} c
 * @param {string} lang
 */
export function hasSubtitlesIn(c, lang) {
  let files = false;
  let unknown = false;
  for (const sc of c.scenes || []) {
    for (const f of sc.subtitles || []) {
      if (f.lang === lang) return true;
      files = true;
      unknown ||= !f.lang;
    }
  }
  if (!files) unknown = (c.tags || []).some((t) => SUBTITLE_TAGS.has(t));
  if (!unknown) return false;
  const named = c.subtitleLanguages || namedSubtitleLanguages(c.title);
  return !named.length || named.includes(lang);
}

/** A language code's name (`en` → `English`); null for an unknown or missing code. */
export function languageName(code) {
  return SUBTITLE_LANGUAGES.find((l) => l.code === code)?.name ?? null;
}

/**
 * `Scene.en.srt` → `{ base: 'Scene', lang: 'en', ext: 'srt' }`: a subtitle file's scene name, its
 * language code (SUBTITLE_LANGUAGES; '' when the name gives none) and its type. The language is a
 * dot suffix (`.en`, `.eng`, `.zh-cn`), a bracketed or trailing word (`[ENG]`, `_eng`,
 * ` - Japanese subs`) or a leading `ENG Sub …`. A video extension left inside the base is dropped.
 * null for anything that isn't a subtitle file.
 */
export function subtitleParts(name) {
  const m = String(name || '').match(/^(.*)\.(srt|vtt|ass|ssa)$/i);
  if (!m) return null;
  const ext = m[2].toLowerCase();
  const clean = (s) => s.replace(VIDEO_EXT_RE, '').trim();
  const tail = m[1].match(LANGUAGE_TAIL);
  if (tail) return { base: clean(tail[1]), lang: LANGUAGE_OF.get((tail[2] || tail[3] || tail[4] || tail[5]).toLowerCase()), ext };
  const head = m[1].match(LANGUAGE_HEAD);
  if (head) return { base: clean(head[2]), lang: LANGUAGE_OF.get(head[1].toLowerCase()), ext };
  return { base: clean(m[1]), lang: '', ext };
}

/** Which of two subtitle files of one language to keep: SubRip, then WebVTT, then the ones to convert. */
const SUBTITLE_TYPES = ['srt', 'vtt', 'ass', 'ssa'];

/**
 * `scenes` with each of the post's subtitle `files` on its scene (`subtitles`: the file plus
 * `lang`, its language code or ''), paired by name the way scripts are (matchScore against the
 * scene's video and its script base, the best scene winning). The language is the name's
 * (subtitleParts), else the post's words before its link (`label`, labelLanguage); a name that is
 * the scene's whole name has none of its own (`Hot Japanese.srt` beside `Hot Japanese.mp4`). `lone`: the post has one
 * scene and nothing else, so it takes subtitles whose names say nothing (`subs.srt`). Per scene one
 * file per language, SubRip before WebVTT before ASS / SSA, then the first listed (list the
 * author's uploads first); the scene's subtitles come in language order, the unnamed one first.
 * Packed scenes take none: theirs are inside the archive (unpackedScenes).
 *
 * @param {object[]} scenes planScenes' scenes
 * @param {{name: string}[]} files the post's subtitle files
 * @param {{lone?: boolean}} [o]
 */
export function pairSubtitles(scenes, files, { lone = false } = {}) {
  const open = scenes.filter((sc) => !sc.packed);
  const found = new Map();
  const score = (sc, base) => Math.max(matchScore(base, sc.video.name), matchScore(base, sc.base));
  for (const f of files) {
    const p = subtitleParts(f.name);
    if (!p) continue;
    const whole = f.name.replace(SUBTITLE_EXT_RE, '');
    let { lang } = p;
    let scene = open.find((sc) => score(sc, whole) === 1);
    if (scene) lang = '';
    else {
      let top = 0;
      for (const sc of open) {
        const m = score(sc, p.base);
        if (m > top) { top = m; scene = sc; }
      }
      if (!scene && lone && open.length === 1) [scene] = open;
    }
    if (!scene) continue;
    lang ||= labelLanguage(f.label);
    const byLang = found.get(scene) || new Map();
    const had = byLang.get(lang);
    if (!had || SUBTITLE_TYPES.indexOf(p.ext) < SUBTITLE_TYPES.indexOf(subtitleParts(had.name).ext)) byLang.set(lang, { ...f, lang });
    found.set(scene, byLang);
  }
  return scenes.map((sc) => (found.has(sc)
    ? { ...sc, subtitles: [...found.get(sc).values()].sort((a, b) => a.lang.localeCompare(b.lang)) }
    : sc));
}

/**
 * Where a scene's subtitles go next to its video `<stem>.<ext>`, under the names the library scan
 * pairs: one subtitle is `<stem>.srt`; several keep their language, `<stem>.<lang>.srt` (the one
 * without a language `<stem>.srt`). WebVTT keeps `.vtt`; ASS / SSA become `.srt` (`convert` true:
 * saved as `raw` first, then converted).
 *
 * @param {string} stem the video's name on disk without its extension
 * @param {{name: string, lang?: string}[]} [subtitles] the scene's `subtitles` (pairSubtitles)
 * @returns {{file: object, lang: string, name: string, convert: boolean, raw: string}[]}
 */
export function subtitleTargets(stem, subtitles = []) {
  return subtitles.map((file) => {
    const ext = subtitleParts(file.name)?.ext || 'srt';
    const lang = file.lang || '';
    const base = subtitles.length > 1 && lang ? `${stem}.${lang}` : stem;
    const convert = ext === 'ass' || ext === 'ssa';
    return { file, lang, name: `${base}.${ext === 'vtt' ? 'vtt' : 'srt'}`, convert, raw: `${base}.${ext}` };
  });
}

/**
 * Save a fetched scene's subtitles into its folder `dir` (`targets`: subtitleTargets), one after
 * another: `download(file, dest)` brings a file, `convert(src, dest)` turns ASS / SSA into SubRip
 * (ffmpeg) and `remove(path)` deletes the converted original. A subtitle that can't be
 * downloaded or converted is left out and reported; it never fails the scene.
 *
 * @returns {Promise<{saved: {file: string, lang: string}[], failed: {name: string, error: string}[]}>}
 */
export async function saveSubtitles(targets, dir, { download, convert, remove }) {
  const saved = [];
  const failed = [];
  for (const t of targets) {
    try {
      if (t.convert) {
        const raw = path.join(dir, t.raw);
        await download(t.file, raw);
        try { await convert(raw, path.join(dir, t.name)); } finally { await remove(raw); }
      } else {
        await download(t.file, path.join(dir, t.name));
      }
      saved.push({ file: t.name, lang: t.lang });
    } catch (err) {
      failed.push({ name: t.file.name, error: String(err?.message || err) });
    }
  }
  return { saved, failed };
}

/** For the fetch log: ` + subtitles (en, ja)`, ` + subtitles`, ` (subtitle X.ass failed: why)`; '' for a scene without any. */
export function subtitleNote({ saved, failed }) {
  const langs = saved.map((s) => s.lang).filter(Boolean);
  return (saved.length ? ` + subtitles${langs.length ? ` (${langs.join(', ')})` : ''}` : '')
    + failed.map((f) => ` (subtitle ${f.name} failed: ${f.error})`).join('');
}

// ── Scene plan ──────────────────────────────────────────────────────────

/**
 * Pair a post's script sets with its video files.
 *
 * Scripts are grouped by base (bracket / punctuation variants of one name
 * merge; per axis the first file wins, so list forum uploads first). Sets
 * that are the same files under names that differ only in quality words
 * (`… 1080p60fps.funscript` / `… 4k120fps.funscript`, same size per axis)
 * become one scene, which takes the best of both sets' videos. Each group
 * with a main script takes its best-matching video, best matches first, and
 * each video (all its encodes) pairs with one group only. A post with a
 * single script set whose videos don't name it takes its best video; with
 * `unnamed` false (videos others than the author link in replies) only one
 * that names the post (`title`).
 * Handy-only scripts are ignored. `open` lists the sets (by base) left
 * without a video: no scene, and not in the library either.
 * `subtitles` (the post's subtitle files) go on their scenes (pairSubtitles;
 * a post that is one script set and one scene takes unnamed ones too).
 *
 * @param {object} o
 * @param {{name: string}[]} o.scripts
 * @param {{name: string, size?: number}[]} o.videos
 * @param {{name: string}[]} [o.subtitles]
 * @param {boolean} [o.vr]
 * @param {string[]} [o.libraryVideos] coreName of every library video
 * @param {boolean} [o.unnamed]
 * @param {string} [o.title] the post's title
 * @returns {{scenes: {base, axes: string[], scripts: object[], video: object, match: number}[], inLibrary: number, open: string[]}}
 */
export function planScenes({ scripts, videos, subtitles = [], vr = false, libraryVideos = [], unnamed = true, title = '' }) {
  const groups = new Map();
  for (const f of scripts) {
    const p = scriptParts(f.name);
    if (!p || /(^|[^a-z])handy([^a-z]|$)/i.test(p.base)) continue;
    const key = coreName(p.base) || p.base;
    const g = groups.get(key) || { base: p.base, files: [] };
    if (!g.files.some((x) => x.axis === p.axis)) g.files.push({ ...f, axis: p.axis });
    groups.set(key, g);
  }
  const merged = [];
  const sizes = (g) => (g.files.every((f) => f.size > 0) ? g.files.map((f) => `${f.axis}:${f.size}`).sort().join('|') : null);
  for (const g of groups.values()) {
    if (!g.files.some((f) => f.axis === '')) continue;
    const same = merged.find((m) => sizes(m) !== null && sizes(m) === sizes(g) && titlesMatch(titleWords(m.base), titleWords(g.base)));
    if (same) same.bases.push(g.base);
    else merged.push({ ...g, bases: [g.base] });
  }
  const withMain = merged;

  const options = new Map();
  for (const g of withMain) {
    for (const v of videos) {
      const m = Math.max(...g.bases.map((b) => matchScore(b, v.name)));
      if (m > 0) options.set(g, [...(options.get(g) || []), { v, m }]);
    }
  }
  if (withMain.length === 1 && options.size === 0) {
    const lone = videos.map((v) => ({ v, m: unnamed ? 0.5 : matchScore(title, v.name) })).filter((o) => o.m > 0);
    if (lone.length) options.set(withMain[0], lone);
  }

  const best = (g) => Math.max(...options.get(g).map((o) => o.m));
  const used = new Set();
  const scenes = [];
  const taken = new Set();
  let inLibrary = 0;
  for (const g of [...options.keys()].sort((a, b) => best(b) - best(a))) {
    const open = options.get(g).filter((o) => !used.has(coreName(o.v.name)));
    if (!open.length) continue;
    const top = Math.max(...open.map((o) => o.m));
    const video = open.filter((o) => o.m === top).map((o) => o.v)
      .sort((a, b) => videoPreference(b.name, b.size, vr) - videoPreference(a.name, a.size, vr))[0];
    used.add(coreName(video.name));
    taken.add(g);
    if (libraryVideos.some((l) => sameVideo(coreName(g.base), l) || sameVideo(coreName(video.name), l))) { inLibrary++; continue; }
    const axes = [...new Set(g.files.map((f) => f.axis).filter(Boolean))].sort();
    scenes.push({ base: g.base, axes, scripts: g.files, video, match: top });
  }
  return {
    scenes: subtitles.length ? pairSubtitles(scenes, subtitles, { lone: withMain.length === 1 && scenes.length === 1 }) : scenes,
    inLibrary,
    open: withMain.filter((g) => !taken.has(g)).map((g) => g.base),
  };
}

/** Hosts whose "files" are a streaming site's video page in one quality (scripts/stream-hosts.mjs, scripts/slr-host.mjs, scripts/pornhub-host.mjs, scripts/ytdlp-hosts.mjs). */
export const STREAM_HOSTS = new Set([RULE34VIDEO_HOST, PMVHAVEN_HOST, SLR_HOST, PORNHUB_HOST, HANIME1_HOST, IWARA_HOST]);

/**
 * planScenes, with each scene paired to a streaming page's video checked by
 * length: the main script (`scriptMs(file)`, its last action in ms; null
 * when it can't be read) must fit the page's `duration` (durationMatches:
 * ≤ video + 2 s and ≥ 80 % of it). A page that fails, a teaser of a full
 * scene say, is dropped with all its qualities, and the post is planned
 * again without it, so the script can pair with another video. Unknown
 * lengths pass (the download is checked again with ffprobe).
 *
 * Then pages no scene took pair by length with script sets no video took
 * (page titles rarely name the script: `Yuffie's Interrogation Techniques`
 * for `FF - Yuffie Kisaragi (Hardcore)`): each page, in link order, takes the
 * set whose main script fits it, the one with the most axes when several do
 * (soft and hardcore versions of one video). `unnamed` and `title`
 * (planScenes) only concern the pairing by name; a page that fits a set's
 * length is its video.
 *
 * @param {Parameters<typeof planScenes>[0] & {scriptMs: (file: object) => Promise<number|null>}} o
 * @returns {Promise<ReturnType<typeof planScenes> & {dropped: {url: string, durationSec: number, scriptMs: number}[]}>}
 */
export async function planWithStreams({ scripts, videos, vr = false, libraryVideos = [], scriptMs, unnamed = true, title = '' }) {
  let pool = videos;
  const dropped = [];
  let plan;
  for (;;) {
    plan = planScenes({ scripts, videos: pool, vr, libraryVideos, unnamed, title });
    const bad = new Set();
    for (const sc of plan.scenes) {
      if (!STREAM_HOSTS.has(sc.video.host) || !(sc.video.duration > 0)) continue;
      const main = sc.scripts.find((f) => f.axis === '');
      const ms = main ? await scriptMs(main) : null;
      if (ms == null || durationMatches(sc.video.duration, ms)) continue;
      bad.add(sc.video.url);
      dropped.push({ url: sc.video.url, durationSec: sc.video.duration, scriptMs: ms });
    }
    if (!bad.size) break;
    pool = pool.filter((v) => !(STREAM_HOSTS.has(v.host) && bad.has(v.url)));
  }

  const usedPages = new Set(plan.scenes.filter((sc) => STREAM_HOSTS.has(sc.video.host)).map((sc) => sc.video.url));
  const pages = new Map();
  for (const v of videos) {
    if (STREAM_HOSTS.has(v.host) && v.duration > 0 && !usedPages.has(v.url)) pages.set(v.url, [...(pages.get(v.url) || []), v]);
  }
  if (!pages.size) return { ...plan, dropped };
  const keyOf = (base) => coreName(base) || base;
  const paired = new Set(plan.scenes.map((sc) => keyOf(sc.base)));
  const sets = new Map();
  for (const f of scripts) {
    const p = scriptParts(f.name);
    if (!p || /(^|[^a-z])handy([^a-z]|$)/i.test(p.base) || paired.has(keyOf(p.base))) continue;
    const set = sets.get(keyOf(p.base)) || [];
    sets.set(keyOf(p.base), [...set, f]);
  }
  const open = [];
  for (const files of sets.values()) {
    const main = files.find((f) => scriptParts(f.name).axis === '');
    const ms = main ? await scriptMs(main) : null;
    if (ms != null) open.push({ files, ms, axes: new Set(files.map((f) => scriptParts(f.name).axis).filter(Boolean)).size });
  }
  const scenes = [...plan.scenes];
  let { inLibrary } = plan;
  let left = plan.open;
  for (const variants of pages.values()) {
    const fits = open.filter((s) => durationMatches(variants[0].duration, s.ms)).sort((a, b) => b.axes - a.axes);
    if (!fits.length) continue;
    open.splice(open.indexOf(fits[0]), 1);
    const sub = planScenes({ scripts: fits[0].files, videos: variants, vr, libraryVideos });
    scenes.push(...sub.scenes);
    inLibrary += sub.inLibrary;
    const key = keyOf(scriptParts(fits[0].files[0].name).base);
    left = left.filter((base) => keyOf(base) !== key);
  }
  return { scenes, inLibrary, dropped, open: left };
}

// ── Replies ─────────────────────────────────────────────────────────────

/**
 * Replies read per topic for video links (api.getTopicReplies: those in the topic payload, then the newest).
 * Measured 2026-12-11 on 100 `no-video` topics (60 created since 2026-10-01, 40 older): 28 had a video link on
 * a host the scout downloads from in a reply (4 from the author, 24 only from others), 27 of them within the
 * first 20 posts; the deepest such link was post 44, the longest thread 41 posts, 97 topics had at most 20.
 * 100 reads every one of those threads whole, for at most 5 more forum requests in a long one.
 */
export const REPLY_CAP = 100;

const QUOTE_RE = /<aside class="quote[\s\S]*?<\/aside>/g;
const LINK_RE = /href="(https?:\/\/[^"]+)"/g;

/**
 * The replies worth reading for video links, the topic author's first, then everyone else's, each side in post
 * order: `{number, by, own, html}`, `html` being the reply without the posts it quotes. A reply whose links were
 * all in the first post or in a reply before it here is left out (a link repeated down the thread is read once).
 *
 * @param {{post_number: number, username: string, cooked?: string}[]} replies oldest first (api.getTopicReplies)
 * @param {{author: string, firstHtml?: string}} o the topic's author and first post
 */
export function replyLinkPosts(replies, { author, firstHtml = '' }) {
  const links = (html) => [...html.matchAll(LINK_RE)].map((m) => m[1]);
  const seen = new Set(links(firstHtml));
  const out = [];
  for (const own of [true, false]) {
    for (const r of replies) {
      if ((r.username === author) !== own) continue;
      const html = String(r.cooked || '').replace(QUOTE_RE, '');
      const fresh = links(html).filter((u) => !seen.has(u));
      if (!fresh.length) continue;
      for (const u of fresh) seen.add(u);
      out.push({ number: r.post_number, by: r.username, own, html });
    }
  }
  return out;
}

/**
 * `plan` (planWithStreams over a post's own files) with the script sets it left open filled from `videos`,
 * files linked in replies (each with `fromReply`, the reply's post number). They are planned against all the
 * post's scripts like first-post videos (planWithStreams: by name, a streaming page also by length), and only
 * scenes for open sets are added, each with `fromReply`: the scenes `plan` has stay, and a reply's copy of a
 * video one of them uses is left out. So is a scene whose main script is exactly as long as one that already
 * has its video: the same script under another name (posts offer theirs named after each site's file), which
 * would bring the same video twice. `unnamed` false (replies by others than the author) narrows planScenes'
 * "one script set takes whatever video there is" to videos naming the post (`title`).
 *
 * @param {Awaited<ReturnType<typeof planWithStreams>>} plan
 * @param {Parameters<typeof planWithStreams>[0]} o
 * @returns {ReturnType<typeof planWithStreams>}
 */
export async function fillFromReplies(plan, { videos, ...o }) {
  const have = new Set(plan.scenes.map((sc) => coreName(sc.video.name)));
  const fill = await planWithStreams({ ...o, videos: videos.filter((v) => !have.has(coreName(v.name))) });
  const open = new Set(plan.open);
  const lengthOf = async (sc) => (mainScriptOf(sc) ? o.scriptMs(mainScriptOf(sc)) : null);
  const scenes = [...plan.scenes];
  let paired = null;
  for (const sc of fill.scenes) {
    if (!open.has(sc.base)) continue;
    const ms = await lengthOf(sc);
    if (ms != null) {
      if (!paired) {
        paired = new Set();
        for (const own of plan.scenes) paired.add(await lengthOf(own));
      }
      if (paired.has(ms)) continue;
      paired.add(ms);
    }
    scenes.push({ ...sc, fromReply: sc.video.fromReply });
  }
  return {
    scenes,
    inLibrary: plan.inLibrary + fill.inLibrary,
    dropped: [...plan.dropped, ...fill.dropped],
    open: fill.open.filter((base) => open.has(base)),
  };
}

/**
 * A topic's replies for judgePost (`api.getTopicReplies`, up to REPLY_CAP, each request after `pacer`). A rate
 * limit or expired session becomes RateLimitedError / SessionExpiredError, replies that couldn't be loaded an Error.
 */
export async function topicReplies(api, pacer, topicId, data) {
  const r = await api.getTopicReplies(topicId, data, { max: REPLY_CAP, wait: () => pacer.wait() });
  if (r.rateLimited) throw new RateLimitedError();
  if (r.authExpired) throw new SessionExpiredError();
  if (r.error) throw new Error(r.error);
  return r.replies;
}

/**
 * Judge a post that passed the listing screen (screenTopic / screenPick), from its topic payload `data`.
 *
 * The content screen reads the first post only (blocked creator, judgeFirstPost); reply text is never screened.
 * Scenes come from the first post's files (`linkedFiles(html, null)`; planWithStreams), else its archives
 * (archiveScenes). Only when that leaves a script set without a video (`open`), no archive stands in and no
 * video host of the first post was down, the replies are loaded (`loadReplies()`) and their video links
 * (`linkedFiles(html, reply)`, reply = `{number, by, own}`, for each of replyLinkPosts) fill the open sets
 * (fillFromReplies): the author's replies first, under the first post's rules; then, for sets still open,
 * everyone else's, whose video must name the script set (or, when the post has one set, the post's title) or,
 * a streaming page, fit its length. Scripts never come from replies, and a reply video that fails the checks
 * is ignored. A reply's video carries `fromReply` (post number) and `replyBy` (poster), its scene `fromReply`.
 * Script sets still open after the replies take a video from the video pools (`poolVideos()`: files of shared
 * folders the user listed, not tied to any post), by the rule for other people's replies: the file must name
 * the script set or the post. Its video carries `fromPool`. A pool file also replaces a SexLikeReal video
 * (a free file instead of one of the account's downloads); the SexLikeReal video stays when no pool file fits.
 * Subtitle files (isSubtitleName) among the first post's files and the files of the replies read go on their
 * scenes (pairSubtitles; a reply's with `fromReply`), the first post's before a reply's of the same language.
 *
 * @param {{tags?: string[], title?: string}} t the listed post
 * @param {object} data topic payload (api.getTopicData), first post present
 * @param {object} o
 * @param {boolean} [o.vr]
 * @param {string[]} [o.libraryVideos]
 * @param {(html: string, reply: object|null) => Promise<{files: object[], hosts: string[], hostDown: boolean}>} o.linkedFiles
 * @param {() => Promise<object[]>} o.loadReplies the topic's replies, oldest first (topicReplies)
 * @param {(file: object) => Promise<number|null>} o.scriptMs see planWithStreams
 * @param {() => Promise<object[]>} [o.poolVideos] the video pools' files (asked only for a post with an open set)
 * @returns {Promise<{ok: false, reason: string} | {ok: true, first: object, author: string, scenes: object[], inLibrary: number,
 *   dropped: object[], hosts: string[], hostDown: boolean, subtitleLanguages: string[]}>} `hostDown`: a video host couldn't
 *   be read (first post or reply); `subtitleLanguages`: the languages the title and the first post name for the
 *   subtitles (namedSubtitleLanguages; kept on the candidate for hasSubtitlesIn)
 */
export async function judgePost(t, data, { vr = false, libraryVideos = [], linkedFiles, loadReplies, scriptMs, poolVideos = null }) {
  const op = data.post_stream.posts[0];
  const author = op.username;
  if (isBlockedCreator({ author })) return { ok: false, reason: 'blocked' };
  const cooked = op.cooked || '';
  const text = cooked.replace(/<[^>]+>/g, ' ');
  const first = judgeFirstPost(t, text);
  if (!first.ok) return first;
  const own = await linkedFiles(cooked, null);
  const hosts = new Set(own.hosts);
  let { hostDown } = own;
  const planning = { scripts: own.files.filter((f) => /\.funscript$/i.test(f.name)), vr, libraryVideos, scriptMs };
  let plan = await planWithStreams({ ...planning, videos: own.files.filter((f) => isVideoName(f.name)) });
  const packed = plan.scenes.length ? [] : archiveScenes(own.files);
  let loaded = null;
  const subtitles = own.files.filter((f) => isSubtitleName(f.name));
  if (plan.open.length && !packed.length && !hostDown) {
    loaded = await loadReplies();
    const replies = replyLinkPosts(loaded, { author, firstHtml: cooked });
    for (const mine of [true, false]) {
      if (!plan.open.length) break;
      const videos = [];
      for (const reply of replies.filter((r) => r.own === mine)) {
        const got = await linkedFiles(reply.html, reply);
        for (const h of got.hosts) hosts.add(h);
        hostDown ||= got.hostDown;
        for (const f of got.files) {
          if (isVideoName(f.name)) videos.push({ ...f, fromReply: reply.number, replyBy: reply.by });
          else if (isSubtitleName(f.name)) subtitles.push({ ...f, fromReply: reply.number, replyBy: reply.by });
        }
      }
      if (videos.length) plan = await fillFromReplies(plan, { ...planning, videos, unnamed: mine, title: t.title });
    }
  }
  const onSlr = plan.scenes.filter((sc) => sc.video.host === SLR_HOST);
  if ((plan.open.length || onSlr.length) && !packed.length && !hostDown && poolVideos) {
    const videos = (await poolVideos()).filter((f) => isVideoName(f.name)).map((f) => ({ ...f, fromPool: true }));
    if (videos.length) {
      const asOpen = { ...plan, scenes: plan.scenes.filter((sc) => sc.video.host !== SLR_HOST), open: [...plan.open, ...onSlr.map((sc) => sc.base)] };
      const filled = await fillFromReplies(asOpen, { ...planning, videos, unnamed: false, title: t.title });
      const got = new Set(filled.scenes.map((sc) => sc.base));
      const stay = onSlr.filter((sc) => !got.has(sc.base));
      const stayed = new Set(stay.map((sc) => sc.base));
      plan = { ...filled, scenes: [...filled.scenes, ...stay], open: filled.open.filter((base) => !stayed.has(base)) };
      if (onSlr.length && !stay.length) hosts.delete(SLR_HOST);
    }
    for (const sc of plan.scenes) if (sc.video.fromPool) hosts.add(sc.video.host);
  }
  const scenes = pairSubtitles(plan.scenes, subtitles, { lone: plan.scenes.length === 1 && !plan.inLibrary && !plan.open.length });
  const subtitleLanguages = [...new Set([...namedSubtitleLanguages(t.title), ...namedSubtitleLanguages(text, { text: true })])];
  return {
    ok: true, first, author, scenes: scenes.length ? scenes : packed, inLibrary: plan.inLibrary, dropped: plan.dropped, hosts: [...hosts], hostDown,
    replies: loaded, subtitleLanguages,
  };
}

/**
 * For logs: `video from reply #4 by Mira` / `videos from replies #4 by Mira, #9 by Rook`, `video from a video pool`;
 * '' when every scene's video is the first post's.
 */
export function replyNote(scenes) {
  const from = scenes.filter((sc) => sc.fromReply);
  const posts = [...new Map(from.map((sc) => [sc.fromReply, sc.video.replyBy])).entries()].map(([n, by]) => `#${n} by ${by}`);
  const pool = scenes.filter((sc) => sc.video?.fromPool).length;
  return [
    posts.length ? `video${from.length > 1 ? 's' : ''} from repl${posts.length > 1 ? 'ies' : 'y'} ${posts.join(', ')}` : '',
    pool ? `video${pool > 1 ? 's' : ''} from a video pool` : '',
  ].filter(Boolean).join(', ');
}

/**
 * True when a MEGA link's key has the length MEGA uses: 16 bytes for a
 * folder, 32 for a file (`#<key>` or `!<key>` after the id). A mistyped key
 * (a character too many, say) makes megajs throw outside any promise, which
 * would end the run, so such a link is skipped as unreadable instead.
 */
export function megaKeyOk(url) {
  const m = String(url || '').match(/mega\.(?:nz|io)\/(?:(folder|file)\/[^#?]+#|#(F?)![^!]+!)([A-Za-z0-9_-]+)/);
  if (!m) return false;
  const folder = m[1] === 'folder' || m[2] === 'F';
  const key = m[3];
  return key.length % 4 !== 1 && Math.floor((key.length * 3) / 4) === (folder ? 16 : 32);
}

// ── Folders ─────────────────────────────────────────────────────────────

// Leading title groups that label the post rather than name its artist,
// resolution and frame-rate tags (`[4K]`, `(1080p)`, `[4K60]`, `[60fps]`) and
// series or serial codes (`【S022】`, `[PMV-64]`, `[EP 03]`) included.
const NOT_A_CREATOR = /multi|axis|(^|[^a-z])vr([^a-z]|$)|initiative|free|sr6|osr|handy|commission|request|suggest|vam|mmd|sfm|fap ?hero|cock ?hero|[hp]mv|r-?18|hentai|^[23]d$|^ai$|^iwara$|^(?:[1-9]k|\d{3,4}p|u?hd|fhd)(?:\s*\d{2,3}(?:\s*fps)?)?$|^\d{2,3}\s*fps$|^[a-z]{1,2}[- ]?\d{2,4}$/i;

/** True for a name that labels a script, genre or series (`Cock Hero`, `PMV`, `Multi-axis`, `S022`) rather than naming an artist. */
export const isCreatorLabel = (name) => NOT_A_CREATOR.test(String(name || ''));
// `[…]`, `（…）`, `【…】`, `{…}`, and `(…)` unless glued to a word (`(G)I-DLE`).
const GROUP_RE = /\[([^\]]*)\]|（([^）]*)）|【([^】]*)】|\{([^}]*)\}|\(([^()]*)\)(?![\p{L}\p{N}])/gu;
// Bracket parts that describe the script or the post, not the video.
const NOISE_PART = /request|suggest|commission|script|organic|waveform|^(sr6|osr\d*|m-?a|updated|source)$/i;
const AXIS_WORDS = /(?:multi|\d+)[- ]?axis|\baxis\b/giu;
// HereSphere / DeoVR projection tokens at the end of a video name (`_180_3DH`,
// `_LRF_Full_SBS`). The headset and the flatten view read them from the file name.
const VR_TAIL = /(?:[_ .-](?:180|360|180x180|360x180|3dh|3dv|lrf?|rl|tbf?|bt|ouf?|sbsf?|full|mono180|mono360|mkx2[02]0|rf52|fisheye\d*|vrca220|fb360|eac360|eac))+$/i;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Letters in a name; a CJK character says as much as a short word, so it counts twice.
const letterCount = (s) => (coreName(s).match(/\p{L}/gu) || []).reduce((n, ch) => n + (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 2 : 1), 0);
const squash = (s) => normName(s).replace(/ /g, '');

/** Separators a file name can't hold become ` - `; runs of dashes and stray punctuation go. */
function tidy(s) {
  return String(s)
    .replace(/\s+_\s+|\s+\/\s+|:\s+|\s*｜\s*/g, ' - ')
    .replace(/\//g, '-')
    .replace(/_+/g, ' ')
    .replace(/\s*-{2,}\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,，、])/g, '$1')
    .replace(/^[\s\-–—,;.]+|[\s\-–—,;.]+$/g, '');
}

/** A bracket part worth keeping as metadata, or ''. */
function metaPart(s) {
  if (NOISE_PART.test(s.trim())) return '';
  const t = tidy(s.replace(/\p{So}/gu, ' ').replace(AXIS_WORDS, ' ').replace(/\bfree\b/gi, ' '));
  if (/^vr$/i.test(t)) return 'VR';
  if (!t || NOISE_PART.test(t) || !coreName(t)) return '';
  // Iwara video id: `3rUYW85MLIfCsu`, `QsmFYIhCwVnjBp`.
  if (/^[A-Za-z0-9]{12,}$/.test(t) && (/\d/.test(t) || (t.match(/[a-z][A-Z]/g) || []).length >= 3)) return '';
  return t;
}

/** Bracket groups (leading ones flagged) and the text around them. */
function splitGroups(text) {
  const groups = [];
  let rest = '';
  let last = 0;
  let lead = true;
  for (const m of text.matchAll(GROUP_RE)) {
    const between = text.slice(last, m.index);
    if (between.trim()) lead = false;
    // Keep words on both sides apart; `Name[tag]-2025` closes up to `Name-2025`.
    rest += between + (/^[\p{L}\p{N}]/u.test(text.slice(m.index + m[0].length)) ? ' ' : '');
    groups.push({ text: (m.slice(1).find((g) => g !== undefined) || '').trim(), lead });
    last = m.index + m[0].length;
  }
  return { groups, rest: rest + text.slice(last) };
}

/**
 * Artist, title core and metadata of a post title or a video name. The
 * artist is the first leading `[Name]` / `(Name)` that names someone, else a
 * trailing `by Name`, else `fallback`. Script labels (multi-axis, requested,
 * SR6, …) are dropped; other bracket parts and ` | ` segments become metadata.
 */
function parseName(text, fallback) {
  // A leading `(Name)` glued to the title (`(AlenAbyss)Midnight Ride`) is still the artist;
  // short ones stay glued so names like `(G)I-DLE` keep their brackets.
  const spaced = String(text).replace(/^(\s*\((?:[^()]*?\p{L}){3}[^()]*\))(?=[\p{L}\p{N}])/u, '$1 ');
  const { groups, rest } = splitGroups(spaced.replace(/^\s*(?:axis master|public release\s*:)\s*/i, ''));
  let artist = groups.find((g) => g.lead && g.text && !NOT_A_CREATOR.test(g.text))?.text || '';
  const [first, ...segments] = rest.split(/\s+\|\s+/);
  let core = first.replace(/^\s*iwara\s*-\s*/i, '').replace(AXIS_WORDS, ' ').replace(/\s+updated\s*$/i, '');
  if (!artist) {
    const by = core.match(/^(.*\S)\s+by\s+(\S+(?:\s+\S+){0,2})\s*$/i);
    if (by) [, core, artist] = by;
  }
  artist = tidy(artist || fallback || '');
  if (artist) {
    core = core.replace(new RegExp(`\\s+by\\s+${escapeRe(artist)}(?![\\p{L}\\p{N}])`, 'iu'), ' ')
      .replace(new RegExp(`^\\s*${escapeRe(artist)}(?![\\p{L}\\p{N}])\\s*[-–—]?`, 'iu'), ' ');
  }
  const meta = groups.filter((g) => g.text !== artist).flatMap((g) => g.text.split(/[,，、]/)).map(metaPart);
  for (const s of segments) {
    const m = metaPart(s);
    if (!m) break;
    meta.push(m);
  }
  return { artist, core: tidy(core), meta: meta.filter(Boolean) };
}

/** Creator folder: the post's artist (see parseName), else the poster; an alias as the artist it names (canonicalArtist). */
export function creatorFolder(title, author) {
  return safeName(canonicalArtist(parseName(title, author).artist)) || 'unknown';
}

/** The artist a title names itself (leading `[Name]` / `(Name)`, trailing `by Name`), or ''. */
export function titleArtist(title) {
  return parseName(title, '').artist;
}

/**
 * Scene folder and file stem, which the library shows as the title:
 * `Artist - Title (metadata)`, with an alias artist under its own name
 * (canonicalArtist). The title comes from the post; a post with
 * several videos (`shared`) names each by its own file instead, unless that
 * name says nothing (`7`, `03`), which then goes into the metadata. A VR
 * projection suffix of the video name (`_180_3DH`) is kept at the end.
 *
 * @param {object} o
 * @param {string} o.title post title
 * @param {string} o.author poster, the artist when the title names none
 * @param {string} o.video video file name
 * @param {boolean} [o.shared] the post has more than one video
 */
export function sceneTitle({ title, author, video, shared = false }) {
  const post = parseName(title, author);
  const base = String(video).replace(VIDEO_EXT_RE, '');
  const tail = (base.match(VR_TAIL) || [''])[0];
  const vrTail = /[a-z0-9]/i.test(tail.replace(/full/gi, '')) ? `_${tail.split(/[_ .-]/).filter(Boolean).join('_')}` : '';
  const own = parseName(vrTail ? base.slice(0, -tail.length) : base, post.artist);
  let { core, meta } = post;
  if (shared || letterCount(core) < 3) {
    const ownMeta = own.artist !== post.artist ? [own.artist, ...own.meta] : own.meta;
    if (letterCount(own.core) >= 3) {
      core = own.core;
      meta = ownMeta;
    } else meta = [tidy(own.core), ...ownMeta, ...meta];
  }
  const artist = canonicalArtist(post.artist);
  const artistKeys = new Set([squash(post.artist), squash(artist)]);
  const seen = new Set();
  meta = meta.filter((m) => {
    const k = squash(m);
    if (!k || artistKeys.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const named = (m) => safeName(`${artist} - ${core}${m.length ? ` (${m.join(', ')})` : ''}`);
  // Too long: drop metadata from the end, then cut the title.
  while (meta.length && Buffer.byteLength(named(meta)) > STEM_BYTES) meta = meta.slice(0, -1);
  return capBytes(named(meta), STEM_BYTES).replace(/[\s\-–—,;.(]+$/, '') + vrTail;
}

/**
 * Name of a library scene whose video came from vrbangers.com (its sidecar's
 * `vrbangers` record: `{performers, title, slug, projection}`): folder = the
 * first performer (canonicalArtist), stem = `<Performers> -
 * <Scene title> (VRBangers)` plus the projection suffix (`_180x180_3dh`), as
 * `Riley Reid - Anal Virginity (VRBangers)_180x180_3dh`. Bracket parts that
 * only name the encode (`(Remastered)`, `[8K]`) leave the title; performers
 * past the length cap are left out from the end.
 */
export function vrbangersSceneName({ performers = [], title = null, slug = '', projection = null }) {
  const people = (performers || []).map((p) => safeName(p)).filter(Boolean);
  const encodeOnly = (inner) => inner.split(/\s+/).filter(Boolean).every((w) => isNoiseWord(foldName(w).replace(/[^\p{L}\p{N}]/gu, '')));
  const core = safeName(String(title || String(slug).replace(/-/g, ' '))
    .replace(/\s*[([]([^()[\]]*)[)\]]/g, (all, inner) => (encodeOnly(inner) ? '' : all))) || safeName(slug);
  const tail = projection ? `_${projection}` : '';
  const named = (who) => `${who.length ? who.join(', ') : 'VRBangers'} - ${core} (VRBangers)`;
  let who = people;
  while (who.length > 1 && Buffer.byteLength(named(who)) > STEM_BYTES) who = who.slice(0, -1);
  return { creator: safeName(canonicalArtist(people[0] || '')) || 'VRBangers', stem: capBytes(named(who), STEM_BYTES).replace(/[\s\-–—,;.(]+$/, '') + tail };
}

/**
 * Folder and stem of a post's scene: slrSceneName for a SexLikeReal video,
 * else the post's `<artist>/<Artist - Title (metadata)>` (creatorFolder,
 * sceneTitle).
 */
export function sceneNameOf(c, sc) {
  if (sc.video?.host === SLR_HOST) return slrSceneName(sc.video);
  return {
    creator: creatorFolder(c.title, c.author),
    stem: sceneTitle({ title: c.title, author: c.author, video: sc.video.name, shared: c.scenes.length > 1 }),
  };
}

/** File name for a scene's script in the scan's spelling. */
export function scriptFileName(stem, axis) {
  return `${stem}${axis ? `.${axis}` : ''}.funscript`;
}

/**
 * The `eroscripts.json` sidecar of a fetched scene (read by the library
 * scan and by --retitle): the post, the post's video file name and the
 * file on disk. A SexLikeReal scene keeps its site name (`slrSceneId` and
 * `slr`, read by slrSceneName); a rule34video one gets the page's cover as
 * `posterUrl`, which the app makes the scene's thumbnail; a pmvhaven one
 * keeps the video's id and page (`pmvhaven: {id, url}`), so the PMVHaven
 * scout (crates/pmvhaven-scout) knows the library has that video; a Pornhub,
 * hanime1 or iwara one keeps its page, title and height under the host's name. A video
 * that came from a reply keeps the reply's post number and poster
 * (`fromReply`, `replyBy`). `subtitles`: the subtitle files saved with it
 * (saveSubtitles: `{file, lang}`, the language code or ''), which the
 * library scan reads for a subtitle whose name carries no language.
 *
 * @param {object} c candidate (post)
 * @param {object} video the scene's video file (`sc.video`)
 * @param {string} file the video's name on disk
 * @param {string} at ISO time
 * @param {{file: string, lang: string}[]} [subtitles]
 */
export function sceneSidecar(c, video, file, at, subtitles = []) {
  const posterUrl = video.host === RULE34VIDEO_HOST ? rule34videoPosterUrl(video.url) : null;
  return {
    topicId: c.id, url: c.url, title: c.title, author: c.author, tags: c.tags,
    video: video.name, file, scenes: c.scenes.length,
    ...(video.host === SLR_HOST ? {
      slrSceneId: video.slrSceneId,
      slr: { label: video.slrLabel, url: video.url, title: video.title, performers: video.performers, studio: video.studio, vrSuffix: video.vrSuffix },
    } : {}),
    ...(video.host === PMVHAVEN_HOST ? { pmvhaven: { id: video.pmvhavenId, url: video.url } } : {}),
    ...(video.host === PORNHUB_HOST ? { pornhub: { viewkey: video.viewkey, url: video.url, title: video.title, height: video.height } } : {}),
    ...(video.host === HANIME1_HOST || video.host === IWARA_HOST ? { [video.host]: { url: video.url, title: video.title, height: video.height } } : {}),
    ...(posterUrl ? { posterUrl } : {}),
    ...(video.fromReply ? { fromReply: video.fromReply, replyBy: video.replyBy } : {}),
    ...(subtitles.length ? { subtitles } : {}),
    at,
  };
}

// ── Retitle ─────────────────────────────────────────────────────────────

// exFAT and APFS compare names case- and normalization-insensitively.
const fold = (p) => p.normalize('NFC').toLowerCase();
const pathKey = (p) => fold(path.resolve(p));

/**
 * Moves that give fetched scenes their current `<creator>/<title>` names.
 * Each scene's files that carry the video's stem (video, scripts, axis
 * companions, subtitles) take the new stem; the sidecar keeps its name. A
 * name another scene or folder holds gets ` (2)`, ` (3)` …. Scenes already
 * named right are left out, so a second run plans nothing.
 *
 * @param {{dir: string, files: string[], rec: object}[]} scenes scene folder,
 *   its file names (no `._*`), and its sidecar record
 * @param {string} incoming the scout's download folder
 * @param {(dir: string) => boolean} [exists] whether a folder is already on disk
 * @param {(scene: object, video: string, shared: boolean) => {creator: string, stem: string}} [nameOf]
 *   the scene's name; default: the EroScripts post's (`eroscripts.json`)
 * @returns {{from: string, to: string, video: string, files: {from: string, to: string}[]}[]}
 */
export function retitlePlan(scenes, incoming, exists = () => false, nameOf = postSceneName) {
  const perTopic = new Map();
  for (const s of scenes) perTopic.set(s.rec.topicId, (perTopic.get(s.rec.topicId) || 0) + 1);
  const taken = new Set(scenes.map((s) => pathKey(s.dir)));
  const moves = [];
  for (const s of scenes) {
    const video = s.files.find((n) => n === s.rec.file) || s.files.find(isVideoName);
    if (!video) continue;
    const ext = path.extname(video);
    const oldStem = video.slice(0, -ext.length);
    const { creator, stem } = nameOf(s, video, (s.rec.scenes ?? perTopic.get(s.rec.topicId)) > 1);
    const parent = path.join(incoming, creator);
    taken.delete(pathKey(s.dir));
    const clash = (p) => taken.has(pathKey(p)) || (pathKey(p) !== pathKey(s.dir) && exists(p));
    let to = path.join(parent, stem);
    for (let n = 2; clash(to); n++) to = path.join(parent, `${stem} (${n})`);
    taken.add(pathKey(to));
    const newStem = path.basename(to);
    if (pathKey(to) === pathKey(s.dir) && newStem.normalize('NFC') === oldStem.normalize('NFC')) continue;
    const files = s.files.filter((n) => n.startsWith(`${oldStem}.`)).map((n) => ({ from: n, to: newStem + n.slice(oldStem.length) }));
    moves.push({ from: s.dir, to, video: newStem + ext, files });
  }
  return moves;
}

/** An EroScripts scene's name from its post (`eroscripts.json`); a scene fetched from vrbangers.com (a `vrbangers` record) or SexLikeReal keeps its site name. */
function postSceneName(s, video, shared) {
  const { title, author } = s.rec;
  if (s.rec.vrbangers) return vrbangersSceneName(s.rec.vrbangers);
  if (s.rec.slr) return slrSceneName(s.rec.slr);
  return { creator: creatorFolder(title, author), stem: sceneTitle({ title, author, video: s.rec.video || video, shared }) };
}

/**
 * Rewrite paths inside parsed JSON (keys and string values) after
 * `retitlePlan` moves: renamed files map to their new path, anything else
 * under a moved folder follows the folder. Paths match whatever their case
 * or Unicode form, as the volume does. Returns the new value and how many
 * keys and strings changed.
 */
export function remapPaths(value, moves) {
  const files = new Map();
  for (const m of moves) for (const f of m.files) files.set(fold(path.join(m.from, f.from)), path.join(m.to, f.to));
  const dirs = moves.map((m) => ({ key: fold(m.from) + path.sep, depth: m.from.split(path.sep).length, to: m.to }));
  const map = (s) => {
    if (!s.startsWith(path.sep)) return s;
    const k = fold(s);
    if (files.has(k)) return files.get(k);
    const d = dirs.find((x) => k.startsWith(x.key));
    return d ? [d.to, ...s.split(path.sep).slice(d.depth)].join(path.sep) : s;
  };
  let changed = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = map(v);
      if (r !== v) changed++;
      return r;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const nk = map(k);
      if (nk !== k) changed++;
      out[nk] = walk(x);
    }
    return out;
  };
  return { value: walk(value), changed };
}

// ── Scan state ──────────────────────────────────────────────────────────
//
// A scan only judges posts it hasn't judged before. `<userData>/
// eroscripts-scout-state.json` keeps every judged post id with its verdict,
// per feed how deep the backfill has read (page, and `reached`: the oldest
// last activity listed so far), and the posts listed but not judged yet (a
// run stopped by a rate limit goes on with them next time):
//
//   { version, lastScanAt, feeds: {<tag>: {backfillPage, exhausted, reached?, doneSince?, olderFrom?}},
//     topics: {<id>: {verdict, rules, at}}, pending: {<id>: <listed topic>} }
//
// Feeds are newest activity first. A scan reads pages from the top until a
// page holds nothing to judge (or the page cap), then `backfill` more pages
// from where the backfill stopped last time, so older posts get covered a
// little on every run; `since` stops a feed's backfill at a date for good.
// Verdicts made under older rules count as unseen, and a `no-video` post
// with activity after its verdict is judged again.

/**
 * Bump when the screening rules change, so every post is judged again (12: vrbangers.com links count as videos;
 * 13: no sex rule; 14: SexLikeReal scene links, and an SLR scene search for posts naming SLR, count as videos;
 * 15: pmvhaven.com video links count as videos; 16: hanime1.me, iwara.tv and gofile.io videos count, and video
 * links in a topic's replies; 17: JAV VR is turned down, `jav-vr`, unless it has a creampie and English subtitles;
 * 18: a post whose videos are all on Pornhub needs a focus theme, else `pornhub-off-focus`;
 * 19: vrbangers.com links no longer count as videos).
 */
export const RULES_VERSION = 19;

export function emptyScoutState() {
  return { version: 1, lastScanAt: null, feeds: {}, topics: {}, pending: {} };
}

/** The state read from disk, or an empty one when it is missing or foreign. */
export function normalizeScoutState(raw) {
  if (!raw || raw.version !== 1 || typeof raw.topics !== 'object' || typeof raw.feeds !== 'object') return emptyScoutState();
  return { ...emptyScoutState(), ...raw };
}

/** True when post `id` was judged under the current rules (`rules`: another scout's version). */
export function seenTopic(state, id, rules = RULES_VERSION) {
  return state.topics[id]?.rules === rules;
}

/** Verdicts scripters often fix later (adding a video): judged again after new activity. */
export const REJUDGE_ON_BUMP = new Set(['no-video']);

/**
 * True when a listed post needs a verdict: never judged under these rules,
 * or a REJUDGE_ON_BUMP verdict older than the post's last activity
 * (`topic.bumped`; posts without it are judged once).
 */
export function needsJudging(state, topic, rules = RULES_VERSION) {
  const seen = state.topics[topic.id];
  if (seen?.rules !== rules) return true;
  return REJUDGE_ON_BUMP.has(seen.verdict) && !!topic.bumped && Date.parse(topic.bumped) > Date.parse(seen.at);
}

/** What a verdict keeps about its post, for `npm run scout:report`; kept from the earlier verdict when not given. */
export const POST_INFO_KEYS = ['title', 'author', 'created', 'bumped', 'image', 'images', 'imagesVersion'];

/**
 * How post images are picked (postImages in shared/eroscripts-api.js): waiting posts' records
 * with another `imagesVersion` are read again by `--titles`. 2 (2026-11-13): no linked
 * buttons, banners, heatmaps or stickers; replies' images too; up to GALLERY_KEEP kept.
 * 3 (2026-12-12): each image says where the topic shows it (`{url, from: 'post' | 'reply'}`;
 * before, a plain URL, read as the first post's: imageUrl, imageFrom), replies after the first
 * post's; no avatars, forum UI images or quoted posts' pictures; the reply pages a scan reads
 * for video links count too.
 */
export const IMAGES_VERSION = 3;

/** A state record image's URL: `{url, from}`, or the plain URL of records from before IMAGES_VERSION 3. */
export const imageUrl = (img) => (typeof img === 'string' ? img : typeof img?.url === 'string' ? img.url : null);
/** Where the topic shows a state record's image: `'post'` (also every image of an older record) or `'reply'`. */
export const imageFrom = (img) => (img?.from === 'reply' ? 'reply' : 'post');
/**
 * Images kept per post: more than the deck shows (5), so it can still fill a card after
 * leaving out uploads that many posts share (signatures, logos; crates/scout-report deck.rs).
 */
export const GALLERY_KEEP = 8;

/**
 * What `--frames` recorded on the scan state's records until 2026-11-14; since then they live in its own
 * file (scripts/scout-frames.mjs FRAMES_FILE), and each `--frames` run copies any still here into it.
 */
export const FRAME_STATE_KEYS = ['frames', 'framesFailed'];

/**
 * Drop FRAME_STATE_KEYS from every record of `state` (in place), before it's saved once the frames file
 * exists (a `--frames` run has copied them there).
 */
export function dropFrameRecords(state) {
  for (const rec of Object.values(state.topics || {})) for (const k of FRAME_STATE_KEYS) delete rec?.[k];
}

/**
 * Remember the verdict on post `id` (`candidate` or a reject reason); it's no longer pending.
 * `info` (postInfo) is stored with it: title, author, dates and images, each kept from the
 * earlier verdict when `info` lacks it.
 */
export function markTopic(state, id, verdict, now = Date.now(), rules = RULES_VERSION, info = null) {
  const prev = state.topics[id] || {};
  const rec = { verdict, rules, at: new Date(now).toISOString() };
  for (const k of POST_INFO_KEYS) {
    const v = info?.[k] || prev[k];
    if (v) rec[k] = v;
  }
  if (prev.gone && !info?.title) rec.gone = true;
  state.topics[id] = rec;
  if (state.pending) delete state.pending[id];
}

/**
 * A post's title, author (the first post's), creation and last-activity dates and
 * image (absolute URL), from what a feed lists (`t`) and its topic payload (`data`,
 * api.getTopicData), whichever has each; `images` (up to GALLERY_KEEP `{url, from}`:
 * postImages in shared/eroscripts-api.js, the first post's before the replies') and
 * `imagesVersion` only from the payload, `images` `[]` when it has none worth showing, both
 * null without a payload. `replies`: the topic's replies when the scan read them
 * (judgePost's `replies`), so pictures on the pages after the payload count too.
 */
export function postInfo(t, data = null, replies = null) {
  const image = t?.image || data?.image_url || null;
  return {
    title: t?.title || data?.title || null,
    author: data?.post_stream?.posts?.[0]?.username || t?.author || null,
    created: t?.created || data?.created_at || null,
    bumped: t?.bumped || data?.bumped_at || null,
    image: image && !/^https?:\/\//.test(image) ? `https://discuss.eroscripts.com${image}` : image,
    images: data ? postImages(data, GALLERY_KEEP, replies) : null,
    imagesVersion: data ? IMAGES_VERSION : null,
  };
}

/**
 * Judged posts `--titles` reads again: those without a title (judged before verdicts kept
 * one) or without `images`, and of the `first` ids (the waiting candidates, in their order:
 * the posts whose pictures show) also those whose images weren't picked the current way
 * (IMAGES_VERSION); posts found gone are left out. The `first` ids come first, the rest
 * newest first.
 *
 * @param {object} state scan state
 * @param {number[]} [first]
 */
export function topicsMissingInfo(state, first = []) {
  const missing = (t) => t && !t.gone && (!t.title || !Array.isArray(t.images));
  const stale = (t) => t && !t.gone && t.imagesVersion !== IMAGES_VERSION;
  const lead = [...new Set(first)].filter((id) => missing(state.topics[id]) || stale(state.topics[id]));
  const leadSet = new Set(lead);
  const rest = Object.entries(state.topics)
    .filter(([id, t]) => missing(t) && !leadSet.has(Number(id)))
    .map(([id]) => Number(id))
    .sort((a, b) => b - a);
  return [...lead, ...rest];
}

/** Fill in a judged post's info from its topic payload, verdict and date unchanged; `null` data marks it gone (deleted or private). */
export function addPostInfo(state, id, data) {
  const rec = state.topics[id];
  if (!rec) return;
  if (!data) { rec.gone = true; return; }
  for (const [k, v] of Object.entries(postInfo(null, data))) if (v) rec[k] = v;
  delete rec.gone;
}

/** Keep listed posts until they get a verdict, so a run that stops early doesn't lose them. */
export function addPending(state, topics) {
  state.pending ||= {};
  for (const t of topics) state.pending[t.id] = t;
}

/** Posts listed (now or by a run that stopped early) that still need a verdict, newest first; drops the rest from `pending`. */
export function pendingTopics(state, rules = RULES_VERSION) {
  const out = [];
  for (const [id, t] of Object.entries(state.pending || {})) {
    if (needsJudging(state, t, rules)) out.push(t);
    else delete state.pending[id];
  }
  return out.sort((a, b) => Number(b.id) - Number(a.id));
}

/** Backfill cursor of a feed, created on first use. */
export function feedState(state, tag) {
  state.feeds[tag] ||= { backfillPage: 0, exhausted: false };
  return state.feeds[tag];
}

/** Every feed `--feeds` takes: the tag feeds (FEED_TAGS), then the search feeds (SEARCH_FEEDS). */
export const ALL_FEEDS = [...FEED_TAGS, ...Object.keys(SEARCH_FEEDS)];

/** The date a feed's backfill stops at: the run's `--since`, else the feed's own (FEED_BACKFILL_SINCE), else null (to the feed's end). */
export function feedSince(tag, since = undefined) {
  return since ?? FEED_BACKFILL_SINCE[tag] ?? null;
}

/**
 * A feed's backfill progress in words: `done` (whole feed read), `done to 2025-01-01 (p65)`, or `p80, back to 2026-08-09`
 * (oldest last activity listed), with `, stops at 2025-01-01` while a feed with its own stop date (`since`, feedSince) is on its way there.
 */
export function feedProgress(feed, since = null) {
  if (feed?.exhausted) return 'done';
  if (feed?.doneSince) return `done to ${feed.doneSince} (p${feed.backfillPage})`;
  return `p${feed?.backfillPage ?? 0}${feed?.reached ? `, back to ${feed.reached.slice(0, 10)}` : ''}${since ? `, stops at ${since}` : ''}`;
}

/** Posts with one of `verdicts` judged under older rules and not already pending, newest first (`--rejudge`). */
export function staleTopicIds(state, verdicts, rules = RULES_VERSION) {
  const want = new Set(verdicts);
  return Object.entries(state.topics)
    .filter(([id, t]) => want.has(t.verdict) && t.rules !== rules && !state.pending?.[id])
    .map(([id]) => Number(id))
    .sort((a, b) => b - a);
}

/**
 * Change the verdicts of waiting posts the saved list just dropped for breaking a content rule (`dropped`:
 * mergeCandidates' `{<rule>: ids}`) to that rule, so `--status` counts them under it. Each keeps the rules version
 * it was judged by: a post judged before the rule is judged again when a feed lists it, which reads what the
 * saved list didn't have (a JAV VR post's subtitle files). Returns how many verdicts changed.
 */
export function markRuleBreaks(state, dropped, now = Date.now()) {
  let changed = 0;
  for (const [rule, ids] of Object.entries(dropped)) {
    for (const id of ids) {
      const rec = state.topics[id];
      if (!rec || rec.verdict === rule) continue;
      markTopic(state, id, rule, now, rec.rules);
      changed++;
    }
  }
  return changed;
}

/** A post read by id (`api.getTopicData`) in the shape a feed lists it: `{id, title, tags, likes, created, bumped, image}`. */
export function listedTopic(id, data) {
  return {
    id,
    title: data.title || '',
    tags: (data.tags || []).map((x) => (typeof x === 'string' ? x : x?.name || '')).filter(Boolean),
    likes: data.like_count || 0,
    created: data.created_at || null,
    bumped: data.bumped_at || null,
    image: data.image_url || null,
  };
}

/**
 * True when `--fetch --auto` takes a waiting post: only one the user swiped right on in
 * `npm run scout:report` (readSwipes) or wanted on the Creators site (creatorWants), together `wanted`,
 * whatever its score or axes (user, 2026-11-13).
 *
 * @param {object} c saved candidate
 * @param {Set<number>} [wanted] post ids swiped right or wanted
 */
export function autoFetchPick(c, wanted = new Set()) {
  return wanted.has(c.id);
}

/** The swipe deck's file in userData: written by `npm run scout:report` only, read here (readSwipes). */
export const SWIPES_FILE = 'eroscripts-scout-swipes.json';

/**
 * The posts swiped in `npm run scout:report`'s deck, from SWIPES_FILE parsed
 * (`{version: 1, swipes: {"<id>": {dir: "right" | "left", at}}}`): `wanted`
 * (right: `--fetch --auto` takes them) and `hidden` (left: only out of the
 * deck; the scout takes no notice). An undone swipe has no entry. Anything
 * else in the file is ignored.
 *
 * @param {object|null} json
 * @returns {{wanted: Set<number>, hidden: Set<number>}}
 */
export function readSwipes(json) {
  const wanted = new Set();
  const hidden = new Set();
  const swipes = json?.swipes;
  if (swipes && typeof swipes === 'object') {
    for (const [key, s] of Object.entries(swipes)) {
      const id = Number(key);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (s?.dir === 'right') wanted.add(id);
      else if (s?.dir === 'left') hidden.add(id);
    }
  }
  return { wanted, hidden };
}

/** The Creators site's swipe file in userData (crates/creator-report): its EroScripts post wants count for `--auto`. */
export const CREATOR_SWIPES_FILE = 'creator-swipes.json';

/**
 * The EroScripts posts wanted on the Creators site, from CREATOR_SWIPES_FILE parsed
 * (`{posts: {"eroscripts:<id>": {choice: "want" | "hide", at, creator}}}`): ids whose choice is `want`.
 * Other sources' posts and anything else in the file are ignored.
 *
 * @param {object|null} json
 * @returns {Set<number>}
 */
export function creatorWants(json) {
  const out = new Set();
  const posts = json?.posts;
  if (!posts || typeof posts !== 'object') return out;
  for (const [key, p] of Object.entries(posts)) {
    const m = /^eroscripts:(\d+)$/.exec(key);
    const id = m ? Number(m[1]) : 0;
    if (Number.isSafeInteger(id) && id > 0 && p?.choice === 'want') out.add(id);
  }
  return out;
}

// ── Parallel downloads (`--fetch --parallel N`) ────────────────────────

/**
 * Most downloads at once per host, so no host takes every slot and no account is hammered:
 * SexLikeReal (the account's quota) one at a time,
 * MEGA (shared free bandwidth), pixeldrain, gofile, rule34video, Pornhub, hanime1 and iwara two, pmvhaven three, forum
 * attachments four. `local` (a copy saved by hand) touches no host. A host not listed gets one.
 */
export const HOST_SLOTS = Object.freeze({
  [SLR_HOST]: 1, mega: 2, pixeldrain: 2, [GOFILE_HOST]: 2, [RULE34VIDEO_HOST]: 2, [PORNHUB_HOST]: 2,
  [HANIME1_HOST]: 2, [IWARA_HOST]: 2, [PMVHAVEN_HOST]: 3, forum: 4, local: Infinity,
});

/** Most downloads `--parallel` takes. */
export const MAX_PARALLEL = 16;

/**
 * MEGA's free-bandwidth limit in a download error (`Bandwidth limit reached: N seconds until it resets`):
 * the ISO time it resets (`now` + N s), else null.
 *
 * @param {string} message
 * @param {number} [now] ms
 */
export function megaBandwidthUntil(message, now = Date.now()) {
  const m = String(message || '').match(/Bandwidth limit reached: (\d+) seconds? until it resets/i);
  return m ? new Date(now + Number(m[1]) * 1000).toISOString() : null;
}

/**
 * The pixeldrain file id of a download link (`https://pixeldrain.com/api/file/<id>?download`, or a `/u/<id>`
 * page), else null.
 *
 * @param {string} url
 */
export function pixeldrainFileId(url) {
  const m = String(url || '').match(/pixeldrain\.(?:com|net)\/(?:api\/file|u)\/([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

/**
 * `<userData>/eroscripts-scout-hosts.json` with pixeldrain file `id` marked as needing a CAPTCHA since `at`
 * (ISO; `pixeldrain.captcha[id]`), or, with `at` null, that mark removed (the file was downloaded). The file's
 * other keys are kept; null when nothing changes.
 *
 * @param {object} hosts
 * @param {string} id
 * @param {string|null} at
 */
export function withPixeldrainCaptcha(hosts, id, at) {
  const captcha = { ...hosts?.pixeldrain?.captcha };
  if (at) {
    if (captcha[id]) return null;
    captcha[id] = at;
  } else {
    if (!(id in captcha)) return null;
    delete captcha[id];
  }
  return { ...hosts, pixeldrain: { ...hosts?.pixeldrain, captcha } };
}

/**
 * A fetch error that trying again won't fix: `gone` (the host says the file no longer exists: MEGA ENOENT or
 * `is gone`, HTTP 404/410; or it is out of reach for good: the video needs a login or a password, or is
 * private), `broken` (MEGA's MAC check failed, an archive no unpacker could read: not when one
 * wasn't installed or timed out), `wrong-video` (the video's length doesn't fit the script); else null (worth
 * another try).
 *
 * @param {string} message
 * @returns {'gone'|'broken'|'wrong-video'|null}
 */
export function permanentFailure(message) {
  const s = String(message || '');
  if (/not this scene's video/.test(s)) return 'wrong-video';
  if (/\bENOENT \(-9\)|Object \(typically, node or user\) not found| is gone\b|\bHTTP (?:404|410)\b/.test(s)) return 'gone';
  if (/\bneeds a (?:login|password)\b|\bis private\b/.test(s)) return 'gone';
  if (/MAC verification failed/.test(s)) return 'broken';
  if (/can't unpack /.test(s) && !/: (?:not installed|timed out)[;)]/.test(s)) return 'broken';
  return null;
}

/**
 * The unit to start next: the index in `pending` (in queue order) of the first one whose host has a
 * slot left (HOST_SLOTS) and whose target folder (`dir`) no running unit holds; -1 when none can start
 * now (all `parallel` slots busy, or every waiting unit's host or folder taken).
 *
 * @param {{host: string, dir?: string}[]} pending
 * @param {{running?: {host: string, dir?: string}[], parallel?: number, slots?: object}} [o]
 */
export function nextFetchUnit(pending, { running = [], parallel = 1, slots = HOST_SLOTS } = {}) {
  if (running.length >= parallel) return -1;
  const perHost = new Map();
  for (const u of running) perHost.set(u.host, (perHost.get(u.host) || 0) + 1);
  const dirs = new Set(running.map((u) => u.dir).filter(Boolean));
  return pending.findIndex((u) => (perHost.get(u.host) || 0) < (slots[u.host] ?? 1) && !(u.dir && dirs.has(u.dir)));
}

/**
 * Reorder `pending` in place so the units on `host` come smallest video first (`sc.video.size`; unknown
 * sizes last, ties in queue order), in the places units of that host held; other hosts' units don't move.
 *
 * @param {{sc: {video: {host: string, size?: number}}}[]} pending
 * @param {string} host
 */
export function smallestFirstOnHost(pending, host) {
  const at = pending.map((u, i) => (u.sc.video.host === host ? i : -1)).filter((i) => i >= 0);
  const size = (u) => (Number(u.sc.video.size) > 0 ? Number(u.sc.video.size) : Infinity);
  const sorted = at.map((i) => pending[i]).sort((a, b) => size(a) - size(b));
  at.forEach((i, k) => { pending[i] = sorted[k]; });
  return pending;
}

/**
 * A candidate scored under `scoring` (candidateScore), with what the scout report's deck shows of it:
 * `tagScores` (its tags that score, postTagScores), `creampie` (in the Creampie group of
 * TAG_SCORE_GROUPS, as the score counts it) and, for a post with subtitles (hasSubtitles),
 * `subtitleScore` (the score's `subtitles` part, subtitleScore). Lists saved before 2026-12-12 carry `axisType`
 * ("multi" for any hand-made axis or a packed archive); nothing reads it (hasHandmadeTwist
 * looks at the scenes' axes), so it is dropped here.
 */
export function scoredCandidate({ axisType: _old, subtitleScore: _was, ...c }, scoring = {}) {
  return {
    ...c, score: candidateScore(c, scoring), tagScores: postTagScores(c.tags, scoring.tagScores), creampie: inTagGroup(c, 'Creampie'),
    ...(hasSubtitles(c) ? { subtitleScore: subtitleScore(c, scoring.tagScores) } : {}),
  };
}

/**
 * The scout's run locks in userData (`<pid>`, scripts/host-env.mjs takePidLock), one per kind of
 * work, so runs that write different files go on side by side and two of the same kind never do:
 * `scan` (a scan, `--add`, `--rejudge`, `--titles`: the scan state and the list), `fetch` (`--fetch`,
 * `--manual-list`, `--retitle`: the library, the rejected file, Downloads) and `frames` (`--frames`: the
 * frames file and folders). `--daily` takes each step's lock around that step only; `--status` none.
 */
export const SCOUT_LOCKS = Object.freeze({
  scan: { file: 'eroscripts-scout.lock', work: 'a scan (scan, --add, --rejudge, --titles)' },
  fetch: { file: 'eroscripts-scout-fetch.lock', work: 'downloads (--fetch, --manual-list, --retitle)' },
  frames: { file: 'eroscripts-scout-frames.lock', work: 'frames (--frames)' },
});

/**
 * The SCOUT_LOCKS key a run takes, from its options, in the order the CLI picks what to run (the first
 * of `--retitle` / `--manual-list`, `--daily`, `--frames`, `--add`, `--titles`, `--fetch`, else a scan);
 * null for `--help`, `--status` and `--daily` (it locks each step).
 */
export function scoutLockFor(opts) {
  if (opts.help || opts.status) return null;
  if (opts.retitle || opts.manualList) return 'fetch';
  if (opts.daily) return null;
  if (opts.frames !== undefined) return 'frames';
  if (opts.add || opts.titles || !opts.fetch) return 'scan';
  return 'fetch';
}

/** Why a run (or a `--daily` step) can't start: the work another run is doing, its lock file and its holder (`pid 12`). */
export function lockBusyMessage(kind, holder) {
  const lock = SCOUT_LOCKS[kind];
  return `Another eroscripts:scout run is doing ${lock.work}: ${lock.file} is held by ${holder}`;
}

/**
 * `--status`: what the scan state says, as lines: last scan and daily run,
 * each feed's backfill progress, verdicts (and how many predate the current
 * rules), posts left pending, and the waiting list with what `--auto` takes.
 *
 * @param {object} state scan state
 * @param {{candidates?: object[], scoring?: object, wanted?: Set<number>, daily?: {scanAt, scanExit, scanSkipped?, fetchAt?, fetchExit?, fetchSkipped?}|null, now?: number, rules?: number}} [o]
 */
export function scoutStatus(state, { candidates = [], scoring = {}, wanted = new Set(), daily = null, now = Date.now(), rules = RULES_VERSION } = {}) {
  const when = (iso) => {
    if (!iso) return 'never';
    const h = Math.round((now - Date.parse(iso)) / 3_600_000);
    return `${iso.slice(0, 16).replace('T', ' ')} UTC (${h < 48 ? `${h} h` : `${Math.round(h / 24)} days`} ago)`;
  };
  const count = (list) => Object.entries(list.reduce((m, t) => ({ ...m, [t.verdict]: (m[t.verdict] || 0) + 1 }), {}))
    .sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} ${n}`).join(' · ');
  const lines = [`Last scan: ${when(state.lastScanAt)}`];
  if (daily) {
    const step = (key, label) => `${label} ${when(daily[`${key}At`])}, exit ${daily[`${key}Exit`]}${daily[`${key}Skipped`] ? ` (skipped: ${daily[`${key}Skipped`]})` : ''}`;
    const steps = [step('scan', 'scan'), daily.fetchAt && step('fetch', 'auto-fetch')];
    lines.push(`Daily run: ${steps.filter(Boolean).join('; ')}`);
  }
  lines.push('Backfill:');
  for (const tag of new Set([...FEED_TAGS, ...Object.keys(state.feeds)])) {
    lines.push(`  ${tag.padEnd(12)} ${feedProgress(state.feeds[tag], feedSince(tag))}${ALL_FEEDS.includes(tag) ? '' : ' (no longer a feed)'}`);
  }
  const all = Object.values(state.topics);
  const stale = all.filter((t) => t.rules !== rules);
  lines.push(`Judged: ${all.length} posts · ${count(all)}`);
  if (stale.length) lines.push(`  ${stale.length} judged under rules older than v${rules} (judged again when a feed lists them; --rejudge <verdicts> for the rest): ${count(stale)}`);
  const pending = Object.keys(state.pending || {}).length;
  if (pending) lines.push(`Listed, not judged yet: ${pending} (the next run goes on with them)`);
  const twist = candidates.filter(hasHandmadeTwist).length;
  const auto = candidates.filter((c) => autoFetchPick(c, wanted)).length;
  lines.push(`Waiting to download: ${candidates.length} posts (${twist} with hand-made twist); --auto takes ${auto} (swiped right or wanted on the Creators site)`);
  return lines;
}

/**
 * listFeed's `listPage` for the forum: a tag feed reads its Free Scripts tag
 * (`api.listFreeTagTopics`), a search feed (SEARCH_FEEDS) a search of Free
 * Scripts first posts for its words (`api.listFreeSearchTopics`). Every
 * request waits for `pacer` (the run's forum pacer); searches also for
 * `searchPacer` (≥ SEARCH_INTERVAL_MS apart: Discourse limits searches per
 * minute). A rate limit or expired session becomes RateLimitedError /
 * SessionExpiredError, any other failure an Error.
 */
export function feedPage(api, { pacer, searchPacer = createPacer({ intervalMs: SEARCH_INTERVAL_MS }) }) {
  return async (feed, page) => {
    const words = Object.hasOwn(SEARCH_FEEDS, feed) ? SEARCH_FEEDS[feed] : null;
    if (words !== null) await searchPacer.wait();
    await pacer.wait();
    const r = words !== null ? await api.listFreeSearchTopics(words, page) : await api.listFreeTagTopics(feed, page);
    if (r.rateLimited) throw new RateLimitedError();
    if (r.authExpired) throw new SessionExpiredError();
    if (r.error) throw new Error(r.error);
    return r;
  };
}

/** Video hosts a saved list may still name that the scout no longer reads: vrbangers.com (member downloads). */
const RETIRED_HOSTS = new Set(['vrbangers']);
const isRetiredHost = (host) => RETIRED_HOSTS.has(host);

/**
 * A saved list as every run reads it: a scene whose video sits on a host the
 * scout no longer reads (RETIRED_HOSTS) is left out, and the host's name
 * leaves the post's `hosts`; a post left with no scene leaves the list.
 * Posts that name no such host are returned as they are.
 *
 * @param {object[]} candidates
 * @returns {object[]}
 */
export function withoutRetiredHosts(candidates) {
  const out = [];
  for (const c of candidates || []) {
    const scenes = (c.scenes || []).filter((sc) => !isRetiredHost(sc.video?.host));
    if (scenes.length === (c.scenes || []).length && !(c.hosts || []).some(isRetiredHost)) out.push(c);
    else if (scenes.length) out.push({ ...c, scenes, ...(c.hosts ? { hosts: c.hosts.filter((h) => !isRetiredHost(h)) } : {}) });
  }
  return out;
}

/**
 * A saved candidate with its favourite under the current favourites
 * (currentFavourite over what the scan matched: title, tags, author); as
 * it was when `favourites` isn't given.
 *
 * @param {object} c
 * @param {string[]} [favourites]
 */
export function withCurrentFavourite(c, favourites) {
  if (!Array.isArray(favourites)) return c;
  return { ...c, favourite: currentFavourite(c, [c.title, ...(c.tags || []), c.author], favourites) };
}

/**
 * The saved candidate list after a scan: candidates found now, plus earlier
 * ones that still have a scene to download, minus posts the user turned
 * down and posts that break the content rules (contentRuleBreak; lists
 * saved under older rules may hold some, picks too; a `wanted` post stays
 * where that rule lets it). Best score first, each
 * scored again (scoredCandidate) under the current RANKING, the user's tag
 * scores and the favourite artist bonus, with its favourite under the
 * current favourites.
 *
 * @param {object[]} previous candidates from the last list
 * @param {object[]} fresh candidates found by this scan
 * @param {(topicId: number, videoName: string) => boolean} isDone scene fetched or rejected
 * @param {Set<number>} [turnedDown] posts the user rejected
 * @param {{tagScores?: Object<string, number>, favouriteScore?: number}} [scoring] see candidateScore
 * @param {string[]} [favourites] the current favourite artists (scout-live.mjs scoutPreferences)
 * @param {{wanted?: Set<number>, dropped?: Object<string, number[]>}} [o] `wanted`: posts swiped right or wanted on the
 *   Creators site; `dropped`: filled with the ids of the posts left out for breaking a content rule, by rule
 */
export function mergeCandidates(previous, fresh, isDone, turnedDown = new Set(), scoring = {}, favourites = undefined, { wanted = new Set(), dropped = null } = {}) {
  const byId = new Map();
  for (const c of [...(previous || []), ...(fresh || [])]) byId.set(c.id, c);
  const withinRules = (c) => {
    const rule = contentRuleBreak(c, wanted.has(c.id));
    if (rule && dropped) (dropped[rule] ||= []).push(c.id);
    return !rule;
  };
  return [...byId.values()]
    .map((c) => withCurrentFavourite(c, favourites))
    .filter((c) => !turnedDown.has(c.id) && c.scenes.some((sc) => !isDone(c.id, sc.video.name)) && withinRules(c))
    .map((c) => scoredCandidate(c, scoring))
    .sort((a, b) => b.score - a.score);
}

/**
 * One feed's posts for this scan: pages from the top until one holds
 * nothing to judge (at most `maxNew` pages), then `backfill` pages from the
 * feed's backfill cursor, which moves on. `full` reads all `maxNew` pages.
 * With `since` (YYYY-MM-DD) the backfill skips posts last active before it
 * and, at the first page older than it, records `doneSince` and puts the
 * cursor back on the first page that held an older post (so an earlier date
 * later reads those skipped posts); a feed done to a date isn't backfilled
 * again unless `since` is earlier. `keepPending`
 * adds the posts to judge to `state.pending` as each page is read, so a run
 * stopped mid-listing (rate limit) doesn't lose the pages the cursor passed.
 *
 * @param {object} state scan state (mutated: the feed's cursor, `pending`)
 * @param {string} tag
 * @param {(tag: string, page: number) => Promise<{topics: {id: number, bumped?: string}[], more: boolean}>} listPage
 * @param {{maxNew: number, backfill: number, full?: boolean, rules?: number, since?: string, keepPending?: boolean}} o `rules`: the scout's rules version
 * @returns {Promise<{topics: object[], pagesRead: number}>}
 */
export async function listFeed(state, tag, listPage, { maxNew, backfill, full = false, rules = RULES_VERSION, since = null, keepPending = false }) {
  const feed = feedState(state, tag);
  const topics = [];
  let pagesRead = 0;
  const read = async (page) => {
    const r = await listPage(tag, page);
    pagesRead++;
    return r;
  };
  const keep = (list) => {
    topics.push(...list);
    for (const t of list) if (t.bumped && !(feed.reached && Date.parse(t.bumped) >= Date.parse(feed.reached))) feed.reached = t.bumped;
    if (keepPending) addPending(state, full ? list : list.filter((t) => needsJudging(state, t, rules)));
  };
  let page = 0;
  while (page < maxNew) {
    const r = await read(page);
    keep(r.topics);
    page++;
    if (!r.more) { feed.exhausted = true; break; }
    if (!full && !r.topics.some((t) => needsJudging(state, t, rules))) break;
  }
  feed.backfillPage = Math.max(feed.backfillPage, page);
  const sinceMs = since ? Date.parse(since) : null;
  const older = (t) => !!t.bumped && Date.parse(t.bumped) < sinceMs;
  const reachedDate = () => !!feed.doneSince && (sinceMs === null || Date.parse(feed.doneSince) <= sinceMs);
  for (let i = 0; i < backfill && !feed.exhausted && !reachedDate(); i++) {
    const pageNo = feed.backfillPage;
    const r = await read(pageNo);
    feed.backfillPage++;
    if (!r.more) feed.exhausted = true;
    if (sinceMs === null) { keep(r.topics); continue; }
    keep(r.topics.filter((t) => !older(t)));
    if (r.topics.some(older) && feed.olderFrom?.since !== since) feed.olderFrom = { page: pageNo, since };
    if (r.topics.length && r.topics.every(older)) {
      feed.doneSince = since;
      feed.backfillPage = feed.olderFrom.page;
      delete feed.olderFrom;
    }
  }
  return { topics, pagesRead };
}

// ── Queue & playlist ────────────────────────────────────────────────────

/**
 * Download order: posts with a hand-made twist first (hasHandmadeTwist), then the rest; each by score
 * (candidateScore with the user's tag scores and favourite artist bonus, and
 * each post's favourite under the current favourites, so a list saved under
 * older weights or favourites follows the current ones). Posts a saved list
 * holds that break the content rules (contentRuleBreak) are dropped, picks
 * included; a `wanted` post stays where that rule lets it.
 *
 * @param {object[]} candidates
 * @param {{tagScores?: Object<string, number>, favouriteScore?: number}} [scoring] see candidateScore
 * @param {string[]} [favourites] the current favourite artists
 * @param {Set<number>} [wanted] posts swiped right or wanted on the Creators site
 */
export function downloadQueue(candidates, scoring = {}, favourites = undefined, wanted = new Set()) {
  const ok = candidates
    .map((c) => withCurrentFavourite(c, favourites))
    .filter((c) => c.scenes.length && !contentRuleBreak(c, wanted.has(c.id)));
  const byScore = (a, b) => candidateScore(b, scoring) - candidateScore(a, scoring);
  return [...ok.filter(hasHandmadeTwist).sort(byScore), ...ok.filter((c) => !hasHandmadeTwist(c)).sort(byScore)];
}

/**
 * The waiting list against the library as it is now, not as it was when the
 * posts were judged (days or weeks earlier): a post the user turned down, or
 * whose topic a library scene is linked to by another way (EroScripts sync,
 * the app's download, a link) is dropped. A scene whose video the library
 * holds now is dropped too, by the same check as at judging (planScenes);
 * archives can't be told before unpacking. Posts the scout fetched in part
 * (`ownTopics`, its sidecars) keep their other scenes: episodes of one post
 * look alike to sameVideo (`Ep1`, `Ep2`), and the fetch skips the fetched ones.
 *
 * @param {object[]} candidates
 * @param {{knownTopics?: Set<number>, ownTopics?: Set<number>, turnedDown?: Set<number>, libraryVideos?: string[]}} held
 * @returns {{queue: object[], posts: number, scenes: number, held: {id: number, video: string, by: string}[]}} the rest, how many
 *   posts and scenes were dropped, and each scene dropped for its video: the post, the scene's video name and the
 *   library video (`libraryVideos` entry) that is it
 */
export function notYetHeld(candidates, { knownTopics = new Set(), ownTopics = new Set(), turnedDown = new Set(), libraryVideos = [] } = {}) {
  const queue = [];
  let posts = 0;
  let scenes = 0;
  const held = [];
  const holder = (sc) => (sc.packed ? undefined : libraryVideos.find((l) => sameVideo(coreName(sc.base), l) || sameVideo(coreName(sc.video.name), l)));
  for (const c of candidates) {
    if (turnedDown.has(c.id)) { posts++; continue; }
    if (ownTopics.has(c.id)) { queue.push(c); continue; }
    if (knownTopics.has(c.id)) { posts++; continue; }
    const open = [];
    for (const sc of c.scenes) {
      const by = holder(sc);
      if (by === undefined) open.push(sc); else held.push({ id: c.id, video: sc.video.name, by });
    }
    scenes += c.scenes.length - open.length;
    if (!open.length) { posts++; continue; }
    queue.push(open.length === c.scenes.length ? c : { ...c, scenes: open });
  }
  return { queue, posts, scenes, held };
}

/**
 * A download queue without its SexLikeReal scenes: each SLR download uses up
 * one of the account's weekly quota, so only the weekly SLR run (`--slr`,
 * one post at a time in the user's order) takes them. Posts left without a
 * scene are dropped. `scenes` and `posts` count the SLR scenes left out that
 * aren't `isDone` (already fetched or turned down) and the posts holding them.
 *
 * @param {object[]} queue
 * @param {(id: number, videoName: string) => boolean} [isDone]
 * @returns {{queue: object[], scenes: number, posts: number}}
 */
export function leaveOutSlr(queue, isDone = () => false) {
  const out = [];
  let scenes = 0;
  let posts = 0;
  for (const c of queue) {
    const slr = c.scenes.filter((sc) => sc.video?.host === SLR_HOST);
    const waiting = slr.filter((sc) => !isDone(c.id, sc.video.name)).length;
    scenes += waiting;
    if (waiting) posts++;
    if (!slr.length) out.push(c);
    else if (slr.length < c.scenes.length) out.push({ ...c, scenes: c.scenes.filter((sc) => sc.video?.host !== SLR_HOST) });
  }
  return { queue: out, scenes, posts };
}

/**
 * Make sure the scout's download folder (`{name: 'EroScripts'|'FapTap', path}`)
 * is a library source in a parsed config.json (mutated). True when added.
 */
export function addLibrarySource(config, folder, { newId }) {
  config.settings ||= {};
  config.settings.library ||= {};
  const lib = config.settings.library;
  lib.sources ||= [];
  if (lib.sources.some((s) => path.resolve(s.path) === path.resolve(folder.path))) return false;
  lib.sources.push({ id: newId(), name: folder.name, path: folder.path, enabled: true });
  return true;
}

/** Key of one fetched scene in the `eroscripts.json` sidecars: post id + chosen video file. */
export function fetchedKey(topicId, videoName) {
  return `${topicId}|${videoName}`;
}

// ── Downloads by hand ───────────────────────────────────────────────────
//
// Some hosts can't be fetched by a script: pixeldrain answers 403
// `file_rate_limited_captcha_required` once a file has hotlink protection,
// and only its own page (with a CAPTCHA) serves it. The user downloads those
// files in a browser; `--fetch` then takes them from the Downloads folder
// instead of the network (any host: a MEGA file saved by hand counts too).

/** Hosts whose files the user may have to download by hand. */
export const MANUAL_HOSTS = new Set(['pixeldrain']);

/** The page a person downloads `file` from: pixeldrain's file viewer, else the file's URL. */
export function manualPageUrl(file) {
  const id = String(file.url || '').match(/pixeldrain\.(?:com|net)\/api\/file\/([A-Za-z0-9]+)/)?.[1];
  return id ? `https://pixeldrain.com/u/${id}` : file.url;
}

/**
 * The posts of a download queue with files on MANUAL_HOSTS, in queue order:
 * `[{id, title, url, files: [{name, size, page}], account: [{name, size,
 * page}]}]`, every script and video of the post's wanted scenes that sits
 * on such a host, and in `account` its SexLikeReal videos (`--fetch` takes
 * them with the SLR account; nothing to do by hand). Scenes `isDone`
 * (already fetched or turned down) are left out, and posts with neither.
 *
 * @param {object[]} queue downloadQueue's result
 * @param {(id: number, videoName: string) => boolean} [isDone]
 */
export function manualDownloads(queue, isDone = () => false) {
  const out = [];
  for (const c of queue) {
    const files = new Map();
    const account = new Map();
    for (const sc of c.scenes || []) {
      if (isDone(c.id, sc.video.name)) continue;
      for (const f of [...(sc.scripts || []), sc.video]) {
        if (f && MANUAL_HOSTS.has(f.host) && !files.has(f.name)) files.set(f.name, { name: f.name, size: f.size || null, page: manualPageUrl(f) });
      }
      if (sc.video?.host === SLR_HOST && !account.has(sc.video.name)) account.set(sc.video.name, { name: sc.video.name, size: sc.video.size || null, page: sc.video.url });
    }
    if (files.size || account.size) out.push({ id: c.id, title: c.title, url: c.url, files: [...files.values()], account: [...account.values()] });
  }
  return out;
}

/**
 * The text of the download list for the user (`download-for-fs.txt`):
 * instructions, then each post with its files' pages.
 *
 * @param {ReturnType<typeof manualDownloads>} posts
 * @param {{folder: string, generatedAt?: string}} o folder: where the files go
 */
export function manualListText(posts, { folder, generatedAt = new Date().toISOString() }) {
  const size = (n) => (n ? ` (${n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.max(0.01, n / 1e6).toFixed(2)} MB`})` : '');
  const total = posts.reduce((n, p) => n + p.files.reduce((m, f) => m + (f.size || 0), 0), 0);
  const lines = [
    'FunSync: files to download by hand',
    `Made ${generatedAt} by: npm run eroscripts:scout -- --manual-list`,
    '',
    'pixeldrain blocks scripted downloads of these files (hotlink protection), but its',
    'own page still serves them after a CAPTCHA.',
    '',
    'How:',
    '  1. Run `npm run manual:open` in the repo: it opens each post next to its download pages,',
    '     5 posts at a time (Enter for the next 5). Or open each link below by hand.',
    '     On each pixeldrain page press Download and solve the CAPTCHA.',
    `  2. Save the file into ${folder} (or leave it in ~/Downloads). Keep the name exactly`,
    '     as pixeldrain gives it: the scout matches files by name (and size).',
    '  3. Download every file of a post (its scripts and its video), or the post is skipped.',
    '     RAR / ZIP / 7z files are unpacked by the scout; download them as they are.',
    '  4. pixeldrain lets a free user download about 6 GB a day.',
    '  5. Then tell omp "downloaded", or run:',
    `       npm run eroscripts:scout -- --fetch --ids ${posts.map((p) => p.id).join(',') || '<ids>'}`,
    '     Each file is moved into the library (EroScripts folder), the scene is named as',
    '     usual, and the file is taken out of Downloads.',
    `  6. Lines marked "${SLR_ACCOUNT_DOWNLOAD}" need nothing by hand: --fetch downloads them`,
    '     with the SexLikeReal account (npm run slr:scout -- --login once).',
    '',
    `${posts.length} posts, ${posts.reduce((n, p) => n + p.files.length, 0)} files${total ? `, about ${(total / 1e9).toFixed(1)} GB` : ''}${accountLine(posts)}`,
  ];
  posts.forEach((p, i) => {
    lines.push('', `${i + 1}. ${p.title}`, `   Post: ${p.url}  (id ${p.id})`);
    for (const f of p.files) lines.push(`   - ${f.name}${size(f.size)}`, `     ${f.page}`);
    for (const f of p.account || []) lines.push(`   ${SLR_ACCOUNT_DOWNLOAD}: ${f.name}${size(f.size)}  ${f.page}`);
  });
  return `${lines.join('\n')}\n`;
}

/** `, and 3 SexLikeReal videos the account downloads` for the list's count line; '' without any. */
function accountLine(posts) {
  const n = posts.reduce((k, p) => k + (p.account?.length || 0), 0);
  return n ? `, and ${n} SexLikeReal video${n > 1 ? 's' : ''} the account downloads` : '';
}

/**
 * The copy of `file` the user saved by hand, from `entries` (`[{name, path,
 * size}]`, the Downloads folder's files): the same name (Unicode form
 * aside) and, when the list knows it, the same size. null when there's none.
 */
export function findLocalCopy(file, entries) {
  const want = String(file?.name || '').normalize('NFC');
  if (!want) return null;
  // A browser saves a second download of a name as `name (1).ext`.
  const plain = (n) => String(n).normalize('NFC').replace(/ \(\d+\)(\.[^.]+)$/, '$1');
  const sized = (e) => !file.size || e.size === file.size;
  const list = entries || [];
  return list.find((e) => String(e.name).normalize('NFC') === want && sized(e)) || list.find((e) => plain(e.name) === want && sized(e)) || null;
}

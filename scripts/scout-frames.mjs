// Frames for the swipe deck (npm run scout:report): every waiting post nobody
// swiped yet gets JPEG frames of its videos, FRAMES_WANTED a post, so its card
// has the deck's MIN_PICTURES by its frames alone even when one is a repeat:
// one video gives five (at 10, 25, 50, 75 and 90 % of its length), a post
// with more videos shares them out (frameShares; at most MAX_FRAMES videos),
// in `<userData>/scout-frames/eroscripts/<topicId>/` as `<point>.jpg` (the
// first video) and `<n>-<point>.jpg` (the n-th; frameName), which the deck
// serves as `/frames/eroscripts/<id>/<name>`, recorded in
// `<userData>/eroscripts-scout-frames.json` (FRAMES_FILE). Run by
// `npm run eroscripts:scout -- --frames [N]` (scripts/eroscripts-scout.mjs).
//
// Only free reads: forum attachments, rule34video (a fresh player link, the
// lowest quality that still shows the scene), pmvhaven (the public mp4 its
// API gives), hanime1 and iwara (the direct file yt-dlp finds, the lowest
// quality that still shows the scene), gofile (the guest account's ranged
// downloads), pixeldrain's file API (a 403 is its hotlink protection: the
// post is marked failed, nothing else), MEGA (ranged megajs downloads; a
// bandwidth error stops MEGA for the run), the SexLikeReal scene's public
// trailer encodings (never the account's full download, which uses up the
// weekly quota) and VRBangers' public scene gallery (stills, no video: its
// videos need the paid account). MEGA and pixeldrain give every address a
// free allowance the downloads live on, so frames read at most
// HOST_DAY_BYTES of each a day (kept in the frames file).
//
// ffmpeg reads each video through a short-lived HTTP range proxy on
// 127.0.0.1 (startRangeProxy), so every byte it takes is counted and capped
// (MAX_POST_BYTES), whatever the host. It seeks before opening the input and
// takes the keyframe there (`-noaccurate_seek -ss <t> -i …`), so each frame
// costs the index plus one keyframe: a few MB. Stereo VR keeps one eye
// (stereoLayout), and frames are card-sized: at most MAX_FRAME_WIDTH wide,
// JPEG quality FRAME_QUALITY. Every file is written through a temporary one
// and renamed.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { imageUrl, isVideoName } from './eroscripts-scout-lib.mjs';
import { DECK_RECENCY } from '../shared/content-preferences.js';
import { PMVHAVEN_HOST, RULE34VIDEO_HEADERS, RULE34VIDEO_HOST } from './stream-hosts.mjs';
import { SLR_HOST, SLR_UA } from './slr-host.mjs';
import { VRBANGERS_HOST } from './vrbangers-host.mjs';
import { findScene, nuxtDataOf, reviveNuxt } from './vrbangers-lib.mjs';
import { HANIME1_HOST, IWARA_HOST } from './ytdlp-hosts.mjs';
import { GOFILE_HOST } from './gofile-host.mjs';

/** Where the frames go, under userData: `scout-frames/eroscripts/<topicId>/` (the SLR scout writes `scout-frames/slr/<sceneId>/`). */
export const FRAMES_DIR = 'scout-frames';
/** Pictures a card needs before the swipe deck deals it (crates/scout-report deck.rs MIN_PICTURES; user, 2026-12-14). */
export const MIN_PICTURES = 4;
/**
 * Frames a post's card gets when its videos can be read: one more than MIN_PICTURES, so the card reaches the
 * deck's four by its frames alone even when the deck's checks leave one out (a repeat, a blank). Until
 * 2026-12-14: three.
 */
export const FRAMES_WANTED = 5;
/** Videos of a post that give frames, at most: one frame each then (the card's pictures: crates/scout-report deck.rs MAX_IMAGES). */
export const MAX_FRAMES = 5;
/**
 * The points (% of its length) a post's one video gives its FRAMES_WANTED frames at: spread over the video,
 * clear of the first and last tenth (titles, credits), and holding the three of before (25, 50, 75), so a post
 * with those gets only the two new ones. Also the names of a stills gallery's files.
 */
export const FRAME_POINTS = Object.freeze([10, 25, 50, 75, 90]);
/** Points of a video's length (%) `n` frames are taken at: FRAME_POINTS for all five, else evenly spread: 50; 33, 67; 25, 50, 75; 20, 40, 60, 80. */
export const framePoints = (n) => (n >= FRAME_POINTS.length ? [...FRAME_POINTS] : Array.from({ length: n }, (_, i) => Math.round(100 * (i + 1) / (n + 1))));
/**
 * The points to take so a video with frames at `have` (points) has `n`: framePoints for one with none; else
 * those of FRAME_POINTS farthest from the frames it has and from both ends, one at a time (25, 50, 75 → 10, 90;
 * 33, 67 → 50; 50 → 25, then 75). Never a point it has: nothing is read twice.
 */
export function morePoints(have, n) {
  if (!have.length) return framePoints(n);
  const taken = [...have];
  const out = [];
  while (taken.length < n) {
    let best = null;
    let room = 0;
    for (const p of FRAME_POINTS) {
      const gap = Math.min(p, 100 - p, ...taken.map((t) => Math.abs(t - p)));
      if (gap > room) { best = p; room = gap; }
    }
    if (best === null) break;
    taken.push(best);
    out.push(best);
  }
  return out.sort((a, b) => a - b);
}
/**
 * How many frames each of a post's `videos` gives: one each, and the first ones more until the post has
 * FRAMES_WANTED: [5]; [3, 2]; [2, 2, 1]; [2, 1, 1, 1]; [1, 1, 1, 1, 1] (callers pass at most MAX_FRAMES videos).
 */
export function frameShares(videos) {
  const shares = Array.from({ length: videos }, () => 1);
  for (let i = 0, left = FRAMES_WANTED - videos; left > 0; i = (i + 1) % videos, left--) shares[i]++;
  return shares;
}
/** A frame's file: `<point>.jpg` of the first video, `<n>-<point>.jpg` of the n-th (n from 2); crates/scout-report frames.rs serves these names only. */
export const FRAME_NAME_RE = /^(?:([2-5])-)?(\d{2})\.jpg$/;
export const frameName = (video, point) => `${video ? `${video + 1}-` : ''}${String(point).padStart(2, '0')}.jpg`;
/** Which of the post's videos (from 0) a frame file is of; -1 for another name. */
export const frameVideo = (name) => {
  const m = FRAME_NAME_RE.exec(String(name));
  return m ? (m[1] ? Number(m[1]) - 1 : 0) : -1;
};
/** The point (% of its video's length) a frame file is of; NaN for another name. */
export const framePoint = (name) => Number(FRAME_NAME_RE.exec(String(name))?.[2] ?? NaN);
/** Frame files in card order: by video, then by point. */
export const sortFrames = (names) => [...new Set(names)].filter((n) => FRAME_NAME_RE.test(n)).sort((a, b) => (frameVideo(a) - frameVideo(b)) || a.localeCompare(b));
/**
 * Widest frame saved (px); narrower ones keep their size. Card-sized: the deck shows a picture about 375 CSS px
 * wide on a phone and up to 820 on a desktop, and the streams frames come from are mostly 480p (854 px wide).
 */
export const MAX_FRAME_WIDTH = 960;
/** A frame's JPEG quality as ffmpeg's `-q:v` (2 best … 31): 6 is about quality 75, a third smaller than 3. */
export const FRAME_QUALITY = 6;
/** Longest one ffmpeg (or ffprobe) run may take. */
export const FRAME_TIMEOUT_MS = 60_000;
/** Most bytes one video's frames may read from its host (index, its keyframes, a probe); the read stops there. */
export const MAX_POST_BYTES = 96 * 1024 * 1024;
/**
 * Most bytes a day frames read from a host whose free allowance the downloads need too (MEGA's transfer quota,
 * pixeldrain's ~6 GB a day before its CAPTCHA): the host is left for the next day once that much is read.
 */
export const HOST_DAY_BYTES = Object.freeze({ mega: 2 * 1024 ** 3, pixeldrain: 2 * 1024 ** 3 });
/** A failed post, and one whose frames came out short, is tried again after this long. */
export const FAILED_RETRY_MS = 7 * 24 * 3600 * 1000;
/** An upload this many judged posts show is branding, not a preview (crates/scout-report deck.rs SHARED_IMAGE_POSTS). */
export const SHARED_IMAGE_POSTS = 3;
/** `--frames` without a number: posts per run. */
export const DEFAULT_FRAME_POSTS = 100;
/** Lowest stream quality taken for frames: flat videos, and stereo VR (each eye gets half the width or height). */
export const MIN_FLAT_HEIGHT = 480;
export const MIN_STEREO_HEIGHT = 720;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const VRBANGERS_CONTENT = 'https://content.vrbangers.com';

/** A post's frames failed for `reason` (recorded as `framesFailed`); `stopHost`: the host's allowance is used up, skip it for the rest of the run. */
export class FrameError extends Error {
  constructor(reason, { stopHost = false } = {}) {
    super(reason);
    this.reason = reason;
    this.stopHost = stopHost;
  }
}

const SEP = String.raw`[_\-. /\\\[\]()]`;
const token = (words) => new RegExp(`(?:^|${SEP})(?:${words})(?=${SEP}|$)`, 'i');
const MONO = token('mono|mono180|mono360');
const TOP_BOTTOM = token(String.raw`3dv|overunder|over[-_ ]?under|top[-_ ]?bottom|(?:180|360)_tb`);
const SIDE_BY_SIDE = token(String.raw`sbs|sbsf|3dh|side[-_ ]?by[-_ ]?side|mkx\d*|fisheye\d*|vrca\d+|rf52|180x180|(?:180|360)_lr`);
// Short tokens that are also words or initials in titles: only VR videos' names count them.
const TOP_BOTTOM_VR = token('tb|tbf|ou|ouf');
const SIDE_BY_SIDE_VR = token('lr|lrf');

/**
 * How a video packs its picture, from its name (HereSphere / DeoVR tokens): `'sbs'` (two eyes side by
 * side: `_LR`, `3dh`, `sbs`, `MKX…`, `FISHEYE…`, `180x180`), `'tb'` (top and bottom: `_TB`, `3dv`,
 * `OverUnder`), `'mono'` (one picture: `mono`, `MONO180`, `MONO360`), `'flat'` for a non-VR video
 * without a token, null for a VR video without one (the frame size decides: layoutFromSize). The short
 * tokens (`LR`, `TB`, `OU`) count only for a VR video.
 */
export function stereoLayout(name, { vr = false } = {}) {
  const stem = String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '');
  if (MONO.test(stem)) return 'mono';
  if (TOP_BOTTOM.test(stem) || (vr && TOP_BOTTOM_VR.test(stem))) return 'tb';
  if (SIDE_BY_SIDE.test(stem) || (vr && SIDE_BY_SIDE_VR.test(stem))) return 'sbs';
  return vr ? null : 'flat';
}

/** A VR video's layout from its frame size when the name doesn't say: 2:1 or wider side by side, 3:4 or taller top and bottom, else one picture. */
export function layoutFromSize(width, height) {
  const ratio = Number(width) / Number(height);
  if (!Number.isFinite(ratio) || ratio <= 0) return 'mono';
  if (ratio >= 1.8) return 'sbs';
  if (ratio <= 0.75) return 'tb';
  return 'mono';
}

/** The ffmpeg filter for a layout: the left half (side by side) or top half (top and bottom), at most MAX_FRAME_WIDTH wide. */
export function frameFilter(layout) {
  const crop = layout === 'sbs' ? 'crop=iw/2:ih:0:0,' : layout === 'tb' ? 'crop=iw:ih/2:0:0,' : '';
  return `${crop}scale='min(${MAX_FRAME_WIDTH},iw)':-2`;
}

/** Seconds into a video of `lengthMs` for a frame at each of `points` (%; ms precision); [] without a length. */
export function frameTimes(lengthMs, points = FRAME_POINTS) {
  const ms = Number(lengthMs);
  if (!Number.isFinite(ms) || ms <= 0) return [];
  return points.map((p) => Math.round(ms * p / 100) / 1000);
}

/** `-headers` value: one `Name: value` line per header, CRLF-terminated. */
const headerLines = (headers) => Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');

/**
 * ffmpeg's arguments for one frame: input seeking (the keyframe at or before `seekSec`, so only that
 * part of the file is read), one video frame, the layout's crop and scale, a JPEG written to `out`.
 * `http`: the input is an HTTP URL that answers range requests (`-seekable 1`); `headers` go with it.
 */
export function frameArgs({ input, seekSec, out, layout, http = false, headers = null }) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...(http ? ['-seekable', '1'] : []),
    ...(headers && Object.keys(headers).length ? ['-headers', headerLines(headers)] : []),
    '-noaccurate_seek', '-ss', String(seekSec), '-i', input,
    '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn',
    '-vf', frameFilter(layout), '-q:v', String(FRAME_QUALITY), '-c:v', 'mjpeg', '-f', 'mjpeg', out,
  ];
}

/** ffmpeg's arguments to save a still image (VRBangers' gallery) as a JPEG at most MAX_FRAME_WIDTH wide. */
export function imageArgs({ input, out, headers = null }) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...(headers && Object.keys(headers).length ? ['-headers', headerLines(headers)] : []),
    '-i', input, '-frames:v', '1', '-vf', frameFilter('flat'), '-q:v', String(FRAME_QUALITY), '-c:v', 'mjpeg', '-f', 'mjpeg', out,
  ];
}

/** ffprobe's arguments for a video's length and first video stream's size (JSON). */
export function probeArgs({ input, http = false }) {
  return [
    '-v', 'error', ...(http ? ['-seekable', '1'] : []),
    '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', input,
  ];
}

/** ffprobe's JSON (probeArgs) as `{lengthMs, width, height}`, each null when missing. */
export function parseProbe(stdout) {
  let j = null;
  try { j = JSON.parse(String(stdout || '')); } catch { /* not JSON */ }
  const sec = Number(j?.format?.duration);
  const s = j?.streams?.[0] || {};
  return {
    lengthMs: Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null,
    width: Number(s.width) || null,
    height: Number(s.height) || null,
  };
}

// ── Which posts ─────────────────────────────────────────────────────────

/** An upload's identity: the SHA-1 Discourse names it by (originals and optimized copies share it), else the whole URL (deck.rs image_key). */
export function imageKey(url) {
  const name = String(url).split('/').pop();
  const hex = /^[0-9a-f]*/i.exec(name)[0].length;
  return hex === 40 ? name.slice(0, 40) : String(url);
}

/** A state record's image URLs: `images` (`{url, from}`, or plain URLs before IMAGES_VERSION 3), else its single `image` (records from before images were kept). */
export function recordImages(rec) {
  if (Array.isArray(rec?.images)) return rec.images.map(imageUrl).filter(Boolean);
  return typeof rec?.image === 'string' ? [rec.image] : [];
}

/** How many judged posts show each upload (imageKey). */
export function imageCounts(state) {
  const counts = new Map();
  for (const rec of Object.values(state?.topics || {})) {
    for (const key of new Set(recordImages(rec).map(imageKey))) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

/** The images a card shows of a record (deck.rs images): https only, one per upload, none SHARED_IMAGE_POSTS posts share. */
export function usableImages(rec, counts) {
  const out = [];
  for (const url of recordImages(rec)) {
    const key = imageKey(url);
    if (!url.startsWith('https://') || (counts.get(key) || 0) >= SHARED_IMAGE_POSTS || out.some((u) => imageKey(u) === key)) continue;
    out.push(url);
  }
  return out;
}

/** True when a failed try (a frames file record's `framesFailed`) is recent enough not to try again. */
export function recentlyFailed(rec, now = Date.now()) {
  const at = Date.parse(rec?.framesFailed?.at);
  return Number.isFinite(at) && now - at < FAILED_RETRY_MS;
}

/**
 * True when a post that has frames (`frames`, its frames file record) should be read again: one of its videos
 * was never tried (a record from before frames were spread over a post's videos tried the first only), it was
 * read for fewer frames than FRAMES_WANTED (`wanted`; none on a record from before 2026-12-14, when a post got
 * three), or it came out short (fewer than FRAMES_WANTED frames, or none of one of its videos) and the last
 * try is FAILED_RETRY_MS old.
 */
export function wantsMoreFrames(c, frames, now = Date.now()) {
  const videos = frameSources(c).length;
  if (!videos) return false;
  if ((Number(frames?.videos) > 0 ? frames.videos : 1) < videos) return true;
  const files = sortFrames(frames?.files || []);
  if (files.length >= FRAMES_WANTED && new Set(files.map(frameVideo)).size >= videos) return false;
  if (!(Number(frames?.wanted) >= FRAMES_WANTED)) return true;
  const at = Date.parse(frames?.at);
  return !(Number.isFinite(at) && now - at < FAILED_RETRY_MS);
}

/** A picture this many times wider than tall, or taller than wide, is a strip (crates/scout-report picture_checks.rs STRIP_RATIO). */
export const STRIP_RATIO = 4;

/** Two checked pictures are the same when their difference hashes differ in at most SAME_BITS bits and their 8 × 8 grey levels by at most SAME_GRAY on average (picture_checks.rs). */
export const SAME_BITS = 5;
export const SAME_GRAY = 8;

/**
 * True for a picture the deck leaves out by its check (`check`: its record in deck-picture-checks.json,
 * written by npm run deck:pictures; crates/scout-report picture_checks.rs Check::useless): broken, blank or a
 * strip. A picture nobody checked counts.
 */
export function uselessPicture(check) {
  if (!check) return false;
  const w = Number(check.width) || 0;
  const h = Number(check.height) || 0;
  return !!check.broken || check.blank === true || (w > 0 && h > 0 && (w > STRIP_RATIO * h || h > STRIP_RATIO * w));
}

/** Whether two checked pictures show the same thing (picture_checks.rs same_picture): both fingerprinted (`hash`, `gray`), within SAME_BITS and SAME_GRAY. */
export function samePicture(a, b) {
  const hex = /^[0-9a-f]+$/i;
  if (![a?.hash, b?.hash, a?.gray, b?.gray].every((v) => typeof v === 'string' && hex.test(v)) || a.gray.length !== b.gray.length) return false;
  let bits = 0;
  for (let x = BigInt(`0x${a.hash}`) ^ BigInt(`0x${b.hash}`); x; x >>= 1n) bits += Number(x & 1n);
  if (bits > SAME_BITS) return false;
  let diff = 0;
  for (let i = 0; i < a.gray.length; i += 2) diff += Math.abs(parseInt(a.gray.slice(i, i + 2), 16) - parseInt(b.gray.slice(i, i + 2), 16));
  return diff <= SAME_GRAY * (a.gray.length / 2);
}

/**
 * How many of a card's pictures (`urls`, in the card's order) the deck keeps (picture_checks.rs Checks::keep
 * with `checks`, the checks by URL): those not useless and not the same as one kept before them; a picture
 * nobody checked counts.
 */
export function keptPictures(urls, checks = {}) {
  const kept = [];
  let n = 0;
  for (const url of urls) {
    const c = checks[url];
    if (c && (uselessPicture(c) || kept.some((k) => samePicture(k, c)))) continue;
    if (c) kept.push(c);
    n++;
  }
  return n;
}

/** The deck's picture checks, written by npm run deck:pictures (crates/scout-report picture_checks.rs FILE). */
export const PICTURE_CHECKS_FILE = 'deck-picture-checks.json';

/** `<userData>/deck-picture-checks.json`'s checks by picture URL; none when the file is missing or can't be read. */
export function readPictureChecks(userData) {
  try {
    const pictures = JSON.parse(fs.readFileSync(path.join(userData, PICTURE_CHECKS_FILE), 'utf8'))?.pictures;
    return pictures && typeof pictures === 'object' ? pictures : {};
  } catch { return {}; }
}

/**
 * The swipe deck's bonus for a card created at `created` (ISO), as crates/scout-report deck.rs deals it:
 * `maxBonus` points for one dated today, halving every `halfLifeDays` of age (whole UTC days), rounded to a
 * tenth; 0 without a date.
 */
export function recencyBonus(created, now = Date.now(), { maxBonus, halfLifeDays } = DECK_RECENCY) {
  const at = Date.parse(created);
  if (!Number.isFinite(at)) return 0;
  const age = Math.max(0, Math.floor(now / 86_400_000) - Math.floor(at / 86_400_000));
  return Math.round(maxBonus * 0.5 ** (age / halfLifeDays) * 10) / 10;
}

/**
 * The waiting posts that need frames, in the order `--frames` takes them: every post on the list with a state
 * record (its images), not in the library (`inLibrary(c)`), not swiped at all (`swiped`: right or left; user,
 * 2026-11-14), and in the frames file (`framesFile`, FRAMES_FILE) no frames (and no failed try in the last
 * FAILED_RETRY_MS) or frames that want more (`more`: wantsMoreFrames).
 *
 * The order is the swipe deck's (user, 2026-12-14: the cards dealt next get their pictures first): the posts
 * whose card is short of MIN_PICTURES, which the deck holds back, before those that have them; within each,
 * by score plus the deck's bonus for new posts (recencyBonus of the record's `created`), best first; at the
 * same rank the post closest to MIN_PICTURES first (one frame away before one with no picture), then newest.
 * A post's `pictures` are what its card shows of its own: its recorded frames (by their card URL,
 * `frames/eroscripts/<id>/<name>`), then its usable images, less those the deck's checks leave out
 * (keptPictures with `checks`, readPictureChecks). The creators' pictures the deck adds aren't counted.
 *
 * @param {object[]} candidates the saved list's candidates
 * @param {{state: object, framesFile?: {topics: object}, swiped?: Set<number>, inLibrary?: (c: object) => boolean, checks?: object, recency?: {maxBonus: number, halfLifeDays: number}, now?: number}} o
 * @returns {{c: object, pictures: number, rank: number, more: boolean}[]}
 */
export function framesQueue(candidates, { state, framesFile = emptyFramesFile(), swiped = new Set(), inLibrary = () => false, checks = {}, recency = DECK_RECENCY, now = Date.now() }) {
  const counts = imageCounts(state);
  const out = [];
  for (const c of candidates) {
    const rec = state?.topics?.[c.id];
    const made = framesFile?.topics?.[c.id];
    if (!rec || swiped.has(c.id) || recentlyFailed(made, now) || inLibrary(c)) continue;
    const more = !!made?.frames;
    if (more && !wantsMoreFrames(c, made.frames, now)) continue;
    const pictures = keptPictures([...sortFrames(made?.frames?.files || []).map((f) => `frames/eroscripts/${c.id}/${f}`), ...usableImages(rec, counts)], checks);
    const rank = (Number.isFinite(c.score) ? c.score : -Infinity) + recencyBonus(rec.created, now, recency);
    out.push({ c, pictures, rank, more });
  }
  const short = (x) => Number(x.pictures >= MIN_PICTURES);
  const cmp = (a, b) => (a === b ? 0 : a - b);
  return out.sort((a, b) => (short(a) - short(b))
    || cmp(b.rank, a.rank)
    || (Math.abs(MIN_PICTURES - a.pictures) - Math.abs(MIN_PICTURES - b.pictures))
    || (b.c.id - a.c.id));
}

// ── Sources ─────────────────────────────────────────────────────────────

/** Hosts whose videos are pages or pseudo files, not file names (frameScenes takes them by host). */
const PAGE_HOSTS = [RULE34VIDEO_HOST, PMVHAVEN_HOST, SLR_HOST, VRBANGERS_HOST];

/** The scenes of a post that have a video to read, each video once (an archive's scenes have none to read). */
export function frameScenes(c) {
  const seen = new Set();
  return (c?.scenes || []).filter((sc) => {
    if (sc.packed || !sc.video || !(isVideoName(sc.video.name) || PAGE_HOSTS.includes(sc.video.host))) return false;
    const key = `${sc.video.host}\n${sc.video.url}\n${sc.video.name}`;
    return !seen.has(key) && !!seen.add(key);
  });
}

/** The first of frameScenes, or null. */
export function frameScene(c) {
  return frameScenes(c)[0] || null;
}

/**
 * Where the frames of a post's video come from (`sc`: one of frameScenes; default the first), free reads only
 * (FrameSource kinds):
 * - `http`: a forum attachment (`forum: true`, the session goes to the forum host only) or a pixeldrain file (`/api/file/<id>`);
 * - `rule34video`: the page is read again for a fresh player link;
 * - `pmvhaven`: the API is read again for the video's public mp4 (one quality);
 * - `ytdlp`: a hanime1 or iwara page, read again with yt-dlp for its direct files;
 * - `gofile`: the file (`file`: the scout's record of it), read in ranges with the guest account;
 * - `mega`: the file, read in ranges;
 * - `slr-trailer`: the scene's public trailer (never the account's download: it uses up the weekly quota);
 * - `vrbangers-gallery`: the public scene page's stills (its videos need the paid account).
 * `{skip: <host>}` for anything else (Pornhub: its videos are HLS playlists, not a file to read ranges of).
 * `layout` is stereoLayout of the video name (null: VR, size decides); `lengthMs` the full video's length when
 * known (an SLR trailer is shorter: probed instead).
 */
export function frameSource(c, sc = frameScene(c)) {
  if (!sc) return { skip: (c?.scenes || []).some((s) => s.packed) ? 'archive' : 'no video' };
  const v = sc.video;
  const base = {
    host: v.host, name: v.name, layout: stereoLayout(v.name, { vr: c.vr === true || v.vr === true }),
    lengthMs: (Number(v.duration) > 0 ? Math.round(v.duration * 1000) : null) || (Number(sc.durationMs) > 0 ? sc.durationMs : null),
  };
  switch (v.host) {
    case 'forum': return { ...base, kind: 'http', url: v.url, forum: true };
    case 'pixeldrain': {
      const id = /\/api\/file\/([A-Za-z0-9]+)/.exec(v.url || '')?.[1];
      return id ? { ...base, kind: 'http', url: `https://pixeldrain.com/api/file/${id}` } : { skip: 'pixeldrain' };
    }
    case RULE34VIDEO_HOST: return { ...base, kind: 'rule34video', url: v.url };
    case PMVHAVEN_HOST: return { ...base, kind: 'pmvhaven', url: v.url, id: v.pmvhavenId || null };
    case HANIME1_HOST: case IWARA_HOST: return v.url ? { ...base, kind: 'ytdlp', url: v.url } : { skip: v.host };
    case GOFILE_HOST: return v.gofileFolder ? { ...base, kind: 'gofile', file: v } : { skip: GOFILE_HOST };
    case 'mega': return { ...base, kind: 'mega', url: v.url, remote: v.remote || v.name };
    case SLR_HOST: return Number(v.slrSceneId) > 0 ? { ...base, kind: 'slr-trailer', sceneId: Number(v.slrSceneId), lengthMs: null } : { skip: SLR_HOST };
    case VRBANGERS_HOST: return v.slug || v.url ? { ...base, kind: 'vrbangers-gallery', url: v.url || `https://vrbangers.com/video/${v.slug}/`, slug: v.slug || null } : { skip: VRBANGERS_HOST };
    default: return { skip: v.host || 'unknown' };
  }
}

/** The sources of a post's frames: frameSource of each of its videos that has a free one, the first MAX_FRAMES. */
export function frameSources(c) {
  return frameScenes(c).map((sc) => frameSource(c, sc)).filter((p) => !p.skip).slice(0, MAX_FRAMES);
}

/**
 * The post `--frames` starts next: the index in `pending` (the queue's order) of the first one none of whose
 * `hosts` a running post is reading; -1 when `parallel` posts are being read or every waiting post shares a
 * host with one of them. One post a host at a time: reading several at once asks no host more often than
 * reading them one after another does (their pacing and rate limits were found that way).
 *
 * @param {{hosts: string[]}[]} pending
 * @param {{running?: {hosts: string[]}[], parallel?: number}} [o]
 */
export function nextFramesPost(pending, { running = [], parallel = 1 } = {}) {
  if (running.length >= parallel) return -1;
  const busy = new Set(running.flatMap((u) => u.hosts));
  return pending.findIndex((u) => !u.hosts.some((host) => busy.has(host)));
}

/** The quality to read: the lowest at least `minHeight` high, else the highest there is; null when none. */
export function pickVariant(variants, { minHeight = MIN_FLAT_HEIGHT } = {}) {
  const list = (variants || []).filter((v) => Number(v?.height) > 0).sort((a, b) => a.height - b.height);
  return list.find((v) => v.height >= minHeight) || list[list.length - 1] || null;
}

/** Lowest quality worth reading for a layout: stereo VR keeps half the picture, so it takes MIN_STEREO_HEIGHT. */
export const minHeightFor = (layout) => (layout === 'flat' || layout === 'mono' ? MIN_FLAT_HEIGHT : MIN_STEREO_HEIGHT);

/**
 * An SLR scene's (`/v3/scenes/<id>` data) free trailer to read: an h264 trailer encoding (else any
 * encoding) of pickVariant's height, else the short `videoPreview`. `{url, height, kind}`; null when
 * the scene offers neither. The full video is never taken (its download uses up the account's quota).
 */
export function slrTrailer(scene, { minHeight = MIN_STEREO_HEIGHT } = {}) {
  const encodings = Array.isArray(scene?.trailerEncodings) ? scene.trailerEncodings : [];
  const sources = (e) => (Array.isArray(e?.videoSources) ? e.videoSources : [])
    .filter((s) => typeof s?.url === 'string' && /^https:\/\//.test(s.url))
    .map((s) => ({ url: s.url, height: Number(s.height || s.resolution) || 0 }));
  for (const list of [encodings.filter((e) => /h\.?264|avc/i.test(e?.name || '')), encodings]) {
    const pick = pickVariant(list.flatMap(sources), { minHeight });
    if (pick) return { ...pick, kind: 'trailer' };
  }
  const preview = scene?.videoPreview;
  return typeof preview === 'string' && /^https:\/\//.test(preview) ? { url: preview, height: Number(/_(\d+)p\./.exec(preview)?.[1]) || null, kind: 'preview' } : null;
}

/**
 * A still of a VRBangers scene (`findScene` of its public page) for each of `points` (% of FRAME_POINTS): the
 * gallery image at that point of the gallery (one with fewer images than FRAME_POINTS: its images in order,
 * one per point of FRAME_POINTS, so a point asked for later never repeats a still), else the poster and
 * slider image; each the largest preview at most MAX_FRAME_WIDTH wide, else the original. Absolute URLs, in
 * the points' order; fewer than `points` when the scene has no more.
 */
export function vrbangersGallery(scene, points = FRAME_POINTS) {
  const abs = (p) => (typeof p !== 'string' || !p ? null : /^https?:\/\//.test(p) ? p : `${VRBANGERS_CONTENT}${p.startsWith('/') ? '' : '/'}${p}`);
  const best = (img) => {
    const fits = (Array.isArray(img?.previews) ? img.previews : [])
      .filter((p) => Number(p?.width) > 0 && Number(p.width) <= MAX_FRAME_WIDTH && p.permalink)
      .sort((a, b) => b.width - a.width);
    return abs(fits[0]?.permalink || img?.permalink);
  };
  const gallery = (Array.isArray(scene?.galleryImages) ? scene.galleryImages : []).map(best).filter(Boolean);
  const stills = gallery.length ? gallery : [scene?.poster, scene?.sliderImage].map(best).filter(Boolean);
  const at = (p) => (stills.length > FRAME_POINTS.length ? stills[Math.floor(stills.length * p / 100)] : stills[FRAME_POINTS.indexOf(p)]);
  return [...new Set(points.map(at).filter(Boolean))];
}

/** VRBangers' public scene page (HTML) → its stills for `points` (vrbangersGallery); [] when the page has no scene data. */
export function vrbangersPageImages(html, slug, points = FRAME_POINTS) {
  const flat = nuxtDataOf(html);
  if (!flat) return [];
  const scene = findScene(reviveNuxt(flat), slug);
  return scene ? vrbangersGallery(scene, points) : [];
}

// ── The frames file ─────────────────────────────────────────────────────

/**
 * What `--frames` did per post, in userData: `{version: 1, topics: {"<id>": {frames: {at, source, files,
 * videos, wanted}} | {framesFailed: {at, reason}}}, read: {day, bytes: {"<host>": n}}}`: `files` in card order
 * (sortFrames), `videos` how many of the post's videos were tried (none: the first only, a record from
 * before frames were spread over a post's videos), `wanted` the frames the run was after (FRAMES_WANTED;
 * none: a record from before 2026-12-14, when it was three); `read` what was read today from the hosts with a daily
 * share (HOST_DAY_BYTES). Written (atomically) only by `--frames`, which holds its own run lock, so it runs
 * beside a scan or a download; read by npm run scout:report (crates/scout-report frames.rs).
 * Until 2026-11-14 these records sat on the scan state's records (migrateFrames brings them over).
 */
export const FRAMES_FILE = 'eroscripts-scout-frames.json';

export function emptyFramesFile() {
  return { version: 1, topics: {} };
}

/** The frames file parsed (`raw`), or an empty one when it's missing or foreign. */
export function normalizeFramesFile(raw) {
  const topics = raw?.version === 1 ? raw.topics : null;
  if (!topics || typeof topics !== 'object' || Array.isArray(topics)) return emptyFramesFile();
  const read = raw.read;
  return typeof read?.day === 'string' && read.bytes && typeof read.bytes === 'object' ? { version: 1, topics, read } : { version: 1, topics };
}

/** `<userData>/eroscripts-scout-frames.json`, empty when there is none (or it can't be read). */
export function readFramesFile(userData) {
  try { return normalizeFramesFile(JSON.parse(fs.readFileSync(path.join(userData, FRAMES_FILE), 'utf8'))); } catch { return emptyFramesFile(); }
}

/** Save the frames file through a temporary one, so npm run scout:report never reads half of it. */
export function writeFramesFile(userData, file) {
  const target = path.join(userData, FRAMES_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file));
  fs.renameSync(tmp, target);
}

/**
 * Frames made for post `id`: its record becomes `{frames: {at, source: '<host>: <video>; …', files, videos,
 * wanted: FRAMES_WANTED}}` (an earlier failure is forgotten).
 */
export function recordFrames(file, id, { source, files, videos = 1, now = Date.now() }) {
  file.topics[id] = { frames: { at: new Date(now).toISOString(), source, files: [...files], videos, wanted: FRAMES_WANTED } };
}

/** A failed try on post `id`: its record becomes `{framesFailed: {at, reason}}`; not tried again for FAILED_RETRY_MS. */
export function recordFramesFailed(file, id, reason, now = Date.now()) {
  file.topics[id] = { framesFailed: { at: new Date(now).toISOString(), reason: String(reason) } };
}

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

/** Count `bytes` read from `host` today (UTC) in the frames file; only hosts with a daily share are kept. */
export function addHostBytes(file, host, bytes, now = Date.now()) {
  if (!(host in HOST_DAY_BYTES) || !(bytes > 0)) return;
  if (file.read?.day !== dayOf(now)) file.read = { day: dayOf(now), bytes: {} };
  file.read.bytes[host] = (Number(file.read.bytes[host]) || 0) + bytes;
}

/** True when today's share of `host` (HOST_DAY_BYTES) is read; a host without one never is. */
export function hostShareUsed(file, host, now = Date.now()) {
  if (!(host in HOST_DAY_BYTES) || file.read?.day !== dayOf(now)) return false;
  return (Number(file.read.bytes[host]) || 0) >= HOST_DAY_BYTES[host];
}

/**
 * The frames folders under `<userData>/scout-frames/eroscripts/` that hold frames: `[{id, files, at}]`, `files`
 * the FRAME_POINTS frames present (in that order), `at` the newest one's time.
 */
export function framesOnDisk(userData) {
  const root = path.join(userData, FRAMES_DIR, 'eroscripts');
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    let files = [];
    let newest = 0;
    try { files = sortFrames(fs.readdirSync(path.join(root, name))); } catch { /* not a folder */ }
    files = files.filter((f) => {
      try {
        const st = fs.statSync(path.join(root, name, f));
        if (!st.isFile() || !st.size) return false;
        newest = Math.max(newest, st.mtimeMs);
        return true;
      } catch { return false; }
    });
    if (files.length) out.push({ id: Number(name), files, at: new Date(newest).toISOString() });
  }
  return out;
}

/**
 * Bring what earlier runs made into the frames file (`file`, changed in place; every `--frames` run starts
 * with this): `frames` / `framesFailed` still on the scan state's records (`state`, only read; a record with
 * both keeps its frames), then every frames folder on disk (`onDisk`, framesOnDisk) as frames from source "".
 * Only posts the file has no record of get one.
 *
 * @returns {{fromState: number, fromDisk: number}} records added from each
 */
export function migrateFrames(file, { state = null, onDisk = [] } = {}) {
  let fromState = 0;
  let fromDisk = 0;
  for (const [id, rec] of Object.entries(state?.topics || {})) {
    if (file.topics[id]) continue;
    if (rec?.frames) file.topics[id] = { frames: rec.frames };
    else if (rec?.framesFailed) file.topics[id] = { framesFailed: rec.framesFailed };
    else continue;
    fromState++;
  }
  for (const { id, files, at } of onDisk) {
    if (file.topics[id] || !files.length) continue;
    file.topics[id] = { frames: { at, source: '', files: [...files] } };
    fromDisk++;
  }
  return { fromState, fromDisk };
}

/** A post's frames folder: `<userData>/scout-frames/eroscripts/<topicId>`. */
export const postFramesDir = (userData, topicId) => path.join(userData, FRAMES_DIR, 'eroscripts', String(Number(topicId)));

// ── Running ffmpeg ──────────────────────────────────────────────────────

/**
 * The default runner: `cmd args` without a shell, killed after `timeoutMs`. Async on purpose: the range
 * proxy ffmpeg reads runs in this process. Resolves `{code, stdout, stderr, timedOut}`.
 */
export function spawnRunner(cmd, args, { timeoutMs = FRAME_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message, timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${cmd}: ${err.message}`, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
  });
}

const lastLine = (s) => String(s || '').trim().split('\n').pop() || '';

/** Remove the frames a run makes (and leftovers of a stopped one) from `dir`, so an earlier try's files can't be mistaken for this one's. */
function clearFrames(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) if (/^(?:\d-)?\d+\.jpg(?:\.\d+\.tmp)?$/.test(n)) fs.rmSync(path.join(dir, n), { force: true });
}

/** A JPEG's `{width, height}` from its frame header (SOF0–SOF3); null when there is none. */
export function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

/** A JPEG this small for its size is one colour (a black fade, an empty title gap): nothing to see. A black 1280×720 frame is ~0.006 bytes a pixel, real frames 0.03 and up. */
export const BLANK_BYTES_PER_PIXEL = 0.012;
/** Where to look instead of a blank frame: this many % of the length later, then earlier. */
export const BLANK_RETRY_SHIFTS = [5, -5];

/** True when a JPEG is blank (BLANK_BYTES_PER_PIXEL). */
export function isBlankFrame(buf) {
  const s = jpegSize(buf);
  return !!s && s.width > 0 && s.height > 0 && buf.length < s.width * s.height * BLANK_BYTES_PER_PIXEL;
}

/** Run one ffmpeg that writes `out` through a temporary file; ok when a non-empty JPEG landed. A blank one (`skipBlank`) isn't kept. */
async function writeOne(run, args, tmp, out, timeoutMs, { skipBlank = false } = {}) {
  const r = await run('ffmpeg', args, { timeoutMs });
  let buf = null;
  try { if (r.code === 0) buf = fs.readFileSync(tmp); } catch { /* no output */ }
  if (!buf?.length) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, why: r.timedOut ? 'timed out' : lastLine(r.stderr) || `ffmpeg exit ${r.code}` };
  }
  if (skipBlank && isBlankFrame(buf)) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, why: 'blank frame' };
  }
  fs.renameSync(tmp, out);
  return { ok: true };
}

/**
 * Frames of a video into `dir`, one at each of `points` (% of its length; `25.jpg`, … for the post's first
 * video, `2-50.jpg` for its second: frameName of `video`), each by its own ffmpeg (frameArgs) with
 * `timeoutMs`. `lengthMs` sets the times; a blank frame is taken again BLANK_RETRY_SHIFTS % later, then
 * earlier. `clear` (default): the folder's earlier frames are removed first. Returns `{files, errors}`: the
 * files made, in order, and why the others weren't.
 */
export async function grabFrames({ input, http = false, headers = null, lengthMs, layout, dir, points = FRAME_POINTS, video = 0, clear = true, run = spawnRunner, timeoutMs = FRAME_TIMEOUT_MS }) {
  fs.mkdirSync(dir, { recursive: true });
  if (clear) clearFrames(dir);
  const files = [];
  const errors = [];
  if (!frameTimes(lengthMs).length) return { files, errors: ['video length unknown'] };
  for (const point of points) {
    const name = frameName(video, point);
    const out = path.join(dir, name);
    const tmp = `${out}.${process.pid}.tmp`;
    let r;
    for (const shift of [0, ...BLANK_RETRY_SHIFTS]) {
      const seekSec = Math.round(lengthMs * (point + shift) / 100) / 1000;
      r = await writeOne(run, frameArgs({ input, seekSec, out: tmp, layout, http, headers }), tmp, out, timeoutMs, { skipBlank: true });
      if (r.ok || r.why !== 'blank frame') break;
    }
    if (r.ok) files.push(name); else errors.push(r.why);
  }
  return { files, errors };
}

/** Still images (`urls`, one per point of `points`) saved as the frames of `dir` (imageArgs). Same parameters and result as grabFrames. */
export async function grabImages({ urls, headers = null, dir, points = FRAME_POINTS, video = 0, clear = true, run = spawnRunner, timeoutMs = FRAME_TIMEOUT_MS }) {
  fs.mkdirSync(dir, { recursive: true });
  if (clear) clearFrames(dir);
  const files = [];
  const errors = [];
  for (const [i, url] of urls.slice(0, points.length).entries()) {
    const name = frameName(video, points[i]);
    const out = path.join(dir, name);
    const tmp = `${out}.${process.pid}.tmp`;
    const r = await writeOne(run, imageArgs({ input: url, out: tmp, headers }), tmp, out, timeoutMs);
    if (r.ok) files.push(name); else errors.push(r.why);
  }
  return { files, errors };
}

// ── Range proxy and readers ─────────────────────────────────────────────

/**
 * A local HTTP server ffmpeg reads a remote file through: `GET`/`HEAD` with `Range: bytes=a-[b]` answered
 * from `open(start, end)` (a Readable, or a promise of one, of those bytes; destroyed when ffmpeg hangs up).
 * Counts what it serves; past `maxBytes` it stops serving (`capped`). The first reader error is kept
 * (`error()`): a MEGA bandwidth limit, an HTTP 403. Resolves `{url, bytes(), capped(), error(), close()}`.
 */
export async function startRangeProxy({ size, open, maxBytes = MAX_POST_BYTES, contentType = 'video/mp4' }) {
  let bytes = 0;
  let capped = false;
  let error = null;
  const live = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || '').trim());
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    const head = { 'Accept-Ranges': 'bytes', 'Content-Type': contentType, 'Content-Length': String(end - start + 1), ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) };
    if (req.method === 'HEAD') { res.writeHead(m ? 206 : 200, head).end(); return; }
    if (capped) { res.writeHead(503).end(); return; }
    Promise.resolve().then(() => open(start, end)).then((stream) => {
      if (res.destroyed || res.writableEnded) { stream.destroy?.(); return; }
      live.add(stream);
      // ffmpeg hung up (it seeks elsewhere, or it's done): stop reading; errors from then on are the abort's.
      let stopped = false;
      const stop = () => { stopped = true; live.delete(stream); stream.destroy?.(); };
      res.on('close', stop);
      stream.on('error', (err) => { if (!stopped) error ||= err; res.destroy(); });
      stream.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) { capped = true; res.destroy(); stop(); }
      });
      res.writeHead(m ? 206 : 200, head);
      stream.pipe(res);
    }, (err) => {
      error ||= err;
      if (!res.headersSent) res.writeHead(502).end(); else res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/video`,
    bytes: () => bytes,
    capped: () => capped,
    error: () => error,
    close: () => new Promise((resolve) => {
      for (const s of live) s.destroy?.();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const httpStatusError = (host, status) => new FrameError(status === 403 && host === 'pixeldrain'
  ? 'pixeldrain: HTTP 403 (hotlink protection; download it by hand)'
  : `${host}: HTTP ${status}`);

/**
 * A file over HTTP read in ranges: the first request (`Range: bytes=0-0`, redirects followed by hand;
 * `sensitive` headers, e.g. the forum session, only to `url`'s own host) gives its size and final URL.
 * A host that ignores ranges is refused (frames would read the whole file). `{size, open(start, end)}`.
 */
export async function httpSource({ url, host, headers = {}, sensitive = {}, fetch = globalThis.fetch, timeoutMs = 30_000 }) {
  const origin = new URL(url).host;
  let u = url;
  let resp = null;
  for (let hop = 0; hop < 6; hop++) {
    const h = { ...headers, ...(new URL(u).host === origin ? sensitive : {}), Range: 'bytes=0-0' };
    resp = await fetch(u, { headers: h, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (resp.status < 300 || resp.status >= 400) break;
    const next = resp.headers.get('location');
    await resp.body?.cancel?.().catch(() => {});
    if (!next) throw new FrameError(`${host}: redirect without a location`);
    u = new URL(next, u).href;
  }
  await resp.body?.cancel?.().catch(() => {});
  if (resp.status !== 206) {
    if (resp.status === 200) throw new FrameError(`${host}: no range requests`);
    throw httpStatusError(host, resp.status);
  }
  const size = Number(/\/(\d+)\s*$/.exec(resp.headers.get('content-range') || '')?.[1]);
  if (!(size > 0)) throw new FrameError(`${host}: size unknown`);
  const final = u;
  const keep = new URL(final).host === origin ? sensitive : {};
  return {
    size,
    async open(start, end) {
      const ac = new AbortController();
      const r = await fetch(final, { headers: { ...headers, ...keep, Range: `bytes=${start}-${end}` }, signal: ac.signal });
      if (!r.body || (r.status !== 206 && !(r.status === 200 && start === 0))) {
        await r.body?.cancel?.().catch(() => {});
        throw httpStatusError(host, r.status);
      }
      const s = Readable.fromWeb(r.body);
      s.on('close', () => ac.abort());
      return s;
    },
  };
}

/** megajs download options for a range: small chunks, two in flight, so little is read past what ffmpeg takes. (Its one-connection mode leaves an unhandled rejection when stopped.) */
export const MEGA_RANGE_OPTIONS = Object.freeze({ maxConnections: 2, initialChunkSize: 256 * 1024, chunkSizeIncrement: 256 * 1024, maxChunkSize: 1024 * 1024 });

/**
 * A MEGA file (`url`, a file link or a folder link and the file's `remote` name) read in ranges:
 * each range is one megajs download (`{start, end}` with MEGA_RANGE_OPTIONS, stopped when ffmpeg hangs up).
 * `File` is megajs's File (injectable). `{size, open}`.
 */
export async function megaSource({ url, remote, File }) {
  const root = File.fromURL(url);
  await root.loadAttributes();
  const find = (n) => {
    for (const c of n.children || []) {
      if (c.directory) { const hit = find(c); if (hit) return hit; } else if (c.name === remote) return c;
    }
    return null;
  };
  const node = root.directory ? find(root) : root;
  if (!node) throw new FrameError(`mega: ${remote} is gone`);
  return { size: node.size, open: (start, end) => megaRange(node, start, end) };
}

/**
 * One range of a MEGA file as a stream of exactly bytes `start`–`end`. MEGA decrypts in 16-byte blocks: asked
 * for a start inside a block, megajs pipes its decrypt stream into a skip stream and hands back only that, so
 * once the reader stops, a chunk still in flight is written to the ended decrypt stream, whose "write after
 * end" error nobody listens to and which ends the process (a `--frames` run, 2026-11-15). So the download
 * starts at the block, this stream drops the bytes before `start`, and megajs's stream always has a listener.
 */
export function megaRange(node, start, end) {
  const from = start - (start % 16);
  const download = node.download({ ...MEGA_RANGE_OPTIONS, start: from, end });
  let skip = start - from;
  const out = new Transform({
    transform(chunk, _enc, done) {
      if (skip >= chunk.length) { skip -= chunk.length; done(); return; }
      const rest = skip ? chunk.subarray(skip) : chunk;
      skip = 0;
      done(null, rest);
    },
  });
  // Errors after the reader stopped are the abort's own; before, they're the reader's.
  download.on('error', (err) => out.destroy(err));
  out.on('close', () => download.destroy?.());
  return download.pipe(out);
}

/**
 * A gofile file (`file`: the scout's record of it, with its `gofileFolder`) read in ranges: `gofile`
 * (gofile-host createGofile) lists its folder again (`fresh`: a file that left it is gone) and gives each range
 * as a download of its guest account (`stream`), at its own pace. `{size, open}`.
 */
export async function gofileSource({ file, gofile }) {
  const { size } = await gofile.fresh(file);
  if (!(size > 0)) throw new FrameError('gofile: size unknown');
  return {
    size,
    async open(start, end) {
      const resp = await gofile.stream(file, { range: `bytes=${start}-${end}` });
      if (resp.status !== 206 && !(resp.status === 200 && start === 0)) {
        await resp.body?.cancel?.().catch(() => {});
        throw new FrameError('gofile: no range requests');
      }
      return Readable.fromWeb(resp.body);
    },
  };
}

/**
 * A reader's error as a failure reason (`<host>: <why>`). MEGA's bandwidth limit stops MEGA for the run, and
 * gofile refusing its listings (or its token generator failing: gofile-host stops itself) gofile.
 */
export function readerFailure(host, err) {
  if (err instanceof FrameError) return err;
  const msg = String(err?.message || err);
  if (/bandwidth limit/i.test(msg)) return new FrameError(`mega: bandwidth limit (${msg.replace(/^.*?:\s*/, '')})`, { stopHost: true });
  const stopHost = host === GOFILE_HOST && /skipped for this run|token generator/.test(msg);
  return new FrameError(msg.startsWith(`${host}:`) ? msg : `${host}: ${msg}`, { stopHost });
}

/**
 * A rule34video video's poster (`preview.jpg`, up to 1920×1080), from the id in its page URL
 * (`/video/<id>/<slug>/`): a static file under `/contents/videos_screenshots/<id rounded down to 1000>/<id>/`,
 * served without the page (which rate-limits with HTTP 403). Null for any other URL.
 */
export function rule34videoPoster(url) {
  const id = Number(/^https:\/\/(?:www\.)?rule34video\.com\/video\/(\d+)(?:[/?#]|$)/.exec(url || '')?.[1]);
  if (!(id > 0)) return null;
  return `https://rule34video.com/contents/videos_screenshots/${Math.floor(id / 1000) * 1000}/${id}/preview.jpg`;
}

/**
 * Frames for one post, into `dir`: each of its videos with a free source (frameSources) gives its share
 * (frameShares: five of one video, three and two of two, one each of five), and when that leaves the post
 * short of FRAMES_WANTED (a video that can't be read), the videos that gave theirs give more. `have`: the
 * frame files the post has already (a post read again, wantsMoreFrames): a video that has its share isn't
 * read, one short of it is read only at the points it lacks (morePoints), and nothing is removed; without
 * them the folder's earlier frames are cleared first.
 *
 * `deps`: `fetch`, `File` (megajs), `rule34video` (stream-hosts createRule34video: `page(url)`), `pmvhaven`
 * (stream-hosts createPmvhaven: `fresh(file)`), `ytdlp` (`{hanime1, iwara}`: ytdlp-hosts createYtDlpSite,
 * `formats(url)`), `gofile` (gofile-host createGofile: `fresh`, `stream`), `slr` (slr-host createSlr:
 * `scene(id)`), `forumHeaders` (the session, forum host only), `stopped` (hosts not to read now: anything
 * with `has(host)`), `run` (spawnRunner), `timeoutMs`, `maxBytes`.
 *
 * Resolves `{files, source, bytes, read, videos, stopHosts, error}`: every frame file of the post in card
 * order (sortFrames), what was read now (`source` '' when nothing was; `read` bytes per host), how many of
 * its videos were tried, the hosts whose allowance ran out, and the first failure (null when none);
 * `{skip: host}` when the post has no free source. Throws the first FrameError (with `stopHosts`) when the
 * post has no frame at all. A rule34video video whose frames can't be read (its page answers 403 when
 * rate-limited, a dead link) gets its poster instead (rule34videoPoster), as one frame; the failure is its
 * video's only when the poster can't be saved either.
 */
export async function postFrames(c, dir, deps, { have = [] } = {}) {
  const plans = frameSources(c);
  if (!plans.length) return { skip: frameSource(c).skip };
  fs.mkdirSync(dir, { recursive: true });
  const had = sortFrames(have);
  if (!had.length) clearFrames(dir);
  const shares = frameShares(plans.length);
  const files = plans.map((_, i) => had.filter((f) => frameVideo(f) === i));
  const sources = [];
  const read = {};
  const stopHosts = new Set();
  let error = null;
  let videos = 0;
  const off = (host) => stopHosts.has(host) || !!deps.stopped?.has(host);
  const take = async (i, points) => {
    const plan = plans[i];
    try {
      const r = await sourceFrames(plan, dir, deps, { video: i, points });
      files[i] = sortFrames([...files[i], ...r.files]);
      sources.push(r.source);
      if (r.bytes) read[plan.host] = (read[plan.host] || 0) + r.bytes;
      if (r.stopHost) stopHosts.add(plan.host);
    } catch (err) {
      const failure = readerFailure(plan.host, err);
      error ||= failure;
      if (failure.stopHost) stopHosts.add(plan.host);
    }
  };
  const lacking = (i, n) => morePoints(files[i].map(framePoint), n);
  for (const [i, plan] of plans.entries()) {
    if (files[i].length < shares[i]) {
      if (off(plan.host)) continue;
      await take(i, lacking(i, shares[i]));
    }
    videos++;
  }
  const count = () => files.reduce((n, f) => n + f.length, 0);
  for (const [i, plan] of plans.entries()) {
    const short = FRAMES_WANTED - count();
    if (short <= 0) break;
    if (files[i].length < shares[i] || off(plan.host)) continue;
    const points = lacking(i, files[i].length + short);
    if (points.length) await take(i, points);
  }
  if (!count()) throw Object.assign(error || new FrameError(`${plans[0].host}: left for a later run`, { stopHost: true }), { stopHosts: [...stopHosts] });
  return {
    files: files.flat(), source: sources.join('; '), bytes: Object.values(read).reduce((n, b) => n + b, 0), read, videos,
    stopHosts: [...stopHosts], error: error ? error.reason : null,
  };
}

/** The frames of one source at `at.points`, as the post's video number `at.video`; a rule34video video that can't be read gives its poster. */
async function sourceFrames(plan, dir, deps, at) {
  if (plan.kind !== 'rule34video') return videoFrames(plan, dir, deps, at);
  try {
    return await videoFrames(plan, dir, deps, at);
  } catch (err) {
    const poster = rule34videoPoster(plan.url);
    if (!poster) throw err;
    const { run = spawnRunner, timeoutMs = FRAME_TIMEOUT_MS } = deps;
    const r = await grabImages({ urls: [poster], headers: { ...RULE34VIDEO_HEADERS }, dir, points: at.points.slice(0, 1), video: at.video, clear: false, run, timeoutMs });
    if (!r.files.length) throw err;
    const why = err instanceof FrameError ? err.reason : String(err?.message || err);
    return { files: r.files, source: `${plan.host}: ${plan.name} (poster; frames failed: ${why})`, bytes: null };
  }
}

/** sourceFrames for a planned source (frameSource, not skipped). */
async function videoFrames(plan, dir, deps, { video, points }) {
  const { fetch = globalThis.fetch, run = spawnRunner, timeoutMs = FRAME_TIMEOUT_MS, maxBytes = MAX_POST_BYTES } = deps;
  let source = `${plan.host}: ${plan.name}`;
  if (plan.kind === 'vrbangers-gallery') {
    const resp = await fetch(plan.url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!resp.ok) { await resp.body?.cancel?.().catch(() => {}); throw new FrameError(`vrbangers: HTTP ${resp.status} for the scene page`); }
    const slug = plan.slug || /\/video\/([^/?#]+)/.exec(plan.url)?.[1] || '';
    const urls = vrbangersPageImages(await resp.text(), slug, points);
    if (!urls.length) throw new FrameError('vrbangers: no gallery images on the scene page');
    const r = await grabImages({ urls, headers: { 'User-Agent': UA }, dir, points, video, clear: false, run, timeoutMs });
    if (!r.files.length) throw new FrameError(`vrbangers: ${r.errors[0] || 'no image saved'}`);
    return { files: r.files, source: `${source} (scene page stills)`, bytes: null };
  }
  let reader;
  let lengthMs = plan.lengthMs;
  try {
    if (plan.kind === 'http') {
      reader = await httpSource({ url: plan.url, host: plan.host, headers: { 'User-Agent': UA }, sensitive: plan.forum ? deps.forumHeaders || {} : {}, fetch });
    } else if (plan.kind === 'rule34video') {
      const page = await deps.rule34video.page(plan.url);
      const v = pickVariant(page.variants, { minHeight: minHeightFor(plan.layout) });
      if (!v) throw new FrameError('rule34video: no playable quality on the page');
      if (page.durationSec) lengthMs = Math.round(page.durationSec * 1000);
      source += ` (${v.height}p)`;
      reader = await httpSource({ url: v.direct, host: plan.host, headers: { ...RULE34VIDEO_HEADERS }, fetch });
    } else if (plan.kind === 'pmvhaven') {
      const v = await deps.pmvhaven.fresh({ url: plan.url, pmvhavenId: plan.id });
      if (v.durationSec) lengthMs = Math.round(v.durationSec * 1000);
      reader = await httpSource({ url: v.direct, host: plan.host, headers: { 'User-Agent': UA }, fetch });
    } else if (plan.kind === 'ytdlp') {
      // The lowest quality that names a height worth reading; else the first file (iwara's `Source`, the upload).
      const formats = await deps.ytdlp[plan.host].formats(plan.url);
      const f = pickVariant(formats, { minHeight: minHeightFor(plan.layout) }) || formats[0];
      if (!f) throw new FrameError(`${plan.host}: no direct video file on the page`);
      if (f.height) source += ` (${f.height}p)`;
      reader = await httpSource({ url: f.url, host: plan.host, headers: f.headers, fetch });
    } else if (plan.kind === 'gofile') {
      reader = await gofileSource({ file: plan.file, gofile: deps.gofile });
    } else if (plan.kind === 'mega') {
      reader = await megaSource({ url: plan.url, remote: plan.remote, File: deps.File });
    } else if (plan.kind === 'slr-trailer') {
      const scene = await deps.slr.scene(plan.sceneId);
      if (!scene) throw new FrameError('slr: scene not found');
      const t = slrTrailer(scene, { minHeight: minHeightFor(plan.layout) });
      if (!t) throw new FrameError('slr: no free trailer');
      source += ` (${t.kind}${t.height ? ` ${t.height}p` : ''})`;
      reader = await httpSource({ url: t.url, host: plan.host, headers: { 'User-Agent': SLR_UA }, fetch });
    }
  } catch (err) {
    throw readerFailure(plan.host, err);
  }
  const proxy = await startRangeProxy({ size: reader.size, open: reader.open, maxBytes });
  try {
    let layout = plan.layout;
    if (!lengthMs || !layout) {
      const p = parseProbe((await run('ffprobe', probeArgs({ input: proxy.url, http: true }), { timeoutMs })).stdout);
      lengthMs ||= p.lengthMs;
      layout ||= p.width && p.height ? layoutFromSize(p.width, p.height) : 'mono';
    }
    if (!lengthMs) throw proxy.error() ? readerFailure(plan.host, proxy.error()) : new FrameError(`${plan.host}: video length unknown`);
    const r = await grabFrames({ input: proxy.url, http: true, lengthMs, layout, dir, points, video, clear: false, run, timeoutMs });
    if (!r.files.length) {
      if (proxy.error()) throw readerFailure(plan.host, proxy.error());
      if (proxy.capped()) throw new FrameError(`${plan.host}: read cap (${Math.round(maxBytes / 1048576)} MB) reached`);
      throw new FrameError(`${plan.host}: ${r.errors[0] || 'no frame'}`);
    }
    // Some frames came out before the host stopped serving (MEGA's bandwidth limit): keep them, skip the host from here.
    const err = proxy.error();
    return { files: r.files, source, bytes: proxy.bytes(), stopHost: !!err && readerFailure(plan.host, err).stopHost };
  } finally {
    await proxy.close();
  }
}

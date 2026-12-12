// hanime1.me and iwara.tv videos a post links (`hanime1.me/watch?v=<n>`,
// `iwara.tv/video/<id>/<slug>`), read and downloaded with yt-dlp
// impersonating Chrome: both sites sit behind Cloudflare, which turns plain
// fetch away (docs/download-hosts/video-sites.md). yt-dlp must be on PATH
// with curl_cffi (`yt-dlp --list-impersonate-targets`; Homebrew's has it).
// Used by npm run eroscripts:scout (scripts/eroscripts-scout.mjs): the scan
// reads each link (`yt-dlp --impersonate chrome -J`), takes the best direct
// file within the caps (FLAT_MAX_HEIGHT / VR_MAX_HEIGHT,
// shared/content-preferences.js) and asks ffprobe for that file's length,
// frame height and size (neither site's metadata gives them; nothing is
// downloaded), so the post's scripts pair with it by length like a
// rule34video page; --fetch reads the link again, checks the length, and has
// yt-dlp download that same file.
//
// One pacer per site: its yt-dlp runs and ffprobe reads start at least
// YTDLP_SITE_INTERVAL_MS apart. The pure parts (links, formats, errors,
// files) are exported for the tests; createYtDlpSite takes the yt-dlp runner
// and the probe as fakes there.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createPacer } from './eroscripts-sync-lib.mjs';
import { downloadFits, streamTitle } from './stream-hosts.mjs';
import { runYtDlp } from './pornhub-host.mjs';

export const HANIME1_HOST = 'hanime1';
export const IWARA_HOST = 'iwara';
/** Least time between two requests to one of these sites (a yt-dlp run, an ffprobe read, a download's start). */
export const YTDLP_SITE_INTERVAL_MS = 1000;

// ── Links ───────────────────────────────────────────────────────────────

const HANIME1_PAGE = /^https?:\/\/(?:www\.)?hanime1\.me\/watch\?(?:[^#]*&)?v=(\d+)(?=[&#]|$)/i;
// The site since 2022 (`www.iwara.tv/video/<id>/<slug>`) and its old address (`ecchi.iwara.tv/videos/<id>`).
const IWARA_PAGE = /^https?:\/\/(?:www\.|ecchi\.)?iwara\.tv\/videos?\/([A-Za-z0-9]+)(?:\/([^/?#]*))?(?=[/?#]|$)/i;

/** The video number of a hanime1.me watch page, else null. */
export function hanime1Id(href) {
  return (HANIME1_PAGE.exec(String(href || '')) || [])[1] || null;
}

/** The video id of an iwara.tv video page (ids are case-sensitive), else null. */
export function iwaraId(href) {
  return (IWARA_PAGE.exec(String(href || '')) || [])[1] || null;
}

/**
 * The hanime1.me videos among a post's links, as
 * `https://hanime1.me/watch?v=<n>` (playlist and sort parameters and the
 * fragment dropped), one per video, in link order. Search, preview and
 * comic pages aren't videos.
 */
export function hanime1Links(hrefs) {
  const ids = new Set();
  for (const href of hrefs || []) {
    const id = hanime1Id(href);
    if (id) ids.add(id);
  }
  return [...ids].map((id) => `https://hanime1.me/watch?v=${id}`);
}

/**
 * The iwara.tv videos among a post's links, as
 * `https://www.iwara.tv/video/<id>[/<slug>]` (query and fragment dropped),
 * one per video id, in link order. Profile, playlist and search pages
 * aren't videos.
 */
export function iwaraLinks(hrefs) {
  const byId = new Map();
  for (const href of hrefs || []) {
    const m = IWARA_PAGE.exec(String(href || ''));
    if (m && !byId.has(m[1])) byId.set(m[1], `https://www.iwara.tv/video/${m[1]}${m[2] ? `/${m[2]}` : ''}`);
  }
  return [...byId.values()];
}

/** Per site: the video id of a page, and its page title as a video title (hanime1's ends in the site's name). */
const SITES = {
  [HANIME1_HOST]: { id: hanime1Id, title: (t) => t.replace(/\s*-\s*Hanime1\.me(?:\s*\(\d+\))?\s*$/i, '') },
  [IWARA_HOST]: { id: iwaraId, title: (t) => t },
};

// ── yt-dlp ──────────────────────────────────────────────────────────────

/** Arguments for the metadata read. */
export const infoArgs = (url) => ['--impersonate', 'chrome', '-J', '--no-playlist', '--no-warnings', url];

/**
 * Arguments for the download of format `formatId` of the metadata given on
 * stdin (the read just made: the same signed links, no second page read)
 * to `out`, from scratch: yt-dlp writes `<out>.part` while it downloads and
 * renames it to `out` when the file is whole.
 */
export const downloadArgs = (formatId, out) => [
  '--impersonate', 'chrome', '--no-warnings', '--no-progress', '--no-continue', '--force-overwrites',
  '--load-info-json', '-', '-f', String(formatId), '-o', out.replace(/%/g, '%%'),
];

/** The height a format names: its `height`, else its link's (`…-1080p.mp4`, hanime1), else 0 (iwara's `Source`, the original upload). */
function namedHeight(f) {
  return Number(f.height) || Number((/[-_](\d{3,4})p\.[a-z0-9]+(?:[?#]|$)/i.exec(f.url || '') || [])[1]) || 0;
}

/**
 * A video's direct files to try, best first: `[{id, url, headers,
 * height}]` from yt-dlp's formats. Only plain http(s) files (their length
 * and size can be read without downloading, and they download straight into
 * the `.part`); previews, audio and anything named higher than `cap` are
 * left out. A format that names no height (the original upload) goes first:
 * the probe decides whether it fits.
 */
export function directFormats(info, cap) {
  return (info?.formats || [])
    .filter((f) => f && /^https?$/.test(f.protocol || '') && /^https?:\/\//.test(f.url || '') && f.vcodec !== 'none' && !/preview/i.test(f.format_id || ''))
    .map((f) => ({ id: String(f.format_id), url: f.url, headers: f.http_headers || {}, height: namedHeight(f) }))
    .filter((f) => f.height <= cap)
    .sort((a, b) => (a.height === 0) === (b.height === 0) ? b.height - a.height : a.height === 0 ? -1 : 1);
}

/** yt-dlp's hint how to pass an account, appended to its login errors. */
const ACCOUNT_HINT = /\.?\s*Use --cookies.*$/;
/** The host refused or failed for now (Cloudflare, rate limit, server error): worth another try. */
const TRANSIENT = /HTTP Error (?!404|410)\d{3}|timed out|temporar/i;
/** The video needs an account we don't have (iwara: private, or hidden from guests). */
const LOGIN = /\blog ?in\b|\bprivate\b|--cookies|\bmembers?[- ]only\b/i;
/** The video is gone for good, or the page holds no video (hanime1 through yt-dlp's generic reader). */
const GONE = /\bremoved\b|\bdeleted\b|does not exist|no longer available|unplayable|HTTP Error 404|HTTP Error 410|Unsupported URL/i;

/**
 * An Error for a failed yt-dlp run on `host`. `status` 401 when the video
 * needs a login or is private (`… needs a login …`), 404 when it is gone
 * (`… is gone …`): both final, so the scan doesn't wait for the site and
 * the fetch gives the scene up (lib.permanentFailure). Anything else (a
 * Cloudflare 403, a server error, no impersonation) has no status.
 */
export function siteError(host, stderr, url) {
  const text = String(stderr || '');
  const line = (text.split('\n').map((l) => l.trim()).filter((l) => /^ERROR:/.test(l)).pop() || text.trim().split('\n').pop() || 'yt-dlp failed')
    .replace(/^ERROR:\s*/, '');
  const why = line.replace(ACCOUNT_HINT, '').slice(0, 160);
  if (TRANSIENT.test(line)) return new Error(`${host}: ${why} (${url})`);
  if (LOGIN.test(line)) return Object.assign(new Error(`${host}: needs a login (${why}): ${url}`), { status: 401 });
  if (GONE.test(line)) return Object.assign(new Error(`${host}: video is gone (${why}): ${url}`), { status: 404 });
  return new Error(`${host}: ${why} (${url})`);
}

/**
 * What ffprobe reads of a direct video link without downloading it (a few
 * range requests): `{durationSec, height, size}`, each 0 when it can't
 * tell. `headers`: the request headers yt-dlp gives for the link (hanime1's
 * CDN wants its Referer).
 */
export function probeDirect(url, headers = {}, { bin = 'ffprobe', timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    const child = spawn(bin, [
      '-v', 'error', ...(lines ? ['-headers', lines] : []),
      '-show_entries', 'format=duration,size:stream=codec_type,height', '-of', 'json', url,
    ], { stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => reject(err.code === 'ENOENT' ? new Error('ffprobe not found on PATH (brew install ffmpeg)') : err));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe: ${stderr.trim().split('\n').pop() || `exit ${code}`}`));
      let j;
      try { j = JSON.parse(stdout); } catch { return reject(new Error('ffprobe: unreadable answer')); }
      const video = (j.streams || []).find((s) => s.codec_type === 'video');
      resolve({ durationSec: Number(j.format?.duration) || 0, height: Number(video?.height) || 0, size: Number(j.format?.size) || 0 });
    });
  });
}

/**
 * The pseudo video file of a video read by createYtDlpSite's `info`:
 * `{name: '<title> <height>p.mp4', size, host, url, title, height, duration}`.
 */
export function siteFile(host, url, info) {
  const base = streamTitle(info.title) || `${host} ${SITES[host].id(url) || ''}`.trim();
  return {
    name: `${base} ${info.height}p.mp4`, size: info.size || 0, host, url, title: info.title,
    height: info.height, duration: info.durationSec ?? null,
  };
}

/**
 * hanime1 or iwara (`host`) through yt-dlp; `run(args, {input})` and
 * `probe(url, headers)` injectable for tests, `now` / `sleep` for the pacer:
 * - `info(url, cap)`: the video read now: `{title, durationSec, height,
 *   size, formatId, json}`, the best direct file whose probed height is within
 *   `cap` (`json`: yt-dlp's metadata, for the download). Errors: siteError; no
 *   direct file within the cap: `status` 404.
 * - `formats(url)`: the video's direct files as yt-dlp lists them now
 *   (directFormats, any height: `[{id, url, headers, height}]`), nothing
 *   probed: what the swipe deck's frames are read from (scripts/scout-frames.mjs).
 * - `files(url, {cap})`: its pseudo file (siteFile) in a one-item list.
 * - `download(file, tmp, {cap, scriptMs, videoSeconds})`: the video read
 *   again (gone or login → error; length not the script's → error), then
 *   yt-dlp downloads that file into `tmp` (the scout's `<name>.part`: yt-dlp
 *   is given the name without `.part` and adds it itself while it writes,
 *   so the unfinished file is `tmp` all along); its size must be the probed
 *   one and its length (`videoSeconds`, ffprobe) the script's. The caller
 *   removes `tmp` when this throws.
 */
export function createYtDlpSite(host, { run = runYtDlp, probe = probeDirect, now, sleep, intervalMs = YTDLP_SITE_INTERVAL_MS } = {}) {
  const site = SITES[host];
  if (!site) throw new Error(`unknown yt-dlp site ${host}`);
  const pacer = createPacer({ intervalMs, now, sleep });
  /** The page read now with yt-dlp: `{meta, json}` (its metadata, parsed and as text). */
  async function read(url) {
    await pacer.wait();
    const r = await run(infoArgs(url));
    if (r.code !== 0) throw siteError(host, r.stderr, url);
    const meta = JSON.parse(r.stdout);
    if (!meta || meta._type === 'playlist' || meta.is_live) throw Object.assign(new Error(`${host}: not a single video (${url})`), { status: 404 });
    return { meta, json: r.stdout };
  }
  async function info(url, cap) {
    const { meta, json } = await read(url);
    for (const f of directFormats(meta, cap)) {
      await pacer.wait();
      const p = await probe(f.url, f.headers);
      if (!p.height) throw new Error(`${host}: format ${f.id} isn't a readable video (${url})`);
      if (p.height > cap) continue;
      return {
        title: site.title(String(meta.title || '')).trim(), durationSec: p.durationSec || Number(meta.duration) || null,
        height: p.height, size: p.size, formatId: f.id, json,
      };
    }
    throw Object.assign(new Error(`${host}: no direct video file up to ${cap}p (${url})`), { status: 404 });
  }
  return {
    info,
    async formats(url) {
      return directFormats((await read(url)).meta, Infinity);
    },
    async files(url, { cap }) {
      return [siteFile(host, url, await info(url, cap))];
    },
    async download(file, tmp, { cap, scriptMs = null, videoSeconds = null }) {
      const fresh = await info(file.url, cap);
      const want = scriptMs || (file.duration ? file.duration * 1000 : null);
      if (want && fresh.durationSec && !downloadFits(fresh.durationSec, want)) {
        throw new Error(`${host}: video ${Math.round(fresh.durationSec)} s, script ${Math.round(want / 1000)} s; not this scene's video`);
      }
      const out = tmp.replace(/\.part$/, '');
      await pacer.wait();
      const r = await run(downloadArgs(fresh.formatId, out), { input: fresh.json });
      if (r.code !== 0) throw siteError(host, r.stderr, file.url);
      if (!fs.existsSync(out)) throw new Error(`${host}: yt-dlp left no file (${file.url})`);
      if (out !== tmp) fs.renameSync(out, tmp);
      const size = fs.statSync(tmp).size;
      if (fresh.size && size !== fresh.size) throw new Error(`${host}: size ${size} ≠ ${fresh.size}`);
      if (videoSeconds) {
        const got = videoSeconds(tmp);
        if (!got) throw new Error(`${host}: the download isn't a readable video (ffprobe)`);
        if (want && !downloadFits(got, want)) throw new Error(`${host}: downloaded video ${Math.round(got)} s, script ${Math.round(want / 1000)} s; not this scene's video`);
      }
    },
  };
}

#!/usr/bin/env node
// npm run eroscripts:scout — find free EroScripts posts worth adding, then
// download them into the library's EroScripts folder.
//
//   npm run eroscripts:scout                 scan new posts (+ a little backfill) → <userData>/eroscripts-scout.json
//   npm run eroscripts:scout -- --fetch      download the saved list (--parallel N: N scenes at once; each keeps
//                                            the library drive's minimum free space, scripts/disk-space.mjs)
//   npm run eroscripts:scout -- --retitle    rename fetched scenes to `Artist - Title (metadata)`
//   npm run eroscripts:scout -- --manual-list  write ~/Downloads/download-for-fs.txt: files to download by hand
//                                            (--auto: only posts swiped right / wanted; the hourly job runs this)
//   npm run eroscripts:scout -- --status     backfill progress and the waiting list, offline
//   npm run eroscripts:scout -- --titles     title, author, dates, images for posts judged before verdicts kept them, and
//                                            the waiting posts' script previews (length, heat strip)
//   npm run eroscripts:scout -- --daily      scan, then download the waiting
//                                            posts swiped right in npm run scout:report (or wanted on the Creators site)
//   npm run eroscripts:scout -- --frames     frames of unswiped waiting posts' videos for the swipe deck (scripts/scout-frames.mjs)
//   vrbangers.com scenes a post links come from the paid account (scripts/vrbangers-host.mjs)
//   SexLikeReal scenes a post links (or, for a post naming SLR without a video, SLR's scene search finds by
//   title and script length) come from the user's SLR account (scripts/slr-host.mjs; npm run slr:scout -- --login),
//   only with --slr: the weekly npm run slr:scout -- --fetch hands them over post by post (account quota)
//   a script set the first post leaves without a video takes one linked in a reply: the author's replies first,
//   then others' when the video names the script or fits its length (lib.judgePost; up to lib.REPLY_CAP replies)
//
// Rules and ranking: scripts/eroscripts-scout-lib.mjs (no sex rule, the
// ranking decides; monster, feet and 2D hentai posts
// rank lower). Scenes land in the library's EroScripts folder,
// `<library parent>/EroScripts/<creator>/<Artist - Title (metadata)>/`, with an
// `eroscripts.json` sidecar. Single-axis scenes get generated twist / roll / pitch companions
// (scripts/upgrade-multi-axis.mjs). The EroScripts folder is a library
// source, so the scenes show in the library, the web remote and HereSphere;
// config.json is written (to add the source) only while the app is closed. MEGA's used-up free bandwidth and the
// pixeldrain files that need a CAPTCHA (HTTP 403) are remembered in <userData>/eroscripts-scout-hosts.json (no
// MEGA download until it resets; a pixeldrain mark is removed once that file is downloaded); a scene whose file
// is gone, broken or the wrong video is recorded as rejected (gone / broken / wrong-video) and not fetched again.
//
// Exit codes: 0 done, 1 error, 2 rate limited / downloads left after the
// last pass / downloads left for lack of disk space / SLR download quota used up / app running (--retitle) / another
// scout run doing the same kind of work (one lock per kind: scan, downloads,
// frames; lib.SCOUT_LOCKS), 3 not logged in / session expired (EroScripts,
// VRBangers, or SexLikeReal when its scenes were all that was left to do).

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

// shared/*.js is ESM inside a CommonJS package. Re-exec once so Node does
// not print MODULE_TYPELESS_PACKAGE_JSON on every run.
if (!process.execArgv.includes('--disable-warning=MODULE_TYPELESS_PACKAGE_JSON')) {
  const relaunch = spawnSync(process.execPath, [
    '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    ...process.argv.slice(1),
  ], { stdio: 'inherit' });
  process.exit(relaunch.status ?? 1);
}

const lib = await import('./eroscripts-scout-lib.mjs');
const { appRunning, applyMoves, dedupeAfterFetch, downloadFolder, ensureLibrarySource, librarySources, libraryState, readConfig, removeIfEmpty, walk, writeAtomic } = await import('./discovery-io.mjs');
const { createPacer, parseInterval, RateLimitedError, SessionExpiredError } = await import('./eroscripts-sync-lib.mjs');
const { defaultUserDataDir, describeHolder, releasePidLock, takePidLock } = await import('./host-env.mjs');
const live = await import('./scout-live.mjs');
const streams = await import('./stream-hosts.mjs');
const vrbHost = await import('./vrbangers-host.mjs');
const { DEFAULT_CREDENTIALS: VRB_CREDENTIALS, LoginError } = await import('./vrbangers-browser.mjs');
const { redactUrl } = await import('./vrbangers-lib.mjs');
const slrHost = await import('./slr-host.mjs');
const frames = await import('./scout-frames.mjs');
const prefs = await import('../shared/content-preferences.js');
const disk = await import('./disk-space.mjs');
const require = createRequire(import.meta.url);
const rejectedVideos = require('../shared/rejected-videos.js');
const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// One per run: every rule34video request goes through its pacing (≥ 400 ms apart, 60 s after a 429).
const rule34video = streams.createRule34video();
// One per run: pmvhaven.com API reads and downloads, ≥ 1 s apart.
const pmvhaven = streams.createPmvhaven();
const phHost = await import('./pornhub-host.mjs');
// Pornhub links: metadata and download through yt-dlp (scripts/pornhub-host.mjs).
const pornhub = phHost.createPornhub();
const ytSites = await import('./ytdlp-hosts.mjs');
// hanime1.me and iwara.tv links: metadata and download through yt-dlp impersonating Chrome, ≥ 1 s apart per site (scripts/ytdlp-hosts.mjs).
const hanime1 = ytSites.createYtDlpSite(ytSites.HANIME1_HOST);
const iwara = ytSites.createYtDlpSite(ytSites.IWARA_HOST);
/** The hosts read through yt-dlp: `[host, site, the video links among a post's hrefs, its address]`. */
const YT_DLP_HOSTS = [
  [phHost.PORNHUB_HOST, pornhub, phHost.pornhubLinks, 'pornhub.com'],
  [ytSites.HANIME1_HOST, hanime1, ytSites.hanime1Links, 'hanime1.me'],
  [ytSites.IWARA_HOST, iwara, ytSites.iwaraLinks, 'iwara.tv'],
];
const gofileHost = await import('./gofile-host.mjs');
/** The height cap a post's videos are downloaded within (content-preferences videoCaps). */
const heightCap = (vr) => (vr ? prefs.VR_MAX_HEIGHT : prefs.FLAT_MAX_HEIGHT);
// Set in main (it needs the data folder and the credentials file): vrbangers.com reads, and Chrome for --fetch.
let vrbangers = null;
// Set in main (it needs the data folder, which holds the SLR session): sexlikereal.com reads and downloads.
let slr = null;
// Set in main (it needs the data folder, which holds the guest account): gofile.io listings and downloads, ≥ 1 s apart.
let gofile = null;
const FOLDER = 'EroScripts';
const DOWNLOADS = path.join(os.homedir(), 'Downloads');

const USAGE = `Usage: npm run eroscripts:scout -- [options]
Scan (default; only posts not judged yet, see <userData>/eroscripts-scout-state.json):
  --pages N              most pages of new posts on the multi-axis feed (30 posts each, default 6)
  --anim-pages N         most pages of new posts on each other tag feed (${prefs.FEED_TAGS.filter((f) => f !== 'multi-axis').join(', ')}; default 3)
  --backfill N           older pages to read per feed, continuing from the last run (default 2; 0 = none)
  --feeds a,b            only these feeds (${prefs.FEED_TAGS.join(', ')}; default all), or the search feed
                         ${Object.keys(prefs.SEARCH_FEEDS).join(', ')} (Free Scripts first posts naming it; not in the default)
  --since YYYY-MM-DD     backfill only down to posts last active on that date; a feed that gets there
                         isn't backfilled again unless a later run passes an earlier date
                         (without it: ${Object.entries(prefs.FEED_BACKFILL_SINCE).map(([f, d]) => `${f} stops at ${d}`).join(', ')}, the others go to their end)
  --full                 judge every listed post again, not only new ones
  --rejudge v1,v2        no listing: judge again every post with one of these verdicts (e.g. no-video) that was
                         judged under older rules (feeds only judge those again when they list them)
  --top N                candidates to print (default 40)
Pick:
  --add 1,2,3            judge these post ids and put them on the list: only the exclusions,
                         posts the library has or the user turned down, and library duplicates count (the
                         live-not-POV rule doesn't); single-axis scenes get generated axes
Download:
  --fetch                download the saved list (hand-made twist first) into the EroScripts library folder;
                         any length (a swiped scene is wanted); skips scenes rejected in the app (${prefs.DELETE_AT_OR_BELOW} stars or lower)
                         and waiting posts that break the content rules
  --ids 1,2,3            only these post ids (also with --frames)
  --auto                 only the posts swiped right in npm run scout:report (<userData>/${lib.SWIPES_FILE}) or wanted
                         on the Creators site (<userData>/${lib.CREATOR_SWIPES_FILE}: "eroscripts:<id>" posts
                         marked want; missing or unreadable: none), whatever their score or axes
  --parallel N           download up to N scenes at once (default 1; 1–${lib.MAX_PARALLEL}). Each host has its own limit so
                         none takes every slot: ${Object.entries(lib.HOST_SLOTS).filter(([h]) => h !== 'local').map(([h, n]) => `${h} ${n}`).join(', ')};
                         one scene folder is never written by two at once. Each scene prints a start and an end line.
                         Disk space (every download, also without --parallel): a video or archive starts only when
                         the library drive keeps ${prefs.DISK.minFreePercent}% of its size free after it (content-preferences.json disk.minFreePercent),
                         counting the downloads still running; else it's left for later and the next one is tried
                         (exit 2). Scripts aren't checked.
                         MEGA's free bandwidth used up ("Bandwidth limit reached"): no MEGA scene starts until it
                         resets (<userData>/eroscripts-scout-hosts.json, also in later runs); they're left for later
                         (exit 2). A scene whose file is gone (MEGA, HTTP 404/410), broken (MEGA MAC check, an archive
                         that can't be unpacked) or the wrong video (length vs script) is recorded as rejected
                         (<userData>/eroscripts-scout-rejected.json, reason gone / broken / wrong-video) and not tried again
  --passes N             repeat the queue until no failures, at most N times (default 1)
  --wait 1h              pause between passes (default 1h; also 90m, 3d)
  --dry-run              list what would be downloaded (or, with --retitle, renamed)
                         Files saved by hand (any host) are taken from --manual-dir or ~/Downloads first.
                         Videos on rule34video.com are read from their pages (paced, ≥ 400 ms apart), those on
                         pmvhaven.com from its API (≥ 1 s apart); both must fit the main script's length (checked
                         again with ffprobe; needs ffprobe on PATH).
                         Pornhub videos (view_video.php?viewkey=…) come through yt-dlp (on PATH; brew install yt-dlp):
                         the best quality within the caps, merged into an mp4, length checked like rule34video's;
                         with --dry-run their metadata is read instead. No yt-dlp: Pornhub links are skipped
                         hanime1.me (watch?v=…) and iwara.tv (video/<id>) videos come through yt-dlp impersonating
                         Chrome (needs curl_cffi: yt-dlp --list-impersonate-targets), ≥ 1 s apart per site: the best
                         direct file within the caps, its length and size read with ffprobe and checked like
                         rule34video's; a private video or one that needs a login is given up (rejected as gone)
                         gofile.io folders (gofile.io/d/<code>) are listed as a guest (<userData>/${gofileHost.GOFILE_TOKEN_FILE};
                         gofile's own token script is fetched each run), ≥ 1 s apart, and their files paired by name
                         like MEGA's; with --dry-run each video is listed again and asked for 1 byte
                         vrbangers.com scenes come from the paid account through headless Google Chrome (logged in
                         once per pass; ≤ 8K, the planned file); with --dry-run the signed link is resolved and
                         probed for 1 byte instead
                         SexLikeReal scenes (only with --slr) come from the SLR account (<userData>/slr-session.json,
                         saved by npm run slr:scout -- --login): one of its video downloads each (35 per rolling 7
                         days; none left: SLR scenes wait, exit 2), the encode within the caps, never the trailer;
                         not logged in: SLR scenes are skipped (exit 3 when nothing else was done). With
                         --dry-run: the quota, the download type, its size and the target folder, no download
  --slr                  take SexLikeReal scenes too. Without it --fetch (also --auto, --ids, --dry-run, --daily's
                         fetch) and --manual-list leave them out and print how many: each costs one of the account's
                         weekly downloads, so the weekly npm run slr:scout -- --fetch hands them over in the user's
                         order, one post at a time (eroscripts:scout --fetch --ids <id> --slr)
  --vrb-credentials <f>  VRBangers account file (default: ${VRB_CREDENTIALS}; lines "Username: …", "password: …")
By hand (pixeldrain's hotlink protection needs a CAPTCHA in a browser):
  --manual-list          write ~/Downloads/download-for-fs.txt: the waiting posts' pixeldrain files with
                         their pages and instructions (with --ids: only those posts; with --auto: only posts swiped
                         right or wanted, as --fetch --auto takes them), leaving out scenes fetched or rejected;
                         no login needed.
                         With --slr, SexLikeReal videos are listed as "${slrHost.SLR_ACCOUNT_DOWNLOAD}" (--fetch --slr takes them)
  --manual-dir <dir>     where files downloaded by hand are saved (default ~/Downloads/for-fs)
Rename:
  --retitle              rename fetched scenes to "Artist - Title (metadata)" from their posts,
                         and the paths config.json keeps for them (app must be closed);
                         with --ids, only those posts' scenes
Frames (for the swipe deck's cards; free reads only):
  --frames [N]           every waiting post not in the library and not swiped yet (either way) gets frames of its
                         videos, ${frames.FRAMES_WANTED} a post (the swipe deck deals a card once it has ${frames.MIN_PICTURES} pictures): one video gives
                         them at ${frames.FRAME_POINTS.join(', ')} % of its length, more videos share them out (at most ${frames.MAX_FRAMES} videos);
                         a post with frames from before gets only the ones it lacks. One eye for stereo VR,
                         card-sized (≤ ${frames.MAX_FRAME_WIDTH} px wide), in <userData>/${frames.FRAMES_DIR}/eroscripts/<id>/. In the deck's order:
                         posts whose card is short of ${frames.MIN_PICTURES} pictures first, then the rest; within each by score
                         plus the deck's bonus for new posts, the one closest to ${frames.MIN_PICTURES} pictures first at the same
                         score; at most N posts (default ${frames.DEFAULT_FRAME_POSTS}).
                         Hosts: forum, rule34video, pmvhaven, hanime1 and iwara (the direct file yt-dlp finds), gofile
                         (the guest account), MEGA (stops at its
                         bandwidth limit), SexLikeReal's free trailer (never an account download), VRBangers' public
                         scene stills; not Pornhub (HLS only), archives or pixeldrain (its free transfer is the downloads'). ffmpeg reads a few MB per frame
                         (≤ ${Math.round(frames.MAX_POST_BYTES / 1048576)} MB a video); of MEGA at most ${Math.round(frames.HOST_DAY_BYTES.mega / 1048576)} MB a day, so the downloads keep
                         their free allowance (the rest waits for the next day).
                         Each post is recorded in <userData>/${frames.FRAMES_FILE} (only --frames writes it;
                         each run first takes in records left on the scan state and frames folders without one).
                         A failed post is tried again after 7 days. Exit 2 when posts are left
  --minutes M            with --frames: start no post later than M minutes into the run (the rest is left, exit 2)
  --parallel N           with --frames: read up to N posts at once (default 1; 1–${lib.MAX_PARALLEL}), never two that share a
                         host, so no host is asked more often than by a run that reads one after another
Daily (run once a day):
  --daily                scan, then --fetch --auto (takes --passes, --wait, --parallel), each step under its own lock
                         (below); a step another run is doing is skipped (exit 2) and the next goes on; writes
                         <userData>/eroscripts-scout-daily.json. Frames are a separate run (--frames)
Run locks (in <userData>, holding the pid; a run whose lock another live run holds exits 2 and names it;
different kinds go on side by side):
  ${lib.SCOUT_LOCKS.scan.file.padEnd(29)}scan, --add, --rejudge, --titles (they write the scan state and the list)
  ${lib.SCOUT_LOCKS.fetch.file.padEnd(29)}--fetch (also --auto, --dry-run), --manual-list, --retitle (the library)
  ${lib.SCOUT_LOCKS.frames.file.padEnd(29)}--frames (${frames.FRAMES_FILE}, ${frames.FRAMES_DIR}/)
                         --status takes none. A lock whose pid has ended is taken over
Status:
  --status               print the scan state without going online: backfill per feed (page and oldest last
                         activity reached), verdicts, posts judged under older rules, the waiting list
  --titles               fill in title, author, dates and images of judged posts that lack them (judged before
                         verdicts kept them), waiting posts first, then newest first, one read per post at the
                         usual pace; verdicts stay. Waiting posts also get their first video's script read for
                         its length and heat strip. For npm run scout:report. A stopped run goes on next time
Both:
  --user-data <dir>      app data folder (default: $FUNSYNC_USER_DATA, else the funsync-player userData folder)
  --incoming <dir>       download folder (default: the EroScripts library source, else <library parent>/EroScripts)`;

function parseArgs(argv) {
  const opts = { pages: 6, animPages: 3, backfill: 2, top: 40, passes: 1, wait: 3600, fetch: false, dryRun: false, full: false, manualDir: path.join(DOWNLOADS, 'for-fs'), vrbCredentials: VRB_CREDENTIALS };
  const value = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--fetch': opts.fetch = true; break;
      case '--frames': {
        const n = argv[i + 1];
        if (n !== undefined && /^\d+$/.test(n)) { opts.frames = Number(n); i++; } else opts.frames = frames.DEFAULT_FRAME_POSTS;
        break;
      }
      case '--minutes': opts.minutes = Number(value(i, a)); i++; break;
      case '--auto': opts.auto = true; break;
      case '--daily': opts.daily = true; break;
      case '--status': opts.status = true; break;
      case '--titles': opts.titles = true; break;
      case '--rejudge': opts.rejudge = value(i, a).split(',').map((s) => s.trim()).filter(Boolean); i++; break;
      case '--retitle': opts.retitle = true; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--manual-list': opts.manualList = true; break;
      case '--manual-dir': opts.manualDir = path.resolve(value(i, a)); i++; break;
      case '--pages': opts.pages = Number(value(i, a)); i++; break;
      case '--anim-pages': opts.animPages = Number(value(i, a)); i++; break;
      case '--backfill': opts.backfill = Number(value(i, a)); i++; break;
      case '--full': opts.full = true; break;
      case '--top': opts.top = Number(value(i, a)); i++; break;
      case '--passes': opts.passes = Number(value(i, a)); i++; break;
      case '--parallel': opts.parallel = Number(value(i, a)); i++; break;
      case '--wait': opts.wait = parseInterval(value(i, a)); i++; break;
      case '--ids': opts.ids = new Set(value(i, a).split(',').map(Number)); i++; break;
      case '--add': opts.add = [...new Set(value(i, a).split(',').map((s) => Number(s.trim())).filter((n) => n > 0))]; i++; break;
      case '--feeds': opts.feeds = value(i, a).split(',').map((s) => s.trim()).filter(Boolean); i++; break;
      case '--since': opts.since = value(i, a); i++; break;
      case '--user-data': opts.userData = path.resolve(value(i, a)); i++; break;
      case '--incoming': opts.incoming = path.resolve(value(i, a)); i++; break;
      case '--slr': opts.slr = true; break;
      case '--vrb-credentials': opts.vrbCredentials = path.resolve(value(i, a)); i++; break;
      case '-h': case '--help': opts.help = true; break;
      default: throw new Error(`Unknown option: ${a}`);
    }
  }
  for (const k of ['pages', 'animPages', 'backfill', 'top', 'passes']) if (!(opts[k] >= 0)) throw new Error(`--${k} must be 0 or more`);
  const unknownFeed = opts.feeds?.find((f) => !lib.ALL_FEEDS.includes(f));
  if (unknownFeed !== undefined) throw new Error(`Unknown feed "${unknownFeed}" (feeds: ${lib.ALL_FEEDS.join(', ')})`);
  if (opts.feeds && !opts.feeds.length) throw new Error('--feeds needs at least one feed');
  if (opts.since !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(opts.since) && Number.isFinite(Date.parse(opts.since)))) throw new Error('--since must be a date like 2025-01-01');
  if (!opts.wait) throw new Error('--wait must be an interval like 1h, 90m or 3d');
  if (opts.auto && !opts.fetch && !opts.manualList) throw new Error('--auto goes with --fetch or --manual-list');
  if (opts.parallel !== undefined) {
    if (!(Number.isInteger(opts.parallel) && opts.parallel >= 1 && opts.parallel <= lib.MAX_PARALLEL)) throw new Error(`--parallel must be 1 to ${lib.MAX_PARALLEL}`);
    if (!(opts.fetch || opts.daily || opts.frames !== undefined)) throw new Error('--parallel goes with --fetch, --daily or --frames');
  }
  if (opts.slr && !(opts.fetch || opts.daily || opts.manualList)) throw new Error('--slr goes with --fetch, --daily or --manual-list');
  if (opts.rejudge && !opts.rejudge.length) throw new Error('--rejudge needs at least one verdict');
  if (opts.frames !== undefined && (opts.fetch || opts.daily || opts.add || opts.titles)) throw new Error('--frames runs on its own');
  if (opts.minutes !== undefined && !(opts.minutes > 0 && opts.frames !== undefined)) throw new Error('--minutes takes a number above 0 and goes with --frames');
  return opts;
}

// ── Hosts ───────────────────────────────────────────────────────────────

async function megaFiles(url) {
  if (!lib.megaKeyOk(url)) throw new Error(`MEGA link with a broken key: ${url}`);
  const { File } = await import('megajs');
  const f = File.fromURL(url);
  await f.loadAttributes();
  const out = [];
  const visit = (n) => {
    for (const c of n.children || []) {
      if (c.directory) visit(c);
      else out.push({ name: c.name, size: c.size, host: 'mega', url, remote: c.name });
    }
  };
  if (f.directory) visit(f); else out.push({ name: f.name, size: f.size, host: 'mega', url, remote: f.name });
  return out;
}

// No forum cookie goes to pixeldrain.
async function pixeldrainFiles(kind, id) {
  const headers = { 'User-Agent': 'Mozilla/5.0' };
  const fileUrl = (fid) => `https://pixeldrain.com/api/file/${fid}?download`;
  if (kind === 'l') {
    const d = await (await fetch(`https://pixeldrain.com/api/list/${id}`, { headers })).json();
    return (d.files || []).map((f) => ({ name: f.name, size: f.size, host: 'pixeldrain', url: fileUrl(f.id) }));
  }
  const d = await (await fetch(`https://pixeldrain.com/api/file/${id}/info`, { headers })).json();
  return d?.name ? [{ name: d.name, size: d.size, host: 'pixeldrain', url: fileUrl(id) }] : [];
}

/**
 * Every script, video and subtitle file a post offers: author's forum uploads first (scripts, then subtitles), then MEGA, pixeldrain, gofile folders, rule34video pages
 * (one pseudo file per quality), pmvhaven pages (one pseudo file each), Pornhub, hanime1 and iwara videos (one pseudo file each,
 * the best quality within the caps), VRBangers scenes (one pseudo file each, the best quality within the VR caps:
 * a vrbangers.com/video link, a `VRBANGERS_<folder>…` file name, else the parts of a title naming VRBangers)
 * and SexLikeReal scenes (one pseudo file each: a sexlikereal.com/scenes link, else, for a post without a video
 * that names SLR, SLR's scene search on its title, a hit counting only when its length fits a main script read
 * now into `cache`).
 * `hostDown`: a gofile folder, a rule34video, pmvhaven, Pornhub, hanime1 or iwara page or SLR couldn't be read for a reason other
 * than being gone or locked (403, 429, 5xx, timeout, yt-dlp missing), so a post without a video now may have one once the site
 * answers again.
 * `reply`: `cooked` is one reply's HTML, so only the files its links offer are listed (the first post's call already
 * lists the author's forum uploads from the whole topic; no forum request).
 */
async function topicFiles(api, pacer, topicId, cooked, title, tags = [], cache = new Map(), vr = false, reply = false) {
  const files = [];
  const hosts = new Set();
  if (!reply) {
    await pacer.wait();
    const att = await api.getTopicAttachments(topicId);
    if (att.rateLimited) throw new RateLimitedError();
    if (att.authExpired) throw new SessionExpiredError();
    files.push(...att.attachments.filter((a) => a.byAuthor).map((a) => ({ name: a.name, host: 'forum', url: a.url })));
    files.push(...(att.subtitles || []).filter((a) => a.byAuthor).map((a) => ({ name: a.name, host: 'forum', url: a.url, ...(a.label ? { label: a.label } : {}) })));
    for (const e of att.external) hosts.add(e.host);
  }
  const hrefs = [...new Set([...cooked.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')))];
  for (const u of hrefs.filter((h) => /mega\.(nz|io)\//.test(h))) {
    try { files.push(...await megaFiles(u)); } catch { hosts.add('MEGA (unreadable)'); }
  }
  for (const m of cooked.matchAll(/https?:\/\/(?:www\.)?pixeldrain\.(?:com|net)\/(u|l)\/([A-Za-z0-9]+)/g)) {
    try { files.push(...await pixeldrainFiles(m[1], m[2])); } catch { hosts.add('pixeldrain (unreadable)'); }
  }
  let hostDown = false;
  for (const [host, site, pages] of [
    [streams.RULE34VIDEO_HOST, rule34video, streams.rule34videoLinks(hrefs)],
    [streams.PMVHAVEN_HOST, pmvhaven, streams.pmvhavenLinks(hrefs)],
  ]) {
    if (pages.length) hosts.add(host);
    for (const u of pages) {
      try { files.push(...await site.files(u)); } catch (err) {
        hosts.add(`${host} (unreadable)`);
        if (err.status !== 404 && err.status !== 410) hostDown = true;
        process.stderr.write(`! ${topicId} ${err.message}\n`);
      }
    }
  }
  for (const u of gofileHost.gofileLinks(hrefs)) {
    // Like MEGA and pixeldrain, its name comes with the post's external links (`Gofile`).
    try { files.push(...await gofile.files(u)); } catch (err) {
      hosts.add('gofile (unreadable)');
      if (err.status !== 404 && err.status !== 401) hostDown = true;
      process.stderr.write(`! ${topicId} ${err.message}\n`);
    }
  }
  for (const [host, site, links] of YT_DLP_HOSTS) {
    for (const u of links(hrefs)) {
      try {
        files.push(...await site.files(u, { cap: heightCap(vr) }));
        hosts.add(host);
      } catch (err) {
        if (err instanceof phHost.YtDlpMissingError) {
          // Not a verdict on the post: it stays pending until yt-dlp is installed.
          hosts.add(`${host} (yt-dlp missing)`);
          hostDown = true;
        } else {
          hosts.add(`${host} (unreadable)`);
          // Gone (404) or behind a login (401): final. Anything else may pass.
          if (err.status !== 404 && err.status !== 401) hostDown = true;
        }
        process.stderr.write(`! ${topicId} ${err.message}\n`);
      }
    }
  }
  const leads = vrbHost.vrbangersLeads({ hrefs, names: files.map((f) => f.name), title });
  if (leads.length) {
    const { files: scenes, missed } = await vrbangers.filesFor(leads);
    if (scenes.length) hosts.add(vrbHost.VRBANGERS_HOST);
    files.push(...scenes);
    for (const { lead, why } of missed) {
      if (lead.from !== 'title') process.stderr.write(`! ${topicId} vrbangers ${lead.from} ${lead.folder || lead.slugs[0]}: ${why}\n`);
    }
  }
  const slrLeads = slrHost.slrLeads({ hrefs, title, tags, text: cooked.replace(/<[^>]+>/g, ' '), hasVideo: files.some((f) => lib.isVideoName(f.name)) });
  if (slrLeads.length) {
    const scriptLengths = slrLeads.some((l) => l.from === 'search') ? await mainScriptLengths(api, pacer, files, cache) : [];
    const { files: scenes, missed, down } = await slr.filesFor(slrLeads, { scriptLengths, title });
    if (scenes.length) hosts.add(slrHost.SLR_HOST);
    if (down) { hostDown = true; hosts.add('slr (unreadable)'); }
    files.push(...scenes);
    for (const { lead, why } of missed) process.stderr.write(`! ${topicId} slr ${lead.from === 'link' ? lead.url : 'search'}: ${why}\n`);
  }
  // One file per name, but every subtitle file: a post may upload one name per language.
  const byName = new Map();
  for (const f of files) {
    const key = lib.isSubtitleName(f.name) ? `${f.url}|${f.remote || ''}` : f.name;
    if (!byName.has(key)) byName.set(key, f);
  }
  return { files: [...byName.values()], hosts: [...hosts], hostDown };
}

/** Length (ms) of each main script among a post's files (at most 4 read, through `cache`), to check SLR search hits against. */
async function mainScriptLengths(api, pacer, files, cache) {
  const out = [];
  for (const f of files.filter((x) => lib.scriptParts(x.name)?.axis === '').slice(0, 4)) {
    const ms = lib.scriptDurationMs(await parsedScript(api, pacer, f, cache));
    if (ms) out.push(ms);
  }
  return out;
}

/** A script file's contents (forum, MEGA or pixeldrain), or null when it can't be read; forum errors become exceptions. */
async function scriptBytes(api, pacer, file) {
  if (file.host === 'forum') {
    await pacer.wait();
    const r = await api.fetchScript(file.url);
    if (r.rateLimited) throw new RateLimitedError();
    if (r.authExpired) throw new SessionExpiredError();
    return r.success ? r.bytes : null;
  }
  if (file.host === 'mega') {
    const { File } = await import('megajs');
    const root = File.fromURL(file.url);
    await root.loadAttributes();
    const find = (n) => {
      for (const c of n.children || []) {
        if (c.directory) { const hit = find(c); if (hit) return hit; } else if (c.name === file.remote) return c;
      }
      return null;
    };
    const node = root.directory ? find(root) : root;
    if (!node) return null;
    const chunks = [];
    for await (const chunk of node.download({})) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  if (file.host === 'pixeldrain') {
    const resp = await fetch(file.url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    return resp.ok ? Buffer.from(await resp.arrayBuffer()) : null;
  }
  if (file.host === gofileHost.GOFILE_HOST) return gofile.bytes(file);
  return null;
}

const clock = (ms) => `${Math.floor(ms / 60_000)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}`;

/**
 * A script file read and parsed, cached in `cache` by url (null = unreadable). Forum rate limits
 * and an expired session are thrown; other failures are an unreadable script.
 */
async function parsedScript(api, pacer, f, cache) {
  const key = `${f.url}|${f.remote || ''}`;
  if (!cache.has(key)) {
    let script = null;
    try {
      const bytes = await scriptBytes(api, pacer, f);
      if (bytes) script = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      if (err instanceof RateLimitedError || err instanceof SessionExpiredError) throw err;
    }
    cache.set(key, script);
  }
  return cache.get(key);
}

/**
 * Set `durationMs` and `heat` (lib.scriptPreview) on the first scene, reading its main script, and
 * on every other scene whose main script `cache` already holds. Packed scenes have none to read.
 */
async function addScenePreviews(api, pacer, scenes, cache = new Map()) {
  for (const [i, sc] of scenes.entries()) {
    const main = lib.mainScriptOf(sc);
    if (!main || sc.packed) continue;
    if (i > 0 && !cache.has(`${main.url}|${main.remote || ''}`)) continue;
    Object.assign(sc, lib.scriptPreview(await parsedScript(api, pacer, main, cache)));
  }
  return scenes;
}

/**
 * A post judged from its topic payload (lib.judgePost): the content screen on its first post, then its scenes:
 * its scripts paired with its video files (topicFiles on the first post), and, for script sets that leaves
 * without a video, with the videos its replies link (lib.topicReplies; each reply's links through topicFiles
 * as a reply, without the title's leads; a reply whose links can't be read is skipped). A scene with a
 * streaming page (rule34video, pmvhaven, Pornhub, hanime1, iwara, vrbangers.com, sexlikereal.com) is checked by the length of its main
 * script (read now); a rule34video one gets the chosen quality's size, a pmvhaven one too when its API didn't
 * give it (a vrbangers.com page gives it; an SLR scene's comes at --fetch).
 * Scenes get their script preview for the swipe deck (addScenePreviews).
 */
async function judgePost(api, pacer, t, data, { vr, libraryVideos }) {
  const scripts = new Map();
  const post = await lib.judgePost(t, data, {
    vr, libraryVideos,
    scriptMs: async (f) => lib.scriptDurationMs(await parsedScript(api, pacer, f, scripts)) || null,
    loadReplies: () => lib.topicReplies(api, pacer, t.id, data),
    linkedFiles: async (html, reply) => {
      if (!reply) return topicFiles(api, pacer, t.id, html, t.title, t.tags, scripts, vr);
      try { return await topicFiles(api, pacer, t.id, html, '', [], scripts, vr, true); } catch (err) {
        if (err instanceof RateLimitedError || err instanceof SessionExpiredError) throw err;
        process.stderr.write(`! ${t.id} reply #${reply.number}: ${err.message}\n`);
        return { files: [], hosts: [], hostDown: false };
      }
    },
  });
  if (!post.ok) return post;
  for (const d of post.dropped) {
    process.stderr.write(`! ${t.id} ${d.url}: video ${clock(d.durationSec * 1000)}, script ${clock(d.scriptMs)}; not this scene's video\n`);
  }
  const sized = { [streams.RULE34VIDEO_HOST]: rule34video, [streams.PMVHAVEN_HOST]: pmvhaven };
  for (const sc of post.scenes) {
    const site = sized[sc.video.host];
    if (!site || sc.video.size > 0) continue;
    let size = 0;
    try { size = await site.probeSize(sc.video); } catch { /* size unknown */ }
    sc.video = { ...sc.video, size };
  }
  await addScenePreviews(api, pacer, post.scenes, scripts);
  return post;
}

// ── Scan ────────────────────────────────────────────────────────────────

const statePath = (userData) => path.join(userData, 'eroscripts-scout-state.json');
const listPath = (userData) => path.join(userData, 'eroscripts-scout.json');

function readScoutState(userData) {
  try { return lib.normalizeScoutState(JSON.parse(fs.readFileSync(statePath(userData), 'utf8'))); } catch { return lib.emptyScoutState(); }
}

/**
 * Save the scan state (atomically: `--frames` reads it while a scan runs). Once the frames file exists, the
 * `frames` / `framesFailed` records still on state records are dropped: a `--frames` run copied them there.
 */
function writeScoutState(userData, state) {
  if (fs.existsSync(path.join(userData, frames.FRAMES_FILE))) lib.dropFrameRecords(state);
  writeAtomic(statePath(userData), JSON.stringify(state));
}

/** Save the waiting list (atomically: `--fetch` and `--frames` read it while a scan, `--add` or `--titles` writes it). */
function writeScoutList(userData, saved) {
  writeAtomic(listPath(userData), JSON.stringify(saved, null, 1));
}

/** What screening needs: the library, the posts it already links or the user turned down, favourites, scoring. */
function scoutContext(config, userData, incoming) {
  const roots = [...librarySources(config, incoming).map((s) => s.path), incoming].filter((p) => fs.existsSync(p));
  const library = libraryState(roots);
  const knownTopics = new Set(Object.values(config.settings?.library?.scriptTags || {}).map((r) => r?.topicId).filter((id) => id != null));
  try {
    const links = require('../shared/eroscripts-links.js').readLinksFile(userData);
    for (const l of Object.values(links?.links || {})) if (l.topicId != null) knownTopics.add(l.topicId);
    for (const l of Object.values(links?.links || {})) if (l.creator) library.creators.add(lib.canonicalArtist(l.creator).toLowerCase());
  } catch { /* no links file yet */ }
  // Posts the user turned down in the app (2 stars or lower; formerly the No thank you playlist);
  // a scene-level rejection (too short, an extra copy, a file gone, broken or the wrong video) doesn't turn down the post.
  const turnedDown = new Set(rejectedVideos.readRejected(userData).entries.filter((e) => !rejectedVideos.SCENE_LEVEL.has(e.reason) && e.topicId != null).map((e) => e.topicId));
  for (const id of turnedDown) knownTopics.add(id);
  return { library, knownTopics, turnedDown, ...live.scoutPreferences(config) };
}

/**
 * A judged post as a saved candidate, scored with the user's tag scores and favourite artist bonus (lib.scoredCandidate).
 * `subtitleLanguages`: the languages its title and first post name for its subtitles (lib.judgePost), kept when any.
 */
function makeCandidate({ t, s, author, artistInLibrary, favourite, hosts, scenes, first, subtitleLanguages = [], picked = false }, scoring) {
  const c = {
    id: t.id, title: t.title, url: `https://discuss.eroscripts.com/t/${t.id}`, author,
    tags: t.tags, likes: t.likes,
    vr: s.vr, music: s.music, artistInLibrary, hosts, live: s.live, favourite,
    ...(first.monster ? { monster: true } : {}), ...(first.feet ? { feet: true } : {}), ...(first.ffm ? { ffm: true } : {}), ...(picked ? { picked } : {}),
    ...(subtitleLanguages.length ? { subtitleLanguages } : {}),
    scenes,
  };
  return lib.scoredCandidate(c, scoring);
}

/**
 * The waiting list after a scan or `--add` (lib.mergeCandidates), posts swiped right or wanted (`wanted`:
 * wantedPosts) kept where a rule lets them. Saved posts that break today's content rules leave the list: they are counted here, and
 * their verdicts in the scan state name the rule (lib.markRuleBreaks; the state is saved again when any changed).
 */
function mergeSaved(userData, state, previous, fresh, { turnedDown, scoring, favourites, incoming, wanted }) {
  const done = fetchedScenes(incoming, userData);
  const dropped = {};
  const candidates = lib.mergeCandidates(previous, fresh, (id, video) => done.has(lib.fetchedKey(id, video)), turnedDown, scoring, favourites, { wanted, dropped });
  const counts = Object.fromEntries(Object.entries(dropped).map(([rule, ids]) => [rule, ids.length]));
  const total = Object.values(counts).reduce((n, k) => n + k, 0);
  if (total) console.log(`Dropped ${total} waiting posts that break the content rules ${JSON.stringify(counts)}`);
  if (lib.markRuleBreaks(state, dropped)) writeScoutState(userData, state);
  return candidates;
}

async function scan(opts, { api, userData, config, incoming }) {
  const pacer = createPacer();
  const { library, knownTopics, turnedDown, favourites, scoring } = scoutContext(config, userData, incoming);
  const state = readScoutState(userData);
  const wanted = wantedPosts(userData);
  const rejected = { known: 0, excluded: 0, blocked: 0, 'live-not-pov': 0, 'jav-vr': 0, 'pornhub-off-focus': 0, 'in-library': 0, 'no-video': 0 };
  const fresh = [];
  let listed = 0;
  let judged = 0;
  try {
    let todo;
    if (opts.rejudge) {
      // No listing: the posts come from the state, each read once below (its listing fields from the same read).
      todo = lib.staleTopicIds(state, opts.rejudge);
      listed = todo.length;
      console.log(`${todo.length} posts judged ${opts.rejudge.join(' / ')} under rules older than v${lib.RULES_VERSION} to judge again`);
    } else {
      const topics = new Map();
      let pages = 0;
      const carried = lib.pendingTopics(state).length;
      const listPage = lib.feedPage(api, { pacer });
      for (const tag of opts.feeds || prefs.FEED_TAGS) {
        const maxNew = tag === 'multi-axis' || Object.hasOwn(prefs.SEARCH_FEEDS, tag) ? opts.pages : opts.animPages;
        const r = await lib.listFeed(state, tag, listPage, { maxNew, backfill: opts.backfill, full: opts.full, since: lib.feedSince(tag, opts.since), keepPending: true });
        pages += r.pagesRead;
        for (const t of r.topics) topics.set(t.id, t);
      }
      listed = topics.size;
      // Everything listed now or by an earlier run that stopped before judging it.
      todo = opts.full ? [...topics.values()] : lib.pendingTopics(state);
      const bumped = todo.filter((t) => lib.seenTopic(state, t.id)).length;
      console.log(`Listed ${listed} posts on ${pages} pages; ${todo.length} to judge${carried ? ` (${carried} left from an earlier run)` : ''}${bumped && !opts.full ? `, ${bumped} of them bumped since their verdict` : ''}`);
    }

    const creators = [...library.creators];
    for (const item of todo) {
      let t = item;
      let data = null;
      if (opts.rejudge) {
        await pacer.wait();
        data = await api.getTopicData(item);
        if (!data?.post_stream?.posts?.[0]) { process.stderr.write(`! ${item} unreadable\n`); continue; }
        // Moved out of Free Scripts since: nothing to download either way, so the verdict stands under the current rules.
        if (data.category_id !== lib.FREE_SCRIPTS_CATEGORY) { lib.markTopic(state, item, state.topics[item].verdict, Date.now(), lib.RULES_VERSION, lib.postInfo(null, data)); continue; }
        t = lib.listedTopic(item, data);
      }
      let post = null;
      // The replies judgePost read for video links (when it did) give their pictures too: no request is made for pictures.
      const verdict = (v) => { lib.markTopic(state, t.id, v, Date.now(), lib.RULES_VERSION, lib.postInfo(t, data, post?.replies)); judged++; if (v !== 'candidate') rejected[v] = (rejected[v] || 0) + 1; };
      const s = lib.screenTopic(t, { knownTopics, creators, sceneNames: library.sceneNames, favourites, wanted: wanted.has(t.id) });
      if (!s.ok) { verdict(s.reason); continue; }
      if (!data) {
        await pacer.wait();
        data = await api.getTopicData(t.id);
      }
      if (!data?.post_stream?.posts?.[0]) { process.stderr.write(`! ${t.id} unreadable\n`); continue; }
      try { post = await judgePost(api, pacer, t, data, { vr: s.vr, libraryVideos: library.videos }); } catch (err) {
        if (err instanceof RateLimitedError || err instanceof SessionExpiredError) throw err;
        process.stderr.write(`! ${t.id} ${err.message}\n`);
        continue;
      }
      if (!post.ok) { verdict(post.reason); continue; }
      const { scenes, hosts, first, author } = post;
      // A video host (rule34video, SexLikeReal) refused or failed (not 404): no verdict, so the post stays pending and the next run reads it again.
      if (!scenes.length && post.hostDown) { process.stderr.write(`! ${t.id} ${hosts.filter((h) => h.endsWith('(unreadable)')).join(', ') || 'video host unreachable'}: left for the next run\n`); continue; }
      if (!scenes.length) { verdict(post.inLibrary > 0 ? 'in-library' : 'no-video'); continue; }
      const creator = lib.canonicalArtist(author);
      const artistInLibrary = s.artist || (library.creators.has(creator.toLowerCase()) ? creator : null);
      const favourite = s.favourite || live.favouriteIn([author], favourites);
      const candidate = makeCandidate({ t, s, author, artistInLibrary, favourite, hosts, scenes, first, subtitleLanguages: post.subtitleLanguages }, scoring);
      // The rules that need the post's files (JAV VR: its subtitles; Pornhub's focus: its videos' host) are judged on the candidate, as on a saved one.
      const rule = lib.contentRuleBreak(candidate, wanted.has(t.id));
      if (rule) { verdict(rule); continue; }
      fresh.push(candidate);
      verdict('candidate');
      const replies = lib.replyNote(scenes);
      process.stderr.write(`✓ ${t.id} ${t.title.slice(0, 70)}${replies && ` (${replies})`}\n`);
    }
  } finally {
    // Progress survives a rate limit or an expired session: the next run
    // goes on from here.
    state.lastScanAt = new Date().toISOString();
    writeScoutState(userData, state);
  }

  const out = listPath(userData);
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(out, 'utf8')).candidates || []; } catch { /* first scan */ }
  const candidates = mergeSaved(userData, state, previous, fresh, { turnedDown, scoring, favourites, incoming, wanted });
  writeScoutList(userData, { generatedAt: new Date().toISOString(), listed, judged, rejected, candidates });

  const gb = (c) => c.scenes.reduce((n, sc) => n + (sc.video.size || 0), 0) / 1e9;
  const freshIds = new Set(fresh.map((c) => c.id));
  const tagScore = lib.effectiveTagScores(scoring.tagScores);
  console.log('\n| # | New | Post | Twist | Tags | Videos | GB | Host |\n|---|---|---|---|---|---|---|---|');
  candidates.slice(0, opts.top).forEach((c, i) => {
    const axis = lib.hasHandmadeTwist(c) ? 'hand-made' : c.scenes.every((sc) => sc.packed) ? 'packed' : '';
    const tags = [c.vr && 'VR', ...(c.tags || []).filter((x) => (tagScore[x] ?? 0) > 0), c.favourite && `favourite: ${c.favourite}`, c.live && 'live action'].filter(Boolean).join(', ');
    console.log(`| ${i + 1} | ${freshIds.has(c.id) ? '✓' : ''} | [${c.title.replace(/[|[\]]/g, ' ').slice(0, 60)}](${c.url}) | ${axis} | ${tags} | ${c.scenes.length} | ${gb(c).toFixed(2)} | ${[...new Set(c.scenes.map((sc) => sc.video.host))].join('+')} |`);
  });
  const twist = candidates.filter(lib.hasHandmadeTwist).length;
  const backfill = lib.ALL_FEEDS.filter((tag) => prefs.FEED_TAGS.includes(tag) || state.feeds[tag]).map((tag) => `${tag} ${lib.feedProgress(state.feeds[tag], lib.feedSince(tag))}`).join(', ');
  const left = Object.keys(state.pending || {}).length;
  console.log(`\nListed ${listed} · judged ${judged} · rejected ${JSON.stringify(rejected)} · new ${fresh.length} · waiting to download ${candidates.length} (${twist} with hand-made twist), ${candidates.reduce((n, c) => n + c.scenes.length, 0)} videos, ${candidates.reduce((n, c) => n + gb(c), 0).toFixed(1)} GB`);
  console.log(`Backfill: ${backfill} · ${Object.keys(state.topics).length} posts judged so far${left ? ` · ${left} listed, not judged yet (next run goes on with them)` : ''}`);
  console.log(`Saved: ${out}`);
  return 0;
}

// ── Pick ────────────────────────────────────────────────────────────────

/** `--add`: judge posts the user picked by id and put them on the list (lib.screenPick). */
async function addPicked(opts, { api, userData, config, incoming }) {
  const pacer = createPacer();
  const { library, knownTopics, turnedDown, favourites, scoring } = scoutContext(config, userData, incoming);
  const state = readScoutState(userData);
  const wanted = wantedPosts(userData);
  const fresh = [];
  try {
    for (const id of opts.add) {
      await pacer.wait();
      const data = await api.getTopicData(id);
      if (!data?.post_stream?.posts?.[0]) { console.log(`✗ ${id}: unreadable`); continue; }
      const t = lib.listedTopic(id, data);
      if (data.category_id !== lib.FREE_SCRIPTS_CATEGORY) { console.log(`✗ ${id} ${t.title}: not in Free Scripts`); continue; }
      const s = lib.screenPick(t, { knownTopics, creators: [...library.creators], sceneNames: library.sceneNames, favourites, wanted: wanted.has(id) });
      if (!s.ok) { console.log(`✗ ${id} ${t.title}: ${s.reason}`); continue; }
      let post;
      try { post = await judgePost(api, pacer, t, data, { vr: s.vr, libraryVideos: library.videos }); } catch (err) {
        if (err instanceof RateLimitedError || err instanceof SessionExpiredError) throw err;
        console.log(`✗ ${id} ${t.title}: ${err.message}`);
        continue;
      }
      if (!post.ok) { console.log(`✗ ${id} ${t.title}: ${post.reason === 'blocked' ? 'blocked creator' : post.reason}`); continue; }
      const { scenes, hosts, hostDown, first, author } = post;
      if (!scenes.length) { console.log(`✗ ${id} ${t.title}: ${hostDown ? `${hosts.filter((h) => h.endsWith('(unreadable)')).join(', ') || 'video host unreachable'}, try again later` : post.inLibrary > 0 ? 'in-library' : 'no-video'}`); continue; }
      const creator = lib.canonicalArtist(author);
      const artistInLibrary = s.artist || (library.creators.has(creator.toLowerCase()) ? creator : null);
      const favourite = s.favourite || live.favouriteIn([author], favourites);
      const candidate = makeCandidate({ t, s, author, artistInLibrary, favourite, hosts, scenes, first, subtitleLanguages: post.subtitleLanguages, picked: true }, scoring);
      // A pick is held to the rules that need the post's files too (JAV VR: its subtitles; Pornhub's focus: its videos' host).
      const rule = lib.contentRuleBreak(candidate, wanted.has(id));
      if (rule) { console.log(`✗ ${id} ${t.title}: ${rule}`); continue; }
      fresh.push(candidate);
      lib.markTopic(state, id, 'candidate', Date.now(), lib.RULES_VERSION, lib.postInfo(t, data, post.replies));
      const kind = scenes.every((sc) => sc.packed) ? 'packed in archives' : lib.hasHandmadeTwist({ scenes }) ? 'hand-made twist' : 'no hand-made twist';
      const on = [...new Set(scenes.map((sc) => sc.video.host).filter(Boolean))].join('+');
      const replies = lib.replyNote(scenes);
      console.log(`✓ ${id} ${t.title} (${scenes.length} ${scenes.every((sc) => sc.packed) ? 'archive' : 'video'}${scenes.length > 1 ? 's' : ''}, ${kind}${on ? `, ${on}` : ''}${replies && `, ${replies}`})`);
    }
  } finally {
    writeScoutState(userData, state);
  }
  const out = listPath(userData);
  let saved = { candidates: [] };
  try { saved = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* no list yet */ }
  const candidates = mergeSaved(userData, state, saved.candidates || [], fresh, { turnedDown, scoring, favourites, incoming, wanted });
  writeScoutList(userData, { ...saved, generatedAt: new Date().toISOString(), candidates });
  console.log(`\nAdded ${fresh.length} of ${opts.add.length}.${fresh.length ? ` Download them with: npm run eroscripts:scout -- --fetch --ids ${fresh.map((c) => c.id).join(',')}` : ''}`);
  return 0;
}

// ── Fetch ───────────────────────────────────────────────────────────────

/** The `.part` files being written; removed if the run is stopped (Ctrl-C, kill). */
const activeParts = new Set();
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(sig, () => {
    for (const part of activeParts) fs.rmSync(part, { force: true });
    process.exit(code);
  });
}

/**
 * `cmd args` without blocking the downloads running beside it: spawnSync's result (`{status, stdout,
 * stderr, error}`); after `timeout` ms the child is killed (`error.code` ETIMEDOUT).
 */
function spawnAsync(cmd, args, { cwd, timeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let error = null;
    const timer = timeout ? setTimeout(() => { error = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); child.kill('SIGKILL'); }, timeout) : null;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { error ||= err; });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status: error ? null : status, stdout, stderr, error });
    });
  });
}

/** An ASS / SSA subtitle file as SubRip (ffmpeg), for lib.saveSubtitles; throws when ffmpeg can't. */
async function subtitleToSrt(src, dest) {
  const r = await spawnAsync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-f', 'srt', dest], { timeout: 60_000 });
  if (r.status === 0) return;
  fs.rmSync(dest, { force: true });
  throw new Error(r.error?.code === 'ENOENT' ? 'ffmpeg not found (brew install ffmpeg)' : (r.stderr || r.error?.message || 'ffmpeg failed').trim().split('\n').pop());
}

/** A generated twist for a scene folder unless it has a hand-made one (scripts/upgrade-multi-axis.mjs): null when done, else why not. */
async function generateAxes(dir) {
  const up = await spawnAsync(process.execPath, [path.join(REPO, 'scripts/upgrade-multi-axis.mjs'), dir], { cwd: REPO });
  return up.status === 0 ? null : (up.stderr || up.stdout || up.error?.message || '').trim().split('\n').pop();
}

/**
 * `fn()` once the host's earlier calls through here have settled. Its pacer (createPacer) spaces calls made
 * one after another only, so parallel downloads take their fresh links and streams from it in turn.
 */
const hostTurns = new Map();
function inTurn(host, fn) {
  const run = (hostTurns.get(host) || Promise.resolve()).then(fn);
  hostTurns.set(host, run.catch(() => {}));
  return run;
}

/** Forum files (scripts, forum-hosted videos): ≥ 700 ms apart like every forum request, parallel downloads too. */
const forumFiles = createPacer();
/** Pauses before trying a forum file again after a 503 / 429 (the forum shedding a burst). */
const FORUM_RETRY_MS = [10_000, 30_000];

/**
 * Files saved by hand: the files directly in each of `dirs` (AppleDouble
 * sidecars left out), as `[{name, path, size}]`.
 */
function localDownloads(dirs) {
  const out = [];
  for (const dir of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('._')) continue;
      const full = path.join(dir, e.name);
      try { out.push({ name: e.name, path: full, size: fs.statSync(full).size }); } catch { /* gone meanwhile */ }
    }
  }
  return out;
}

/** Length of a video file in seconds (ffprobe), 0 when it can't be read. */
function videoSeconds(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  if (r.error) throw new Error(`ffprobe not found (brew install ffmpeg): ${r.error.message}`);
  return Number(String(r.stdout).trim()) || 0;
}

/**
 * Download `file` to `dest` through `<staging>/<name>.<dest hash>.part` (the hash keeps parallel downloads of
 * same-named files in different scene folders apart). Every attempt
 * starts from scratch, so a failed one deletes its `.part` rather than leave
 * it behind. A copy the user saved by hand (`local`, see localDownloads) is
 * used instead of the network and removed from Downloads once it's in place.
 * A rule34video page (or a pmvhaven video, through its API) is read again for a fresh link, and the video must fit
 * the main script (`scriptMs`, else the page's length) before and after
 * the download (streams.downloadFits; ffprobe afterwards) and be whole (streams.wholeDownload: the Content-Length,
 * else within 1 % of the size pmvhaven's API gives now or the size probed at the scan). Other hosts' files and
 * copies saved by hand must have the exact size listed. A vrbangers.com
 * scene's signed link is read right now (logged-in Chrome), and the host
 * checks size and length itself (vrbangers-host.mjs download); so does a
 * SexLikeReal scene's (slr-host.mjs download: quota, download type, a fresh link).
 * A pixeldrain file refused with HTTP 403 (CAPTCHA / hotlink protection) is marked in
 * `<userData>/eroscripts-scout-hosts.json` (`pixeldrain.captcha[<file id>]`, when) and the mark removed once
 * that file is downloaded, from the network or saved by hand (`userData` given).
 */
async function download(api, file, dest, staging, local = [], { scriptMs = null, vr = false, userData = null } = {}) {
  if (fs.existsSync(dest)) return 'have';
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = path.join(staging, `${path.basename(dest)}.${createHash('sha1').update(dest).digest('hex').slice(0, 8)}.part`);
  const byHand = lib.findLocalCopy(file, local);
  const streamed = { [streams.RULE34VIDEO_HOST]: rule34video, [streams.PMVHAVEN_HOST]: pmvhaven }[file.host];
  let wantSize = file.size;
  let contentLength = 0;
  activeParts.add(tmp);
  try {
    if (byHand) {
      fs.copyFileSync(byHand.path, tmp);
    } else if (file.host === 'forum') {
      let r;
      for (const pause of [0, ...FORUM_RETRY_MS]) {
        if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
        await forumFiles.wait();
        r = await api.downloadFile(file.url, tmp, { overwrite: true });
        if (r.success || !/\b(503|429)\b/.test(String(r.error))) break;
      }
      if (!r.success) throw new Error(`forum: ${r.error}`);
    } else if (file.host === 'mega') {
      const { File } = await import('megajs');
      const root = File.fromURL(file.url);
      await root.loadAttributes();
      const find = (n) => {
        for (const c of n.children || []) {
          if (c.directory) { const hit = find(c); if (hit) return hit; } else if (c.name === file.remote) return c;
        }
        return null;
      };
      const node = root.directory ? find(root) : root;
      if (!node) throw new Error(`mega: ${file.remote} is gone`);
      await pipeline(node.download({}), fs.createWriteStream(tmp));
    } else if (file.host === 'pixeldrain') {
      const resp = await fetch(file.url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!resp.ok) {
        if (resp.status === 403 && userData) savePixeldrainCaptcha(userData, file.url, new Date().toISOString());
        throw new Error(`pixeldrain: HTTP ${resp.status}${resp.status === 403 ? ' (download it by hand: --manual-list)' : ''}`);
      }
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmp));
    } else if (streamed) {
      const now = await inTurn(file.host, () => streamed.fresh(file));
      if (file.host === streams.PMVHAVEN_HOST) wantSize = now.size;
      if (scriptMs && now.durationSec && !streams.downloadFits(now.durationSec, scriptMs)) {
        throw new Error(`${file.host}: video ${clock(now.durationSec * 1000)}, script ${clock(scriptMs)}; not this scene's video`);
      }
      const resp = await inTurn(file.host, () => streamed.stream(now.direct));
      contentLength = resp.headers.get('content-length');
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmp));
    } else if (file.host === vrbHost.VRBANGERS_HOST) {
      await vrbangers.download(file, tmp, { scriptMs, videoSeconds });
    } else if (file.host === slrHost.SLR_HOST) {
      await slr.download(file, tmp, { scriptMs, videoSeconds });
    } else if (file.host === phHost.PORNHUB_HOST) {
      await pornhub.download(file, tmp, { cap: heightCap(vr), scriptMs, videoSeconds });
    } else if (file.host === ytSites.HANIME1_HOST || file.host === ytSites.IWARA_HOST) {
      await (file.host === ytSites.HANIME1_HOST ? hanime1 : iwara).download(file, tmp, { cap: heightCap(vr), scriptMs, videoSeconds });
    } else if (file.host === gofileHost.GOFILE_HOST) {
      const resp = await gofile.stream(file);
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmp));
    } else {
      throw new Error(`unknown host ${file.host}`);
    }
    const size = fs.statSync(tmp).size;
    // These hosts check the download against what they read right before it (size, length).
    const selfChecked = [vrbHost.VRBANGERS_HOST, slrHost.SLR_HOST, ytSites.HANIME1_HOST, ytSites.IWARA_HOST].includes(file.host);
    if (streamed && !byHand) {
      const broken = streams.wholeDownload(size, { contentLength, listed: wantSize });
      if (broken) throw new Error(`${file.host}: ${broken}`);
      const want = scriptMs || (file.duration ? file.duration * 1000 : null);
      const got = videoSeconds(tmp);
      if (!got) throw new Error(`${file.host}: the download isn't a readable video (ffprobe)`);
      if (want && !streams.downloadFits(got, want)) throw new Error(`${file.host}: downloaded video ${clock(got * 1000)}, script ${clock(want)}; not this scene's video`);
    } else if (wantSize && size !== wantSize && (byHand || !selfChecked)) throw new Error(`size ${size} ≠ ${wantSize}`);
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  } finally {
    activeParts.delete(tmp);
  }
  if (file.host === 'pixeldrain' && userData) savePixeldrainCaptcha(userData, file.url, null);
  if (byHand) {
    fs.rmSync(byHand.path, { force: true });
    local.splice(local.indexOf(byHand), 1);
    return 'local';
  }
  return 'ok';
}

/**
 * Scenes not to fetch: those with a sidecar and video, and every rejected one but those once turned down as too
 * short (since 2026-11-23 a swiped scene downloads whatever its length); rejected also covers the scenes the
 * fetch gave up on for good (`gone`, `broken`, `wrong-video`). `topics` (optional Set) gets the posts
 * with a sidecar.
 */
function fetchedScenes(incoming, userData, topics = null) {
  const done = new Set(rejectedVideos.readRejected(userData).entries.filter((e) => e.reason !== 'short').map((e) => e.key));
  walk(incoming, 0, (full, e) => {
    if (e.name !== 'eroscripts.json') return;
    try {
      const rec = JSON.parse(fs.readFileSync(full, 'utf8'));
      const dir = path.dirname(full);
      const file = rec.file || fs.readdirSync(dir).find((n) => !n.startsWith('._') && lib.isVideoName(n));
      if (file && fs.existsSync(path.join(dir, file))) {
        done.add(lib.fetchedKey(rec.topicId, rec.video));
        topics?.add(rec.topicId);
      }
    } catch { /* unreadable sidecar: fetch again */ }
  });
  return done;
}

const HOSTS_FILE = 'eroscripts-scout-hosts.json';

/** When MEGA's free bandwidth resets (ms), from `<userData>/eroscripts-scout-hosts.json`; 0 when not known. */
function megaWaitUntil(userData) {
  try {
    const t = Date.parse(JSON.parse(fs.readFileSync(path.join(userData, HOSTS_FILE), 'utf8')).mega?.until);
    return Number.isFinite(t) ? t : 0;
  } catch { return 0; }
}

/** Record when MEGA's free bandwidth resets (`{mega: {until}}`), keeping the file's other keys. */
function saveMegaWait(userData, until) {
  const file = path.join(userData, HOSTS_FILE);
  let hosts = {};
  try { hosts = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet */ }
  writeAtomic(file, JSON.stringify({ ...hosts, mega: { ...hosts.mega, until } }, null, 1));
}

/** Mark (`at`, ISO) or clear (null) pixeldrain file `url`'s CAPTCHA in the hosts file (lib.withPixeldrainCaptcha). */
function savePixeldrainCaptcha(userData, url, at) {
  const id = lib.pixeldrainFileId(url);
  if (!id) return;
  const file = path.join(userData, HOSTS_FILE);
  let hosts = {};
  try { hosts = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet */ }
  const next = lib.withPixeldrainCaptcha(hosts, id, at);
  if (next) writeAtomic(file, JSON.stringify(next, null, 1));
}

/** True when pixeldrain says this address is past its free transfer allowance (`/api/misc/rate_limits`); false when it can't be asked. */
async function pixeldrainThrottled() {
  try {
    const d = await (await fetch('https://pixeldrain.com/api/misc/rate_limits', { signal: AbortSignal.timeout(10_000) })).json();
    return Number(d.transfer_limit) > 0 && Number(d.transfer_limit_used) >= Number(d.transfer_limit);
  } catch { return false; }
}

/**
 * One pass over the queue, up to `parallel` scenes at
 * once. A unit is one scene of a post (a packed one: its archive); lib.nextFetchUnit picks the next one in
 * queue order whose host has a slot left (lib.HOST_SLOTS) and whose scene folder no running unit holds, so a
 * second post bringing the same folder waits and then finds it in the library.
 * SexLikeReal scenes need the account: once it isn't logged in (`slrStop: 'login'`) or has no video
 * download left (`'quota'`), the pass's later SLR scenes are skipped (`slrSkipped`) and the rest goes on.
 * A video or archive that would leave the library drive under DISK.minFreePercent free, counting the downloads in
 * flight (scripts/disk-space.mjs), is skipped and left for later (`noRoom`); the next one may fit. MEGA's
 * free bandwidth used up (`Bandwidth limit reached: N seconds until it resets`) is recorded in
 * `<userData>/eroscripts-scout-hosts.json` (`mega.until`); until then no MEGA unit starts, in this pass or a
 * later run (`megaLeft`, left for later). A unit that fails for good (lib.permanentFailure: gone, broken,
 * wrong video) is recorded as rejected with that reason (`dropped`), so no later run tries it again. Not
 * logged in to vrbangers.com ends the pass: no unit starts any more, the running ones finish, then the
 * LoginError is thrown. With `parallel` > 1 each unit prints a start line as well as its end line.
 */
async function fetchPass(queue, { api, userData, incoming, staging, manualDir, parallel = 1 }) {
  const done = fetchedScenes(incoming, userData);
  // Files saved by hand: posts with one go first, and the folders are read
  // again before every scene, so a file saved during a long pass is taken
  // when its scene comes up, not a pass later.
  const readLocal = () => localDownloads([manualDir, DOWNLOADS]);
  const saved = readLocal();
  const byHand = (c) => c.scenes.some((sc) => [sc.video, ...sc.scripts].some((f) => lib.findLocalCopy(f, saved)));
  const order = [...queue].sort((a, b) => byHand(b) - byHand(a));
  const r = { ok: 0, failed: 0, generated: 0, slrStop: null, slrSkipped: 0, noRoom: 0, megaLeft: 0, dropped: 0 };
  const now = () => new Date().toISOString().slice(11, 19);
  let megaUntil = megaWaitUntil(userData);
  // A unit's error: MEGA out of bandwidth leaves it (and every later MEGA unit) for later; one trying again
  // won't fix is recorded as rejected; anything else is a failure, tried again in the next pass or run.
  const failedUnit = (u, err) => {
    const until = lib.megaBandwidthUntil(err.message);
    if (until) {
      if (Date.parse(until) > megaUntil) { megaUntil = Date.parse(until); saveMegaWait(userData, until); }
      console.log(`${now()} – ${u.name}: ${err.message}; left for later`);
      r.megaLeft++;
      return;
    }
    const reason = lib.permanentFailure(err.message);
    if (reason) {
      rejectedVideos.recordRejection(userData, {
        topicId: u.c.id, video: u.sc.video.name, title: u.c.title, url: u.c.url, reason,
        error: String(err.message).slice(0, 200), at: new Date().toISOString(),
      });
      console.log(`${now()} ✗ ${u.name}: ${err.message} (${reason}: not tried again)`);
      r.dropped++;
      return;
    }
    console.log(`${now()} ✗ ${u.name}: ${err.message}`);
    r.failed++;
  };
  const pending = order.flatMap((c) => c.scenes.map((sc) => {
    if (sc.packed) return { c, sc, name: `${lib.creatorFolder(c.title, c.author)}/${sc.video.name}`, dir: path.join(staging, `${sc.base}.unpacked`) };
    const { creator, stem } = lib.sceneNameOf(c, sc);
    const dir = path.join(incoming, creator, stem);
    return { c, sc, stem, name: `${creator}/${stem}`, dir, video: path.join(dir, stem + path.extname(sc.video.name).toLowerCase()) };
  }));
  // pixeldrain past its free daily transfer shares one speed cap among all downloads from this
  // address: its smallest files first then, so more scenes arrive sooner.
  if (pending.some((u) => u.sc.video.host === 'pixeldrain') && await pixeldrainThrottled()) {
    lib.smallestFirstOnHost(pending, 'pixeldrain');
    console.log('pixeldrain: over its free daily transfer (speed capped); its smallest files go first');
  }
  const running = new Set();
  // A folder another running unit is writing: fetchPacked leaves it alone like one already in the library.
  const busy = (u) => (dir) => [...running].some((o) => o !== u && o.dir === dir);
  let loginError = null;

  const runScene = async (u, local) => {
    const { c, sc, dir, stem, video } = u;
    try {
      // The account first (session, a download left), so a scene it can't fetch leaves no scripts behind.
      if (sc.video.host === slrHost.SLR_HOST && !lib.findLocalCopy(sc.video, local)) await slr.ready();
      for (const f of sc.scripts) await download(api, f, path.join(dir, lib.scriptFileName(stem, f.axis)), staging, local, { userData });
      let lengthMs = null;
      try { lengthMs = lib.scriptDurationMs(JSON.parse(fs.readFileSync(path.join(dir, lib.scriptFileName(stem, '')), 'utf8'))); } catch { /* unreadable script: download anyway */ }
      const got = await download(api, sc.video, video, staging, local, { scriptMs: lengthMs, vr: c.vr === true, userData });
      // Subtitles last and never in the way: one that can't be had is named in the log line, the scene stays.
      const subs = await lib.saveSubtitles(lib.subtitleTargets(stem, sc.subtitles), dir, {
        download: (f, dest) => download(api, f, dest, staging, local),
        convert: subtitleToSrt,
        remove: (p) => fs.rmSync(p, { force: true }),
      });
      writeAtomic(path.join(dir, 'eroscripts.json'), JSON.stringify(
        lib.sceneSidecar(c, sc.video, path.basename(video), new Date().toISOString(), subs.saved), null, 1));
      let note = '';
      {
        const why = await generateAxes(dir);
        if (why === null) { r.generated++; note = ' + twist checked'; } else note = ` (twist generation failed: ${why})`;
      }
      note += lib.subtitleNote(subs);
      const kind = c.favourite && c.live ? ` [favourite: ${c.favourite}]` : '';
      const reply = lib.replyNote([sc]);
      console.log(`${now()} ✓ ${u.name}${kind}${note}${got === 'local' ? ' (from Downloads)' : ''}${reply && ` (${reply})`}`);
      r.ok++;
    } catch (err) {
      // Not logged in to vrbangers.com: every later VRBangers scene would fail the same way.
      if (err instanceof LoginError) throw err;
      // Not logged in to SexLikeReal, or no download left: the pass's other SLR scenes wait, the rest goes on.
      if (err instanceof slrHost.SlrLoginError || err instanceof slrHost.SlrQuotaError) {
        r.slrStop = err instanceof slrHost.SlrQuotaError ? 'quota' : 'login';
        r.slrSkipped++;
        console.log(`${now()} – ${u.name}: ${err.message}; SexLikeReal scenes skipped from here`);
        return;
      }
      failedUnit(u, err);
    }
  };
  const runPacked = async (u, local) => {
    try {
      const p = await fetchPacked(u.c, u.sc, { api, userData, incoming, staging, local, now, busy: busy(u) });
      r.ok += p.ok; r.generated += p.generated;
    } catch (err) {
      failedUnit(u, err);
    }
  };
  const oneFinished = () => Promise.race([...running].map((u) => u.promise));

  while (!loginError) {
    const local = readLocal();
    for (let i = 0; i < pending.length;) {
      const u = pending[i];
      if (done.has(lib.fetchedKey(u.c.id, u.sc.video.name))) pending.splice(i, 1);
      else if (r.slrStop && u.sc.video.host === slrHost.SLR_HOST) { r.slrSkipped++; pending.splice(i, 1); } else {
        u.host = lib.findLocalCopy(u.sc.video, local) ? 'local' : u.sc.video.host;
        if (u.host === 'mega' && megaUntil > Date.now()) { r.megaLeft++; pending.splice(i, 1); } else i++;
      }
    }
    if (!pending.length) break;
    const i = lib.nextFetchUnit(pending, { running: [...running], parallel });
    if (i < 0) { await oneFinished(); continue; }
    const [u] = pending.splice(i, 1);
    // Another post already brought this scene (same folder and video file): leave the
    // folder alone. Its scripts, sidecar and length were judged when it came, so this
    // post's files and the current length rule don't apply to it.
    if (!u.sc.packed && fs.existsSync(u.video)) { console.log(`${now()} = ${u.name}: already in the library from another post; left as is`); continue; }
    const inFlight = [...running].reduce((n, o) => n + (o.sc.video.size || 0), 0);
    const short = disk.roomFor({ dir: incoming, bytes: u.sc.video.size, inFlight });
    if (short) { console.log(`${now()} – ${u.name}: ${short}; left for later`); r.noRoom++; continue; }
    const size = u.sc.video.size ? `, ${(u.sc.video.size / 1e9).toFixed(1)} GB` : '';
    if (parallel > 1) console.log(`${now()} → ${u.name}: ${u.host === 'local' ? 'saved by hand' : u.host}${size}`);
    running.add(u);
    u.promise = (u.sc.packed ? runPacked(u, local) : runScene(u, local))
      .catch((err) => { loginError ||= err; })
      .finally(() => running.delete(u));
  }
  await Promise.all([...running].map((u) => u.promise));
  if (loginError) throw loginError;
  if (r.megaLeft) {
    const at = new Date(megaUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    console.log(`MEGA: free bandwidth used up until ${at}; ${r.megaLeft} MEGA scene(s) left for later`);
  }
  return r;
}

/**
 * Unpack `archive` into `out`: unar (RAR 5 included), else bsdtar. Throws
 * when neither can. No stdin and a time limit: bsdtar asks for the password
 * of an encrypted ZIP on the terminal and would wait for it forever.
 */
async function unpack(archive, out) {
  const tries = [['unar', ['-q', '-f', '-D', '-o', out, archive]], ['bsdtar', ['-xf', archive, '-C', out]]];
  const errors = [];
  for (const [cmd, args] of tries) {
    const r = await spawnAsync(cmd, args, { timeout: 30 * 60 * 1000 });
    if (r.status === 0) return;
    const why = r.error?.code === 'ENOENT' ? 'not installed' : r.error?.code === 'ETIMEDOUT' ? 'timed out' : (r.stderr || r.stdout || '').trim().split('\n').pop();
    if (/password/i.test(why)) throw new Error(`${path.basename(archive)} is password-protected (the password is usually in the post); unpack it by hand`);
    errors.push(`${cmd}: ${why}`);
  }
  throw new Error(`can't unpack ${path.basename(archive)} (${errors.join('; ')}); brew install unar`);
}

/** Every file under `dir` (AppleDouble sidecars and __MACOSX left out), as `{name, path, size}`. */
function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('._') || e.name === '__MACOSX') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(full));
    else if (e.isFile()) out.push({ name: e.name, path: full, size: fs.statSync(full).size });
  }
  return out;
}

/**
 * A packed scene (lib.archiveScenes): download the archive into staging (or
 * take the copy saved by hand), unpack it, and file every scene inside
 * (lib.unpackedScenes) like a downloaded one: named, scripts under the
 * library's axis names, its subtitle files beside the video (lib.subtitleTargets),
 * sidecar (`video` = the archive, so it counts as fetched), the length rule. An archive that files no scene (none inside,
 * all under the minimum length, or all in the library already) is recorded as
 * rejected so it isn't fetched again. The archive and its unpacked files are
 * removed once filed; a failed unpack keeps the archive in staging for the next pass. A scene folder
 * another running download is writing (`busy(dir)`) is left alone like one already in the library.
 */
async function fetchPacked(c, sc, { api, userData, incoming, staging, local, now, busy = () => false }) {
  const archive = path.join(staging, sc.video.name);
  const got = await download(api, sc.video, archive, staging, local, { userData });
  const out = path.join(staging, `${sc.base}.unpacked`);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const r = { ok: 0, generated: 0 };
  try {
    await unpack(archive, out);
    const scenes = lib.unpackedScenes(filesUnder(out), { vr: c.vr });
    const creator = lib.creatorFolder(c.title, c.author);
    const reject = (reason, extra = {}) => rejectedVideos.recordRejection(userData, {
      topicId: c.id, video: sc.video.name, title: c.title, url: c.url, reason, ...extra, at: new Date().toISOString(),
    });
    if (!scenes.length) {
      reject('no-video');
      console.log(`${now()} – ${creator}/${sc.video.name}: no scene inside; skipped`);
      fs.rmSync(archive, { force: true });
      return r;
    }
    const shared = c.scenes.length > 1 || scenes.length > 1;
    for (const s of scenes) {
      const stem = lib.sceneTitle({ title: c.title, author: c.author, video: s.video.name, shared });
      const dir = path.join(incoming, creator, stem);
      const video = path.join(dir, stem + path.extname(s.video.name).toLowerCase());
      const held = fs.existsSync(video) ? 'already in the library' : busy(dir) ? 'being downloaded for another post' : null;
      if (held) { console.log(`${now()} = ${creator}/${stem}: ${held}; left as is`); continue; }
      fs.mkdirSync(dir, { recursive: true });
      for (const f of s.scripts) fs.renameSync(f.path, path.join(dir, lib.scriptFileName(stem, f.axis)));
      fs.renameSync(s.video.path, video);
      const subs = await lib.saveSubtitles(lib.subtitleTargets(stem, s.subtitles), dir, {
        download: (f, dest) => fs.renameSync(f.path, dest),
        convert: subtitleToSrt,
        remove: (p) => fs.rmSync(p, { force: true }),
      });
      writeAtomic(path.join(dir, 'eroscripts.json'), JSON.stringify({
        topicId: c.id, url: c.url, title: c.title, author: c.author, tags: c.tags,
        video: sc.video.name, archiveEntry: s.video.name, file: path.basename(video), scenes: c.scenes.length,
        ...(subs.saved.length ? { subtitles: subs.saved } : {}), at: new Date().toISOString(),
      }, null, 1));
      let note = '';
      {
        const why = await generateAxes(dir);
        if (why === null) { r.generated++; note = ' + twist checked'; } else note = ` (twist generation failed: ${why})`;
      }
      note += lib.subtitleNote(subs);
      console.log(`${now()} ✓ ${creator}/${stem}${note} (unpacked from ${sc.video.name}${got === 'local' ? ', saved by hand' : ''})`);
      r.ok++;
    }
    // Nothing filed: no sidecar names this archive, so record it, or every pass and run fetches it again.
    if (!r.ok) reject('duplicate');
    fs.rmSync(archive, { force: true });
    return r;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/**
 * The posts swiped in npm run scout:report's deck (lib.readSwipes): none when the file isn't there; an
 * unreadable one is reported and counts as none.
 */
function readSwipesFile(userData) {
  const file = path.join(userData, lib.SWIPES_FILE);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return lib.readSwipes(null); }
  try { return lib.readSwipes(JSON.parse(text)); } catch (err) {
    console.error(`Ignoring ${file}: ${err.message}`);
    return lib.readSwipes(null);
  }
}

/**
 * `--auto`'s posts: those swiped right in the swipe deck (readSwipesFile) and the EroScripts posts wanted on
 * the Creators site (<userData>/creator-swipes.json, lib.creatorWants; missing or unreadable: none).
 */
function wantedPosts(userData) {
  const { wanted } = readSwipesFile(userData);
  let creators = new Set();
  try { creators = lib.creatorWants(JSON.parse(fs.readFileSync(path.join(userData, lib.CREATOR_SWIPES_FILE), 'utf8'))); } catch { /* none */ }
  return new Set([...wanted, ...creators]);
}

/**
 * The saved list as a download queue (content-rule breaks dropped, a post swiped right or wanted kept where the
 * rule lets it: lib.contentRuleBreak; `--ids` applied;
 * `--auto`: only posts swiped right or wanted on the Creators site, wantedPosts and
 * lib.autoFetchPick), checked again against the
 * library as it is now (lib.notYetHeld). Without `--slr` its SexLikeReal scenes are left out (lib.leaveOutSlr):
 * they cost the account's weekly quota, and the weekly SLR run takes them post by post. `record`: save which
 * scenes were left out for a video the library holds (writeHeld).
 */
function savedQueue(opts, { userData, config, incoming, record = false }) {
  const file = listPath(userData);
  if (!fs.existsSync(file)) throw new Error(`No scout list at ${file}; run npm run eroscripts:scout first.`);
  const { favourites, scoring } = live.scoutPreferences(config);
  const candidates = JSON.parse(fs.readFileSync(file, 'utf8')).candidates.map((c) => lib.withCurrentFavourite(c, favourites));
  const wanted = wantedPosts(userData);
  const breaks = {};
  for (const c of candidates) {
    const rule = lib.contentRuleBreak(c, wanted.has(c.id));
    if (rule) breaks[rule] = (breaks[rule] || 0) + 1;
  }
  const dropped = Object.values(breaks).reduce((n, k) => n + k, 0);
  if (dropped) console.log(`Dropped ${dropped} waiting posts that break the content rules ${JSON.stringify(breaks)}`);
  const picked = lib.downloadQueue(candidates, scoring, favourites, wanted)
    .filter((c) => (!opts.ids || opts.ids.has(c.id)) && (!opts.auto || lib.autoFetchPick(c, wanted)));
  const { library, knownTopics, turnedDown } = scoutContext(config, userData, incoming);
  const ownTopics = new Set();
  const done = fetchedScenes(incoming, userData, ownTopics);
  const held = lib.notYetHeld(picked, { knownTopics, ownTopics, turnedDown, libraryVideos: library.videos });
  if (held.posts || held.scenes) console.log(`Skipped what the library holds now: ${held.posts} posts, ${held.scenes} more scenes`);
  if (record) writeHeld(userData, held.held, library);
  if (opts.slr) return held.queue;
  const left = lib.leaveOutSlr(held.queue, (id, video) => done.has(lib.fetchedKey(id, video)));
  if (left.scenes) console.log(`Left for the weekly SLR run (--slr): ${left.scenes} SexLikeReal video(s) in ${left.posts} post(s)`);
  return left.queue;
}

const HELD_FILE = 'eroscripts-scout-held.json';

/**
 * Save the waiting scenes the fetch leaves out because the library holds their video under another post or name
 * (lib.notYetHeld's `held`), for the Downloads page (crates/scout-report/src/downloads.rs):
 * `{version, at, scenes: {"<topic>|<video>": "<the library video's file name, no extension>"}}`, written anew by
 * every whole `--fetch`, so a scene whose library video went is fetched and listed as waiting again.
 */
function writeHeld(userData, held, library) {
  const names = new Map(library.videos.map((core, i) => [core, path.parse(library.videoNames[i]).name]));
  const scenes = Object.fromEntries(held.map((h) => [lib.fetchedKey(h.id, h.video), names.get(h.by)]));
  writeAtomic(path.join(userData, HELD_FILE), JSON.stringify({ version: 1, at: new Date().toISOString(), scenes }, null, 1));
}

/** Write ~/Downloads/download-for-fs.txt: the waiting posts' files to download by hand. */
function manualList(opts, { userData, config, incoming }) {
  const done = fetchedScenes(incoming, userData);
  const posts = lib.manualDownloads(savedQueue(opts, { userData, config, incoming }), (id, video) => done.has(lib.fetchedKey(id, video)));
  fs.mkdirSync(opts.manualDir, { recursive: true });
  const out = path.join(DOWNLOADS, 'download-for-fs.txt');
  fs.writeFileSync(out, lib.manualListText(posts, { folder: opts.manualDir }));
  const account = posts.reduce((n, p) => n + p.account.length, 0);
  console.log(`${out}: ${posts.length} posts, ${posts.reduce((n, p) => n + p.files.length, 0)} files to download by hand into ${opts.manualDir}${account ? `; ${account} SexLikeReal videos --fetch takes with the account` : ''}`);
  return 0;
}

async function fetchAll(opts, { api, userData, config, incoming }) {
  const queue = savedQueue(opts, { userData, config, incoming, record: !opts.dryRun && !opts.ids });
  const gb = queue.reduce((n, c) => n + c.scenes.reduce((m, sc) => m + (sc.video.size || 0), 0), 0) / 1e9;
  console.log(`Queue: ${queue.length} posts, ${queue.reduce((n, c) => n + c.scenes.length, 0)} videos, ${gb.toFixed(1)} GB → ${incoming}`);
  if (opts.dryRun) {
    for (const c of queue) console.log(`  ${(lib.hasHandmadeTwist(c) ? 'twist' : '-').padEnd(6)} ${c.id} ${c.title}`);
    const vrb = await probeVrbangers(queue, { userData, incoming });
    const slrExit = await planSlr(queue, { userData, incoming });
    const gofileExit = await planGofile(queue, { userData, incoming });
    return Math.max(vrb, slrExit, gofileExit, await planYtDlp(queue, { userData, incoming }));
  }
  ensureLibrarySource(userData, { name: FOLDER, path: incoming });
  const staging = path.join(path.dirname(incoming), '_staging');
  let last = null;
  let did = false;
  for (let pass = 1; pass <= Math.max(1, opts.passes); pass++) {
    console.log(`Pass ${pass}/${Math.max(1, opts.passes)}`);
    // Chrome (vrbangers.com) starts with the pass's first VRBangers scene and is closed when the pass ends, failed or not.
    const r = await vrbangers.run(() => fetchPass(queue, { api, userData, incoming, staging, manualDir: opts.manualDir, parallel: opts.parallel ?? 1 }));
    const slrWaiting = r.slrSkipped ? `; ${r.slrSkipped} SexLikeReal scene${r.slrSkipped > 1 ? 's' : ''} waiting (${r.slrStop === 'quota' ? 'no video download left on the account' : 'not logged in to SexLikeReal'})` : '';
    const noRoom = r.noRoom ? `; ${r.noRoom} left for later: not enough disk space (${prefs.DISK.minFreePercent}% kept free)` : '';
    const dropped = r.dropped ? `; ${r.dropped} given up for good (file gone, broken or the wrong video)` : '';
    const megaLeft = r.megaLeft ? `; ${r.megaLeft} MEGA scene(s) left for later (free bandwidth used up)` : '';
    console.log(`Pass ${pass}: ${r.ok} downloaded (${r.generated} with generated axes), ${r.failed} failed${dropped}${slrWaiting}${noRoom}${megaLeft}`);
    if (r.ok) dedupeAfterFetch(userData);
    last = r;
    did ||= r.ok + r.failed + r.dropped > 0;
    if (!r.failed) break;
    if (pass < opts.passes) {
      console.log(`Waiting ${opts.wait / 60} min for host quotas`);
      await new Promise((resolve) => setTimeout(resolve, opts.wait * 1000));
    }
  }
  if (last.failed || last.noRoom || last.megaLeft) return 2;
  // SexLikeReal scenes left: not logged in is 3 when they were all there was to do; no download left is work left.
  if (last.slrStop === 'login') return did ? 2 : 3;
  return last.slrStop ? 2 : 0;
}

/**
 * `--fetch --dry-run`: each waiting vrbangers.com scene's signed link is
 * read (logged in) and asked for its first byte, nothing downloaded; the
 * file taken, its size and when the link expires are printed (the token
 * redacted). Chrome is closed at the end.
 */
async function probeVrbangers(queue, { userData, incoming }) {
  const done = fetchedScenes(incoming, userData);
  const scenes = queue.flatMap((c) => c.scenes.filter((sc) => sc.video.host === vrbHost.VRBANGERS_HOST && !done.has(lib.fetchedKey(c.id, sc.video.name))).map((sc) => ({ c, sc })));
  if (!scenes.length) return 0;
  console.log(`vrbangers.com: resolving ${scenes.length} signed link${scenes.length > 1 ? 's' : ''} (1-byte probe, nothing downloaded)`);
  let failed = 0;
  await vrbangers.run(async () => {
    for (const { c, sc } of scenes) {
      const { creator, stem } = lib.sceneNameOf(c, sc);
      try {
        const { link, status, total } = await vrbangers.probe(sc.video);
        const hours = link.expires ? Math.round((link.expires * 1000 - Date.now()) / 3_600_000) : null;
        const planned = link.file === sc.video.name ? 'as planned' : `planned ${sc.video.name}`;
        console.log(`  ${c.id} ${creator}/${stem}\n    ${link.file} (${link.quality}, ${planned}) → HTTP ${status}, ${total ? `${(total / 1e9).toFixed(2)} GB` : 'size unknown'}${link.expires ? `, link expires ${new Date(link.expires * 1000).toISOString()} (in ${hours} h)` : ''}\n    ${redactUrl(link.url)}`);
        if (status !== 206 && status !== 200) failed++;
      } catch (err) {
        if (err instanceof LoginError) throw err;
        console.log(`  ${c.id} ${creator}/${stem}: ✗ ${err.message}`);
        failed++;
      }
    }
  });
  return failed ? 2 : 0;
}

/**
 * `--fetch --dry-run`: the SexLikeReal account's video downloads left and,
 * for each waiting SLR scene, the download it would take (type, size, read
 * from the scene's download options with the account) and where it goes. No
 * download link is asked for: that request uses up one of the downloads.
 * Not logged in: 3; scenes that don't fit the quota or the caps: 2.
 */
async function planSlr(queue, { userData, incoming }) {
  const done = fetchedScenes(incoming, userData);
  const scenes = queue.flatMap((c) => c.scenes.filter((sc) => sc.video.host === slrHost.SLR_HOST && !done.has(lib.fetchedKey(c.id, sc.video.name))).map((sc) => ({ c, sc })));
  if (!scenes.length) return 0;
  console.log(`sexlikereal.com: planning ${scenes.length} download${scenes.length > 1 ? 's' : ''} (download options only; no download link asked for, nothing used up)`);
  let quota;
  try { quota = await slr.quota(); } catch (err) {
    if (err instanceof slrHost.SlrLoginError) { console.log(`  ${err.message}`); return 3; }
    throw err;
  }
  const short = Math.max(0, scenes.length - Math.max(0, quota.remaining));
  console.log(`  ${quota.remaining} of ${quota.total ?? '?'} video downloads left (rolling 7 days)${short ? `; ${short} scene${short > 1 ? 's' : ''} would wait` : ''}`);
  let failed = 0;
  for (const { c, sc } of scenes) {
    const { creator, stem } = lib.sceneNameOf(c, sc);
    const target = path.join(incoming, creator, stem, stem + path.extname(sc.video.name).toLowerCase());
    try {
      const pick = await slr.plan(sc.video);
      console.log(`  ${c.id} ${sc.video.url}\n    ${pick.type}: ${pick.width ? `${pick.width}×` : ''}${pick.height} ${pick.codec || ''}, ${pick.size ? `${(pick.size / 1e9).toFixed(2)} GB` : 'size unknown'}\n    → ${target}`);
    } catch (err) {
      console.log(`  ${c.id} ${creator}/${stem}: ✗ ${err.message}`);
      failed++;
    }
  }
  return failed || short ? 2 : 0;
}

/**
 * `--fetch --dry-run`: each waiting Pornhub, hanime1 and iwara scene's metadata read again with
 * yt-dlp (nothing downloaded): the height the download gets within the caps, its size when the
 * site tells, the video's length against the main script's, and where it goes. yt-dlp
 * missing, a video gone or a length that doesn't fit: 2.
 */
async function planYtDlp(queue, { userData, incoming }) {
  const done = fetchedScenes(incoming, userData);
  let failed = 0;
  for (const [host, site, , address] of YT_DLP_HOSTS) {
    const scenes = queue.flatMap((c) => c.scenes.filter((sc) => sc.video.host === host && !done.has(lib.fetchedKey(c.id, sc.video.name))).map((sc) => ({ c, sc })));
    if (!scenes.length) continue;
    console.log(`${address}: reading ${scenes.length} video${scenes.length > 1 ? 's' : ''} with yt-dlp (metadata only, nothing downloaded)`);
    for (const { c, sc } of scenes) {
      const { creator, stem } = lib.sceneNameOf(c, sc);
      const target = path.join(incoming, creator, stem, stem + path.extname(sc.video.name).toLowerCase());
      const cap = heightCap(c.vr === true);
      try {
        const info = await site.info(sc.video.url, cap);
        const scriptMs = sc.durationMs || null;
        const fits = phHost.pornhubFits(info.durationSec, scriptMs);
        const how = host === phHost.PORNHUB_HOST ? `, -f "${phHost.pornhubFormat(cap)}"` : '';
        const size = info.size ? `, ${(info.size / 1e6).toFixed(0)} MB` : '';
        console.log(`  ${c.id} ${sc.video.url}\n    ${info.height}p (cap ${cap}p${how})${size}, ${info.durationSec ? clock(info.durationSec * 1000) : 'length unknown'}${scriptMs ? `, script ${clock(scriptMs)}${fits ? '' : ': not this scene\'s video'}` : ''}\n    → ${target}`);
        if (!fits) failed++;
      } catch (err) {
        console.log(`  ${c.id} ${sc.video.url}: ✗ ${err.message}`);
        failed++;
        if (err instanceof phHost.YtDlpMissingError) return 2;
      }
    }
  }
  return failed ? 2 : 0;
}

/**
 * `--fetch --dry-run`: each waiting gofile scene's folder listed again (as the download does) and
 * its video asked for one byte, nothing downloaded: the answer and the size, and where it goes.
 * A file gone or refused: 2.
 */
async function planGofile(queue, { userData, incoming }) {
  const done = fetchedScenes(incoming, userData);
  const scenes = queue.flatMap((c) => c.scenes.filter((sc) => !sc.packed && sc.video.host === gofileHost.GOFILE_HOST && !done.has(lib.fetchedKey(c.id, sc.video.name))).map((sc) => ({ c, sc })));
  if (!scenes.length) return 0;
  console.log(`gofile.io: probing ${scenes.length} video${scenes.length > 1 ? 's' : ''} (folder listed again, 1 byte asked for, nothing downloaded)`);
  let failed = 0;
  for (const { c, sc } of scenes) {
    const { creator, stem } = lib.sceneNameOf(c, sc);
    const target = path.join(incoming, creator, stem, stem + path.extname(sc.video.name).toLowerCase());
    try {
      const { status, total } = await gofile.probe(sc.video);
      console.log(`  ${c.id} ${sc.video.name}\n    HTTP ${status}, ${total ? `${(total / 1e6).toFixed(0)} MB` : 'size unknown'}${sc.video.size && total && total !== sc.video.size ? ` (listed ${(sc.video.size / 1e6).toFixed(0)} MB)` : ''}\n    → ${target}`);
    } catch (err) {
      console.log(`  ${c.id} ${sc.video.name}: ✗ ${err.message}`);
      failed++;
    }
  }
  return failed ? 2 : 0;
}

// ── Frames ──────────────────────────────────────────────────────────────

/**
 * `--frames N`: frames for the swipe deck (scripts/scout-frames.mjs). First the frames file
 * (`<userData>/eroscripts-scout-frames.json`) takes in what earlier runs left (frames.migrateFrames:
 * records still on the scan state, folders on disk without a record). Then the waiting posts
 * frames.framesQueue picks, in the swipe deck's order (not in the library: lib.notYetHeld and the scout's own
 * sidecars; not swiped either way; no frames or a failure older than a week, or frames that want more:
 * frames.wantsMoreFrames; a picture the deck's checks leave out doesn't count as one of a post's),
 * at most `opts.frames` of them read (none started later than `opts.minutes` into the run), each recorded
 * in the frames file (`frames` / `framesFailed`) as it's done. The scan state and the list are only read, so
 * this runs beside a scan or a download (its own lock). A host whose allowance runs out (MEGA's bandwidth)
 * or whose share of the day is read (frames.HOST_DAY_BYTES) is skipped for the rest of the run; a post that
 * only such hosts hold back isn't a failure. Exit 2 when posts are left.
 */
async function makeFrames(opts, { api, userData, config, incoming }) {
  const state = readScoutState(userData);
  const framesFile = frames.readFramesFile(userData);
  const moved = frames.migrateFrames(framesFile, { state, onDisk: frames.framesOnDisk(userData) });
  if (moved.fromState || moved.fromDisk) {
    frames.writeFramesFile(userData, framesFile);
    console.log(`Frames: ${frames.FRAMES_FILE} took in ${moved.fromState} records from the scan state and ${moved.fromDisk} frames folders without a record`);
  }
  const listFile = listPath(userData);
  let candidates;
  try { candidates = JSON.parse(fs.readFileSync(listFile, 'utf8')).candidates || []; } catch {
    console.log(`No scout list at ${listFile}; no frames to make.`);
    return 0;
  }
  const { wanted, hidden } = readSwipesFile(userData);
  const { library, knownTopics, turnedDown } = scoutContext(config, userData, incoming);
  const ownTopics = new Set();
  fetchedScenes(incoming, userData, ownTopics);
  const open = new Set(lib.notYetHeld(candidates, { knownTopics, turnedDown, libraryVideos: library.videos }).queue.map((c) => c.id));
  const checks = frames.readPictureChecks(userData);
  const queue = frames.framesQueue(candidates.filter((c) => !opts.ids || opts.ids.has(c.id)), {
    state, framesFile, swiped: new Set([...wanted, ...hidden]), inLibrary: (c) => ownTopics.has(c.id) || !open.has(c.id),
    checks,
  });
  const again = queue.filter((q) => q.more).length;
  const short = queue.filter((q) => q.pictures < frames.MIN_PICTURES).length;
  console.log(`Frames: ${queue.length} unswiped waiting posts to read (${short} whose card is short of the deck's ${frames.MIN_PICTURES} pictures: those first; ${again} with frames from before, short of ${frames.FRAMES_WANTED} or of a video); reading at most ${opts.frames}${opts.minutes ? ` in ${opts.minutes} min` : ''}`);
  const { File } = await import('megajs');
  const cookie = api._headers().Cookie;
  const stopped = new Map();
  const deps = { File, rule34video, pmvhaven, slr, gofile, ytdlp: { [ytSites.HANIME1_HOST]: hanime1, [ytSites.IWARA_HOST]: iwara }, forumHeaders: cookie ? { Cookie: cookie } : {}, stopped };
  const pacer = createPacer();
  const failed = {};
  const skipped = {};
  let made = 0; let frameCount = 0; let tried = 0; let left = 0; let bytes = 0;
  const started = Date.now();
  const deadline = opts.minutes ? started + opts.minutes * 60_000 : Infinity;
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  const fail = (reason) => { const key = reason.replace(/\s*\(.*$/, ''); failed[key] = (failed[key] || 0) + 1; };
  // What can be read, in the queue's order; `hosts`: the ones a post's videos sit on.
  const pending = [];
  for (const { c } of queue) {
    const plans = frames.frameSources(c);
    if (!plans.length) { const why = frames.frameSource(c).skip; skipped[why] = (skipped[why] || 0) + 1; continue; }
    pending.push({ c, plans, hosts: [...new Set(plans.map((p) => p.host))] });
  }
  const readPost = async ({ c, plans }) => {
    if (plans.some((p) => p.forum)) await pacer.wait();
    const dir = frames.postFramesDir(userData, c.id);
    const was = framesFile.topics[c.id]?.frames || null;
    const have = frames.sortFrames(was?.files || []).filter((f) => fs.existsSync(path.join(dir, f)));
    const t0 = Date.now();
    const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
    try {
      const r = await frames.postFrames(c, dir, deps, { have });
      frames.recordFrames(framesFile, c.id, { source: [...new Set([was?.source, r.source].filter(Boolean).flatMap((src) => src.split('; ')))].join('; '), files: r.files, videos: r.videos });
      for (const [host, n] of Object.entries(r.read)) frames.addHostBytes(framesFile, host, n);
      made++;
      frameCount += r.files.length - have.length;
      bytes += r.bytes;
      for (const host of r.stopHosts) stopped.set(host, 'its allowance ran out');
      if (r.error) fail(r.error);
      console.log(`  ✓ ${c.id} ${r.source || 'nothing new'}: ${r.files.length} frame${r.files.length > 1 ? 's' : ''}${have.length ? ` (${have.length} from before)` : ''}${r.bytes ? `, ${mb(r.bytes)}` : ''}, ${secs()}${r.error ? `; ${r.error}` : ''}`);
    } catch (err) {
      const reason = err instanceof frames.FrameError ? err.reason : `${plans[0].host}: ${err.message}`;
      for (const host of err.stopHosts || []) stopped.set(host, reason);
      if (err.stopHost) {
        // The host's allowance, not the post: it waits for a later run.
        left++;
        console.log(`  … ${c.id} ${reason}: left for a later run (${secs()})`);
        return;
      }
      frames.recordFramesFailed(framesFile, c.id, reason);
      fs.rmSync(dir, { recursive: true, force: true });
      fail(reason);
      console.log(`  ✗ ${c.id} ${reason} (${secs()})`);
    }
    frames.writeFramesFile(userData, framesFile);
  };
  // Up to `parallel` posts at once, never two on one host (frames.nextFramesPost). An error outside a
  // post's own (the frames file can't be written) ends the run once the posts being read are done.
  const parallel = opts.parallel || 1;
  const running = new Set();
  let fatal = null;
  while (pending.length && !fatal && tried < opts.frames && Date.now() < deadline) {
    for (let i = 0; i < pending.length;) {
      const u = pending[i];
      for (const host of u.hosts) {
        if (!stopped.has(host) && frames.hostShareUsed(framesFile, host)) stopped.set(host, `today's ${mb(frames.HOST_DAY_BYTES[host])} of it are read (the downloads need the rest)`);
      }
      if (u.hosts.every((host) => stopped.has(host))) { left++; pending.splice(i, 1); } else i++;
    }
    if (!pending.length) break;
    const i = frames.nextFramesPost(pending, { running: [...running], parallel });
    if (i < 0) { await Promise.race([...running].map((u) => u.promise)); continue; }
    const [u] = pending.splice(i, 1);
    tried++;
    running.add(u);
    u.promise = readPost(u).catch((err) => { fatal ||= err; }).finally(() => running.delete(u));
  }
  await Promise.all([...running].map((u) => u.promise));
  if (fatal) throw fatal;
  left += pending.length;
  const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
  const nFailed = Object.values(failed).reduce((n, k) => n + k, 0);
  console.log(`Frames: ${made} posts got ${frameCount} frames (${mb(bytes)} read, ${clock(Date.now() - started)}), ${nFailed} failed${nFailed ? ` (${list(failed)})` : ''}`);
  if (Object.keys(skipped).length) console.log(`  skipped, no free source: ${list(skipped)}`);
  for (const [host, why] of stopped) console.log(`  ${host} stopped for this run: ${why}`);
  if (left) console.log(`  ${left} posts left for the next run`);
  return left ? 2 : 0;
}

// ── Retitle ─────────────────────────────────────────────────────────────

/** Rename fetched scenes to `Artist - Title (metadata)` and move config.json's paths with them. */
function retitle(opts, { userData, incoming }) {
  if (!opts.dryRun && appRunning(userData)) {
    console.error('FunSync is running. Close it, then re-run --retitle: config.json holds the scene paths.');
    return 2;
  }
  const scenes = [];
  walk(incoming, 0, (full, e) => {
    if (e.name !== 'eroscripts.json') return;
    const dir = path.dirname(full);
    try {
      const rec = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (opts.ids && !opts.ids.has(Number(rec.topicId))) return;
      scenes.push({ dir, rec, files: fs.readdirSync(dir).filter((n) => !n.startsWith('._')) });
    } catch { process.stderr.write(`! unreadable ${full}\n`); }
  });
  const moves = lib.retitlePlan(scenes, incoming, (p) => fs.existsSync(p));
  const rel = (p) => path.relative(incoming, p);
  for (const m of moves) console.log(`${rel(m.from)}\n  → ${rel(m.to)}`);
  console.log(`${moves.length} of ${scenes.length} scenes ${opts.dryRun ? 'would be renamed' : 'to rename'}`);
  if (opts.dryRun || !moves.length) return 0;
  return applyMoves(moves, { userData, incoming, sidecar: 'eroscripts.json' });
}

// ── Status, daily run, run locks ────────────────────────────────────────

const DAILY_FILE = 'eroscripts-scout-daily.json';

/** `--status`: the scan state, backfill progress and waiting list, offline. */
function status({ userData, config, incoming }) {
  const state = readScoutState(userData);
  const { favourites, scoring } = live.scoutPreferences(config);
  let saved = [];
  try { saved = JSON.parse(fs.readFileSync(path.join(userData, 'eroscripts-scout.json'), 'utf8')).candidates || []; } catch { /* no list yet */ }
  const done = fetchedScenes(incoming, userData);
  const wanted = wantedPosts(userData);
  const candidates = lib.downloadQueue(saved, scoring, favourites, wanted).filter((c) => c.scenes.some((sc) => !done.has(lib.fetchedKey(c.id, sc.video.name))));
  let daily = null;
  try { daily = JSON.parse(fs.readFileSync(path.join(userData, DAILY_FILE), 'utf8')); } catch { /* no daily run yet */ }
  for (const line of lib.scoutStatus(state, { candidates, scoring, wanted, daily })) console.log(line);
  return 0;
}

/** The exit code of a run step: rate limit 2, expired session or VRBangers login 3; other errors are thrown. */
async function exitCodeOf(step) {
  try {
    return await step();
  } catch (err) {
    if (err instanceof RateLimitedError) { console.error(err.message); return 2; }
    if (err instanceof SessionExpiredError) { console.error(err.message); return 3; }
    if (err instanceof LoginError) { console.error(`vrbangers.com: ${err.message}`); return 3; }
    throw err;
  }
}

/**
 * `--titles`: title, author, dates and images for judged posts that lack them (lib.topicsMissingInfo:
 * the waiting posts first, best score first, then newest first), paced like a scan, and the script
 * preview of each waiting post's first scene (lib.candidatesMissingPreview; one more read). A post the
 * forum no longer has (404) is marked `gone`; a run that hits the rate limit or a run of refusals
 * (expired session) stops, saving what it has.
 */
async function fillTitles({ api, userData }) {
  const pacer = createPacer();
  const state = readScoutState(userData);
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(listPath(userData), 'utf8')); } catch { /* no list yet */ }
  const waiting = saved?.candidates || [];
  // Pictures picked the old way are read again only for the posts the deck still deals (not swiped either way):
  // theirs are the pictures that show. Swiped ones are read only when they lack a title or images.
  const { wanted, hidden } = readSwipesFile(userData);
  const ids = lib.topicsMissingInfo(state, waiting.filter((c) => !wanted.has(c.id) && !hidden.has(c.id)).map((c) => c.id));
  // Waiting posts without a script preview (length, heat strip): read with their post, in deck order.
  const previewless = new Map(lib.candidatesMissingPreview(waiting).map((c) => [c.id, c]));
  console.log(`${ids.length} judged posts without a title or current images, ${previewless.size} waiting posts without a script preview`);
  let done = 0; let gone = 0; let refused = 0; let skipped = 0; let previews = 0;
  const scripts = new Map();
  const preview = async (c) => {
    if (!previewless.delete(c.id)) return;
    await addScenePreviews(api, pacer, c.scenes.slice(0, 1), scripts);
    scripts.clear();
    previews++;
  };
  const save = () => {
    writeScoutState(userData, state);
    if (saved && previews) writeScoutList(userData, saved);
  };
  try {
    for (const id of ids) {
      await pacer.wait();
      const data = await api.getTopicData(id);
      if (data?.error_type === 'rate_limit') throw new RateLimitedError();
      if (data?.error_type === 'not_found') { lib.addPostInfo(state, id, null); gone++; refused = 0; continue; }
      if (!data?.title) {
        skipped++;
        // 20 refusals or empty answers in a row: the session or the forum is down; go on next run.
        if (++refused >= 20) throw (data?.error_type === 'invalid_access' ? new SessionExpiredError() : new RateLimitedError());
        continue;
      }
      refused = 0;
      lib.addPostInfo(state, id, data);
      if (previewless.has(id)) await preview(previewless.get(id));
      if (++done % 50 === 0) {
        save();
        console.log(`  ${done} of ${ids.length}`);
      }
    }
    for (const c of [...previewless.values()]) {
      await preview(c);
      if (previews % 50 === 0) {
        save();
        console.log(`  ${previews} script previews`);
      }
    }
  } finally {
    save();
    console.log(`Titles: ${done} filled in, ${gone} posts gone, ${skipped} unreadable (tried again next run); ${previews} script previews`);
  }
  return skipped ? 2 : 0;
}

/**
 * `--daily`: a scan (new posts plus the usual backfill), then `--fetch --auto`, each step holding its own
 * run lock (lib.SCOUT_LOCKS) only while it runs. A step whose lock another run holds is skipped, exit 2
 * (that run is doing the work), and the next step goes on. `<userData>/eroscripts-scout-daily.json`
 * records when each step started, its exit code and, for a skipped step, the busy lock and its holder
 * (`<step>Skipped`); it's written after each step, first right after the scan, so the day's run shows as
 * done while the downloads go on. Frames are a separate run (`--frames`).
 */
async function daily(opts, ctx) {
  const file = path.join(ctx.userData, DAILY_FILE);
  const record = {};
  const step = async (key, kind, run) => {
    record[`${key}At`] = new Date().toISOString();
    const holder = takeRunLock(ctx.userData, kind);
    if (holder) {
      console.log(`Daily: ${lib.lockBusyMessage(kind, describeHolder(holder))}; step skipped`);
      record[`${key}Exit`] = 2;
      record[`${key}Skipped`] = `${lib.SCOUT_LOCKS[kind].file} held by ${describeHolder(holder)}`;
    } else {
      try { record[`${key}Exit`] = await run(); } finally { freeRunLock(ctx.userData, kind); }
    }
    writeAtomic(file, JSON.stringify(record, null, 1));
    return record[`${key}Exit`];
  };
  const scanExit = await step('scan', 'scan', () => exitCodeOf(() => scan(opts, ctx)));
  if (scanExit === 3) return 3;
  console.log('\nDaily: downloading the waiting posts swiped right');
  const fetchExit = await step('fetch', 'fetch', () => exitCodeOf(() => fetchAll({ ...opts, fetch: true, auto: true }, ctx)));
  return scanExit || fetchExit;
}

/**
 * Take the run lock of `kind` (lib.SCOUT_LOCKS: scan, fetch or frames): null when this run holds
 * `<userData>/<lock file>` (`<pid>`, freed at exit or by freeRunLock), else the holder of the live run
 * that does. A lock whose pid has ended is taken over (scripts/host-env.mjs).
 */
function takeRunLock(userData, kind) {
  return takePidLock(path.join(userData, lib.SCOUT_LOCKS[kind].file));
}

function freeRunLock(userData, kind) {
  releasePidLock(path.join(userData, lib.SCOUT_LOCKS[kind].file));
}

/** Take `kind`'s run lock for the whole run; false, after naming the run that has it, when it's busy. */
function lockRun(userData, kind) {
  const holder = takeRunLock(userData, kind);
  if (holder) console.error(`${lib.lockBusyMessage(kind, describeHolder(holder))}; try again when it ends.`);
  return !holder;
}

// ── Main ────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  const userData = opts.userData || defaultUserDataDir();
  const config = readConfig(userData);
  const incoming = downloadFolder(config, FOLDER, opts.incoming).path;
  if (opts.status) return status({ userData, config, incoming });
  const kind = lib.scoutLockFor(opts);
  if (opts.retitle || opts.manualList) {
    if (!lockRun(userData, kind)) return 2;
    return opts.retitle ? retitle(opts, { userData, incoming }) : manualList(opts, { userData, config, incoming });
  }
  const session = config.settings?.eroscripts?.session || {};
  if (!session.cookie) { console.error('Not logged in to EroScripts. Log in from the app (EroScripts panel), then re-run.'); return 3; }
  if (kind && !lockRun(userData, kind)) return 2;

  // The API module logs through shared/logger.js; keep the CLI's output clean.
  const log = require('../shared/logger.js');
  log.transports.file.level = false;
  log.transports.console.level = false;
  const { EroScriptsAPI } = require('../shared/eroscripts-api.js');
  const api = new EroScriptsAPI();
  api.restoreSession(session.cookie, session.username);
  vrbangers = vrbHost.createVrbangers({ userData, credentialsFile: opts.vrbCredentials, log: (m) => process.stderr.write(`  vrbangers.com: ${m}\n`) });
  slr = slrHost.createSlr({ userData, log: (m) => process.stderr.write(`  sexlikereal.com: ${m}\n`) });
  gofile = gofileHost.createGofile({ tokenFile: path.join(userData, gofileHost.GOFILE_TOKEN_FILE) });

  const ctx = { api, userData, config, incoming };
  if (opts.daily) return daily(opts, ctx);
  if (opts.frames !== undefined) return exitCodeOf(() => makeFrames(opts, ctx));
  if (opts.add) return exitCodeOf(() => addPicked(opts, ctx));
  if (opts.titles) return exitCodeOf(() => fillTitles(ctx));
  return exitCodeOf(() => (opts.fetch ? fetchAll(opts, ctx) : scan(opts, ctx)));
}

main().then((code) => process.exit(code), (err) => {
  console.error(`eroscripts:scout: ${err.message}`);
  process.exit(1);
});

/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// hanime1.me and iwara.tv links as video files for npm run eroscripts:scout
// (scripts/ytdlp-hosts.mjs). Neither yt-dlp nor ffprobe is run: the runner
// and the probe are fakes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  hanime1Links, iwaraLinks, hanime1Id, iwaraId, directFormats, siteError, siteFile, createYtDlpSite,
  HANIME1_HOST, IWARA_HOST, YTDLP_SITE_INTERVAL_MS,
} from '../../scripts/ytdlp-hosts.mjs';
import { YtDlpMissingError } from '../../scripts/pornhub-host.mjs';
import { judgePost, permanentFailure, planWithStreams, sceneSidecar, STREAM_HOSTS, HOST_SLOTS } from '../../scripts/eroscripts-scout-lib.mjs';

const HANIME = 'https://hanime1.me/watch?v=150063';
const IWARA = 'https://www.iwara.tv/video/fyicIcwG3DLn0U/hmv-kawaii';
const HEADERS = { 'User-Agent': 'UA', Referer: 'https://hanime1.me/' };

// yt-dlp -J as the sites answer: hanime1 (generic reader) names no height, length or size; iwara's original upload is `Source`.
const HANIME_INFO = {
  _type: 'video', title: '[HoyoCinema] Chisa – Wuthering Waves - Hanime1.me (1)',
  formats: [
    { format_id: '0', protocol: 'https', url: 'https://vdownload-7.hembed.com/150063-720p.mp4?token=a&expires=1', http_headers: HEADERS },
    { format_id: '1', protocol: 'https', url: 'https://vdownload-7.hembed.com/150063-480p.mp4?token=b&expires=1', http_headers: HEADERS },
    { format_id: '2', protocol: 'https', url: 'https://vdownload-7.hembed.com/150063-1080p.mp4?token=c&expires=1', http_headers: HEADERS },
  ],
};
const IWARA_INFO = {
  _type: 'video', title: '[HMV] - KAWAII', uploader: 'abdolbusHMV',
  formats: [
    { format_id: 'preview', protocol: 'https', url: 'https://clara.iwara.tv/view?p', quality: 0 },
    { format_id: '360', protocol: 'https', url: 'https://hime.iwara.tv/view?360', height: 360 },
    { format_id: '540', protocol: 'https', url: 'https://mikoto.iwara.tv/view?540', height: 540 },
    { format_id: 'Source', protocol: 'https', url: 'https://mikoto.iwara.tv/view?source' },
  ],
};
// What ffprobe reads of each direct link.
const PROBES = {
  'https://vdownload-7.hembed.com/150063-1080p.mp4?token=c&expires=1': { durationSec: 140.8, height: 1080, size: 77_907_683 },
  'https://vdownload-7.hembed.com/150063-720p.mp4?token=a&expires=1': { durationSec: 140.8, height: 720, size: 40_000_000 },
  'https://mikoto.iwara.tv/view?source': { durationSec: 177, height: 2160, size: 900_000_000 },
  'https://mikoto.iwara.tv/view?540': { durationSec: 177, height: 540, size: 76_773_947 },
};

/** A site on fakes: `run` answers -J with `info` (or `fail` as stderr) and writes `bytes` for a download; calls and probes are recorded. */
function fakeSite(host, { info, fail = null, bytes = 77_907_683, dlFail = null, clock = null } = {}) {
  const calls = [];
  const probed = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, input: opts.input ?? null, at: clock?.t });
    if (args.includes('-J')) return fail ? { code: 1, stdout: '', stderr: fail } : { code: 0, stdout: JSON.stringify(info), stderr: '' };
    if (dlFail) return { code: 1, stdout: '', stderr: dlFail };
    if (bytes != null) fs.writeFileSync(args[args.indexOf('-o') + 1].replace(/%%/g, '%'), Buffer.alloc(0));
    if (bytes) fs.truncateSync(args[args.indexOf('-o') + 1].replace(/%%/g, '%'), bytes);
    return { code: 0, stdout: '', stderr: '' };
  };
  const probe = async (url, headers) => {
    probed.push({ url, headers, at: clock?.t });
    if (!PROBES[url]) throw new Error(`ffprobe: no fake for ${url}`);
    return PROBES[url];
  };
  const site = createYtDlpSite(host, { run, probe, ...(clock ? { now: () => clock.t, sleep: async (ms) => { clock.t += ms; } } : { intervalMs: 0 }) });
  return { site, calls, probed };
}
const tmpPart = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ytsite-')), 'Scene 100% (x).mp4.part');

describe('links', () => {
  it('hanime1: watch pages only, one per video, playlist parameters dropped', () => {
    expect(hanime1Links([
      'https://hanime1.me/watch?v=97242&list=691599&sort=latest',
      'https://www.hanime1.me/watch?v=97242#t=30',
      'http://hanime1.me/watch?list=1&v=406510',
      'https://hanime1.me/search?query=chisa',
      'https://hanime1.me/previews/202612',
      'https://hanime1.me/watch?v=abc',
      'https://hanime1.me/watch',
      'https://hanime1.me/',
      'https://hanime1.me.evil.example/watch?v=1',
      'https://nothanime1.me/watch?v=2',
    ])).toEqual(['https://hanime1.me/watch?v=97242', 'https://hanime1.me/watch?v=406510']);
    expect(hanime1Id('https://hanime1.me/watch?v=104088')).toBe('104088');
    expect(hanime1Id('https://hanime1.me/search?v=104088')).toBeNull();
  });
  it('iwara: video pages only, one per id (case kept), slug kept, old address read', () => {
    expect(iwaraLinks([
      'https://www.iwara.tv/profile/hadess',
      'https://www.iwara.tv/video/sPFFFNMfhqvd7a/helltaker',
      'https://iwara.tv/video/sPFFFNMfhqvd7a?x=1#c',
      'https://ecchi.iwara.tv/videos/wvgnptj8lyuylzpqr',
      'https://www.iwara.tv/videos?sort=date',
      'https://www.iwara.tv/search?query=helltaker',
      'https://www.iwara.tv/playlist/abc123',
      'https://www.iwara.tv/video/',
      'https://www.iwara.tv.evil.example/video/abc',
      'https://notiwara.tv/video/abc',
    ])).toEqual(['https://www.iwara.tv/video/sPFFFNMfhqvd7a/helltaker', 'https://www.iwara.tv/video/wvgnptj8lyuylzpqr']);
    expect(iwaraId(IWARA)).toBe('fyicIcwG3DLn0U');
    expect(iwaraId('https://www.iwara.tv/profile/abdolbusHMV')).toBeNull();
  });
});

describe('directFormats', () => {
  it('lists direct files best first: the original (no height named), then by height; previews and files above the cap left out', () => {
    expect(directFormats(HANIME_INFO, 2160).map((f) => [f.id, f.height])).toEqual([['2', 1080], ['0', 720], ['1', 480]]);
    expect(directFormats(HANIME_INFO, 720).map((f) => f.id)).toEqual(['0', '1']);
    expect(directFormats(IWARA_INFO, 2160).map((f) => [f.id, f.height])).toEqual([['Source', 0], ['540', 540], ['360', 360]]);
    expect(directFormats(HANIME_INFO, 2160)[0].headers).toEqual(HEADERS);
  });
  it('takes no stream playlists or audio', () => {
    expect(directFormats({ formats: [
      { format_id: 'hls', protocol: 'm3u8_native', url: 'https://x/v.m3u8', height: 1080 },
      { format_id: 'a', protocol: 'https', url: 'https://x/a.m4a', vcodec: 'none' },
    ] }, 2160)).toEqual([]);
  });
});

describe('siteError', () => {
  it('a private video or one that needs a login is final, and the fetch gives it up', () => {
    const priv = siteError(IWARA_HOST, 'ERROR: [iwara] abc: Private video. Login if you have permissions to watch. Use --cookies, --cookies-from-browser, --username and --password, --netrc-cmd, or --netrc (iwara) to provide account credentials', IWARA);
    expect(priv).toMatchObject({ status: 401, message: `iwara: needs a login ([iwara] abc: Private video. Login if you have permissions to watch): ${IWARA}` });
    const login = siteError(IWARA_HOST, 'WARNING: x\nERROR: [iwara] abc: Video may need login to view. Use --cookies…', IWARA);
    expect(login.status).toBe(401);
    expect(permanentFailure(priv.message)).toBe('gone');
    expect(permanentFailure(login.message)).toBe('gone');
  });
  it('a removed video is gone; a refusal or server error may pass', () => {
    const gone = siteError(HANIME1_HOST, 'ERROR: [generic] Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)', HANIME);
    expect(gone.status).toBe(404);
    expect(permanentFailure(gone.message)).toBe('gone');
    expect(siteError(HANIME1_HOST, `ERROR: Unsupported URL: ${HANIME}`, HANIME).status).toBe(404);
    for (const stderr of [
      'ERROR: [generic] Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)',
      'ERROR: [iwara] abc: Unable to download JSON metadata: HTTP Error 503: Service Unavailable',
      'ERROR: Impersonate target "chrome" is not available. Use --list-impersonate-targets to see available targets.',
      '',
    ]) {
      const err = siteError(IWARA_HOST, stderr, IWARA);
      expect(err.status).toBeUndefined();
      expect(permanentFailure(err.message)).toBeNull();
    }
  });
});

describe('createYtDlpSite (fake yt-dlp and ffprobe)', () => {
  it('hanime1: the best file within the cap, with the length and size ffprobe reads', async () => {
    const { site, calls, probed } = fakeSite(HANIME1_HOST, { info: HANIME_INFO });
    expect(await site.files(HANIME, { cap: 2160 })).toEqual([{
      name: '[HoyoCinema] Chisa – Wuthering Waves 1080p.mp4', size: 77_907_683, host: 'hanime1', url: HANIME,
      title: '[HoyoCinema] Chisa – Wuthering Waves', height: 1080, duration: 140.8,
    }]);
    expect(calls.map((c) => c.args)).toEqual([['--impersonate', 'chrome', '-J', '--no-playlist', '--no-warnings', HANIME]]);
    // The CDN's Referer goes with the probe.
    expect(probed).toEqual([expect.objectContaining({ url: HANIME_INFO.formats[2].url, headers: HEADERS })]);
    expect((await fakeSite(HANIME1_HOST, { info: HANIME_INFO }).site.files(HANIME, { cap: 720 }))[0]).toMatchObject({ height: 720, size: 40_000_000 });
  });
  it('iwara: an original upload above the cap gives way to the next quality', async () => {
    const { site, probed } = fakeSite(IWARA_HOST, { info: IWARA_INFO });
    expect((await site.files(IWARA, { cap: 2160 }))[0]).toMatchObject({ name: '[HMV] - KAWAII 2160p.mp4', host: 'iwara', height: 2160, duration: 177 });
    expect((await site.files(IWARA, { cap: 1080 }))[0]).toMatchObject({ name: '[HMV] - KAWAII 540p.mp4', height: 540, size: 76_773_947 });
    expect(probed.map((p) => p.url)).toEqual(['https://mikoto.iwara.tv/view?source', 'https://mikoto.iwara.tv/view?source', 'https://mikoto.iwara.tv/view?540']);
  });
  it('nothing direct within the cap, a playlist or a live stream is not a video', async () => {
    const none = { ...IWARA_INFO, formats: [IWARA_INFO.formats[0]] };
    await expect(fakeSite(IWARA_HOST, { info: none }).site.files(IWARA, { cap: 2160 })).rejects.toMatchObject({ status: 404 });
    await expect(fakeSite(IWARA_HOST, { info: { _type: 'playlist', entries: [] } }).site.files(IWARA, { cap: 2160 })).rejects.toMatchObject({ status: 404 });
  });
  it('a private video fails as needing a login; a file ffprobe cannot read fails without a verdict', async () => {
    const priv = fakeSite(IWARA_HOST, { fail: 'ERROR: [iwara] x: Private video. Login if you have permissions to watch. Use --cookies' });
    await expect(priv.site.files(IWARA, { cap: 2160 })).rejects.toMatchObject({ status: 401 });
    const unread = fakeSite(HANIME1_HOST, { info: { ...HANIME_INFO, formats: [{ ...HANIME_INFO.formats[0], url: 'https://vdownload-7.hembed.com/1-720p.mp4' }] } });
    const err = await unread.site.files(HANIME, { cap: 2160 }).catch((e) => e);
    expect(err.message).toMatch(/ffprobe/);
    expect(err.status).toBeUndefined();
  });
  it('yt-dlp missing surfaces as YtDlpMissingError', async () => {
    const site = createYtDlpSite(HANIME1_HOST, { run: async () => { throw new YtDlpMissingError(); }, probe: async () => ({}), intervalMs: 0 });
    await expect(site.files(HANIME, { cap: 2160 })).rejects.toBeInstanceOf(YtDlpMissingError);
    await expect(site.download({ url: HANIME }, tmpPart(), { cap: 2160 })).rejects.toThrow(/yt-dlp not found/);
  });
  it('requests to a site start at least a second apart', async () => {
    const clock = { t: 5_000 };
    const { site, calls, probed } = fakeSite(IWARA_HOST, { info: IWARA_INFO, clock });
    await site.files(IWARA, { cap: 1080 });
    await site.files(IWARA, { cap: 1080 });
    const starts = [...calls, ...probed].map((x) => x.at).sort((a, b) => a - b);
    expect(starts).toHaveLength(6);
    expect(YTDLP_SITE_INTERVAL_MS).toBeGreaterThanOrEqual(1000);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(YTDLP_SITE_INTERVAL_MS);
  });

  it('downloads the probed file into the .part from the metadata just read', async () => {
    const { site, calls } = fakeSite(HANIME1_HOST, { info: HANIME_INFO });
    const tmp = tmpPart();
    await site.download({ url: HANIME, duration: 140.8 }, tmp, { cap: 2160, scriptMs: 139_000, videoSeconds: () => 140.8 });
    expect(fs.statSync(tmp).size).toBe(77_907_683);
    // yt-dlp gets the name without `.part`: it writes `<name>.part` itself, then renames; the scout's .part is the result.
    expect(calls[1].args).toEqual([
      '--impersonate', 'chrome', '--no-warnings', '--no-progress', '--no-continue', '--force-overwrites', '--load-info-json', '-', '-f', '2',
      '-o', tmp.replace(/\.part$/, '').replace(/%/g, '%%'),
    ]);
    expect(JSON.parse(calls[1].input)).toEqual(HANIME_INFO);
    expect(fs.readdirSync(path.dirname(tmp))).toEqual([path.basename(tmp)]);
  });
  it('refuses a video the script does not fit, before and after the download', async () => {
    const before = fakeSite(HANIME1_HOST, { info: HANIME_INFO });
    const short = await before.site.download({ url: HANIME }, tmpPart(), { cap: 2160, scriptMs: 20_000 }).catch((e) => e);
    expect(permanentFailure(short.message)).toBe('wrong-video');
    expect(before.calls).toHaveLength(1);
    const after = fakeSite(HANIME1_HOST, { info: HANIME_INFO });
    await expect(after.site.download({ url: HANIME }, tmpPart(), { cap: 2160, scriptMs: 139_000, videoSeconds: () => 30 })).rejects.toThrow(/downloaded video 30 s/);
  });
  it('a download cut short, failed or private by now is an error', async () => {
    await expect(fakeSite(HANIME1_HOST, { info: HANIME_INFO, bytes: 1000 }).site.download({ url: HANIME }, tmpPart(), { cap: 2160 })).rejects.toThrow(/size 1000 ≠ 77907683/);
    await expect(fakeSite(HANIME1_HOST, { info: HANIME_INFO, bytes: null }).site.download({ url: HANIME }, tmpPart(), { cap: 2160 })).rejects.toThrow(/left no file/);
    await expect(fakeSite(HANIME1_HOST, { info: HANIME_INFO, dlFail: 'ERROR: unable to download video data: HTTP Error 403: Forbidden' }).site.download({ url: HANIME }, tmpPart(), { cap: 2160 })).rejects.toThrow(/HTTP Error 403/);
    const priv = await fakeSite(IWARA_HOST, { fail: 'ERROR: [iwara] x: Private video. Login if you have permissions to watch' }).site.download({ url: IWARA }, tmpPart(), { cap: 2160 }).catch((e) => e);
    expect(permanentFailure(priv.message)).toBe('gone');
  });
});

describe('in the scout', () => {
  const scripts = [{ name: 'Chisa.funscript', host: 'forum', url: 'u' }, { name: 'Chisa.twist.funscript', host: 'forum', url: 't' }];
  it.each([
    [HANIME1_HOST, HANIME, HANIME_INFO, 140_000],
    [IWARA_HOST, IWARA, IWARA_INFO, 176_000],
  ])('a post whose only video is on %s becomes a scene on that host, by length', async (host, url, info, scriptMs) => {
    expect(STREAM_HOSTS.has(host)).toBe(true);
    expect(HOST_SLOTS[host]).toBeGreaterThan(0);
    const videos = await fakeSite(host, { info }).site.files(url, { cap: 2160 });
    const plan = await planWithStreams({ scripts, videos, scriptMs: async () => scriptMs });
    expect(plan.scenes.map((s) => [s.video.host, s.video.url, s.axes])).toEqual([[host, url, ['twist']]]);
  });
  it('a script of another length turns the video down', async () => {
    const videos = await fakeSite(HANIME1_HOST, { info: HANIME_INFO }).site.files(HANIME, { cap: 2160 });
    const plan = await planWithStreams({ scripts, videos, scriptMs: async () => 600_000 });
    expect(plan.scenes).toEqual([]);
  });
  it('the sidecar names the source', () => {
    const video = siteFile(IWARA_HOST, IWARA, { title: '[HMV] - KAWAII', durationSec: 177, height: 1080, size: 5 });
    const c = { id: 283242, url: 'https://discuss.eroscripts.com/t/283242', title: 'T', author: 'a', tags: [], scenes: [{}] };
    expect(sceneSidecar(c, video, 'x.mp4', 'now')).toMatchObject({ video: '[HMV] - KAWAII 1080p.mp4', iwara: { url: IWARA, title: '[HMV] - KAWAII', height: 1080 } });
    expect(siteFile(HANIME1_HOST, HANIME, { title: '', durationSec: null, height: 720, size: 0 }).name).toBe('hanime1 150063 720p.mp4');
  });
});

// The reply rules of lib.judgePost (videos linked in replies) with these sites' pages: the author's reply counts
// like the first post; someone else's page only when its length fits the script.
describe('linked in a reply', () => {
  // Neither site's page title names the post or its script, so only the length can tie someone else's page to it.
  const T = { id: 283242, title: 'rex - Midnight Garden', tags: ['animation', 'riding'] };
  const link = (url) => `<a href="${url}">video</a>`;
  /** judgePost over `posts` (`[username, html]`, the first post first, which uploads `1.funscript`); links are read as the scout's topicFiles does. */
  async function judge(posts, scriptMs) {
    const data = { post_stream: { posts: posts.map(([username, cooked], i) => ({ post_number: i + 1, username, cooked })) } };
    const sites = [[hanime1Links, fakeSite(HANIME1_HOST, { info: HANIME_INFO }).site], [iwaraLinks, fakeSite(IWARA_HOST, { info: IWARA_INFO }).site]];
    return judgePost(T, data, {
      scriptMs: async () => scriptMs,
      loadReplies: async () => data.post_stream.posts.slice(1),
      linkedFiles: async (html, reply) => {
        const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
        const files = reply ? [] : [{ name: '1.funscript', host: 'forum', url: 'https://forum.test/1.funscript' }];
        for (const [links, site] of sites) for (const u of links(hrefs)) files.push(...await site.files(u, { cap: 2160 }));
        return { files, hosts: [], hostDown: false };
      },
    });
  }
  const scenesOf = (post) => post.scenes.map((sc) => [sc.video.host, sc.video.url, sc.fromReply, sc.video.replyBy]);

  it('someone else\'s iwara page is the video when its length fits the script, and the reply is recorded', async () => {
    const post = await judge([['rex', '<p>script</p>'], ['Fan', `the video: ${link(IWARA)} by ${link('https://www.iwara.tv/profile/abdolbusHMV')}`]], 176_000);
    expect(scenesOf(post)).toEqual([['iwara', IWARA, 2, 'Fan']]);
    expect(sceneSidecar({ id: T.id, scenes: post.scenes }, post.scenes[0].video, 'x.mp4', 'now')).toMatchObject({ fromReply: 2, replyBy: 'Fan', iwara: { url: IWARA } });
  });
  it('someone else\'s page of another length, or for a script whose length can\'t be read, is ignored', async () => {
    for (const scriptMs of [600_000, null]) {
      const post = await judge([['rex', '<p>script</p>'], ['Fan', link(HANIME)], ['Bob', link(IWARA)]], scriptMs);
      expect(post).toMatchObject({ ok: true, scenes: [] });
    }
  });
  it('the author\'s reply counts like the first post: its hanime1 page is the lone script\'s video unless the length says otherwise', async () => {
    const posts = [['rex', '<p>script</p>'], ['Fan', '<p>video?</p>'], ['rex', `here: ${link(`${HANIME}&list=1`)}`]];
    expect(scenesOf(await judge(posts, 140_000))).toEqual([['hanime1', HANIME, 3, 'rex']]);
    expect(scenesOf(await judge(posts, null))).toEqual([['hanime1', HANIME, 3, 'rex']]);
    expect((await judge(posts, 600_000)).scenes).toEqual([]);
  });
});

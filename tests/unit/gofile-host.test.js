/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// gofile.io shares as files for npm run eroscripts:scout
// (scripts/gofile-host.mjs). gofile is a fake `fetch`; its website token
// generator is never run: a fake signs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { createGofile, gofileCode, gofileLinks, parseGofileListing, GOFILE_HOST, GOFILE_INTERVAL_MS, GOFILE_UA } from '../../scripts/gofile-host.mjs';
import { judgePost, permanentFailure, planScenes, HOST_SLOTS, STREAM_HOSTS } from '../../scripts/eroscripts-scout-lib.mjs';

const SHARE = 'https://gofile.io/d/vz24edqp';
const file = (name, size, server = 'store4', extra = {}) => ({
  type: 'file', id: `f${size}`, name, size, md5: 'm', serverSelected: server,
  link: `https://${server}.gofile.io/download/web/f${size}/${encodeURIComponent(name)}`, ...extra,
});
const folder = (children, extra = {}) => ({ status: 'ok', data: { type: 'folder', canAccess: true, children: Object.fromEntries(children.map((c) => [c.id, c])), ...extra } });

// 344940's shape: scripts at the top, the videos in a folder inside, a cold-storage copy nobody can download.
const TREE = {
  vz24edqp: folder([
    file('Horseman VS Werewolf - PMV.funscript', 21_222, 'cold-na-phx-1'),
    file('Horseman VS Werewolf - PMV.twist.funscript', 9_000),
    { type: 'folder', id: 'sub-videos', name: 'Videos' },
    { type: 'folder', id: 'sub-gone', name: 'Photos' },
  ]),
  'sub-videos': folder([
    file('Horseman VS Werewolf - PMV.mp4', 223_938_479, 'cold2'),
    file('Horseman VS Werewolf - PMV 8K.mp4', 9_000_000_000, 'cold3', { isFrozen: true }),
    file('Sun, Sand &amp; Sea.mp4', 5, 'store1'),
  ]),
  'sub-gone': { status: 'error-notFound', data: {} },
};

/**
 * A fake gofile: accounts, the generator script, listings of `tree`, and downloads that want the cookie of an
 * account that listed the file's folder (else 302 to the web page). `requests` records every call.
 */
function fakeGofile({ tree = TREE, known = ['guest-1'], listingStatus = 200, forget = 0 } = {}) {
  const requests = [];
  const accounts = [...known];
  const authorized = new Set();
  const state = { minted: 0, forget };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const h = init.headers || {};
    requests.push({ url: String(url), method: init.method || 'GET', headers: h, at: state.clock?.t });
    if (u.host === 'gofile.io' && u.pathname === '/js/wt.obf.js') return new Response('/* generator v7 */');
    if (u.host === 'api.gofile.io' && u.pathname === '/accounts') {
      const token = `minted-${++state.minted}`;
      accounts.push(token);
      return Response.json({ status: 'ok', data: { token, tier: 'guest' } });
    }
    if (u.host === 'api.gofile.io' && u.pathname.startsWith('/contents/')) {
      if (listingStatus !== 200) return Response.json({ status: 'error-auth' }, { status: listingStatus });
      const token = (h.Authorization || '').replace('Bearer ', '');
      if (!accounts.includes(token)) return Response.json({ status: 'error-token', data: {} });
      if (h['X-Website-Token'] !== `wt(${token}|/* generator v7 */|${GOFILE_UA}|en-US)`) return Response.json({ status: 'error-notPremium' }, { status: 401 });
      const id = decodeURIComponent(u.pathname.split('/')[2]);
      authorized.add(`${token}|${id}`);
      return Response.json(tree[id] || { status: 'error-notFound', data: {} });
    }
    // A file link: which folder holds it?
    const hit = Object.entries(tree).find(([, v]) => Object.values(v.data?.children || {}).some((c) => c.link === String(url)) || v.data?.link === String(url));
    const token = (/accountToken=([^;]+)/.exec(h.Cookie || '') || [])[1];
    if (!hit) return new Response('', { status: 404 });
    if (state.forget > 0) { state.forget--; authorized.clear(); }
    if (!authorized.has(`${token}|${hit[0]}`)) return new Response(null, { status: 302, headers: { location: 'https://gofile.io/d/x' } });
    return h.Range ? new Response('v', { status: 206, headers: { 'content-range': 'bytes 0-0/223938479' } }) : new Response(`bytes of ${u.pathname.split('/').pop()}`);
  };
  return { fetch, requests, state };
}

const websiteToken = async ({ src, ua, lang, token }) => `wt(${token}|${src}|${ua}|${lang})`;
const tokenFile = (token) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gofile-')), 'gofile-guest.json');
  if (token) fs.writeFileSync(f, JSON.stringify({ token }));
  return f;
};
const host = (fake, opts = {}) => createGofile({ fetch: fake.fetch, websiteToken, tokenFile: tokenFile('guest-1'), intervalMs: 0, ...opts });

describe('gofileLinks', () => {
  it('takes share links, one per code, and nothing else on gofile', () => {
    expect(gofileLinks([
      'https://gofile.io/d/kRIqtYgo',
      'https://www.gofile.io/d/kRIqtYgo?x=1#top',
      'http://gofile.io/d/E2TgxP/',
      'https://gofile.io/d/8cd0dbf9-1c2d-4e5f-8a9b-0123456789ab',
      'https://gofile.io/',
      'https://gofile.io/uploadFiles',
      'https://gofile.io/d/abc',
      'https://store4.gofile.io/download/web/uuid/Scene.mp4',
      'https://gofile.io.evil.example/d/kRIqtYgo',
      'https://notgofile.io/d/kRIqtYgo',
    ])).toEqual(['https://gofile.io/d/kRIqtYgo', 'https://gofile.io/d/E2TgxP', 'https://gofile.io/d/8cd0dbf9-1c2d-4e5f-8a9b-0123456789ab']);
    expect(gofileCode('https://gofile.io/d/TzmNzf0w')).toBe('TzmNzf0w');
    expect(gofileCode('https://gofile.io/api')).toBeNull();
  });
});

describe('parseGofileListing', () => {
  it('a share that is one file lists that file', () => {
    const one = { status: 'ok', data: { ...file('Bulma.mp4', 400_000_000), canAccess: true } };
    expect(parseGofileListing(one, 'TzmNzf0w')).toEqual({
      files: [{ name: 'Bulma.mp4', size: 400_000_000, host: 'gofile', url: one.data.link, gofileFolder: 'TzmNzf0w', md5: 'm' }], folders: [],
    });
  });
  it('gone, expired and locked shares are final; other answers may pass', () => {
    const fail = (json) => { try { parseGofileListing(json, 'abc123'); } catch (e) { return e; } return null; };
    const final = [
      fail({ status: 'error-notFound', data: {} }),
      fail({ status: 'ok', data: { canAccess: false, password: true, passwordStatus: 'passwordRequired' } }),
      fail({ status: 'ok', data: { canAccess: false, public: false } }),
      fail({ status: 'ok', data: { canAccess: false, expire: 1700000000 } }),
    ];
    expect(final.map((e) => [e.status, e.message])).toEqual([
      [404, 'gofile: abc123 is gone'], [401, 'gofile: abc123 needs a password'], [401, 'gofile: abc123 is private'], [404, 'gofile: abc123 is gone (expired)'],
    ]);
    for (const e of final) expect(permanentFailure(e.message)).toBe('gone');
    const limited = fail({ status: 'error-rateLimit', data: {} });
    expect(limited.status).toBeUndefined();
    expect(permanentFailure(limited.message)).toBeNull();
  });
});

describe('createGofile (fake gofile)', () => {
  it('lists a share with the folders inside it, and the scout pairs script and video by name', async () => {
    const fake = fakeGofile();
    const files = await host(fake).files(SHARE);
    expect(files.map((f) => [f.name, f.size, f.host, f.gofileFolder])).toEqual([
      ['Horseman VS Werewolf - PMV.funscript', 21_222, 'gofile', 'vz24edqp'],
      ['Horseman VS Werewolf - PMV.twist.funscript', 9_000, 'gofile', 'vz24edqp'],
      ['Horseman VS Werewolf - PMV.mp4', 223_938_479, 'gofile', 'sub-videos'],
      // An escaped name decoded; the cold-storage file left out; the folder that is gone skipped.
      ['Sun, Sand & Sea.mp4', 5, 'gofile', 'sub-videos'],
    ]);
    expect(STREAM_HOSTS.has(GOFILE_HOST)).toBe(false);
    expect(HOST_SLOTS[GOFILE_HOST]).toBeGreaterThan(0);
    const plan = planScenes({ scripts: files.filter((f) => f.name.endsWith('.funscript')), videos: files.filter((f) => f.name.endsWith('.mp4')) });
    expect(plan.scenes).toHaveLength(1);
    expect(plan.scenes[0]).toMatchObject({
      axes: ['twist'],
      video: { name: 'Horseman VS Werewolf - PMV.mp4', host: 'gofile', size: 223_938_479 },
      scripts: [{ host: 'gofile' }, { host: 'gofile' }],
    });
  });
  it('signs every listing with the generator fetched in this run, as the saved guest account', async () => {
    const fake = fakeGofile();
    await host(fake).files(SHARE);
    const listings = fake.requests.filter((r) => r.url.includes('/contents/'));
    expect(fake.requests.filter((r) => r.url.endsWith('/js/wt.obf.js'))).toHaveLength(1);
    expect(fake.state.minted).toBe(0);
    expect(listings).toHaveLength(3);
    for (const r of listings) {
      expect(r.headers).toMatchObject({ Authorization: 'Bearer guest-1', 'X-Website-Token': `wt(guest-1|/* generator v7 */|${GOFILE_UA}|en-US)`, 'User-Agent': GOFILE_UA, 'X-BL': 'en-US' });
    }
  });
  it('makes one guest account when none is saved, keeps it private, and the next run uses it', async () => {
    const fake = fakeGofile({ known: [] });
    const saved = tokenFile(null);
    await host(fake, { tokenFile: saved }).files(SHARE);
    expect(JSON.parse(fs.readFileSync(saved, 'utf8')).token).toBe('minted-1');
    expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    await host(fake, { tokenFile: saved }).files(SHARE);
    expect(fake.state.minted).toBe(1);
  });
  it('replaces a guest account gofile no longer knows, once', async () => {
    const fake = fakeGofile({ known: [] });
    const saved = tokenFile('forgotten');
    expect(await host(fake, { tokenFile: saved }).files(SHARE)).toHaveLength(4);
    expect(fake.state.minted).toBe(1);
    expect(JSON.parse(fs.readFileSync(saved, 'utf8')).token).toBe('minted-1');
  });
  it('a share that is gone or locked is final; the post is not left waiting for gofile', async () => {
    const gone = await host(fakeGofile({ tree: {} })).files(SHARE).catch((e) => e);
    expect(gone).toMatchObject({ status: 404, message: 'gofile: vz24edqp is gone' });
    const locked = await host(fakeGofile({ tree: { vz24edqp: { status: 'ok', data: { canAccess: false, password: true } } } })).files(SHARE).catch((e) => e);
    expect(locked.status).toBe(401);
  });
  it('a refused listing stops gofile for the run: no further request', async () => {
    const fake = fakeGofile({ listingStatus: 403 });
    const g = host(fake);
    const first = await g.files(SHARE).catch((e) => e);
    expect(first.message).toMatch(/listing refused \(HTTP 403/);
    expect(first.status).toBeUndefined();
    const n = fake.requests.length;
    await expect(g.files('https://gofile.io/d/E2TgxP')).rejects.toThrow(/listing refused/);
    expect(fake.requests).toHaveLength(n);
  });
  it('a generator that fails stops gofile for the run before any listing', async () => {
    const fake = fakeGofile();
    const g = host(fake, { websiteToken: async () => { throw new Error('gofile: its website token generator failed (wt.obf.js changed?)'); } });
    await expect(g.files(SHARE)).rejects.toThrow(/generator failed/);
    await expect(g.files(SHARE)).rejects.toThrow(/generator failed/);
    expect(fake.requests.filter((r) => r.url.includes('/contents/'))).toEqual([]);
    expect(fake.requests.filter((r) => r.url.endsWith('/js/wt.obf.js'))).toHaveLength(1);
  });
  it('requests start at least a second apart', async () => {
    const fake = fakeGofile();
    fake.state.clock = { t: 9_000 };
    const g = createGofile({ fetch: fake.fetch, websiteToken, tokenFile: tokenFile('guest-1'), now: () => fake.state.clock.t, sleep: async (ms) => { fake.state.clock.t += ms; } });
    const files = await g.files(SHARE);
    await g.bytes(files[0]);
    const at = fake.requests.map((r) => r.at);
    expect(at).toHaveLength(5);
    expect(GOFILE_INTERVAL_MS).toBeGreaterThanOrEqual(1000);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(GOFILE_INTERVAL_MS);
  });

  describe('downloads', () => {
    const video = { name: 'Horseman VS Werewolf - PMV.mp4', size: 223_938_479, host: 'gofile', gofileFolder: 'sub-videos', url: 'https://old-server.gofile.io/download/web/x/old.mp4' };
    it('lists the file\'s folder first (a later run has not), then downloads the link it gives now with the account cookie', async () => {
      const fake = fakeGofile();
      const g = host(fake);
      const resp = await g.stream(video);
      expect(await resp.text()).toBe('bytes of Horseman%20VS%20Werewolf%20-%20PMV.mp4');
      expect(fake.requests.map((r) => new URL(r.url).pathname)).toEqual(['/js/wt.obf.js', '/contents/sub-videos', '/download/web/f223938479/Horseman%20VS%20Werewolf%20-%20PMV.mp4']);
      expect(fake.requests.at(-1).headers).toMatchObject({ Cookie: 'accountToken=guest-1', 'User-Agent': GOFILE_UA });
      // The folder was just listed: a script of the same folder needs no second listing.
      const n = fake.requests.length;
      await g.bytes({ name: 'Sun, Sand & Sea.mp4', size: 5, gofileFolder: 'sub-videos' });
      expect(fake.requests).toHaveLength(n + 1);
    });
    it('sent to the web page, it lists the folder again and tries once more', async () => {
      const fake = fakeGofile({ forget: 1 });
      expect((await host(fake).probe(video))).toEqual({ status: 206, total: 223_938_479 });
      expect(fake.requests.filter((r) => r.url.includes('/contents/'))).toHaveLength(2);
      const stuck = fakeGofile({ forget: 5 });
      const err = await host(stuck).stream(video).catch((e) => e);
      expect(err.message).toMatch(/download not allowed \(HTTP 302/);
      expect(permanentFailure(err.message)).toBeNull();
      expect(stuck.requests.filter((r) => r.url.includes('/download/'))).toHaveLength(2);
    });
    it('a file its folder no longer lists (removed, or replaced by another size) is gone for good', async () => {
      const g = host(fakeGofile());
      for (const f of [{ ...video, name: 'Other.mp4' }, { ...video, size: 1 }]) {
        const err = await g.stream(f).catch((e) => e);
        expect(err.status).toBe(404);
        expect(permanentFailure(err.message)).toBe('gone');
      }
      const folderGone = await host(fakeGofile({ tree: {} })).stream(video).catch((e) => e);
      expect(permanentFailure(folderGone.message)).toBe('gone');
    });
  });
});

// The reply rules of lib.judgePost (videos linked in replies) with a gofile share: the author's reply counts like
// the first post; someone else's file must name the script set (or, for a post with one set, the post).
describe('a share linked in a reply', () => {
  const T = { id: 343583, title: 'TOCC - Night Shift PMV', tags: ['animation', 'riding'] };
  const share = (code) => `<a href="https://gofile.io/d/${code}">gofile</a>`;
  const tree = {
    named00: folder([file('Horseman VS Werewolf - PMV.mp4', 223_938_479), file('Horseman VS Werewolf - PMV.twist.funscript', 9_000), file('Bonus clip.mp4', 7)]),
    export0: folder([file('final_export_v2.mp4', 500)]),
    title00: folder([file('Night Shift PMV [TOCC] 4K.mp4', 900)]),
  };
  /** judgePost over `posts` (`[username, html]`, the first post first, which uploads the main script); links are read as the scout's topicFiles does. */
  async function judge(posts) {
    const data = { post_stream: { posts: posts.map(([username, cooked], i) => ({ post_number: i + 1, username, cooked })) } };
    const g = host(fakeGofile({ tree }));
    return judgePost(T, data, {
      scriptMs: async () => 149_000,
      loadReplies: async () => data.post_stream.posts.slice(1),
      linkedFiles: async (html, reply) => {
        const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
        const files = reply ? [] : [{ name: 'Horseman VS Werewolf - PMV.funscript', host: 'forum', url: 'https://forum.test/1.funscript' }];
        for (const u of gofileLinks(hrefs)) files.push(...await g.files(u));
        return { files, hosts: [], hostDown: false };
      },
    });
  }
  const scenesOf = (post) => post.scenes.map((sc) => [sc.video.host, sc.video.name, sc.fromReply, sc.video.replyBy, sc.axes]);

  it('someone else\'s folder gives the video that names the script set; its scripts and other videos don\'t count', async () => {
    const post = await judge([['TOCC', '<p>script</p>'], ['Fan', `mirror ${share('named00')}`]]);
    expect(scenesOf(post)).toEqual([['gofile', 'Horseman VS Werewolf - PMV.mp4', 2, 'Fan', []]]);
    expect(post.scenes[0].video.gofileFolder).toBe('named00');
  });
  it('someone else\'s file that names neither the script nor the post is ignored; one naming the post is taken', async () => {
    expect((await judge([['TOCC', '<p>script</p>'], ['Fan', share('export0')]])).scenes).toEqual([]);
    expect(scenesOf(await judge([['TOCC', '<p>script</p>'], ['Fan', share('title00')]]))).toEqual([['gofile', 'Night Shift PMV [TOCC] 4K.mp4', 2, 'Fan', []]]);
  });
  it('the author\'s reply counts like the first post: a lone script takes its folder\'s video whatever it is called', async () => {
    const post = await judge([['TOCC', '<p>script</p>'], ['Fan', '<p>video?</p>'], ['TOCC', `sorry: ${share('export0')}`]]);
    expect(scenesOf(post)).toEqual([['gofile', 'final_export_v2.mp4', 3, 'TOCC', []]]);
  });
});

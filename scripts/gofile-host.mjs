// gofile.io folders and files a post links (`gofile.io/d/<code>`), listed
// and downloaded the way gofile's own web page does as a guest
// (docs/download-hosts/gofile.md). Used by npm run eroscripts:scout
// (scripts/eroscripts-scout.mjs): the scan lists each link's files (folders
// inside it too), which pair with the post's scripts by name like MEGA or
// pixeldrain files; --fetch lists the file's folder again and downloads it.
//
// - Guest account: one token, made once (`POST api.gofile.io/accounts`) and
//   kept in `<userData>/gofile-guest.json` (0600); never printed. gofile's
//   terms forbid rotating accounts, so a run makes at most one.
// - Website token: every listing carries `X-Website-Token`, a hash gofile's
//   page computes from the user agent, the language, the account token, a
//   4-hour time slot and a secret gofile rotates. The secret is never copied
//   here: each run fetches gofile's own generator (`/js/wt.obf.js`) and runs
//   it in a child Node without file, network or process permissions
//   (runWebsiteToken). gofile bans addresses that send a retired secret, so
//   the generator is fetched again after WT_SCRIPT_MAX_AGE_MS, and a refused
//   request (HTTP 401 / 403) or a generator that fails stops gofile for the
//   rest of the run.
// - Downloads: `GET <file link>` with the cookie `accountToken=<token>`,
//   accepted only after that token listed the file's folder; without it the
//   server answers 302 to the web page.
//
// Requests go at least GOFILE_INTERVAL_MS apart, and an HTTP 429 backs off
// like rule34video's (pacedFetch). createGofile takes `fetch` and the
// generator as fakes in the tests.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { decodeEntities, pacedFetch, RULE34VIDEO_UA } from './stream-hosts.mjs';

export const GOFILE_HOST = 'gofile';
/** Least time between two gofile requests. */
export const GOFILE_INTERVAL_MS = 1000;
/** The guest account's file in userData. */
export const GOFILE_TOKEN_FILE = 'gofile-guest.json';
/** The user agent and language the website token is computed from; every gofile request sends the same. */
export const GOFILE_UA = RULE34VIDEO_UA;
export const GOFILE_LANG = 'en-US';
/** gofile's page stops signing 6 hours after it loaded; a run fetches the generator again well before. */
export const WT_SCRIPT_MAX_AGE_MS = 3 * 3600_000;
/** Folders listed for one link at most (the link's own and folders inside it). */
export const GOFILE_MAX_FOLDERS = 12;
/** A folder listed this long ago still counts as listed (the listing is what lets the token download its files). */
const LISTING_TTL_MS = 10 * 60_000;

const API = 'https://api.gofile.io';
const WT_SCRIPT = 'https://gofile.io/js/wt.obf.js';
/** The website token's time slot. */
const WT_SLOT_MS = 4 * 3600_000;

// ── Links ───────────────────────────────────────────────────────────────

const GOFILE_LINK = /^https?:\/\/(?:www\.)?gofile\.io\/d\/([A-Za-z0-9-]{6,36})(?=[/?#]|$)/i;

/** The share code (or content id) of a gofile link, else null. */
export function gofileCode(href) {
  return (GOFILE_LINK.exec(String(href || '')) || [])[1] || null;
}

/**
 * The gofile shares among a post's links, as `https://gofile.io/d/<code>`
 * (query and fragment dropped), one per code, in link order. Its home page,
 * upload page and direct file links (`<server>.gofile.io/download/…`: they
 * need the folder's listing) aren't shares.
 */
export function gofileLinks(hrefs) {
  const codes = new Set();
  for (const href of hrefs || []) {
    const code = gofileCode(href);
    if (code) codes.add(code);
  }
  return [...codes].map((c) => `https://gofile.io/d/${c}`);
}

// ── Listing ─────────────────────────────────────────────────────────────

/** An Error for content `id` gofile won't give; `status` 404 = gone, 401 = locked (both final), none = worth another try. */
const refused = (message, status) => Object.assign(new Error(`gofile: ${message}`), status ? { status } : {});

/**
 * One listing answer (`GET /contents/<id>`, `{status, data}`) as `{files,
 * folders}`: the files of folder `id` (or the one file `id` is) as `{name,
 * size, host: 'gofile', url: <download link>, gofileFolder: id, md5}`, names
 * decoded, files in cold storage left out (only a paid account can get
 * them); `folders`: the ids of the folders inside. Throws for a share that
 * is gone (`error-notFound`, expired: `status` 404) or locked (password,
 * not public: `status` 401), and for any other API status (none).
 */
export function parseGofileListing(json, id) {
  if (json?.status === 'error-notFound') throw refused(`${id} is gone`, 404);
  if (json?.status !== 'ok' || !json.data) throw refused(`${json?.status || 'unreadable answer'} (${id})`);
  const d = json.data;
  if (d.canAccess === false) {
    if (d.password) throw refused(`${id} needs a password`, 401);
    if (d.expire) throw refused(`${id} is gone (expired)`, 404);
    throw refused(`${id} is private`, 401);
  }
  const files = [];
  const folders = [];
  for (const it of d.type === 'file' ? [d] : Object.values(d.children || {})) {
    if (it?.type === 'folder' && it.id) folders.push(String(it.id));
    else if (it?.type === 'file' && it.name && /^https:\/\//.test(it.link || '') && !it.isFrozen) {
      files.push({ name: decodeEntities(it.name), size: Number(it.size) || 0, host: GOFILE_HOST, url: it.link, gofileFolder: id, md5: it.md5 || null });
    }
  }
  return { files, folders };
}

// ── Website token ───────────────────────────────────────────────────────

// Run in a child Node started with --permission and nothing granted: gofile's generator gets a bare
// context with a `navigator` of two strings, and can reach no file, socket or process.
const WT_RUNNER = `let r='';process.stdin.on('data',(d)=>{r+=d;}).on('end',async()=>{
const {src,ua,lang,token}=JSON.parse(r);const vm=require('node:vm');const c=vm.createContext({});
vm.runInContext('globalThis.navigator={userAgent:'+JSON.stringify(ua)+',language:'+JSON.stringify(lang)+'};globalThis.window=globalThis.self=globalThis;',c);
vm.runInContext(src,c,{timeout:2000});
process.stdout.write(String(await vm.runInContext('generateWT('+JSON.stringify(token)+')',c)));});`;

/**
 * The website token for `token` from gofile's generator source `src`
 * (`/js/wt.obf.js`), run sandboxed: 64 hex digits, else an error.
 */
export function runWebsiteToken({ src, ua, lang, token }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--permission', '-e', WT_RUNNER], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 10_000 });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 && /^[0-9a-f]{64}$/.test(out)
      ? resolve(out)
      : reject(new Error('gofile: its website token generator failed (wt.obf.js changed?)'))));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ src, ua, lang, token }));
  });
}

// ── Host ────────────────────────────────────────────────────────────────

/** gofile's API statuses for an account token it doesn't know (its page then makes a new guest account). */
const BAD_ACCOUNT = /^error-(?:token|wrongToken|accountId)$/;

/**
 * gofile for the scout, all through one pacedFetch (`fetch`, `now`,
 * `sleep` injectable; `websiteToken` = runWebsiteToken; `tokenFile`: the
 * guest account's file):
 * - `files(url)`: every file of a share link, folders inside included (at
 *   most GOFILE_MAX_FOLDERS listings), as parseGofileListing gives them.
 * - `fresh(file)`: the file as its folder lists it now (the folder listed
 *   again unless this run listed it within 10 minutes); an error with
 *   `… is gone` when the folder no longer has a file of that name and size.
 * - `stream(file, {range})`: the download response (HTTP 200/206) for the
 *   fresh link; a 302 (the token hasn't listed the folder) lists it again
 *   and tries once more.
 * - `bytes(file)`: a small file's contents (scripts).
 * - `probe(file)`: `{status, total}` of a one-byte range read (--fetch --dry-run).
 * A refused request or a failed generator stops every later call of the run
 * with the same error, before any request.
 */
export function createGofile({ tokenFile, fetch = globalThis.fetch, websiteToken = runWebsiteToken, now = () => Date.now(), sleep, ...paced } = {}) {
  const get = pacedFetch({ fetch, intervalMs: GOFILE_INTERVAL_MS, label: GOFILE_HOST, now, sleep, ...paced });
  const base = { 'User-Agent': GOFILE_UA };
  let token = null;
  let minted = false;
  let wtSrc = null;
  let wtSrcAt = 0;
  let wt = null;
  let stopped = null;
  const listed = new Map();

  const stop = (err) => { stopped = err; return err; };

  /** A new guest account, at most one a run (gofile's terms: no rotating accounts); the folders the old one listed don't count for it. */
  async function mint() {
    if (minted) throw stop(refused('the guest account made this run was refused; gofile skipped for this run'));
    minted = true;
    const resp = await get(`${API}/accounts`, { method: 'POST', headers: base, signal: AbortSignal.timeout(60_000) });
    const j = await resp.json().catch(() => null);
    if (!resp.ok || j?.status !== 'ok' || !j.data?.token) throw stop(refused(`no guest account (${j?.status || `HTTP ${resp.status}`}); gofile skipped for this run`));
    token = j.data.token;
    wt = null;
    listed.clear();
    if (tokenFile) fs.writeFileSync(tokenFile, JSON.stringify({ token, createdAt: new Date(now()).toISOString() }), { mode: 0o600 });
  }

  async function account() {
    if (token) return;
    try { token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token || null; } catch { /* none yet */ }
    if (!token) await mint();
  }

  async function sign() {
    const slot = Math.floor(now() / WT_SLOT_MS);
    if (wt && wt.slot === slot && now() - wtSrcAt < WT_SCRIPT_MAX_AGE_MS) return wt.value;
    if (!wtSrc || now() - wtSrcAt >= WT_SCRIPT_MAX_AGE_MS) {
      const resp = await get(WT_SCRIPT, { headers: base, signal: AbortSignal.timeout(60_000) });
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        throw refused(`its website token generator can't be fetched (HTTP ${resp.status})`);
      }
      wtSrc = await resp.text();
      wtSrcAt = now();
    }
    let value;
    try { value = await websiteToken({ src: wtSrc, ua: GOFILE_UA, lang: GOFILE_LANG, token }); } catch (err) { throw stop(err); }
    wt = { slot, value };
    return value;
  }

  /** One folder (or single file) listed now; this is also what lets the token download its files. */
  async function list(id) {
    if (stopped) throw stopped;
    for (let again = false; ; again = true) {
      await account();
      const q = new URLSearchParams({ page: '1', pageSize: '1000', sortField: 'name', sortDirection: '1' });
      const resp = await get(`${API}/contents/${encodeURIComponent(id)}?${q}`, {
        headers: { ...base, Authorization: `Bearer ${token}`, 'X-Website-Token': await sign(), 'X-BL': GOFILE_LANG },
        signal: AbortSignal.timeout(60_000),
      });
      const j = await resp.json().catch(() => null);
      if (BAD_ACCOUNT.test(j?.status || '') && !again) { token = null; await mint(); continue; }
      // Refused outright: a retired website-token secret gets the address banned, so nothing more is asked this run.
      if (resp.status === 401 || resp.status === 403) throw stop(refused(`listing refused (HTTP ${resp.status}${j?.status ? `, ${j.status}` : ''}); gofile skipped for this run`));
      if (!j) throw refused(`HTTP ${resp.status} for ${id}`);
      const out = parseGofileListing(j, id);
      listed.set(id, { at: now(), files: out.files });
      return out;
    }
  }

  async function fresh(file) {
    const id = file.gofileFolder;
    if (!id) throw refused(`${file.name}: no folder to list`);
    const hit = listed.get(id);
    const files = hit && now() - hit.at < LISTING_TTL_MS ? hit.files : (await list(id)).files;
    const f = files.find((x) => x.name === file.name && (!file.size || x.size === file.size));
    if (!f) throw refused(`${file.name} is gone from ${id}`, 404);
    return f;
  }

  async function stream(file, { range = null } = {}) {
    for (let again = false; ; again = true) {
      const f = await fresh(file);
      const resp = await get(f.url, { redirect: 'manual', headers: { ...base, Cookie: `accountToken=${token}`, ...(range ? { Range: range } : {}) } });
      if ((resp.status === 200 || resp.status === 206) && resp.body) return resp;
      await resp.body?.cancel?.().catch(() => {});
      // Sent to the web page: the token hasn't listed this folder (as far as that server knows).
      if (resp.status >= 300 && resp.status < 400 && !again) { listed.delete(file.gofileFolder); continue; }
      throw refused(resp.status >= 300 && resp.status < 400 ? `${file.name}: download not allowed (HTTP ${resp.status}, sent to the web page)` : `HTTP ${resp.status} for ${file.name}`);
    }
  }

  return {
    async files(url) {
      const code = gofileCode(url);
      if (!code) return [];
      const out = [];
      const queue = [code];
      for (let n = 0; queue.length && n < GOFILE_MAX_FOLDERS; n++) {
        const id = queue.shift();
        // A folder inside that is gone or locked doesn't hide the files found so far; one that can't be read now fails the link.
        let part;
        try { part = await list(id); } catch (err) { if (id === code || !err.status) throw err; continue; }
        out.push(...part.files);
        queue.push(...part.folders);
      }
      return out;
    },
    fresh,
    stream,
    async bytes(file) {
      return Buffer.from(await (await stream(file)).arrayBuffer());
    },
    async probe(file) {
      const resp = await stream(file, { range: 'bytes=0-0' });
      await resp.body?.cancel?.().catch(() => {});
      const total = Number((/\/(\d+)\s*$/.exec(resp.headers.get('content-range') || '') || [])[1]) || 0;
      return { status: resp.status, total };
    },
  };
}

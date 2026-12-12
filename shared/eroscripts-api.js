// EroScripts API — Discourse REST API client for discuss.eroscripts.com
// Used by the JS CLIs (scripts/).

const log = require('./logger');
const { readCapped } = require('./read-capped');

const BASE_URL = 'https://discuss.eroscripts.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Subcategory slugs under Scripts. Paid posts link out to the creator's
// store and carry no attachments; saying so beats "no scripts found".
const PAID_SLUG = 'paid-scripts';

// Replies are scanned too (updated versions, other users' variants), but a
// 1000-reply thread is not worth 50 requests. The topic endpoint returns the
// first 20; the rest come in batches of 20.
const MAX_POSTS = 100;
const POST_BATCH = 20;
// pixeldrain's API lists files freely but refuses programmatic downloads
// for free accounts ("hotlinking … requires a paid subscription", captcha),
// so its scripts are listed by name and opened in the browser instead.
const MAX_PIXELDRAIN_LOOKUPS = 10;

// Downloads go only to the forum itself, over https: the session cookie
// rides on every download request. Upload links on the S3 CDN are rewritten
// to the forum's short URL (which redirects there), so the CDN needs no entry.
const FORUM_HOST = new URL(BASE_URL).hostname;
const DOWNLOAD_HOSTS = new Set([FORUM_HOST]);
const UPLOAD_CDN_HOST = 'eroscripts-discourse.eroscripts.com';
// Topic payloads reused within a run (see getTopicData).
const TOPIC_CACHE_MS = 10 * 60_000;
const TOPIC_CACHE_SIZE = 50;

const SCRIPT_FILE_RE = /\.(funscript|zip)$/i;
// Subtitle uploads (the forum accepts them): listed apart from the scripts, as `subtitles`.
const SUBTITLE_FILE_RE = /\.(srt|vtt|ass|ssa)$/i;
const PIXELDRAIN_RE = /https?:\/\/(?:www\.)?pixeldrain\.(?:com|net)\/(u|l)\/([A-Za-z0-9]+)/gi;
// Discourse stores an original upload under its SHA-1 (`…/original/4X/b/5/7/<sha1>.ext`);
// its short URL is that SHA-1 in base 62.
const ORIGINAL_UPLOAD_RE = /\/original\/\d+X\/(?:[0-9a-f]\/)*([0-9a-f]{40})(\.[a-z0-9]+)$/i;
const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Off-forum file hosts FunSync cannot fetch from. Named in the UI so a post
// whose scripts live there reads as "hosted on MEGA", not "no scripts".
const EXTERNAL_HOSTS = [
  ['mega.nz', 'MEGA'], ['mega.io', 'MEGA'], ['drive.google.com', 'Google Drive'],
  ['mediafire.com', 'MediaFire'], ['gofile.io', 'Gofile'], ['dropbox.com', 'Dropbox'],
  ['files.fm', 'Files.fm'], ['workupload.com', 'Workupload'], ['1drv.ms', 'OneDrive'],
  ['onedrive.live.com', 'OneDrive'], ['terabox.com', 'TeraBox'],
  ['pixeldrain.com', 'pixeldrain'], ['pixeldrain.net', 'pixeldrain'],
];

// Diagnostic logging through ./logger (console; the CLIs turn it off).
function _debugLog(msg) {
  try { log.debug(`[EroScripts] ${msg}`); } catch { /* log unavailable */ }
}

/**
 * Pick a thumbnail from a Discourse `thumbnails[]` array.
 *
 * Entries come in several sizes (typically 1366/1920, 1024, 800, 400, 200,
 * 100, 50 px wide, the smaller ones as `optimized/` derivatives). The
 * smallest entry at least `MIN_THUMB_WIDTH` wins — big enough not to look
 * soft, small enough not to pull a full-size image per row.
 *
 * 400 because the row renders the thumbnail at 120 CSS px, which is 240
 * device px on a 2x display: a 200px source would be upscaled and visibly
 * soft there, while 1024+ is wasteful for a 120px slot. Topics whose
 * original is smaller than 400 (plenty are ~200) have no such entry and
 * fall through to the largest they do offer.
 *
 * @param {Array<{width?: number, url?: string}>} thumbnails
 * @param {number} [minWidth]
 * @returns {string|null}
 */
const MIN_THUMB_WIDTH = 400;

// Library posters are 640 px wide, so a post preview used as a video's
// thumbnail asks for at least that.
const POSTER_WIDTH = 640;
// Below this a preview makes a blurry tile. Plenty of posts set a 160×90
// "thumbnail" for the topic list and show the real preview further down.
const MIN_POSTER_SOURCE_WIDTH = 320;
// Post images narrower than this (by their width attribute) are icons,
// badges and host logos, not previews (postImages).
const MIN_GALLERY_WIDTH = 200;
// …and lower than this: 150×113 avatars, 137×137 stickers.
const MIN_GALLERY_HEIGHT = 120;
// …and longer than this to one side: script heatmaps (690×16), Patreon and
// shop banners (690×172, 517×92).
const MAX_GALLERY_ASPECT = 3;
// Upload names (the alt text) of things that aren't the scene.
const NOT_GALLERY_ALT = /\b(logo|banner|patreon|discord|ko-?fi|heat ?map|funscript|donate|support me|subscribe|twitter|icon|qr)\b/i;
const IMAGE_FILE_RE = /\.(jpe?g|png|gif|webp|avif)(\?[^"]*)?$/i;

// Absolute URL for a forum-relative one (`/uploads/…`).
function absoluteUrl(url) {
  if (!url) return null;
  return url.startsWith('http') ? url : `${BASE_URL}${url}`;
}

/** Widest `thumbnails[]` entry's width, or 0. */
function widestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails)) return 0;
  return Math.max(0, ...thumbnails.map((x) => Number(x?.width) || 0));
}

/**
 * Poster-size preview URL from a search result's `thumbnails[]`, or null
 * when the topic's image is too small to be worth it (the topic endpoint
 * may know a better one: see topicPreviewUrl).
 */
function searchPreviewUrl(thumbnails) {
  if (widestThumbnail(thumbnails) < MIN_POSTER_SOURCE_WIDTH) return null;
  return absoluteUrl(pickThumbnail(thumbnails, POSTER_WIDTH));
}

/**
 * The preview image of a topic (`/t/{id}.json` payload), as a URL, or null.
 *
 * Discourse's representative image for the topic (`thumbnails[]` /
 * `image_url`) wins when it is big enough to make a tile, at poster size.
 * Otherwise the first post's first image at least MIN_POSTER_SOURCE_WIDTH
 * wide (by its width attribute), skipping emoji: headings like
 * ":framed_picture: Preview" put one first. Failing both, whatever small
 * image the topic has beats no preview.
 */
function topicPreviewUrl(data) {
  const representative = pickThumbnail(data?.thumbnails, POSTER_WIDTH) || data?.image_url || null;
  if (representative && widestThumbnail(data?.thumbnails) >= MIN_POSTER_SOURCE_WIDTH) {
    return absoluteUrl(representative);
  }

  let firstImage = null;
  for (const { url, width } of firstPostImages(data)) {
    firstImage ||= url;
    if (width >= MIN_POSTER_SOURCE_WIDTH) return url;
  }
  return absoluteUrl(representative) || firstImage;
}

/** The off-forum file host (EXTERNAL_HOSTS label) a URL points at, or null. */
function externalHostOf(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
  return EXTERNAL_HOSTS.find(([h]) => host === h || host.endsWith(`.${h}`))?.[1] || null;
}

// Never a picture of the scene, whoever posted it: page furniture by its
// class (emoji, avatars, site icons of link previews, badges) or its address
// (Discourse's avatars: `/user_avatar/…`, `/letter_avatar/…`,
// `/letter_avatar_proxy/…`, its avatar CDN; emoji)…
const NOT_PICTURE_CLASS = /class="[^"]*\b(emoji|site-icon|avatar|badge)\b/i;
const NOT_PICTURE_URL = /\/(?:user_avatar|letter_avatar|letter_avatar_proxy)\/|\/images\/emoji\/|\/\/avatars\.discourse-cdn\.com\//i;
// …and, on the forum's own hosts, anything that isn't an upload: its UI
// images (`/images/…`, `/assets/…`, `/plugins/…`).
const FORUM_UPLOAD_PATH = /^\/(?:uploads|original|optimized)\//;

/** True for an image on the forum or its upload CDN that isn't an upload. */
function isForumUiImage(url) {
  try {
    const u = new URL(url);
    return (u.hostname === FORUM_HOST || u.hostname === UPLOAD_CDN_HOST) && !FORUM_UPLOAD_PATH.test(u.pathname);
  } catch {
    return true;
  }
}

/**
 * A post's `cooked` HTML without the posts it quotes (`<aside class="quote">`,
 * link previews inside them included): a quote's pictures are the quoted
 * post's, and its header shows the quoted user's avatar.
 */
function withoutQuotes(html) {
  const text = html || '';
  let out = '';
  let depth = 0;
  let at = 0;
  for (const m of text.matchAll(/<aside\b[^>]*>|<\/aside>/gi)) {
    const open = m[0][1] !== '/';
    if (depth === 0) {
      if (!open || !/\sclass="[^"]*\bquote\b/i.test(m[0])) continue;
      out += text.slice(at, m.index);
      depth = 1;
    } else {
      depth += open ? 1 : -1;
      if (depth === 0) at = m.index + m[0].length;
    }
  }
  return depth ? out : out + text.slice(at);
}

/**
 * The `<img>`s of one post's `cooked` HTML, in order, as `{url, width,
 * height, alt, original, linked}`; never emoji, avatars or profile
 * pictures, site icons, badges, the forum's own UI images
 * (NOT_PICTURE_CLASS, NOT_PICTURE_URL, isForumUiImage) or non-image files.
 * `url` the image's src (absolute, entities decoded), `width` / `height` its
 * attributes (0 when missing), `alt` its alt text (Discourse puts the
 * upload's file name there), `original` the full-size image a lightbox link
 * around it opens (absolute) or null, `linked` true when another link is
 * around it (a Patreon, shop, MEGA or pixeldrain button).
 */
function cookedImages(html) {
  const out = [];
  for (const m of (html || '').matchAll(/<img[^>]+src="([^"]+)"[^>]*>/gi)) {
    const [tag, src] = m;
    if (NOT_PICTURE_CLASS.test(tag) || NOT_PICTURE_URL.test(src)) continue;
    if (!IMAGE_FILE_RE.test(src) || isForumUiImage(absoluteUrl(decodeEntities(src)))) continue;
    // The link the image sits in: the last <a> opened before it and not closed since.
    const before = html.slice(0, m.index);
    const open = before.lastIndexOf('<a ');
    const link = open >= 0 && !before.slice(open).includes('</a>') ? before.slice(open).match(/^<a\s[^>]*>/)?.[0] : null;
    const href = link ? decodeEntities(link.match(/\shref="([^"]+)"/i)?.[1] || '') : '';
    const lightbox = !!href && /\sclass="[^"]*\blightbox\b/i.test(link) && IMAGE_FILE_RE.test(href);
    out.push({
      url: absoluteUrl(decodeEntities(src)),
      width: Number(tag.match(/\swidth="(\d+)"/i)?.[1]) || 0,
      height: Number(tag.match(/\sheight="(\d+)"/i)?.[1]) || 0,
      alt: decodeEntities(tag.match(/\salt="([^"]*)"/i)?.[1] || ''),
      original: lightbox ? absoluteUrl(href) : null,
      linked: !!href && !lightbox,
    });
  }
  return out;
}

/** The first post's images (cookedImages). */
function firstPostImages(data) {
  return cookedImages(data?.post_stream?.posts?.[0]?.cooked);
}

/**
 * Whether a post image is worth showing as a scene preview: not inside a
 * link other than its own lightbox (Patreon, shop, host and "about me"
 * buttons), at least MIN_GALLERY_WIDTH × MIN_GALLERY_HEIGHT and at most
 * MAX_GALLERY_ASPECT to one side by its attributes when it has them, and not
 * named like a logo, banner or heatmap (NOT_GALLERY_ALT).
 */
function isGalleryImage(img) {
  if (img.linked) return false;
  if (img.width && img.width < MIN_GALLERY_WIDTH) return false;
  if (img.height && img.height < MIN_GALLERY_HEIGHT) return false;
  if (img.width && img.height && Math.max(img.width, img.height) / Math.min(img.width, img.height) > MAX_GALLERY_ASPECT) return false;
  return !NOT_GALLERY_ALT.test(img.alt);
}

/**
 * Up to `max` preview images of a topic (`/t/{id}.json` payload), each
 * `{url, from}`: an absolute URL and where the topic shows it, `'post'` (the
 * first post) or `'reply'`. Fewer (or none) when the topic has fewer worth
 * showing (cookedImages, isGalleryImage; quoted posts left out): the first
 * post's images, then the author's replies', then other replies'
 * (screenshots people post), in order; the topic's image (`image_url`) leads
 * when the first post shows it. A lightbox image comes as its full-size
 * original, not the optimized copy the post shows. The same upload once (by
 * the SHA-1 in its file name), from where it shows first, as its original
 * when one is linked.
 *
 * `replies`: the topic's replies as api.getTopicReplies read them (the
 * payload's and the pages after it); without them only the replies the
 * payload carries count (Discourse sends the first 20 posts).
 *
 * @param {object} data topic payload (api.getTopicData)
 * @param {number} [max]
 * @param {object[]|null} [replies]
 * @returns {{url: string, from: 'post'|'reply'}[]}
 */
function postImages(data, max = 5, replies = null) {
  const keyOf = (url) => url.match(/\/([0-9a-f]{40})[^/]*$/i)?.[1]?.toLowerCase() || url;
  const found = [];  // {key, url, from}
  const add = (url, from, original) => {
    const key = keyOf(url);
    const seen = found.find((x) => x.key === key);
    if (!seen) found.push({ key, url, from });
    else if (original) seen.url = url;
  };
  const posts = Array.isArray(data?.post_stream?.posts) ? data.post_stream.posts : [];
  const author = posts[0]?.username;
  const rest = (Array.isArray(replies) ? replies : posts.slice(1)).filter(Boolean);
  const ordered = [
    [posts[0], 'post'],
    ...rest.filter((p) => p.username === author).map((p) => [p, 'reply']),
    ...rest.filter((p) => p.username !== author).map((p) => [p, 'reply']),
  ];
  for (const [post, from] of ordered) {
    for (const img of cookedImages(withoutQuotes(post?.cooked))) {
      if (isGalleryImage(img)) add(img.original || img.url, from, !!img.original);
    }
  }
  if (data?.image_url) {
    const lead = found.findIndex((x) => x.key === keyOf(absoluteUrl(data.image_url)));
    if (lead > 0 && found[lead].from === 'post') found.unshift(...found.splice(lead, 1));
  }
  return found.slice(0, max).map(({ url, from }) => ({ url, from }));
}

/**
 * Decode the HTML entities Discourse emits inside post markup.
 *
 * Attachment names come from the link TEXT of the rendered `cooked` HTML,
 * so a script called `Luna Snow & Sue Storm.funscript` arrives as
 * `Luna Snow &amp; Sue Storm.funscript` and would be saved to disk under
 * that literal name. That also breaks multi-axis pairing, which matches a
 * main against its companions by exact base name.
 *
 * Deliberately a small explicit table plus numeric refs rather than a DOM
 * round-trip: this runs in Node, where there is no document.
 */
const _ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'",
};

function decodeEntities(text) {
  if (typeof text !== 'string' || !text.includes('&')) return text;
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    const key = body.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(_ENTITIES, key)) return _ENTITIES[key];
    if (key.startsWith('#x')) {
      const code = parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (key.startsWith('#')) {
      const code = parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    // Unknown entity — leave it alone rather than mangling the name.
    return whole;
  });
}

function pickThumbnail(thumbnails, minWidth = MIN_THUMB_WIDTH) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return null;
  const usable = thumbnails.filter(x => x && typeof x.url === 'string' && x.url);
  if (usable.length === 0) return null;
  const big = usable
    .filter(x => Number(x.width) >= minWidth)
    .sort((a, b) => Number(a.width) - Number(b.width));
  return (big[0] || usable[0]).url;
}

function base62Sha1(sha1) {
  let n = BigInt(`0x${sha1}`);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out || '0';
}

/**
 * Canonical https forum URL for a link to a forum upload, or null if the
 * link points anywhere else. Accepts `upload://` short links, relative and
 * absolute `/uploads/…` paths on the forum, and originals on the upload CDN
 * (rewritten to their forum short URL). Query and fragment (`?dl=1`) are
 * dropped so the same file always maps to the same URL.
 */
function forumUploadUrl(href) {
  if (/^upload:\/\//i.test(href)) return `${BASE_URL}/uploads/short-url/${href.slice('upload://'.length)}`;
  let url;
  try { url = new URL(href, BASE_URL); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const onForum = url.hostname === FORUM_HOST;
  if (!onForum && url.hostname !== UPLOAD_CDN_HOST) return null;
  if (onForum && !url.pathname.startsWith('/uploads/')) return null;
  const original = url.pathname.match(ORIGINAL_UPLOAD_RE);
  if (original) return `${BASE_URL}/uploads/short-url/${base62Sha1(original[1].toLowerCase())}${original[2]}`;
  return onForum ? `${BASE_URL}${url.pathname}` : null;
}

function urlFileName(url) {
  const last = new URL(url).pathname.split('/').pop();
  try { return decodeURIComponent(last); } catch { return last; }
}

/**
 * Script-relevant links in one post's `cooked` HTML: forum uploads
 * (`.funscript` / `.zip`) as `{name, url}`, uploaded subtitle files
 * (`.srt` / `.vtt` / `.ass` / `.ssa`) the same way in `subtitles`, each with
 * `label`, the post's words right before its link (`ENG Sub`: posts that
 * upload one name per language say which is which there), pixeldrain file
 * and list links, and links to hosts FunSync can't fetch from.
 *
 * An upload is any `<a>` pointing at a forum upload, whatever its other
 * attributes: Discourse marks some with `class="attachment"`, but posts
 * also carry plain `<a href="/uploads/short-url/….funscript">` links. The
 * name is the link text when that names a script file, else the URL's.
 */
function parsePostLinks(html) {
  const attachments = [];
  const subtitles = [];
  const seen = new Set();
  const pixeldrain = [];
  const external = [];
  let before = 0;
  for (const m of html.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const since = before;
    before = m.index + m[0].length;
    const href = m[1].match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const url = href && forumUploadUrl(decodeEntities(href[1] ?? href[2]));
    if (!url || seen.has(url)) continue;
    const urlName = urlFileName(url);
    const text = decodeEntities(m[2].replace(/<[^>]*>/g, '')).trim();
    if (SUBTITLE_FILE_RE.test(urlName)) {
      seen.add(url);
      const label = decodeEntities(html.slice(since, m.index).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(-80);
      subtitles.push({ name: SUBTITLE_FILE_RE.test(text) ? text : urlName, url, ...(label ? { label } : {}) });
      continue;
    }
    // A link to an image or other file is not a script, whatever its text says.
    if (!SCRIPT_FILE_RE.test(urlName) && /\.[a-z0-9]+$/i.test(urlName)) continue;
    const name = SCRIPT_FILE_RE.test(text) ? text : urlName;
    if (!SCRIPT_FILE_RE.test(name)) continue;
    seen.add(url);
    attachments.push({ name, url });
  }
  for (const m of html.matchAll(PIXELDRAIN_RE)) pixeldrain.push({ kind: m[1].toLowerCase(), id: m[2] });
  for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/gi)) {
    const url = decodeEntities(m[1]);
    const host = externalHostOf(url);
    if (host) external.push({ host, url });
  }
  return { attachments, subtitles, pixeldrain, external };
}

class EroScriptsAPI {
  constructor() {
    this._cookie = null;
    this._username = null;
    this._sessionCookies = '';
  }

  get isLoggedIn() {
    return !!this._cookie;
  }

  get username() {
    return this._username;
  }

  restoreSession(cookie, username) {
    this._cookie = cookie;
    this._username = username;
    this._sessionCookies = cookie ? `_t=${cookie}` : '';
    _debugLog(`SESSION restored for ${username}, cookie length: ${(cookie || '').length}`);
  }

  /**
   * Validate the current session is still active.
   * Makes a lightweight request to check if authenticated.
   * @returns {{ valid: boolean }}
   */
  async validateSession() {
    if (!this._cookie) return { valid: false };

    try {
      // Use the session/current endpoint — lightweight, returns user info if logged in
      const resp = await fetch(`${BASE_URL}/session/current.json`, {
        headers: this._headers(),
      });
      _debugLog(`VALIDATE session status: ${resp.status}`);

      if (resp.status === 403 || resp.status === 401) {
        return { valid: false };
      }
      if (!resp.ok) {
        // Server error (503 etc.) — don't invalidate on transient failures
        return { valid: true };
      }

      const data = await this._safeJson(resp);
      if (!data) {
        // HTML response (Cloudflare) — session likely expired
        return { valid: false };
      }

      // If we get user data back, session is valid
      return { valid: !!data.current_user };
    } catch {
      // Network error — assume valid, don't log out on connectivity issues
      return { valid: true };
    }
  }

  /**
   * Search for funscript topics.
   */
  async search(query, page = 1) {
    try {
      const params = new URLSearchParams({
        q: `${query} #scripts`,
        page: String(page),
      });

      const resp = await fetch(`${BASE_URL}/search.json?${params}`, {
        headers: this._headers(),
      });

      log.info(`[EroScripts] Search status: ${resp.status} for query: ${query}`);
      _debugLog(`SEARCH query="${query}" status=${resp.status}`);
      _debugLog(`SEARCH cookies sent: ${(this._headers().Cookie || '').length} bytes`);
      if (resp.status !== 200) {
        const bodyPreview = await resp.clone().text();
        _debugLog(`SEARCH error body: ${bodyPreview.substring(0, 500)}`);
      }

      if (resp.status === 429) {
        return { results: [], error: 'Rate limited — try again in a moment', rateLimited: true };
      }
      if (resp.status === 403 || resp.status === 401) {
        // `authExpired` is the machine-readable half of this. The message
        // alone forced every caller to string-match, and the auto-match
        // path simply ignored it — so a dead session looked exactly like
        // "this video has no script", silently, for weeks.
        return { results: [], error: 'Access denied — try logging in again', authExpired: true };
      }

      const data = await this._safeJson(resp);
      if (!data) {
        return { results: [], error: `Search failed (${resp.status}) — try logging out and back in` };
      }

      // Log structure for debugging
      log.info('[EroScripts] Search response: topics=%d, posts=%d, users=%d',
        (data.topics || []).length, (data.posts || []).length, (data.users || []).length);
      if (data.topics?.length > 0) {
        const t = data.topics[0];
        // Field list and tags called out on their own lines. The truncated
        // dump below used to cut at 500 chars, which lands before `tags` on
        // almost every topic — so "does search actually return tags?" was
        // unanswerable from the logs, despite the parser and the panel both
        // being wired for them.
        log.info('[EroScripts] Topic fields: %s', Object.keys(t).join(','));
        log.info('[EroScripts] Topic tags: %s', JSON.stringify(t.tags ?? null));
        log.info('[EroScripts] Sample topic:', JSON.stringify(t).substring(0, 1500));
      }
      if (data.posts?.length > 0) {
        const p = data.posts[0];
        log.info('[EroScripts] Sample post:', JSON.stringify(p).substring(0, 500));
      }

      const users = new Map((data.users || []).map(u => [u.id, u]));
      const topicsMap = new Map((data.topics || []).map(t => [t.id, t]));
      const posts = data.posts || [];

      // Build results from whichever is available — topics or posts
      let topics;

      if (data.topics && data.topics.length > 0) {
        // Topics available (some Discourse versions return these)
        topics = data.topics.map(t => {
          const tags = (t.tags || []).map(tag => typeof tag === 'string' ? tag : (tag.name || tag.text || String(tag)));

          const post = posts.find(p => p.topic_id === t.id);
          const user = post ? users.get(post.user_id) : null;

          // Search topics carry `thumbnails[]` (several sizes), NOT the
          // `image_url` this used to read — that field only exists on the
          // topic endpoint, so every search result came back with a null
          // thumbnail and the panel paid for a second request per row to
          // fetch one. Prefer an entry near the rendered size.
          let thumbnail = pickThumbnail(t.thumbnails) || t.image_url || null;
          if (thumbnail && !thumbnail.startsWith('http')) thumbnail = `${BASE_URL}${thumbnail}`;
          // The same picture at poster size, for a video's library
          // thumbnail; null when it's too small (topicPreviewUrl decides then).
          const preview = searchPreviewUrl(t.thumbnails);

          let avatar = post?.avatar_template || null;
          if (avatar) {
            avatar = avatar.replace('{size}', '90');
            if (!avatar.startsWith('http')) avatar = `${BASE_URL}${avatar}`;
          }

          return {
            id: t.id, title: t.title, slug: t.slug,
            categoryId: t.category_id ?? null,
            createdAt: t.created_at,
            // Like count lives on the POST in a search response, not the
            // topic — `t.like_count` doesn't exist there, so this read 0 for
            // every result and the panel (which hides a 0) showed nothing.
            // The post was already being looked up two lines above for the
            // avatar.
            likeCount: post?.like_count ?? t.like_count ?? 0,
            // `views` genuinely isn't in the search serializer — not on the
            // topic and not on the post. It only exists on /t/{id}.json.
            // Left at 0 rather than faked; the panel hides a 0 view count.
            views: t.views || 0,
            tags, thumbnail, preview, avatar,
            creator: post?.username || user?.username || null,
            url: `${BASE_URL}/t/${t.slug || t.id}/${t.id}`,
          };
        });
      } else {
        // No topics — build from posts (EroScripts returns results this way)
        const seen = new Set();
        topics = [];

        for (const post of posts) {
          if (seen.has(post.topic_id)) continue;
          seen.add(post.topic_id);

          const rawTopic = topicsMap.get(post.topic_id);
          const user = users.get(post.user_id);

          // Extract thumbnail from post blurb HTML
          let thumbnail = rawTopic?.image_url || null;
          if (!thumbnail && post.blurb) {
            const imgMatch = post.blurb.match(/<img[^>]+src="([^"]+)"/i);
            if (imgMatch) {
              thumbnail = imgMatch[1];
            }
          }
          if (thumbnail && !thumbnail.startsWith('http')) thumbnail = `${BASE_URL}${thumbnail}`;

          const tags = rawTopic?.tags || [];
          const normTags = tags.map(tag => typeof tag === 'string' ? tag : (tag.name || tag.text || String(tag)));

          // Build avatar URL from template
          let avatar = post.avatar_template || null;
          if (avatar) {
            avatar = avatar.replace('{size}', '90');
            if (!avatar.startsWith('http')) avatar = `${BASE_URL}${avatar}`;
          }

          topics.push({
            id: post.topic_id,
            categoryId: rawTopic?.category_id ?? null,
            title: rawTopic?.title || post.name || post.topic?.title || `Topic ${post.topic_id}`,
            slug: rawTopic?.slug || null,
            createdAt: post.created_at,
            likeCount: post.like_count || rawTopic?.like_count || 0,
            views: rawTopic?.views || 0,
            tags: normTags,
            thumbnail,
            preview: null,
            avatar,
            creator: post.username || user?.username || null,
            url: `${BASE_URL}/t/${rawTopic?.slug || post.topic_id}/${post.topic_id}`,
          });
        }
      }

      const slugs = await this._categorySlugs();
      for (const topic of topics) {
        topic.category = slugs.get(topic.categoryId) || null;
        topic.paid = topic.category === PAID_SLUG;
      }
      return { results: topics };
    } catch (err) {
      log.error('[EroScripts] Search error:', err.message);
      return { results: [], error: err.message };
    }
  }

  /**
   * Latest topics with `tag` in the Free Scripts category, one page (30 per
   * page, newest activity first): `{ topics: [{id, title, tags, likes,
   * created, bumped, image}], more }`. Used by `npm run eroscripts:scout`.
   */
  async listFreeTagTopics(tag, page = 0) {
    try {
      const resp = await fetch(`${BASE_URL}/tags/c/scripts/free-scripts/14/${encodeURIComponent(tag)}/l/latest.json?page=${page}`, {
        headers: this._headers(),
      });
      if (resp.status === 429) return { topics: [], error: 'Rate limited', rateLimited: true };
      if (resp.status === 403 || resp.status === 401) return { topics: [], error: 'Access denied — try logging in again', authExpired: true };
      const data = await this._safeJson(resp);
      if (!data) return { topics: [], error: `Failed to list tag ${tag} (${resp.status})` };
      const list = data.topic_list || {};
      const topics = (list.topics || []).map((t) => ({
        id: t.id,
        title: t.title,
        tags: (t.tags || []).map((x) => (typeof x === 'string' ? x : (x.name || x.text || String(x)))),
        likes: t.like_count || 0,
        created: t.created_at || null,
        bumped: t.bumped_at || null,
        image: t.image_url || null,
      }));
      return { topics, more: !!list.more_topics_url };
    } catch (err) {
      return { topics: [], error: err.message };
    }
  }

  /**
   * Free Scripts topics whose first post a forum search finds, one page (up
   * to 50, newest post first): `search.json?q=<query> category:14 in:first
   * order:latest`, `page` counted from 0 like listFreeTagTopics. Same shape:
   * `{ topics: [{id, title, tags, likes, created, bumped}], more }`. Used by
   * `npm run eroscripts:scout` for feeds no tag lists (SEARCH_FEEDS: vrbangers).
   */
  async listFreeSearchTopics(query, page = 0) {
    try {
      const params = new URLSearchParams({ q: `${query} category:14 in:first order:latest`, page: String(page + 1) });
      const resp = await fetch(`${BASE_URL}/search.json?${params}`, { headers: this._headers() });
      if (resp.status === 429) return { topics: [], error: 'Rate limited', rateLimited: true };
      if (resp.status === 403 || resp.status === 401) return { topics: [], error: 'Access denied — try logging in again', authExpired: true };
      const data = await this._safeJson(resp);
      if (!data) return { topics: [], error: `Failed to search "${query}" (${resp.status})` };
      const topics = (data.topics || []).filter((t) => t.category_id === undefined || t.category_id === 14).map((t) => ({
        id: t.id,
        title: t.title,
        tags: (t.tags || []).map((x) => (typeof x === 'string' ? x : (x.name || x.text || String(x)))),
        likes: t.like_count || 0,
        created: t.created_at || null,
        bumped: t.bumped_at || null,
      }));
      return { topics, more: !!data.grouped_search_result?.more_full_page_results };
    } catch (err) {
      return { topics: [], error: err.message };
    }
  }

  /**
   * Script files in a topic: attachments on every post (the author's
   * first, in post order, then other users'). Funscripts the posts link on
   * pixeldrain come back in `linked` (name + page URL, opened in the
   * browser: pixeldrain refuses programmatic downloads). Links to other
   * hosts FunSync can't fetch from come back in `external` so the UI can
   * name them; `paid` marks the Paid Scripts category, whose posts link to
   * a store instead of attaching files.
   *
   * Each attachment / linked entry: {name, url, host, postNumber, username, byAuthor}.
   * `subtitles`: the subtitle files the posts attach, same shape and order.
   * `preview` is the topic's poster image URL (see topicPreviewUrl), or null.
   */
  async getTopicAttachments(topicId) {
    try {
      const resp = await fetch(`${BASE_URL}/t/${topicId}.json`, {
        headers: this._headers(),
      });

      if (resp.status === 429) {
        return { attachments: [], error: 'Rate limited', rateLimited: true };
      }
      if (resp.status === 403 || resp.status === 401) {
        return { attachments: [], error: 'Access denied — try logging in again', authExpired: true };
      }

      const data = await this._safeJson(resp);
      if (!data) {
        return { attachments: [], error: `Failed to load topic (${resp.status})` };
      }

      const posts = await this._allPosts(topicId, data.post_stream);
      if (posts.length === 0) {
        return { attachments: [], error: 'No posts found' };
      }

      const author = posts[0].username;
      const attachments = [];
      const subtitles = [];
      const seenUrls = new Set();
      const pixeldrain = [];
      const external = new Map();

      for (const post of posts) {
        const from = { postNumber: post.post_number, username: post.username, byAuthor: post.username === author };
        const links = parsePostLinks(post.cooked || '');
        for (const a of links.attachments) {
          if (seenUrls.has(a.url)) continue;
          seenUrls.add(a.url);
          attachments.push({ ...a, host: 'eroscripts', ...from });
        }
        for (const a of links.subtitles) {
          if (seenUrls.has(a.url)) continue;
          seenUrls.add(a.url);
          subtitles.push({ ...a, host: 'eroscripts', ...from });
        }
        for (const p of links.pixeldrain) pixeldrain.push({ ...p, from });
        for (const e of links.external) if (!external.has(e.url)) external.set(e.url, e);
      }

      const linked = await this._resolvePixeldrain(pixeldrain);

      // Stable sort: the author's files first, each side in post order.
      const authorFirst = (a, b) => (Number(b.byAuthor) - Number(a.byAuthor)) || (a.postNumber - b.postNumber);
      attachments.sort(authorFirst);
      subtitles.sort(authorFirst);
      linked.sort(authorFirst);

      const slugs = await this._categorySlugs();
      return {
        attachments,
        subtitles,
        linked,
        external: [...external.values()],
        paid: slugs.get(data.category_id) === PAID_SLUG,
        // The topic's poster-size image (topicPreviewUrl).
        preview: topicPreviewUrl(data),
      };
    } catch (err) {
      log.error('[EroScripts] Topic error:', err.message);
      return { attachments: [], error: err.message };
    }
  }

  /** First page from the topic payload, then up to MAX_POSTS in batches. */
  async _allPosts(topicId, stream) {
    const posts = [...(stream?.posts || [])];
    const have = new Set(posts.map((p) => p.id));
    const missing = (stream?.stream || []).filter((id) => !have.has(id)).slice(0, Math.max(0, MAX_POSTS - posts.length));
    for (let i = 0; i < missing.length; i += POST_BATCH) {
      const ids = missing.slice(i, i + POST_BATCH).map((id) => `post_ids[]=${id}`).join('&');
      try {
        const resp = await fetch(`${BASE_URL}/t/${topicId}/posts.json?${ids}`, { headers: this._headers() });
        const page = resp.ok ? await this._safeJson(resp) : null;
        posts.push(...(page?.post_stream?.posts || []));
      } catch { /* a missing batch only hides replies */ }
    }
    return posts.sort((a, b) => a.post_number - b.post_number);
  }

  /**
   * A topic's replies (every post after the first), oldest first, at most
   * `max`: those its payload `data` (getTopicData) already carries, Discourse
   * sending a topic's first 20 posts, then the newest of the rest (a long
   * thread's latest replies are what bumped it, and hold the links that still
   * work), fetched by id POST_BATCH at a time, `wait()` awaited before each
   * request (the caller's pacer). A topic that fits in its payload costs no
   * request.
   *
   * `{replies}`; with `rateLimited` / `authExpired` when the forum refused a
   * page, `error` when one couldn't be loaded.
   */
  async getTopicReplies(topicId, data, { max = MAX_POSTS, wait = async () => {} } = {}) {
    const stream = data?.post_stream;
    const firstId = stream?.stream?.[0] ?? stream?.posts?.[0]?.id;
    const replies = (stream?.posts || []).filter((p) => p.id !== firstId).slice(0, max);
    const have = new Set(replies.map((p) => p.id));
    const rest = (stream?.stream || []).filter((id) => id !== firstId && !have.has(id));
    const ids = replies.length < max ? rest.slice(-(max - replies.length)) : [];
    const done = (extra = {}) => ({ replies: replies.sort((a, b) => a.post_number - b.post_number), ...extra });
    try {
      for (let i = 0; i < ids.length; i += POST_BATCH) {
        await wait();
        const query = ids.slice(i, i + POST_BATCH).map((id) => `post_ids[]=${id}`).join('&');
        const resp = await fetch(`${BASE_URL}/t/${topicId}/posts.json?${query}`, { headers: this._headers() });
        if (resp.status === 429) return done({ error: 'Rate limited', rateLimited: true });
        if (resp.status === 403 || resp.status === 401) return done({ error: 'Access denied — try logging in again', authExpired: true });
        const page = resp.ok ? await this._safeJson(resp) : null;
        if (!page?.post_stream?.posts) return done({ error: `Failed to load replies (${resp.status})` });
        replies.push(...page.post_stream.posts);
      }
    } catch (err) {
      return done({ error: err.message });
    }
    return done();
  }

  /**
   * Funscripts behind pixeldrain file (`/u/`) and list (`/l/`) links, via
   * pixeldrain's public listing API, as `{name, url}` where `url` is the
   * file's pixeldrain page. No forum cookie goes to pixeldrain.
   */
  async _resolvePixeldrain(links) {
    const found = [];
    const seen = new Set();
    const unique = links.filter((l) => !seen.has(`${l.kind}:${l.id}`) && seen.add(`${l.kind}:${l.id}`));
    for (const link of unique.slice(0, MAX_PIXELDRAIN_LOOKUPS)) {
      try {
        const api = link.kind === 'l'
          ? `https://pixeldrain.com/api/list/${link.id}`
          : `https://pixeldrain.com/api/file/${link.id}/info`;
        const resp = await fetch(api, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10_000) });
        if (!resp.ok) continue;
        const info = await resp.json();
        const files = link.kind === 'l' ? (info.files || []) : [info];
        for (const f of files) {
          if (!f?.id || typeof f.name !== 'string' || !/\.funscript$/i.test(f.name)) continue;
          if (found.some((x) => x.id === f.id)) continue;
          found.push({ id: f.id, name: f.name, url: `https://pixeldrain.com/u/${f.id}`, host: 'pixeldrain', ...link.from });
        }
      } catch { /* host down or link dead — the post's other files still show */ }
    }
    return found.map(({ id, ...rest }) => rest);
  }

  /** Category id → slug, fetched once per session. Empty map on failure. */
  async _categorySlugs() {
    if (this._categories) return this._categories;
    const map = new Map();
    try {
      const resp = await fetch(`${BASE_URL}/categories.json?include_subcategories=true`, { headers: this._headers() });
      const data = resp.ok ? await this._safeJson(resp) : null;
      for (const c of data?.category_list?.categories || []) {
        map.set(c.id, c.slug);
        for (const sub of c.subcategory_list || []) map.set(sub.id, sub.slug);
      }
      if (map.size > 0) this._categories = map;
    } catch { /* retried on the next call */ }
    return map;
  }

  /**
   * A topic's `/t/{id}.json` payload, or null. Kept for TOPIC_CACHE_MS,
   * so a run asking for the same topic again doesn't refetch it.
   */
  async getTopicData(topicId) {
    const key = String(topicId);
    const hit = this._topicCache?.get(key);
    if (hit && Date.now() - hit.at < TOPIC_CACHE_MS) return hit.data;
    try {
      const resp = await fetch(`${BASE_URL}/t/${encodeURIComponent(key)}.json`, {
        headers: this._headers(),
      });
      const data = await this._safeJson(resp);
      if (!data) return null;
      this._topicCache ||= new Map();
      if (this._topicCache.size >= TOPIC_CACHE_SIZE) this._topicCache.delete(this._topicCache.keys().next().value);
      this._topicCache.set(key, { at: Date.now(), data });
      return data;
    } catch {
      return null;
    }
  }

  /**
   * Download a file from a URL.
   *
   * Only https links on the forum itself are fetched, since the session
   * cookie rides along. Refuses to replace an existing file unless
   * `overwrite` is set, and reports that as `{exists: true}` so the caller
   * can ask the user. The check is the open itself (`wx`), so nothing can
   * slip in between.
   */
  async downloadFile(url, savePath, { overwrite = false } = {}) {
    const fs = require('fs');
    let host;
    try {
      const u = new URL(url);
      if (u.protocol === 'https:') host = u.hostname;
    } catch { /* rejected below */ }
    if (!host || !DOWNLOAD_HOSTS.has(host)) {
      return { success: false, error: 'Unsupported download link' };
    }
    try {
      const resp = await fetch(url, { headers: this._headers() });
      if (!resp.ok) {
        return { success: false, error: `Download failed (${resp.status})` };
      }

      const buffer = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(savePath, buffer, { flag: overwrite ? 'w' : 'wx' });
      log.info(`[EroScripts] Downloaded: ${savePath}`);
      return { success: true };
    } catch (err) {
      if (err.code === 'EEXIST') return { success: false, exists: true };
      log.error('[EroScripts] Download error:', err.message);
      return { success: false, error: err.message };
    }
  }

  /**
   * Fetch a script file (`.funscript` / `.zip`) into memory, to compare it
   * with a local one. Same host rule as `downloadFile`: https forum links
   * only. The forum redirects uploads to its CDN; redirects are followed by
   * hand so the session cookie goes to the forum alone.
   *
   * @param {string} url
   * @param {{maxBytes?: number}} [opts]
   * @returns {Promise<{success: true, bytes: Buffer} | {success: false,
   *   error: string, status?: number, rateLimited?: boolean, authExpired?: boolean}>}
   */
  async fetchScript(url, { maxBytes = 25 * 1024 * 1024 } = {}) {
    let current = url;
    try {
      for (let hop = 0; hop <= 3; hop++) {
        let u;
        try { u = new URL(current); } catch { return { success: false, error: 'Unsupported download link' }; }
        const onForum = u.hostname === FORUM_HOST;
        // The first hop must be the forum; only its redirects may reach the CDN.
        if (u.protocol !== 'https:' || !(onForum || (hop > 0 && u.hostname === UPLOAD_CDN_HOST))) {
          return { success: false, error: 'Unsupported download link' };
        }
        const headers = onForum ? this._headers() : { 'User-Agent': USER_AGENT };
        const resp = await fetch(u.href, { headers, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get('location');
          if (!location) return { success: false, error: `Download failed (${resp.status})`, status: resp.status };
          current = new URL(location, u).href;
          continue;
        }
        if (resp.status === 429) return { success: false, error: 'Rate limited', status: 429, rateLimited: true };
        if (onForum && (resp.status === 401 || resp.status === 403)) {
          return { success: false, error: 'Access denied — try logging in again', status: resp.status, authExpired: true };
        }
        if (!resp.ok) return { success: false, error: `Download failed (${resp.status})`, status: resp.status };
        if (Number(resp.headers.get('content-length')) > maxBytes) return { success: false, error: 'File too large' };
        const bytes = await readCapped(resp, maxBytes);
        if (!bytes) return { success: false, error: 'File too large' };
        return { success: true, bytes };
      }
      return { success: false, error: 'Too many redirects' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  // --- Internal ---

  _headers() {
    const h = { 'User-Agent': USER_AGENT, 'Accept': 'application/json' };
    // Send all session cookies (includes _t + Cloudflare cf_clearance etc.)
    if (this._sessionCookies) {
      h['Cookie'] = this._sessionCookies;
    } else if (this._cookie) {
      h['Cookie'] = `_t=${this._cookie}`;
    }
    return h;
  }

  async _safeJson(resp) {
    try {
      const text = await resp.text();
      // Guard against HTML responses (DOCTYPE, login redirects, etc.)
      if (text.startsWith('<!') || text.startsWith('<html')) {
        log.warn('[EroScripts] Received HTML instead of JSON');
        _debugLog(`HTML response (${resp.status}): ${text.substring(0, 300)}`);
        return null;
      }
      return JSON.parse(text);
    } catch (err) {
      _debugLog(`JSON parse error: ${err.message}`);
      return null;
    }
  }

}

module.exports = { EroScriptsAPI, parsePostLinks, postImages };

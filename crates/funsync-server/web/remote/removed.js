// The Removed list (user, 2026-12-14): a video rated below 4 stars (and not
// a favourite) loses its video file on the server once no player has it
// open; its scripts stay on disk and it stays listed here with its title,
// picture and rating. The server decides and deletes (`delete.rs`,
// `removed.rs`); this is the list's display, opened from the virtual
// Removed collection of /api/remote/collections.

import { t } from './i18n.js';

/** Id of the virtual Removed collection (same as the server's). */
export const REMOVED_COLLECTION_ID = ':removed';

/** True for the virtual Removed collection of /api/remote/collections. */
export function isRemovedCollection(item) {
  return item?.kind === 'removed';
}

/** The collections with the Removed one renamed to `name` (its localized name). */
export function localizeRemovedCollection(collections, name) {
  return (collections || []).map((c) => (isRemovedCollection(c) ? { ...c, name } : c));
}

/** `1.5 GB`, `340 MB`: a file size or a sum of them. */
export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.round(n / 1e6)} MB`;
}

/** The removed videos of `GET /api/remote/removed`: `{videos, bytes}`. */
export async function fetchRemoved(fetchImpl = globalThis.fetch) {
  const resp = await fetchImpl('/api/remote/removed');
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  return { videos: data.videos || [], bytes: data.bytes || 0 };
}

/**
 * One removed video: picture, title, where it came from, when it went and
 * what that freed, its rating. Not a link: there is nothing to play.
 * `formatDuration` and `placeholder` come from the page.
 */
export function createRemovedRow(v, { formatDuration, placeholder }) {
  const row = document.createElement('div');
  row.className = 'list__row list__row--removed';

  if (v.thumbUrl) {
    const thumb = document.createElement('img');
    thumb.className = 'list__thumb';
    thumb.loading = 'lazy';
    thumb.alt = '';
    thumb.src = v.thumbUrl;
    thumb.addEventListener('error', () => thumb.replaceWith(placeholder()), { once: true });
    row.appendChild(thumb);
  } else {
    row.appendChild(placeholder());
  }

  const info = document.createElement('div');
  info.className = 'list__info';
  const title = document.createElement('div');
  title.className = 'list__title';
  title.textContent = v.name;
  info.appendChild(title);

  const sub = document.createElement('div');
  sub.className = 'list__sub';
  const parts = [];
  if (v.sourceName) parts.push(v.sourceName);
  if (v.duration) parts.push(formatDuration(v.duration));
  if (v.removedAt) {
    const date = new Date(v.removedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    parts.push(t('webRemote.removed.removedOn', { date }));
  }
  if (v.size) parts.push(formatBytes(v.size));
  const text = document.createElement('span');
  text.textContent = parts.join(' • ');
  sub.appendChild(text);
  const badge = (className, label, aria) => {
    const b = document.createElement('span');
    b.className = className;
    b.textContent = label;
    if (aria) b.setAttribute('aria-label', aria);
    sub.appendChild(b);
  };
  if (v.hasFunscript) badge('list__badge', t('webRemote.removed.scriptKept'));
  if (v.isVR) badge('list__badge', t('webRemote.badge.vr'));
  if (v.rating > 0) badge('list__badge list__badge--rating', `★ ${v.rating}`, t('webRemote.triage.stars', { n: v.rating }));
  info.appendChild(sub);
  row.appendChild(info);
  return row;
}

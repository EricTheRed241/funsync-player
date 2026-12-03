// Web-remote UI strings: English only (user, 2026-12-03).
//
//   - The strings live in `web/locales/en.json`, served at `/locales/en.json`.
//   - `t(key, params)` looks a dotted key up (`webRemote.player.connecting`);
//     a missing key returns the key itself.
//   - Messages with params go through ICU MessageFormat (the vendored
//     intl-messageformat.iife.js) for `{n, plural, …}` and `{kind, select, …}`.
//   - `translatePage` fills `data-i18n*` attributes from the same strings.

import { IntlMessageFormat } from './vendor/intl-messageformat.iife.js';

let _strings = {};
const _compileCache = new Map();

/**
 * The string for a dotted key, formatted with `params` when given; the key
 * itself when it isn't in en.json.
 * @param {string} key
 * @param {Object} [params] — values for ICU MessageFormat
 * @returns {string}
 */
export function t(key, params) {
  const tpl = _lookup(_strings, key);
  if (tpl == null) return key;
  if (!params) return typeof tpl === 'string' ? tpl : key;
  let msg = _compileCache.get(key);
  if (!msg) {
    try {
      msg = new IntlMessageFormat(tpl, 'en');
      _compileCache.set(key, msg);
    } catch (err) {
      console.warn(`[i18n] Failed to compile message "${key}":`, err.message);
      return typeof tpl === 'string' ? tpl : key;
    }
  }
  try {
    const out = msg.format(params);
    return Array.isArray(out) ? out.join('') : String(out);
  } catch (err) {
    console.warn(`[i18n] Failed to format message "${key}":`, err.message);
    return typeof tpl === 'string' ? tpl : key;
  }
}

function _lookup(dict, key) {
  if (!dict || typeof key !== 'string') return undefined;
  let cur = dict;
  for (const p of key.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

/**
 * Load en.json once, before rendering anything that uses t(). Until it
 * returns, t() gives raw keys; the static markup carries English defaults.
 */
export async function loadStrings() {
  try {
    // No-cache so phones don't hold stale strings after an update.
    const res = await fetch('/locales/en.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    _strings = await res.json();
  } catch (err) {
    console.warn('[i18n] Failed to load en.json:', err.message);
    _strings = {};
  }
  _compileCache.clear();
}

/**
 * Walk the document tree and fill every element carrying a data-i18n*
 * attribute:
 *   data-i18n              → textContent
 *   data-i18n-title        → title attribute
 *   data-i18n-placeholder  → placeholder attribute
 *   data-i18n-aria-label   → aria-label attribute
 */
export function translatePage(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  }
  for (const attrName of ['title', 'placeholder', 'aria-label']) {
    const dataName = `data-i18n-${attrName}`;
    for (const el of root.querySelectorAll(`[${dataName}]`)) {
      const key = el.getAttribute(dataName);
      if (key) el.setAttribute(attrName, t(key));
    }
  }
}

/** Set <html data-theme> + the PWA theme-color meta from the phone's own light / dark preference. */
export function applyRemoteTheme() {
  let effective = 'dark';
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) effective = 'light';
  } catch { /* keep dark */ }
  document.documentElement.dataset.theme = effective;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = effective === 'light' ? '#f5f5f7' : '#1a1a2e';
}

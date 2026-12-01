// Artist names: an artist folder's other spellings (ARTIST_ALIASES in
// content-preferences.js) stand for the artist's own name. The scouts file
// new downloads and count library creators through canonicalArtist; the
// server applies the same aliases (crates/funsync-server/src/prefs/mirror.json).

import { ARTIST_ALIASES } from './content-preferences.js';

const fold = (s) => String(s || '').normalize('NFC').trim().toLocaleLowerCase();
const ALIASES = new Map(Object.entries(ARTIST_ALIASES).map(([alias, artist]) => [fold(alias), artist]));

/**
 * An artist's own name for `name` (ARTIST_ALIASES, compared NFC, trimmed and
 * case-insensitively); any other name comes back as given. The favourites and
 * the scouts' library creators and new download folders all go through it.
 *
 * @param {string} name
 * @returns {string}
 */
export function canonicalArtist(name) {
  return ALIASES.get(fold(name)) ?? name;
}

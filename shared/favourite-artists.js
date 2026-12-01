// Favourite artists and the favourite artist bonus, as the scouts read them
// (scripts/scout-live.mjs scoutPreferences).
//
// FAVOURITES in content-preferences.js is the starting set; the user adds and
// removes favourites in the web remote's Artists view, and
// `library.favouriteArtists` holds only those changes: `{name: true}` adds an
// artist, `{name: false}` removes a starting favourite. Names compare case-
// and Unicode-insensitively (NFC, lower case), and an alias (ARTIST_ALIASES)
// stands for the artist it names.
//
// A favourite's post or scene ranks RANKING.favouriteArtist higher, on top of
// artistInLibrary; `library.favouriteArtistScore` overrides that bonus (same
// range and steps as a tag score; null = the default).

import { canonicalArtist } from './artist-playlists.js';
import { FAVOURITES, RANKING } from './content-preferences.js';
import { normalizeTagScore } from './preference-score.js';

const fold = (s) => String(s || '').normalize('NFC').trim().toLocaleLowerCase();
// Two spellings of one artist, aliases (ARTIST_ALIASES) included, share a key.
const keyOf = (name) => fold(canonicalArtist(String(name || '').trim()));

/**
 * The favourite artists: FAVOURITES not set false in `changes`, plus the
 * names set true, each spelled as built in or as stored (an alias as the
 * artist it names).
 *
 * @param {Object<string, boolean>} [changes] `library.favouriteArtists`
 * @returns {string[]}
 */
export function effectiveFavourites(changes) {
  const out = new Map(FAVOURITES.map((name) => [keyOf(name), canonicalArtist(name)]));
  if (changes && typeof changes === 'object') {
    for (const [name, favourite] of Object.entries(changes)) {
      const key = keyOf(name);
      if (!key) continue;
      if (favourite === false) out.delete(key);
      else if (favourite === true && !out.has(key)) out.set(key, canonicalArtist(name.trim()));
    }
  }
  return [...out.values()];
}

/** The favourite artist bonus: `value` as a tag score, else RANKING.favouriteArtist. */
export function favouriteScore(value) {
  const score = normalizeTagScore(value);
  return score === null ? RANKING.favouriteArtist : score;
}

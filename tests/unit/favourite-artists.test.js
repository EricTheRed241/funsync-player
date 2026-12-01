/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// Favourite artists (shared/favourite-artists.js): FAVOURITES with the
// user's changes, the favourite artist bonus, and what the scouts read.
import { describe, it, expect } from 'vitest';
import { effectiveFavourites, favouriteScore } from '../../shared/favourite-artists.js';
import { FAVOURITES, RANKING } from '../../shared/content-preferences.js';
import { scoutPreferences } from '../../scripts/scout-live.mjs';

describe('effectiveFavourites', () => {
  it('starts from FAVOURITES', () => {
    expect(effectiveFavourites()).toEqual(FAVOURITES);
    expect(effectiveFavourites({})).toEqual(FAVOURITES);
  });

  it('drops a starting favourite set false and adds names set true, whatever their case or Unicode form', () => {
    const list = effectiveFavourites({ scyllahmv: false, '  JJULEZ ': false, 'Cafe\u0301 Girl': true, Shayuki: true, Nobody: false });
    expect(list).toEqual([...FAVOURITES.filter((f) => f !== 'ScyllaHMV' && f !== 'JJULEZ'), 'Cafe\u0301 Girl', 'Shayuki']);
  });

  it('keeps the starting spelling of a starting favourite set true, and ignores anything not a boolean', () => {
    expect(effectiveFavourites({ AGAPILORD: true, Shayuki: 'yes', '': true })).toEqual(FAVOURITES);
  });

  it('lists an alias as the artist it names, once', () => {
    // The user's real changes: three spellings of Rondoudou.
    const list = effectiveFavourites({ Rondoudou: true, 'Rondoudou Media': true, RondoudouMedia: true, s022: true });
    expect(list).toEqual([...FAVOURITES, 'Rondoudou', 'miffn']);
    expect(effectiveFavourites({ Rondoudou: true, 'rondoudou media': false })).toEqual(FAVOURITES);
  });
});

describe('favourite artist bonus', () => {
  it('is RANKING.favouriteArtist unless the user set one, stepped and clamped like a tag score', () => {
    expect([undefined, null, 'x', NaN].map(favouriteScore)).toEqual(Array(4).fill(RANKING.favouriteArtist));
    expect([0, 2.26, -1.3, 42, -42, '3'].map(favouriteScore)).toEqual([0, 2.5, -1.5, 10, -10, 3]);
  });

  it('gives the scouts the same favourites and bonus from config.json', () => {
    const config = { settings: { library: { favouriteArtists: { shayuki: true, ScyllaHMV: false }, favouriteArtistScore: 3, tagScores: { pmv: 1 } } } };
    expect(scoutPreferences(config)).toEqual({ favourites: effectiveFavourites({ shayuki: true, ScyllaHMV: false }), scoring: { tagScores: { pmv: 1 }, favouriteScore: 3 } });
    expect(scoutPreferences({})).toEqual({ favourites: FAVOURITES, scoring: { tagScores: {}, favouriteScore: RANKING.favouriteArtist } });
  });
});

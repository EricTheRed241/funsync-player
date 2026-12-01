/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// Artist aliases (shared/artist-playlists.js canonicalArtist).
import { describe, it, expect, vi } from 'vitest';
import { canonicalArtist } from '../../shared/artist-playlists.js';
import { ARTIST_ALIASES } from '../../shared/content-preferences.js';

// One extra alias with an accent, to show NFC / NFD spellings compare alike (the real ones are ASCII).
vi.mock('../../shared/content-preferences.js', async (importOriginal) => {
  const prefs = await importOriginal();
  return { ...prefs, ARTIST_ALIASES: { ...prefs.ARTIST_ALIASES, 'Caf\u00e9 Studio': 'Caf\u00e9' } };
});

describe('canonicalArtist', () => {
  it('gives an alias the artist it names, whatever its case, Unicode form or padding', () => {
    expect(canonicalArtist('Rondoudou Media')).toBe('Rondoudou');
    expect(canonicalArtist('  rondoudoumedia ')).toBe('Rondoudou');
    expect(canonicalArtist('HORNY HERRING STUDIOS')).toBe('Horny Herring');
    expect(canonicalArtist('shantiaoxiaozhi')).toBe('shantianxiaozhi');
    expect(canonicalArtist('s022')).toBe('miffn');
    expect(canonicalArtist('S069')).toBe('miffn');
    for (const [alias, artist] of Object.entries(ARTIST_ALIASES)) expect(canonicalArtist(alias)).toBe(artist);
  });

  it('compares NFC and NFD spellings alike', () => {
    expect(canonicalArtist('Cafe\u0301 Studio')).toBe('Caf\u00e9');
    expect(canonicalArtist('CAF\u00c9 STUDIO')).toBe('Caf\u00e9');
    expect(canonicalArtist('Cafe\u0301 Girl')).toBe('Cafe\u0301 Girl');
  });

  it('passes any other name through as given', () => {
    expect(canonicalArtist('Rondoudou')).toBe('Rondoudou');
    expect(canonicalArtist('Rondoudou Media Group')).toBe('Rondoudou Media Group');
    expect(canonicalArtist('S0222')).toBe('S0222');
    expect(canonicalArtist(' Misiv ')).toBe(' Misiv ');
    expect(canonicalArtist('')).toBe('');
  });
});

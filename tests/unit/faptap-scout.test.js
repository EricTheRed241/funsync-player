/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// npm run faptap:scout — which faptap.net videos qualify, which stream is
// taken and how FapTap's script becomes a funscript
// (scripts/faptap-scout-lib.mjs). No faptap.net.
import { describe, it, expect } from 'vitest';
import {
  tagSlug, videoTags, screenVideo, pickSource, csvToFunscript, vrSuffix, toCandidate, mergeCandidates, fetchedKey, FAPTAP_RULES_VERSION,
  livePerformerNames, hasLivePerformer, mergeCookies, withPerformers, faptapArtist, faptapSceneName, thumbnailUrl, bunnyStills, stillWanted, listVideos,
} from '../../scripts/faptap-scout-lib.mjs';
import { emptyScoutState, listFeed, markTopic, normalizeScoutState, seenTopic, RULES_VERSION } from '../../scripts/eroscripts-scout-lib.mjs';
import { DEFAULT_TAG_SCORES as D } from '../../shared/preference-score.js';

const video = (tagNames, extra = {}) => ({
  id: '1', name: 'Bulma Yoga', description: '', duration: 300, user: { username: 'Zoot' },
  tags: tagNames.map((name) => ({ name })), ...extra,
});
// Both focus themes (one is enough), so tests about other rules aren't turned down as off-focus.
const FOCUS2 = ['Creampie', 'HMV'];

describe('naming: Artist - Title (metadata)', () => {
  const ctx = { favourites: ['ScyllaHMV', 'Noodledude', 'Candy Love'], creatorNames: ['Zoot'] };
  const name = (title, extra = {}) => faptapSceneName({ title, uploader: 'Scripter42', ...extra }, ctx);

  it('files a scene under the artist, not the scripter who uploaded it', () => {
    expect(name('MAI MASHER (ScyllaHMV)')).toEqual({ artist: 'ScyllaHMV', creator: 'ScyllaHMV', stem: 'ScyllaHMV - MAI MASHER' });
    expect(name('Cute Faces & Goated Throats (by ScyllaHMV)').stem).toBe('ScyllaHMV - Cute Faces & Goated Throats');
    expect(name('Scylla Compilation HMV (Godlike)').artist).toBe('ScyllaHMV');
    expect(name('Fit babe rides', { performers: ['Candy Love'] }).stem).toBe('Candy Love - Fit babe rides');
  });

  it('falls back to the title\'s own artist, a library creator, a model or pornstar, then the uploader', () => {
    expect(name('[Kinzq] Black Cat RCG - Extended').stem).toBe('Kinzq - Black Cat RCG - Extended');
    expect(faptapArtist({ title: 'Ride with Zoot tonight', uploader: 'u' }, ctx)).toBe('Zoot');
    expect(faptapArtist({ title: 'Fap Hero Era R5', uploader: 'u', performers: [{ name: 'zoot', category: '' }] }, ctx)).toBe('Zoot');
    expect(faptapArtist({ title: 'Late night', uploader: 'u', performers: [{ name: 'Some Model', category: 'model' }] }, ctx)).toBe('Some Model');
    expect(faptapArtist({ title: 'Eternum - Alex Scene', uploader: 'plvg', performers: [{ name: 'Alex Bardot', category: '' }] }, ctx)).toBe('plvg');
    expect(name('Fap Hero - The Spire').stem).toBe('Scripter42 - Fap Hero - The Spire');
  });

  it('keeps a title that is only the artist and a bracket readable', () => {
    expect(faptapSceneName({ title: 'THEOBROBINE (Fap Hero)', uploader: 'u' }, { creatorNames: ['Theobrobine'] }).stem).toBe('Theobrobine - Fap Hero');
  });

  it('does not take an upload label for an artist, and keeps another leading name as metadata', () => {
    expect(name('[Script Overhaul] Cock Hero / Clench Trainer SX Tapes', { tags: ['noodledude'] }).artist).toBe('Noodledude');
    expect(name('[Poppet] I Want Your Cum HMV', { tags: ['noodledude'] }).stem).toBe('Noodledude - I Want Your Cum HMV (Poppet)');
  });

  it('ends a VR scene with the projection the headset reads', () => {
    expect(name('Kiriko rides (ScyllaHMV)', { vr: true, projection: 'STEREO_180_LR' }).stem).toBe('ScyllaHMV - Kiriko rides_180_LR');
  });

  it('files an alias under the artist it names, without leaving the alias in the title', () => {
    expect(faptapSceneName({ title: 'Horny Herring Studios - Tifa night', uploader: 'Horny Herring Studios' }))
      .toEqual({ artist: 'Horny Herring', creator: 'Horny Herring', stem: 'Horny Herring - Tifa night' });
    expect(faptapArtist({ title: 'Lantern night', uploader: 'shantiaoxiaozhi' })).toBe('shantianxiaozhi');
    expect(name('[RondoudouMedia] Ride').creator).toBe('Rondoudou');
  });
});

describe('thumbnailUrl', () => {
  it('makes FapTap thumbnails absolute and refuses anything else', () => {
    expect(thumbnailUrl({ thumbnail_url: 'thumbnails/17692.webp' })).toBe('https://faptap.net/api/assets/thumbnails/17692.webp');
    expect(thumbnailUrl({ thumbnail_url: 'https://vz-1.b-cdn.net/abc/thumbnail.jpg' })).toBe('https://vz-1.b-cdn.net/abc/thumbnail.jpg');
    expect(thumbnailUrl({ thumbnail_url: '../secrets' })).toBeNull();
    expect(thumbnailUrl({})).toBeNull();
  });
  it('a video on Bunny brings its five numbered stills, so its swipe card has the four pictures it is dealt at', () => {
    const v = { id: 7, name: 'T', thumbnail_url: 'https://vz-3d77bc0a-a87.b-cdn.net/51b76972-f8c9/thumbnail.jpg' };
    const stills = [1, 2, 3, 4, 5].map((n) => `https://vz-3d77bc0a-a87.b-cdn.net/51b76972-f8c9/thumbnail_${n}.jpg`);
    expect(bunnyStills(v.thumbnail_url)).toEqual(stills);
    const c = toCandidate(v, screenVideo(v));
    expect(c.images).toEqual(stills);
    expect(new Set([c.thumbnail, ...c.images]).size).toBeGreaterThanOrEqual(4);
    // A candidate saved before stills were kept gets them from its thumbnail when the list is merged.
    const old = { id: '7', likes: 10, tags: ['creampie', 'hmv'], title: 'T', thumbnail: c.thumbnail };
    expect(mergeCandidates([old], [], () => false)[0].images).toEqual(stills);
    expect(mergeCandidates([{ ...old, images: ['https://x/kept.jpg'] }], [], () => false)[0].images).toEqual(['https://x/kept.jpg']);
    // An uploaded thumbnail, another host or none: no stills to name.
    const uploaded = { id: 8, name: 'U', thumbnail_url: 'thumbnails/17692.webp' };
    expect(toCandidate(uploaded, screenVideo(uploaded)).images).toEqual([]);
    expect(bunnyStills('https://evil.example/vz-1.b-cdn.net/abc/thumbnail.jpg')).toEqual([]);
    expect(bunnyStills('https://vz-1.b-cdn.net/abc/other.jpg')).toEqual([]);
    expect(bunnyStills(null)).toEqual([]);
  });
});

describe('tagSlug', () => {
  it('spells FapTap tags like EroScripts tags', () => {
    expect(tagSlug('Cum in Mouth')).toBe('cum-in-mouth');
    expect(tagSlug(' Doggystyle ')).toBe('doggystyle');
    expect(tagSlug('Five Nights at Freddy\'s')).toBe('five-nights-at-freddy-s');
  });
});

describe('videoTags', () => {
  it('uses the tags the library already has for FapTap spellings', () => {
    const tags = videoTags(video(['Cum Inside Pussy', 'Reverse Cowgirl Position', 'Animated 3d', 'PMV Compilation', 'Creampie', 'Big Tits']));
    expect(tags).toEqual(['creampie', 'reverse-cowgirl', '3d', 'pmv', 'big-tits']);
  });

  it("adds a character tag's franchise", () => {
    expect(videoTags(video(['Mercy (Overwatch)', 'Tifa Lockhart (Final Fantasy)']))).toEqual(['mercy-overwatch', 'overwatch', 'tifa-lockhart-final-fantasy', 'final-fantasy']);
  });
});

describe('screenVideo', () => {
  it.each([
    ['a futa tag', video(['Animated', 'Futa', 'Riding'])],
    ['a hyphenated furry tag', video(['Animation', 'gay furry animation', 'Sex'])],
    ['a furry tag that does not say furry', video(['Animated', 'scalie', 'Sex'])],
    ['futa in the title', video(['Hentai', 'Riding'], { name: 'Futa Elf rides' })],
    ['loli in the description', video(['Hentai', 'Riding'], { description: '<p>loli edit</p>' })],
  ])('never takes %s', (_, v) => {
    expect(screenVideo(v)).toEqual({ ok: false, reason: 'excluded' });
  });

  it('takes animated videos, FapTap tag spellings included, and POV or VR live action alike', () => {
    expect(screenVideo(video(['Animated 3d', ...FOCUS2]))).toMatchObject({ ok: true, live: false });
    expect(screenVideo(video(['animated 2d', ...FOCUS2])).live).toBe(false);
    expect(screenVideo(video(['ai-video', ...FOCUS2])).live).toBe(false);
    expect(screenVideo(video(['Hentai', 'amateur anal', 'POV', ...FOCUS2]))).toMatchObject({ ok: true, live: true });
    expect(screenVideo(video(['Animation', 'OnlyFans', ...FOCUS2], { vr: true }))).toMatchObject({ ok: true, live: true });
    expect(screenVideo(video(['POV', 'Creampie', 'HMV']))).toMatchObject({ ok: true, live: true });
  });

  it('turns down flat live action only when it shows it is not POV; favourites and picks pass', () => {
    const favourites = ['Noodledude'];
    expect(screenVideo(video(['Animation', 'OnlyFans', ...FOCUS2]))).toEqual({ ok: false, reason: 'live-not-pov' });
    expect(screenVideo(video(['Amateur', 'Riding', 'Creampie', 'Reverse Cowgirl'], { name: 'Fit babe rides' }))).toMatchObject({ ok: true, live: true });
    expect(screenVideo(video(['PMV', 'tiktok', 'Creampie'], { name: 'FOLLOW ME Noodledude' }), { favourites })).toMatchObject({ ok: true, favourite: 'Noodledude' });
    expect(screenVideo(video(['PMV', 'tiktok', 'Creampie'], { name: 'FOLLOW ME POV' }))).toMatchObject({ ok: true });
    expect(screenVideo(video(['PMV', 'Amateur', 'Riding'], { name: 'Fit babe rides' }), { picked: true })).toMatchObject({ ok: true, picked: true });
  });

  it('takes POV live action by a favourite (title, uploader, performer or tag) without the focus rule', () => {
    const favourites = ['Noodledude', 'NoFaceGirl', 'Candy Love'];
    expect(screenVideo(video(['PMV', 'tiktok', 'POV'], { name: 'FOLLOW ME Noodledude' }), { favourites })).toMatchObject({ ok: true, live: true, favourite: 'Noodledude' });
    expect(screenVideo(video(['Amateur', 'POV'], { name: 'Fit babe rides', performers: [{ name: 'NoFaceGirl' }] }), { favourites }).favourite).toBe('NoFaceGirl');
    expect(screenVideo(video(['Amateur', 'Blowjob', 'Riding', 'POV', 'noodledude'], { name: 'IWYC' }), { favourites }).favourite).toBe('Noodledude');
    expect(screenVideo(video(['Amateur', 'Blowjob', 'noodledude'], { name: 'IWYC' }), { favourites })).toMatchObject({ ok: true, favourite: 'Noodledude' });
    expect(screenVideo(video(['Amateur', 'POV', 'Riding', 'Feet'], { name: 'Fit babe rides', performers: [{ name: 'NoFaceGirl' }] }), { favourites })).toMatchObject({ ok: true, favourite: 'NoFaceGirl' });
    expect(screenVideo(video(['Amateur', 'POV'], { name: 'Candy Lovers' }), { favourites }).reason).toBe('off-focus');
  });

  it('finds live action and favourites among the performers once the details are known', () => {
    const s = screenVideo(video(['Animation', ...FOCUS2], { name: 'Late night' }));
    expect(withPerformers(s, [{ name: 'Molly Little', category: 'model' }], [])).toMatchObject({ live: true, favourite: null });
    expect(withPerformers(s, [{ name: 'Candy Love', category: 'model' }], ['Candy Love'])).toMatchObject({ live: true, favourite: 'Candy Love' });
    expect(withPerformers(s, [{ name: 'Moecode', category: '' }], [])).toMatchObject({ live: false });
  });

  it('lets a video picked by id past the live-not-POV and focus rules, but not the exclusions or content rules', () => {
    expect(screenVideo(video(['Amateur', 'POV'], { name: 'Pov riding' }), { picked: true })).toMatchObject({ ok: true, picked: true });
    expect(screenVideo(video(['Amateur', 'POV'], { name: 'NoFaceGirl Pov boobfuck and blowjob' }), { picked: true })).toMatchObject({ ok: true, picked: true });
    expect(screenVideo(video(['Amateur', 'Riding'], { name: 'Werewolf rides' }), { picked: true })).toMatchObject({ ok: true, picked: true });
    expect(screenVideo(video(['Amateur', 'Futa']), { picked: true }).reason).toBe('excluded');
    expect(screenVideo(video(['Amateur', 'Riding'], { duration: 30 }), { picked: true }).reason).toBe('short');
  });

  it('needs one focus theme, by tag or title: creampie, or PMV / HMV / Cock Hero (Fap Hero too)', () => {
    expect(screenVideo(video(['Hentai', 'Cum Inside Pussy']))).toMatchObject({ ok: true, focus: ['creampie'] });
    expect(screenVideo(video(['Hentai', 'PMV']))).toMatchObject({ ok: true, focus: ['PMV / HMV / Cock Hero'] });
    expect(screenVideo(video(['Hentai', 'HMV', 'Cum Inside Pussy'])).focus).toEqual(['PMV / HMV / Cock Hero', 'creampie']);
    expect(screenVideo(video(['Hentai', 'Blowjob'], { name: 'Sunset Cock Hero' }))).toMatchObject({ ok: true, focus: ['PMV / HMV / Cock Hero'] });
    expect(screenVideo(video(['Hentai', 'Blowjob'], { name: 'Fap-Hero Era R5' })).ok).toBe(true);
    expect(screenVideo(video(['Hentai', 'Riding'], { name: 'Bulma creampie' })).ok).toBe(true);
  });

  it('does not take POV, VR or reverse cowgirl for a theme, alone or together; a favourite needs none', () => {
    expect(screenVideo(video(['Hentai', 'POV'])).reason).toBe('off-focus');
    expect(screenVideo(video(['Hentai', 'Virtual Reality'], { vr: true, name: 'Bulma VR' })).reason).toBe('off-focus');
    expect(screenVideo(video(['Hentai', 'Reverse Cowgirl'], { name: 'Bulma reverse cowgirl' })).reason).toBe('off-focus');
    expect(screenVideo(video(['Hentai', 'Reverse Cowgirl', 'POV', 'VR'], { vr: true })).reason).toBe('off-focus');
    expect(screenVideo(video(['Hentai', 'Cowgirl', 'Blowjob'])).reason).toBe('off-focus');
    expect(screenVideo(video(['Hentai', 'Blowjob'], { performers: [{ name: 'Candy Love' }] }), { favourites: ['Candy Love'] }))
      .toMatchObject({ ok: true, favourite: 'Candy Love', focus: [] });
    // A VR video with a theme comes in as VR.
    expect(screenVideo(video(['Hentai', 'Creampie'], { vr: true }))).toMatchObject({ ok: true, vr: true, focus: ['creampie'] });
  });

  it('never takes an audio roleplay', () => {
    expect(screenVideo(video(['Hentai', ...FOCUS2, 'asmr audio roleplay'])).reason).toBe('audio-only');
    expect(screenVideo(video(['Hentai', ...FOCUS2, 'lewdlexiaudio'])).reason).toBe('audio-only');
    expect(screenVideo(video(['Hentai', ...FOCUS2], { name: 'Checking On Your Teacher [Erotic Audio Roleplay]' })).reason).toBe('audio-only');
    expect(screenVideo(video(['Hentai', ...FOCUS2, 'Audio', 'Audio Based'])).ok).toBe(true);
  });

  it('knows a music video by a creator already in the library', () => {
    const v = video(['PMV', 'Cock Hero', 'Creampie', 'POV'], { name: 'Sunset Cock Hero', user: { username: 'Bastati' } });
    expect(screenVideo(v, { creators: ['bastati'] })).toMatchObject({ ok: true, music: true, artist: 'bastati' });
    expect(screenVideo(v, { creators: [] })).toMatchObject({ ok: true, artist: null });
  });

  it('does not take a genre folder (Cock Hero, PMV) for a creator', () => {
    const v = video(['PMV', 'Blowjob', 'Creampie', 'POV'], { name: 'NON STOP - Cock Hero', user: { username: 'someone' } });
    expect(screenVideo(v, { creators: ['cock hero', 'pmv'] })).toMatchObject({ ok: true, artist: null });
  });

  it('counts a video as live action when its title names a FapTap model or pornstar', () => {
    const livePerformers = livePerformerNames([
      { name: 'Molly Little', category: 'model' }, { name: 'Kendra Sunderland', category: 'pornstar' },
      { name: 'Moecode', category: 'none' }, { name: 'Ava', category: 'model' },
    ]);
    expect(livePerformers).toEqual(['molly little', 'kendra sunderland']);
    expect(screenVideo(video(['Animation', ...FOCUS2], { name: 'Molly Little Dirty Talk Blowjob' }), { livePerformers }).reason).toBe('live-not-pov');
    expect(screenVideo(video(['Animation', 'POV', ...FOCUS2], { name: 'Molly Little Dirty Talk Blowjob' }), { livePerformers }).live).toBe(true);
    expect(screenVideo(video(['Animation', ...FOCUS2], { name: 'Ava rides Ganondorf' }), { livePerformers }).live).toBe(false);
  });

  it('spots a model or pornstar listed as the performer', () => {
    expect(hasLivePerformer({ performers: [{ name: 'Molly Little', category: 'model' }] })).toBe(true);
    expect(hasLivePerformer({ performers: [{ name: 'Moecode', category: '' }] })).toBe(false);
    expect(hasLivePerformer({ performers: null })).toBe(false);
  });

  it('takes videos without sex tags or words, never sfw / non-nude ones, and needs the minimum length (1:50)', () => {
    expect(screenVideo(video(['Animated', 'dance', 'HMV', 'VR'], { name: 'Bulma dances' })).ok).toBe(true);
    expect(screenVideo(video(['Animated', 'non-nude', ...FOCUS2])).reason).toBe('excluded');
    expect(screenVideo(video(['Animated', 'Blowjob', 'PMV', 'VR'], { name: 'Blowjob PMV' })).ok).toBe(true);
    expect(screenVideo(video(['Animated', 'PMV', 'VR'], { name: 'Overwatch PMV' })).ok).toBe(true);
    expect(screenVideo(video(['Animated', ...FOCUS2], { duration: 109 })).reason).toBe('short');
    expect(screenVideo(video(['Animated', ...FOCUS2], { duration: 110 })).ok).toBe(true);
  });

  it('skips a video the library or the EroScripts list already has under its own title', () => {
    const v = video(['Animated', ...FOCUS2], { name: 'YOGA TIME with Bulma! - Zoot Interactive' });
    expect(screenVideo(v, { knownTitles: ['zoot yoga time with bulma'] }).reason).toBe('in-library');
    expect(screenVideo(v, { knownTitles: ['zoot yoga time with chichi'] }).ok).toBe(true);
  });

  it('reports VR from the flag or the tag', () => {
    expect(screenVideo(video(['Animated', 'Creampie', 'Riding'], { vr: true }))).toMatchObject({ vr: true });
    expect(screenVideo(video(['Animated', 'VR', 'Creampie'])).vr).toBe(true);
  });
});

describe('pickSource', () => {
  const src = (...qualities) => qualities.map((q) => ({ url: `https://cdn/${q}p/video.m3u8`, quality: String(q), format: 'hls' }));

  it('takes the best stream within the cap', () => {
    expect(pickSource(src(2160, 1080, 720), false).height).toBe(2160);
    expect(pickSource(src(4320, 2160), false).height).toBe(2160);
    expect(pickSource(src(4320, 2160), true).height).toBe(4320);
  });

  it('turns down preview-only uploads: under 720p flat, under 1080p VR', () => {
    expect(pickSource(src(480, 240), false)).toBeNull();
    expect(pickSource(src(720), false).height).toBe(720);
    expect(pickSource(src(720), true)).toBeNull();
    expect(pickSource([], false)).toBeNull();
  });
});

describe('csvToFunscript', () => {
  it('keeps time order, one action per millisecond, positions within 0..100', () => {
    const s = csvToFunscript('500,50\n100,120\nms,pos\n\n300,-4\n500,70\r\n');
    expect(s.actions).toEqual([{ at: 100, pos: 100 }, { at: 300, pos: 0 }, { at: 500, pos: 70 }]);
    expect(s).toMatchObject({ version: '1.0', inverted: false, range: 100 });
  });
});

describe('vrSuffix', () => {
  it('names the projection the way the headset reads it', () => {
    expect(vrSuffix('STEREO_180_LR')).toBe('_180_LR');
    expect(vrSuffix('STEREO_180_TB_SPHERICAL')).toBe('_180_TB');
    expect(vrSuffix('STEREO_FISHEYE_200_LR')).toBe('_MKX200');
    expect(vrSuffix('MONO_FLAT')).toBe('');
  });
});

describe('mergeCandidates', () => {
  it('keeps waiting candidates still in focus, drops fetched, rejected or off-focus ones, best first under the current scores', () => {
    const c = (id, likes, tags = ['creampie', 'hmv']) => ({ id, likes, score: 99, tags, title: '' });
    const list = mergeCandidates([c('1', 20), c('2', 100), c('4', 100, ['reverse-cowgirl'])], [c('3', 40), c('1', 60)], (id) => id === '2');
    const tags = D.creampie + D.hmv;
    expect(list.map((x) => [x.id, x.score])).toEqual([['1', 3 + tags], ['3', 2 + tags]]);
  });

  it('drops saved candidates the focus rule no longer takes (reverse cowgirl + VR), except one already swiped right, and names the themes anew', () => {
    const c = (id, title, tags, extra = {}) => ({ id, score: 1, title, tags, focus: ['reverse cowgirl', 'VR'], ...extra });
    const saved = [
      c('1', 'Kiriko rides', ['reverse-cowgirl', 'vr'], { vr: true }),
      c('2', 'Tracer rides', ['reverse-cowgirl', 'vr'], { vr: true }),
      c('3', 'Mercy rides', ['reverse-cowgirl', 'creampie'], { focus: ['creampie', 'reverse cowgirl'] }),
    ];
    const list = mergeCandidates(saved, [], () => false, {}, undefined, new Set(['2']));
    expect(list.map((x) => [x.id, x.focus]).sort()).toEqual([['2', []], ['3', ['creampie']]]);
    expect(stillWanted(saved[0])).toBe(false);
  });

  it('takes monster and feet videos, ranked lower by their groups, both groups adding up', () => {
    const c = (id, title, tags = ['creampie', 'hmv']) => ({ id, likes: 40, tags, title });
    const list = mergeCandidates([c('1', 'Kiriko rides'), c('2', 'Mercy X Horseguy'), c('3', 'Tifa soles', ['creampie', 'hmv', 'tentacle']), c('4', 'Tifa toes')], [], () => false);
    const k = 2 + D.creampie + D.hmv;
    expect(list.map((x) => [x.id, x.score])).toEqual([['1', k], ['2', k + D.monster], ['4', k + D.footjob], ['3', k + D.tentacle + D.footjob]]);
  });

  it('drops saved candidates that break the content rules, picks and favourites too', () => {
    const c = (id, title, tags, extra = {}) => ({ id, score: 1, tags, title, ...extra });
    const saved = [
      c('1', '[AidenHet] Pov riding', ['pov', 'creampie', 'hmv'], { picked: true }),
      c('2', 'MMD Kiriko rides', ['creampie', 'hmv'], { favourite: 'JJULEZ' }),
      c('3', 'Mercy X Horseguy', ['creampie', 'hmv']),
      c('4', 'Kiriko rides', ['creampie', 'hmv']),
    ];
    expect(mergeCandidates(saved, [], () => false).map((x) => x.id)).toEqual(['4', '3']);
    expect(saved.filter((x) => stillWanted(x)).map((x) => x.id)).toEqual(['3', '4']);
  });

  it('drops saved JAV VR (FapTap has no subtitle files), except a video already swiped right; flat JAV stays', () => {
    const c = (id, extra = {}) => ({ id, score: 1, title: 'SIVR-204 Aoi', tags: ['jav', 'creampie', 'vr'], live: true, vr: true, ...extra });
    const saved = [c('1'), c('2'), c('3', { vr: false, tags: ['jav', 'creampie', 'reverse-cowgirl'] }), c('4', { picked: true })];
    expect(mergeCandidates(saved, [], () => false, {}, undefined, new Set(['2'])).map((x) => x.id).sort()).toEqual(['2', '3']);
    expect(stillWanted(saved[0])).toBe(false);
    expect(stillWanted(saved[0], true)).toBe(true);
  });

  it('keeps one of several uploads of the same video: the best stream, then the most liked', () => {
    const c = (id, quality, likes, title = 'Agapilord - HMV - SEXUAL') => ({ id, score: 5, tags: ['creampie', 'hmv'], title, duration: 190, vr: false, quality, likes });
    const list = mergeCandidates([c('1', 720, 50)], [c('2', 1080, 3), c('3', 1080, 9), c('4', 1080, 1, 'Something Else')], () => false);
    expect(list.map((x) => x.id).sort()).toEqual(['3', '4']);
  });

  it('ranks VR and preferred tags above plain videos, and 2D hentai only lower', () => {
    const plain = toCandidate(video(['Animated', 'HMV', 'PMV']), screenVideo(video(['Animated', 'HMV', 'Reverse Cowgirl'])));
    const vr = toCandidate(video(['Animated', 'Creampie'], { vr: true }), screenVideo(video(['Animated', 'Creampie'], { vr: true })));
    expect(vr.score).toBeGreaterThan(plain.score);
    expect(plain).toMatchObject({ id: '1', url: 'https://faptap.net/v/1', author: 'Zoot', focus: ['PMV / HMV / Cock Hero'] });
    expect(fetchedKey(plain.id)).toBe('faptap|1');
    const flat = (tags) => toCandidate(video(tags), screenVideo(video(tags))).score;
    expect(flat(['Hentai', ...FOCUS2])).toBe(flat(['Animated 3d', ...FOCUS2]) - 3);
  });

  it('dates a candidate by its upload, and leaves FapTap\'s unknown date (year 1) out', () => {
    const dated = (created_at) => toCandidate(video(FOCUS2, { created_at }), screenVideo(video(FOCUS2))).date;
    expect(dated('2026-11-18T15:13:42.435514Z')).toBe('2026-11-18T15:13:42.435514Z');
    expect(dated('0001-01-01T00:00:00Z')).toBeNull();
    expect(dated(undefined)).toBeNull();
  });

  it('adds the user\'s tag scores to fresh and saved candidates', () => {
    const v = video(['Animated', 'Creampie', 'HMV']);
    const s = screenVideo(v);
    const plain = toCandidate(v, s);
    expect(toCandidate(v, s, {}).score).toBe(plain.score);
    expect(toCandidate(v, s, { tagScores: { creampie: 1.5, hmv: -0.5, riding: 4 } }).score).toBeCloseTo(plain.score + 1 - D.creampie - D.hmv, 10);
    const c = (id, tags) => ({ id, likes: 40, tags, title: '' });
    const list = mergeCandidates([c('1', ['creampie', 'hmv'])], [c('2', ['creampie', 'hmv', 'ahegao'])], () => false, { tagScores: { ahegao: -2 } });
    expect(list.map((x) => [x.id, x.score])).toEqual([['1', 2 + D.creampie + D.hmv], ['2', D.creampie + D.hmv]]);
  });

  it('refreshes saved favourites: a removed one loses its bonus and its pass on the focus rule, a performer\'s stays, an added uploader gains it', () => {
    const c = (id, extra) => ({ id, likes: 0, tags: ['creampie', 'hmv'], author: 'someone', favourite: null, ...extra });
    const saved = [
      c('1', { title: 'Kiriko rides', tags: ['pov'], author: 'candylove', favourite: 'Candy Love' }),
      c('2', { title: 'Tracer rides', favourite: 'NoFaceGirl' }),
      c('3', { title: 'Mercy rides', author: 'Shayuki', likes: 20 }),
    ];
    const tags = D.creampie + D.hmv;
    expect(mergeCandidates(saved, [], () => false).map((x) => [x.id, x.score]))
      .toEqual([['2', 7 + tags], ['1', 7 + D.pov], ['3', 1 + tags]]);
    const list = mergeCandidates(saved, [], () => false, { favouriteScore: 3 }, ['NoFaceGirl', 'Shayuki']);
    expect(list.map((x) => [x.id, x.favourite, x.score])).toEqual([['3', 'Shayuki', 6 + tags], ['2', 'NoFaceGirl', 5 + tags]]);
  });
});

describe('mergeCookies', () => {
  it('replaces cookies by name, drops cleared ones, and keeps the rest', () => {
    const jar = mergeCookies('', ['auth=Y3NyZg==; Path=/; Max-Age=86400', 'theme=dark; Path=/']);
    expect(jar).toBe('auth=Y3NyZg==; theme=dark');
    expect(mergeCookies(jar, ['auth=session2; Path=/; HttpOnly', 'theme=; Max-Age=0'])).toBe('auth=session2');
    expect(mergeCookies(jar, [])).toBe(jar);
  });
});

describe('scan state with the FapTap rules version', () => {
  it('counts a video as judged only under its own rules version', () => {
    const state = emptyScoutState();
    markTopic(state, '7', 'candidate', 0, FAPTAP_RULES_VERSION + 100);
    expect(seenTopic(state, '7', FAPTAP_RULES_VERSION + 100)).toBe(true);
    expect(seenTopic(state, '7', RULES_VERSION + 200)).toBe(false);
  });

  it('stops reading new pages at a page judged under the given rules', async () => {
    const state = emptyScoutState();
    const rules = 42;
    for (const id of ['a', 'b']) markTopic(state, id, 'candidate', 0, rules);
    const pages = [[{ id: 'a' }, { id: 'b' }], [{ id: 'c' }]];
    const read = async (_feed, page) => ({ topics: pages[page] || [], more: page < pages.length - 1 });
    expect((await listFeed(state, 'all', read, { maxNew: 5, backfill: 0, rules })).pagesRead).toBe(1);
    expect((await listFeed(emptyScoutState(), 'all', read, { maxNew: 5, backfill: 0, rules })).pagesRead).toBe(2);
  });
});

describe('listVideos: the videos a scan looks at', () => {
  // A fake faptap.net: ids newest first, three a page, in the `all` feed and (some of them) in the VR section;
  // `read` lists the pages of `all` asked for, `readVr` those of the VR section.
  const PER = 3;
  const site = (ids, vrIds = []) => {
    const read = [];
    const readVr = [];
    const listPage = async (feed, page) => {
      (feed === 'vr' ? readVr : read).push(page);
      const list = feed === 'vr' ? vrIds : ids;
      return { topics: list.slice(page * PER, (page + 1) * PER).map((id) => ({ id })), more: (page + 1) * PER < list.length };
    };
    return { read, readVr, listPage };
  };
  /** Ids `newest` down to `oldest`, as the feed lists them. */
  const ids = (newest, oldest) => Array.from({ length: newest - oldest + 1 }, (_, i) => String(newest - i));
  /** A state where `judged` have a verdict under `rules` and the older pages were read up to `backfillPage`. */
  const stateWith = (judged, feed, rules = FAPTAP_RULES_VERSION) => {
    const state = emptyScoutState();
    for (const id of judged) markTopic(state, id, 'off-focus', 0, rules);
    state.feeds.all = feed;
    return state;
  };
  /** One scan as the CLI runs it: list, then judge what has no verdict; the ids it judged. */
  const scan = async (state, feed, o) => {
    const { topics } = await listVideos(state, feed.listPage, o);
    const todo = topics.map((t) => t.id).filter((id) => !seenTopic(state, id, FAPTAP_RULES_VERSION));
    for (const id of todo) markTopic(state, id, 'off-focus', 0, FAPTAP_RULES_VERSION);
    return todo;
  };

  it('skips no video after a pause that brought more new ones than --pages holds', async () => {
    // 12 videos judged and the older pages read to the end; then 10 new ones (22 … 13) while no scan ran.
    const state = stateWith(ids(12, 1), { backfillPage: 4, exhausted: true });
    const feed = site(ids(22, 1));
    const o = { pages: 2, backfill: 1 };
    expect(await scan(state, feed, o)).toEqual(ids(22, 14));
    expect(await scan(state, feed, o)).toEqual(['13']);
    expect(feed.read).toEqual([0, 1, 2, 0, 3]);
  });

  it('judges every video again after a rules bump, also once the older pages were all read', async () => {
    const state = stateWith(ids(12, 1), { backfillPage: 4, exhausted: true }, FAPTAP_RULES_VERSION - 1);
    const feed = site(ids(12, 1));
    const o = { pages: 1, backfill: 1 };
    expect(await scan(state, feed, o)).toEqual(ids(12, 7));
    expect(await scan(state, feed, o)).toEqual(ids(6, 4));
    expect(await scan(state, feed, o)).toEqual(ids(3, 1));
    expect(await scan(state, feed, o)).toEqual([]);
    expect(state.feeds.all.exhausted).toBe(true);
  });

  it('goes on from the cursor when the new videos end within the newest pages', async () => {
    // 12 … 7 judged, older pages read up to page 2; one new video (13) fills --pages' one page only in part.
    const state = stateWith(ids(12, 7), { backfillPage: 2, exhausted: false });
    const feed = site(ids(13, 1));
    expect(await scan(state, feed, { pages: 1, backfill: 1 })).toEqual(['13', '6', '5']);
    expect(feed.read).toEqual([0, 2]);
    expect(state.feeds.all.backfillPage).toBe(3);
  });

  it('reads the VR section as a second feed with its own cursor, each video once, starting from a state file that has none', async () => {
    // A state file from before the VR feed: 12 … 7 judged, `all` read up to page 2. VR videos sit in `all` too.
    const state = normalizeScoutState(JSON.parse(JSON.stringify(stateWith(ids(12, 7), { backfillPage: 2, exhausted: false }))));
    const feed = site(ids(12, 1), ['11', '8', '5', '2']);
    const o = { pages: 1, backfill: 1 };
    const { topics } = await listVideos(state, feed.listPage, o);
    // 11 and 5 are on a page of each feed read by this scan.
    expect(topics.map((t) => t.id)).toEqual(['12', '11', '10', '6', '5', '4', '8', '2']);
    expect([feed.read, feed.readVr]).toEqual([[0, 2], [0, 1]]);
    expect(state.feeds).toEqual({ all: { backfillPage: 3, exhausted: false }, vr: { backfillPage: 2, exhausted: true } });
    for (const t of topics) markTopic(state, t.id, 'off-focus', 0, FAPTAP_RULES_VERSION);
    // The next scan: `all` goes on from its own cursor, and 2, judged from the VR section, isn't judged again there.
    expect(await scan(state, feed, o)).toEqual(['3', '1']);
    expect([feed.read, feed.readVr]).toEqual([[0, 2, 0, 3], [0, 1, 0]]);
  });
});

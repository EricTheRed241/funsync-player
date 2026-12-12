/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// npm run eroscripts:scout — the subtitle files a post offers: which files count, how they pair
// with scenes, the names they are saved under, and what they do to the score. No forum, no hosts,
// no ffmpeg: downloads and the ASS → SRT conversion are faked.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planScenes, unpackedScenes, judgePost, sceneSidecar, scoredCandidate, candidateScore,
  isSubtitleName, subtitleParts, pairSubtitles, subtitleTargets, saveSubtitles, subtitleNote, languageName, hasSubtitles, subtitleScore, labelLanguage,
} from '../../scripts/eroscripts-scout-lib.mjs';
import { SUBTITLE_OFFSET_TAGS } from '../../shared/content-preferences.js';

const { parsePostLinks } = await import('../../shared/eroscripts-api.js');

const files = (...names) => names.map((name) => ({ name, host: 'forum', url: `https://x/${encodeURIComponent(name)}` }));
const vids = (...names) => names.map((name) => ({ name, size: 1e8, host: 'mega' }));
const subsOf = (scene) => (scene.subtitles || []).map((s) => [s.name, s.lang]);

describe('subtitle files', () => {
  it('lists the subtitle files a post attaches, apart from its scripts', () => {
    const html = [
      '<a class="attachment" href="/uploads/short-url/a.funscript">Scene.funscript</a>',
      '<a class="attachment" href="/uploads/short-url/b.srt">Scene &amp; More.srt</a> (2.1 KB)',
      '<a href="/uploads/short-url/c.ass"><span>download</span></a>',
      '<a href="/uploads/short-url/b.srt?dl=1">Scene &amp; More.srt</a>',
      '<a href="/uploads/short-url/d.png">Scene.srt</a>',
      '<a href="https://evil.example/uploads/short-url/x.srt">Scene.srt</a>',
    ].join('');
    const r = parsePostLinks(html);
    expect(r.attachments.map((a) => a.name)).toEqual(['Scene.funscript']);
    expect(r.subtitles).toEqual([
      { name: 'Scene & More.srt', url: 'https://discuss.eroscripts.com/uploads/short-url/b.srt' },
      { name: 'c.ass', url: 'https://discuss.eroscripts.com/uploads/short-url/c.ass', label: '(2.1 KB)' },
    ]);
  });

  // Topic 337559 uploads one name per language and says which is which before each link.
  it('tells same-named subtitles apart by the words before their links', () => {
    const name = '[Kloire Teranos] Azur Lane - Friedrich der Grosse';
    const html = `<p><a class="attachment" href="/uploads/short-url/s.funscript">${name}.funscript</a> (12.6 KB)</p>\n<p>ENG Sub<br>\n`
      + ['e', 'k', 'c', 'j'].map((id, i) => `<a class="attachment" href="/uploads/short-url/${id}.srt">${name}.srt</a> (241 Bytes)<br>\n${['KR Sub', 'CN Sub', 'JP Sub', ''][i]}<br>\n`).join('')
      + '</p>';
    const subs = parsePostLinks(html).subtitles.map((s) => ({ ...s, host: 'forum' }));
    expect(subs.map((s) => s.label)).toEqual(['(12.6 KB) ENG Sub', '(241 Bytes) KR Sub', '(241 Bytes) CN Sub', '(241 Bytes) JP Sub']);
    const { scenes } = planScenes({ scripts: files(`${name}.funscript`), videos: vids(`${name}.mp4`), subtitles: subs });
    expect(subsOf(scenes[0])).toEqual([[`${name}.srt`, 'en'], [`${name}.srt`, 'ja'], [`${name}.srt`, 'ko'], [`${name}.srt`, 'zh']]);
    expect(scenes[0].subtitles.map((s) => s.url.slice(-5))).toEqual(['e.srt', 'j.srt', 'k.srt', 'c.srt']);
  });

  it.each([
    ['ENG Sub', 'en'], ['English subtitles', 'en'], ['Subtitles (JP)', 'ja'], ['subs: kor', 'ko'],
    ['Subtitles (Updated 2026-11-18)', ''], ['Get it here', ''], ['Subtitles cut version (7:47)', ''], ['', ''], [undefined, ''],
  ])('reads a language from the words %j', (label, lang) => {
    expect(labelLanguage(label)).toBe(lang);
  });

  it('knows a subtitle file by its type', () => {
    expect(['a.srt', 'a.VTT', 'a.ass', 'a.ssa'].every(isSubtitleName)).toBe(true);
    expect(['a.funscript', 'a.mp4', 'a.txt', 'srt', '', null].some(isSubtitleName)).toBe(false);
    expect(subtitleParts('Scene.funscript')).toBeNull();
  });

  it.each([
    ['Scene.srt', 'Scene', '', 'srt'],
    ['Scene.mp4.VTT', 'Scene', '', 'vtt'],
    ['Scene.en.srt', 'Scene', 'en', 'srt'],
    ['Scene.ENG.ass', 'Scene', 'en', 'ass'],
    ['Scene.zh-CN.srt', 'Scene', 'zh', 'srt'],
    ['Scene [JP].ssa', 'Scene', 'ja', 'ssa'],
    ['Scene (English subs).srt', 'Scene', 'en', 'srt'],
    ['Scene_eng.srt', 'Scene', 'en', 'srt'],
    ['Scene - Japanese.srt', 'Scene', 'ja', 'srt'],
    ['ENG Sub [Kloire Teranos] Azur Lane - Friedrich der Grosse.srt', '[Kloire Teranos] Azur Lane - Friedrich der Grosse', 'en', 'srt'],
    ['KR Sub [Kloire Teranos] Azur Lane.srt', '[Kloire Teranos] Azur Lane', 'ko', 'srt'],
    // Not languages: a part letter, a number, a word that only looks like a code.
    ['CJVR-009-B.srt', 'CJVR-009-B', '', 'srt'],
    ['kiwvr-397 1.srt', 'kiwvr-397 1', '', 'srt'],
    ['Day Spa.srt', 'Day Spa', '', 'srt'],
    ['Do it.srt', 'Do it', '', 'srt'],
    ['Scene.v2.srt', 'Scene.v2', '', 'srt'],
  ])('reads %s', (name, base, lang, ext) => {
    expect(subtitleParts(name)).toEqual({ base, lang, ext });
  });

  it('names a language by its code', () => {
    expect([languageName('en'), languageName('ja'), languageName(''), languageName('xx')]).toEqual(['English', 'Japanese', null, null]);
  });
});

describe('pairing subtitles with scenes', () => {
  it('plans a scene with its subtitle', () => {
    const { scenes } = planScenes({ scripts: files('Scene.funscript'), videos: vids('Scene.mp4'), subtitles: files('Scene.srt') });
    expect(scenes).toHaveLength(1);
    expect(scenes[0].video.name).toBe('Scene.mp4');
    expect(scenes[0].subtitles).toEqual([{ name: 'Scene.srt', host: 'forum', url: 'https://x/Scene.srt', lang: '' }]);
  });

  it('leaves a scene without subtitles as it was', () => {
    const { scenes } = planScenes({ scripts: files('Scene.funscript'), videos: vids('Scene.mp4') });
    expect('subtitles' in scenes[0]).toBe(false);
  });

  it('gives each scene its own subtitles, by name like the scripts', () => {
    const { scenes } = planScenes({
      scripts: files('WAVR-157-A-Akari Niimura.funscript', 'WAVR-157-B-Akari Niimura.funscript'),
      videos: vids('WAVR-157-A-Akari Niimura.mp4', 'WAVR-157-B-Akari Niimura.mp4'),
      subtitles: files('WAVR-157-B-Akari Niimura.srt', 'WAVR-157-A-Akari Niimura.srt', 'Some other scene.srt', 'subs.srt'),
    });
    expect(scenes.map((s) => [s.video.name, subsOf(s)])).toEqual([
      ['WAVR-157-A-Akari Niimura.mp4', [['WAVR-157-A-Akari Niimura.srt', '']]],
      ['WAVR-157-B-Akari Niimura.mp4', [['WAVR-157-B-Akari Niimura.srt', '']]],
    ]);
  });

  it('keeps one file per language, in language order', () => {
    const name = '[Kloire Teranos] Azur Lane - Friedrich der Grosse';
    const { scenes } = planScenes({
      scripts: files(`${name}.funscript`),
      videos: vids(`${name}.mp4`),
      subtitles: files(`KR Sub ${name}.srt`, `ENG Sub ${name}.ass`, `ENG Sub ${name}.srt`, `JP Sub ${name}.srt`, `${name}.eng.vtt`),
    });
    expect(subsOf(scenes[0])).toEqual([[`ENG Sub ${name}.srt`, 'en'], [`JP Sub ${name}.srt`, 'ja'], [`KR Sub ${name}.srt`, 'ko']]);
  });

  it('reads no language into a name that is the scene\'s whole name', () => {
    const { scenes } = planScenes({ scripts: files('Hot Japanese.funscript'), videos: vids('Hot Japanese.mp4'), subtitles: files('Hot Japanese.srt') });
    expect(subsOf(scenes[0])).toEqual([['Hot Japanese.srt', '']]);
  });

  it('gives a post that is one scene the subtitles whose names say nothing, and no other post', () => {
    const scenes = [{ base: 'Scene', video: { name: 'Scene.mp4' }, scripts: [], axes: [] }];
    expect(subsOf(pairSubtitles(scenes, files('subs.en.srt'), { lone: true })[0])).toEqual([['subs.en.srt', 'en']]);
    expect(subsOf(pairSubtitles(scenes, files('subs.en.srt'))[0])).toEqual([]);
    const lone = planScenes({ scripts: files('x9.funscript'), videos: vids('Scene.mp4'), subtitles: files('english.srt') });
    expect(subsOf(lone.scenes[0])).toEqual([['english.srt', '']]);
  });

  it('leaves a packed scene alone and pairs the subtitles inside an unpacked archive', () => {
    const packed = [{ base: 'pack', packed: true, video: { name: 'pack.rar' }, scripts: [], axes: [] }];
    expect(pairSubtitles(packed, files('pack.srt'), { lone: true })).toEqual(packed);
    const f = (name) => ({ name, path: `/x/${name}`, size: 10 });
    const scenes = unpackedScenes([f('eve massage.funscript'), f('eve massage_8K_180_LR.mp4'), f('eve massage.en.srt'), f('solo dance.funscript'), f('solo dance.mp4')]);
    expect(scenes.map((s) => [s.video.name, (s.subtitles || []).map((x) => [x.path, x.lang])]).sort()).toEqual([
      ['eve massage_8K_180_LR.mp4', [['/x/eve massage.en.srt', 'en']]],
      ['solo dance.mp4', []],
    ]);
  });

  it('judges a post with the subtitles of its first post and of the replies it reads', async () => {
    const data = { post_stream: { posts: [{ username: 'Mira', cooked: 'first' }] } };
    const first = [
      { name: 'Rooftop Ride.funscript', host: 'forum', url: 'https://f/1' },
      { name: 'Second Scene.funscript', host: 'forum', url: 'https://f/2' },
      { name: 'Rooftop Ride.mp4', size: 1e8, host: 'mega', url: 'https://m/1' },
      { name: 'Rooftop Ride.en.srt', host: 'forum', url: 'https://f/3' },
    ];
    const reply = [
      { name: 'Second Scene.mp4', size: 1e8, host: 'mega', url: 'https://m/2' },
      { name: 'Second Scene.ass', size: 900, host: 'mega', url: 'https://m/2' },
      { name: 'Rooftop Ride.en.vtt', size: 900, host: 'mega', url: 'https://m/2' },
    ];
    const post = await judgePost({ id: 7, title: 'Mira - Two scenes', tags: ['animation'] }, data, {
      scriptMs: async () => null,
      loadReplies: async () => [{ post_number: 2, username: 'Mira', cooked: '<a href="https://mega.nz/folder/x#y">videos</a>' }],
      linkedFiles: async (html, r) => ({ files: r ? reply : first, hosts: [], hostDown: false }),
    });
    expect(post.scenes.map((s) => [s.video.name, (s.subtitles || []).map((x) => [x.name, x.lang, x.fromReply])])).toEqual([
      ['Rooftop Ride.mp4', [['Rooftop Ride.en.srt', 'en', undefined]]],
      ['Second Scene.mp4', [['Second Scene.ass', '', 2]]],
    ]);
  });
});

describe('saving subtitles at the fetch', () => {
  const sub = (name, lang) => ({ name, lang, host: 'forum', url: `https://x/${name}` });

  it('names one subtitle after the video and several by language', () => {
    expect(subtitleTargets('A - Scene', [sub('whatever.en.srt', 'en')]).map((t) => [t.name, t.convert])).toEqual([['A - Scene.srt', false]]);
    expect(subtitleTargets('A - Scene', [sub('x.vtt', '')]).map((t) => t.name)).toEqual(['A - Scene.vtt']);
    expect(subtitleTargets('A - Scene', [sub('x.srt', ''), sub('x.en.ass', 'en'), sub('x.ja.vtt', 'ja')]).map((t) => [t.name, t.convert, t.raw])).toEqual([
      ['A - Scene.srt', false, 'A - Scene.srt'],
      ['A - Scene.en.srt', true, 'A - Scene.en.ass'],
      ['A - Scene.ja.vtt', false, 'A - Scene.ja.vtt'],
    ]);
    expect(subtitleTargets('A - Scene')).toEqual([]);
  });

  /** saveSubtitles into a temp scene folder that already holds the video; `gone`: names whose download fails; ffmpeg faked. */
  async function save(subtitles, { gone = [], badConvert = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-'));
    fs.writeFileSync(path.join(dir, 'Scene.mp4'), 'video');
    try {
      const result = await saveSubtitles(subtitleTargets('Scene', subtitles), dir, {
        download: async (file, dest) => {
          if (gone.includes(file.name)) throw new Error('forum: Download failed (404)');
          fs.writeFileSync(dest, `[Events] ${file.name}`);
        },
        convert: async (src, dest) => {
          if (badConvert) throw new Error('Invalid data found when processing input');
          fs.writeFileSync(dest, `1\n00:00:01,000 --> 00:00:02,000\nfrom ${path.basename(src)}: ${fs.readFileSync(src, 'utf8')}\n`);
        },
        remove: (p) => fs.rmSync(p, { force: true }),
      });
      return { result, names: fs.readdirSync(dir).sort(), read: (n) => fs.readFileSync(path.join(dir, n), 'utf8') };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('converts an ASS subtitle to SRT and keeps only the SRT', async () => {
    const { result, names } = await save([sub('Scene.ass', '')]);
    expect(names).toEqual(['Scene.mp4', 'Scene.srt']);
    expect(result).toEqual({ saved: [{ file: 'Scene.srt', lang: '' }], failed: [] });
    expect(subtitleNote(result)).toBe(' + subtitles');
  });

  it('keeps the scene and its other subtitles when one download fails', async () => {
    const { result, names } = await save([sub('a.en.srt', 'en'), sub('a.ja.ssa', 'ja'), sub('a.ko.srt', 'ko')], { gone: ['a.en.srt'] });
    expect(names).toEqual(['Scene.ja.srt', 'Scene.ko.srt', 'Scene.mp4']);
    expect(result.saved).toEqual([{ file: 'Scene.ja.srt', lang: 'ja' }, { file: 'Scene.ko.srt', lang: 'ko' }]);
    expect(result.failed).toEqual([{ name: 'a.en.srt', error: 'forum: Download failed (404)' }]);
    expect(subtitleNote(result)).toBe(' + subtitles (ja, ko) (subtitle a.en.srt failed: forum: Download failed (404))');
  });

  it('leaves nothing behind when the conversion fails', async () => {
    const { result, names } = await save([sub('Scene.ass', '')], { badConvert: true });
    expect(names).toEqual(['Scene.mp4']);
    expect(result).toEqual({ saved: [], failed: [{ name: 'Scene.ass', error: 'Invalid data found when processing input' }] });
    expect(subtitleNote({ saved: [], failed: [] })).toBe('');
  });

  it('records the saved subtitles in the sidecar', () => {
    const c = { id: 7, url: 'u', title: 'T', author: 'a', tags: [], scenes: [{}] };
    const rec = sceneSidecar(c, { name: 'v.mp4', host: 'mega' }, 'Scene.mp4', 'now', [{ file: 'Scene.srt', lang: 'en' }]);
    expect(rec.subtitles).toEqual([{ file: 'Scene.srt', lang: 'en' }]);
    expect('subtitles' in sceneSidecar(c, { name: 'v.mp4', host: 'mega' }, 'Scene.mp4', 'now')).toBe(false);
  });
});

describe('subtitles in the score', () => {
  // The user's scores on 2026-12-12 (the web remote's Tags tab).
  const scoring = { tagScores: { jav: -1, japanese: -2 } };
  const withFile = { scenes: [{ axes: [], subtitles: [{ name: 'a.srt', lang: 'en' }] }] };
  const post = (tags, extra = {}) => ({ tags, title: 'A title', ...extra });

  it('offsets the tags the preferences list', () => {
    expect(SUBTITLE_OFFSET_TAGS).toEqual(['jav', 'japanese']);
  });

  it.each([
    ['jav + japanese with a subtitle file', post(['jav', 'japanese'], withFile), 3, 0],
    ['jav + japanese without subtitles', post(['jav', 'japanese']), 0, -3],
    ['jav only', post(['JAV'], withFile), 1, 0],
    ['no JAV tag', post(['creampie'], withFile), 0, 2],
    ['other negative tags stay', post(['jav', 'feet'], withFile), 1, -0.5],
    ['the forum\'s subtitles tag', post(['jav', 'japanese', 'subtitles']), 3, 0],
    ['a library scene flagged as subtitled', post(['japanese'], { subtitles: true }), 2, 0],
  ])('%s', (_, c, part, score) => {
    expect(subtitleScore(c, scoring.tagScores)).toBe(part);
    expect(candidateScore(c, scoring)).toBe(score);
  });

  it('is never negative: a tag the user scores up gives nothing back', () => {
    const liked = { jav: 1, japanese: -2 };
    expect(subtitleScore(post(['jav'], withFile), liked)).toBe(0);
    expect(subtitleScore(post(['jav', 'japanese'], withFile), liked)).toBe(2);
    expect(candidateScore(post(['jav', 'japanese'], withFile), { tagScores: liked })).toBe(1);
    expect(subtitleScore(post(['jav', 'japanese'], withFile), {})).toBe(0);
    expect(Object.is(subtitleScore(post([], withFile), liked), 0)).toBe(true);
  });

  it('tells subtitled posts apart', () => {
    expect(hasSubtitles(post(['jav'], withFile))).toBe(true);
    expect(hasSubtitles(post(['Subtitles']))).toBe(true);
    expect(hasSubtitles(post(['jav'], { scenes: [{ subtitles: [] }, {}] }))).toBe(false);
    expect(hasSubtitles(post(['jav'], { subtitles: 'yes' }))).toBe(false);
  });

  it('saves the part with a subtitled candidate, for the deck', () => {
    expect(scoredCandidate(post(['jav', 'japanese'], withFile), scoring)).toMatchObject({ score: 0, subtitleScore: 3 });
    expect(scoredCandidate(post(['creampie'], withFile), scoring).subtitleScore).toBe(0);
    // No subtitles any more (the scene went): a part saved earlier goes too.
    expect('subtitleScore' in scoredCandidate(post(['jav'], { subtitleScore: 1 }), scoring)).toBe(false);
  });
});

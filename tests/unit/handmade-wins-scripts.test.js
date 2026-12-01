/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction. See notes/CLAUDE.md
 * "Test environments" before changing this or adding DOM here.
 */
// Hand-made beats generated per axis, per folder: `npm run upgrade:axes`
// never writes an axis that has a hand-made script in the folder, and `npm
// run prune:generated` extracts embedded axes, copies hand-made axes to
// sibling videos whose timing matches and archives the folder's generated
// files of those axes.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planUpgrade } from '../../shared/upgrade-multi-axis.js';
import { groupScenes, timingMatch } from '../../scripts/handmade-scenes.mjs';
import { sceneVideoStem } from '../../scripts/upgrade-pairing.mjs';
import { planPrune, applyPrune, archiveFiles } from '../../scripts/prune-generated-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STROKE = Array.from({ length: 40 }, (_, i) => ({ at: i * 250, pos: i % 2 ? 90 : 10 }));
const two = [{ at: 0, pos: 20 }, { at: 500, pos: 80 }];

function run(script, args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

let tmp;
const p = (...parts) => path.join(tmp, ...parts);
function put(rel, content = '') {
  fs.mkdirSync(path.dirname(p(rel)), { recursive: true });
  fs.writeFileSync(p(rel), typeof content === 'string' ? content : JSON.stringify(content));
}
const stroke = (extra = {}) => ({ version: '1.0', actions: STROKE, ...extra });
const exists = (rel) => fs.existsSync(p(rel));
const read = (rel) => fs.readFileSync(p(rel), 'utf8');

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handmade-wins-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('planUpgrade', () => {
  it('skips the hand-made axes and plans the others', () => {
    const plan = planUpgrade({ primaryPath: '/v/Title.funscript', strokeActions: STROKE, handmadeAxes: ['twist'], enabledTcodes: ['R1'] });
    expect(plan.error).toBeNull();
    expect(plan.writes.map((w) => w.suffix)).toEqual(['roll']);
    expect(plan.skipped).toEqual([expect.objectContaining({ suffix: 'twist', reason: 'handmade' })]);
  });

  it('plans a twist with no hand-made axes', () => {
    const plan = planUpgrade({ primaryPath: '/v/Title.funscript', strokeActions: STROKE, handmadeAxes: [] });
    expect(plan.error).toBeNull();
    expect(plan.writes.map((w) => w.suffix)).toEqual(['twist']);
  });
});

describe('scenes', () => {
  it('sceneVideoStem follows the library pairing rules', () => {
    const videos = ['Title', 'Title_4k'];
    expect(sceneVideoStem('Title', videos)).toBe('Title');
    expect(sceneVideoStem('Title_4k', videos)).toBe('Title_4k');
    expect(sceneVideoStem('Title_hardcore', videos)).toBe('Title');
    expect(sceneVideoStem('Title (Soft)', videos)).toBe('Title');
    expect(sceneVideoStem('Lost', videos)).toBeNull();
  });

  it('groupScenes puts variants with their video and ignores AppleDouble files', () => {
    expect(groupScenes([
      'Title.mp4', 'Title.funscript', 'Title_hard.funscript', 'Title.twist.funscript',
      '._Title (Soft).funscript', 'Orphan.funscript', 'NoScript.mp4',
    ])).toEqual([
      { video: 'Title.mp4', scripts: ['Title.funscript', 'Title_hard.funscript'] },
      { video: null, scripts: ['Orphan.funscript'] },
    ]);
  });
});

describe('upgrade:axes skips the hand-made axes of a scene', () => {
  const generatedIn = (dir) => fs.readdirSync(p(dir)).filter((n) => /\.generated(-v\d+)?\./.test(n)).sort();

  it('a hand-made roll: kept, and the scene still gets a generated twist', () => {
    put('lib/A/A.mp4');
    put('lib/A/A.funscript', stroke());
    put('lib/A/A.roll.funscript', { actions: two });
    const r = run('upgrade-multi-axis.mjs', [p('lib')]);
    expect(r.code).toBe(0);
    expect(generatedIn('lib/A')).toEqual(['A.generated-v2.twist.funscript']);
    expect(exists('lib/A/A.roll.funscript')).toBe(true);
  });

  it('a twist embedded as `channels` counts as hand-made: nothing generated, and it says why', () => {
    put('lib/B/B.mp4');
    put('lib/B/B.funscript', stroke({ channels: { twist: { actions: two } } }));
    const r = run('upgrade-multi-axis.mjs', [p('lib')]);
    expect(r.out).toContain(`skip   ${p('lib/B/B.generated.twist.funscript')}  (hand-made twist in its scene)`);
    expect(generatedIn('lib/B')).toEqual([]);
  });

  it('a hand-made axis is skipped for a variant too, and only when asked for', () => {
    put('lib/C/C.mp4');
    put('lib/C/C.funscript', stroke());
    put('lib/C/C.pitch.funscript', { actions: two });
    put('lib/C/C_hard.funscript', stroke());
    put('lib/D/D.mp4');
    put('lib/D/D.funscript', stroke());
    const r = run('upgrade-multi-axis.mjs', ['--pitch', p('lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`skip   ${p('lib/C/C_hard.generated.pitch.funscript')}  (hand-made pitch in its scene)`);
    expect(generatedIn('lib/C')).toEqual(['C.generated-v2.twist.funscript', 'C_hard.generated-v2.twist.funscript']);
    expect(generatedIn('lib/D')).toEqual(['D.generated-v2.twist.funscript', 'D.generated.pitch.funscript']);
  });

  it('--replace writes the versioned name and moves every older generated file of the axis aside', () => {
    put('lib/E/E.mp4');
    put('lib/E/E.funscript', stroke());
    put('lib/E/E.generated.twist.funscript', { actions: two });
    expect(run('upgrade-multi-axis.mjs', [p('lib')]).out).toContain('already exists');
    const r = run('upgrade-multi-axis.mjs', ['--only=twist', '--replace', p('lib')]);
    expect(r.code).toBe(0);
    expect(generatedIn('lib/E')).toEqual(['E.generated-v2.twist.funscript', 'E.generated.twist.funscript.v0-random']);
    expect(JSON.parse(read('lib/E/E.generated-v2.twist.funscript')).metadata.generator).toBe('twist-guided-habits-stroke-v2');
  });
});

describe('prune:generated', () => {
  function library() {
    // Hand-made companion + generated companions, plus a variant's generated ones.
    put('Lib/Studio/Hand/Hand.mp4');
    put('Lib/Studio/Hand/Hand.funscript', stroke());
    put('Lib/Studio/Hand/Hand.twist.funscript', { actions: two });
    put('Lib/Studio/Hand/Hand.generated.twist.funscript', { actions: two });
    put('Lib/Studio/Hand/Hand.generated.roll.funscript', { actions: two });
    put('Lib/Studio/Hand/Hand_hard.funscript', stroke());
    put('Lib/Studio/Hand/Hand_hard.generated.pitch.funscript', { actions: two });
    put('Lib/Studio/Hand/._Hand.generated.pitch.funscript', 'appledouble');
    // Embedded `channels` axes; a roll companion already exists under an alias.
    put('Lib/Emb/Emb.mp4');
    put('Lib/Emb/Emb.funscript', stroke({ channels: { twist: { actions: two }, roll: two, suction: two, pitch: [two[0]] } }));
    put('Lib/Emb/Emb.r1.funscript', { actions: two });
    put('Lib/Emb/Emb.generated.twist.funscript', { actions: two });
    // Stroke only: untouched.
    put('Lib/Plain/Plain.mp4');
    put('Lib/Plain/Plain.funscript', stroke());
    put('Lib/Plain/Plain.generated.twist.funscript', { actions: two });
    // AppleDouble main script with "embedded axes": ignored.
    put('Lib/Apple/Apple.mp4');
    put('Lib/Apple/._Apple.funscript', stroke({ channels: { twist: two } }));
    put('Lib/Apple/Apple.generated.twist.funscript', { actions: two });
  }
  const archive = () => p('Archive');

  it('--dry-run lists the work and changes nothing', () => {
    library();
    const before = fs.readdirSync(p('Lib'), { recursive: true }).sort();
    const r = run('prune-generated.mjs', ['--dry-run', '--archive', archive(), p('Lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`scene    ${p('Lib/Studio/Hand/Hand.mp4')}`);
    expect(r.out).toContain(`extract  ${p('Lib/Emb/Emb.twist.funscript')}`);
    expect(r.out).toContain(`archive  ${p('Lib/Studio/Hand/Hand.generated.twist.funscript')}`);
    expect(r.out).toContain(`→  ${path.join(archive(), 'Lib/Emb/Emb.generated.twist.funscript')}`);
    expect(r.out).not.toContain('Hand.generated.roll');
    expect(r.out).not.toContain('Hand_hard.generated.pitch');
    expect(r.out).not.toContain('Plain');
    expect(r.out).not.toContain('Apple');
    expect(r.out).toContain('2 folders with hand-made axes (2 with changes), 2 scenes with hand-made axes, 2 embedded axes to extract, '
      + '0 hand-made axes to copy to 0 siblings, 0 siblings not timing-compatible, 2 generated files to archive (dry run');
    expect(fs.readdirSync(p('Lib'), { recursive: true }).sort()).toEqual(before);
    expect(exists('Archive')).toBe(false);
  });

  it('a real run extracts, archives the hand-made axes\' generated files and writes the manifest; never overwrites', () => {
    library();
    put('Lib/Emb/Emb.suck.funscript', 'pre-existing');
    const r = run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('1 embedded axes extracted, 0 hand-made axes copied to siblings, 0 siblings not timing-compatible, 2 generated files archived');

    // Extracted with canonical suffix; existing files and aliases kept as they were.
    expect(JSON.parse(read('Lib/Emb/Emb.twist.funscript')).actions).toEqual(two);
    expect(read('Lib/Emb/Emb.suck.funscript')).toBe('pre-existing');
    expect(exists('Lib/Emb/Emb.roll.funscript')).toBe(false);
    expect(exists('Lib/Emb/Emb.pitch.funscript')).toBe(false);
    expect(JSON.parse(read('Lib/Emb/Emb.funscript')).channels).toBeDefined();

    // Generated companions of hand-made axes moved, keeping the path below the library's parent.
    for (const rel of [
      'Lib/Studio/Hand/Hand.generated.twist.funscript',
      'Lib/Emb/Emb.generated.twist.funscript',
    ]) {
      expect(exists(rel)).toBe(false);
      expect(exists(path.join('Archive', rel))).toBe(true);
    }
    // Axes nothing hand-made covers keep their generated files.
    expect(exists('Lib/Studio/Hand/Hand.generated.roll.funscript')).toBe(true);
    expect(exists('Lib/Studio/Hand/Hand_hard.generated.pitch.funscript')).toBe(true);
    expect(exists('Lib/Studio/Hand/Hand.twist.funscript')).toBe(true);
    expect(exists('Lib/Studio/Hand/._Hand.generated.pitch.funscript')).toBe(true);
    expect(exists('Lib/Plain/Plain.generated.twist.funscript')).toBe(true);
    expect(exists('Lib/Apple/Apple.generated.twist.funscript')).toBe(true);

    const manifest = read('Archive/MANIFEST.txt').trim().split('\n');
    expect(manifest).toHaveLength(3);
    expect(manifest.slice(1)).toContain(
      `${p('Lib/Emb/Emb.generated.twist.funscript')}\t${path.join(archive(), 'Lib/Emb/Emb.generated.twist.funscript')}`,
    );

    // A second run has nothing left to do and keeps the manifest.
    const again = run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(again.out).toContain('0 embedded axes extracted, 0 hand-made axes copied to siblings, 0 siblings not timing-compatible, 0 generated files archived');
    expect(read('Archive/MANIFEST.txt').trim().split('\n')).toHaveLength(3);
  });

  it('planPrune leaves a scene without hand-made axes out', async () => {
    put('Lib/Plain/Plain.mp4');
    put('Lib/Plain/Plain.funscript', stroke());
    put('Lib/Plain/Plain.generated.twist.funscript', { actions: two });
    expect(await planPrune([p('Lib')], archive())).toEqual([]);
  });

  it('archiveFiles never replaces an archived file and appends to the manifest', async () => {
    put('Lib/X/X.generated.twist.funscript', 'new');
    put('Archive/Lib/X/X.generated.twist.funscript', 'old');
    put('Archive/MANIFEST.txt', 'header\n');
    const [res] = await archiveFiles([p('Lib/X/X.generated.twist.funscript')], { archiveDir: archive(), relativeTo: tmp });
    expect(res.error).toMatch(/archive target exists/);
    expect(read('Lib/X/X.generated.twist.funscript')).toBe('new');
    expect(read('Archive/Lib/X/X.generated.twist.funscript')).toBe('old');
    expect(read('Archive/MANIFEST.txt')).toBe('header\n');
  });

  it('needs --archive and a folder', () => {
    expect(run('prune-generated.mjs', ['--dry-run', p('Lib')]).code).toBe(1);
    expect(run('prune-generated.mjs', ['--archive', archive()]).code).toBe(1);
  });
});

describe('sibling videos: hand-made axes win per folder, per axis', () => {
  const archive = () => p('Archive');
  const shifted = (ms, drop = 0) => STROKE.slice(0, STROKE.length - drop).map((a) => ({ at: a.at + ms, pos: a.pos }));
  // FP_hard has hand-made twist and roll; FP (another version of the scene) only generated twist and pitch.
  function folder(siblingActions, { embedded = false } = {}) {
    put('Lib/FP/FP_hard.mp4');
    if (embedded) {
      put('Lib/FP/FP_hard.funscript', stroke({ channels: { twist: { actions: two } } }));
    } else {
      put('Lib/FP/FP_hard.funscript', stroke());
      put('Lib/FP/FP_hard.twist.funscript', JSON.stringify({ actions: two, metadata: { creator: 'scripter' } }, null, 1));
      put('Lib/FP/FP_hard.R1.funscript', { actions: two });
    }
    put('Lib/FP/FP.mp4');
    put('Lib/FP/FP.funscript', { metadata: { title: 'FP' }, actions: siblingActions });
    put('Lib/FP/FP.generated.twist.funscript', { actions: two });
    put('Lib/FP/FP.generated.pitch.funscript', { actions: two });
    // Another folder keeps its generated files.
    put('Lib/Other/Other.mp4');
    put('Lib/Other/Other.funscript', stroke());
    put('Lib/Other/Other.generated.twist.funscript', { actions: two });
  }
  const generatedLeft = () => fs.readdirSync(p('Lib/FP')).filter((n) => n.includes('.generated.'));

  it('timingMatch: identical, near (±50 ms, 95 %, ends within 1 s) or nothing', () => {
    const src = stroke();
    expect(timingMatch(src, { actions: STROKE.map(({ at, pos }) => ({ pos, at })) })).toBe('identical');
    expect(timingMatch(src, { actions: shifted(20, 1) })).toBe('near');
    expect(timingMatch(src, { actions: shifted(125) })).toBe(null);
    expect(timingMatch(src, { actions: shifted(20, 3) })).toBe(null); // 37 of 40 < 95 %
    expect(timingMatch(src, { actions: [...STROKE, { at: 11_000, pos: 0 }] })).toBe(null); // ends 1.25 s later
    expect(timingMatch(src, null)).toBe(null);
  });

  it('identical actions: the hand-made set is copied to the sibling and its generated twist is archived', () => {
    folder(STROKE.map(({ at, pos }) => ({ pos, at })));
    const r = run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`sibling  ${p('Lib/FP/FP.mp4')}\n         from FP_hard.funscript (identical actions)`);
    expect(r.out).toContain('2 hand-made axes copied to siblings, 0 siblings not timing-compatible, 1 generated files archived');
    expect(read('Lib/FP/FP.twist.funscript')).toBe(read('Lib/FP/FP_hard.twist.funscript'));
    expect(read('Lib/FP/FP.R1.funscript')).toBe(read('Lib/FP/FP_hard.R1.funscript'));
    expect(generatedLeft()).toEqual(['FP.generated.pitch.funscript']);
    expect(exists('Archive/Lib/FP/FP.generated.twist.funscript')).toBe(true);
    expect(exists('Lib/Other/Other.generated.twist.funscript')).toBe(true);
    const again = run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(again.out).toContain('1 folders with hand-made axes (0 with changes), 2 scenes with hand-made axes');
  });

  it('a near match is accepted', async () => {
    folder(shifted(20, 1));
    const [plan] = await planPrune([p('Lib')], archive());
    expect(plan.siblings).toHaveLength(1);
    expect(plan.siblings[0]).toMatchObject({ video: p('Lib/FP/FP.mp4'), source: p('Lib/FP/FP_hard.funscript'), match: 'near' });
    expect(plan.siblings[0].copy.map((c) => path.basename(c.path)).sort()).toEqual(['FP.R1.funscript', 'FP.twist.funscript']);
  });

  it('a mismatch copies nothing and says so, but the generated twist still goes', () => {
    folder(shifted(125));
    const r = run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`sibling  ${p('Lib/FP/FP.mp4')}\n         sibling not timing-compatible, nothing copied`);
    expect(r.out).toContain('0 hand-made axes copied to siblings, 1 siblings not timing-compatible, 1 generated files archived');
    expect(fs.readdirSync(p('Lib/FP')).filter((n) => n.startsWith('FP.')).sort())
      .toEqual(['FP.funscript', 'FP.generated.pitch.funscript', 'FP.mp4']);
  });

  it('never overwrites a file that appears before the copy', async () => {
    folder(STROKE);
    const plans = await planPrune([p('Lib')], archive());
    put('Lib/FP/FP.twist.funscript', 'MINE');
    const res = await applyPrune(plans, archive());
    expect(read('Lib/FP/FP.twist.funscript')).toBe('MINE');
    expect(res.copied).toEqual([p('Lib/FP/FP.R1.funscript')]);
    expect(res.errors).toEqual([expect.stringMatching(/^copy .*FP\.twist\.funscript: .*EEXIST/)]);
  });

  it('an embedded-only source is extracted and its axes copied', () => {
    folder(STROKE, { embedded: true });
    const dry = run('prune-generated.mjs', ['--dry-run', '--archive', archive(), p('Lib')]);
    expect(dry.out).toContain(`extract  ${p('Lib/FP/FP_hard.twist.funscript')}`);
    expect(dry.out).toContain(`copy     ${p('Lib/FP/FP.twist.funscript')}`);
    expect(exists('Lib/FP/FP.twist.funscript')).toBe(false);
    run('prune-generated.mjs', ['--archive', archive(), p('Lib')]);
    expect(JSON.parse(read('Lib/FP/FP.twist.funscript')).actions).toEqual(two);
    expect(JSON.parse(read('Lib/FP/FP_hard.twist.funscript')).actions).toEqual(two);
  });

  it("upgrade:axes skips the folder's hand-made axes for every scene in it", () => {
    folder(shifted(125));
    for (const n of generatedLeft()) fs.rmSync(p('Lib/FP', n));
    const r = run('upgrade-multi-axis.mjs', [p('Lib')]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`skip   ${p('Lib/FP/FP.generated.twist.funscript')}  (hand-made twist in FP_hard.funscript)`);
    expect(generatedLeft()).toEqual([]);
    expect(fs.readdirSync(p('Lib/Other')).filter((n) => n.includes('.generated.'))).toEqual(['Other.generated.twist.funscript']);
  });
});

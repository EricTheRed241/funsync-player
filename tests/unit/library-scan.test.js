/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// shared/library-scan.js pairs videos with their scripts for the JS CLIs
// (npm run eroscripts:sync), on a real folder tree.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { scanLibrary } = await import('../../shared/library-scan.js');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-scan-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function touch(rel) {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '');
  return p;
}

describe('scanLibrary', () => {
  it('pairs videos with scripts, variants and axis companions across sources', async () => {
    touch('A/Creator/Scene/Scene_hard.mp4');
    touch('A/Creator/Scene/Scene.mp4');
    touch('A/Creator/Scene/Scene.funscript');
    touch('A/Creator/Scene/Scene_hard.funscript');
    touch('A/Creator/Scene/Scene_hard.twist.funscript');
    touch('A/Creator/Scene/._Scene.funscript');
    touch('B/Other/Clip/Clip.mp4');
    touch('B/Other/Clip/Clip (Soft).funscript');
    touch('B/Other/Clip/Clip.funscript');

    const r = await scanLibrary([path.join(tmp, 'A'), path.join(tmp, 'B')]);
    const byName = Object.fromEntries(r.videos.map((v) => [v.name, v]));
    expect(byName['Scene_hard.mp4'].funscriptPath).toBe(path.join(tmp, 'A/Creator/Scene/Scene_hard.funscript'));
    expect(byName['Scene.mp4'].funscriptPath).toBe(path.join(tmp, 'A/Creator/Scene/Scene.funscript'));
    expect(byName['Clip.mp4'].variants.map((v) => v.label)).toEqual(['Default', 'Soft']);
    expect(r.unmatchedFunscripts).toEqual([]);
    expect(r.failedPaths).toEqual([]);
  });

  it('reports a missing source instead of throwing', async () => {
    const r = await scanLibrary([path.join(tmp, 'missing')]);
    expect(r.failedPaths).toEqual([path.join(tmp, 'missing')]);
    expect(r.videos).toEqual([]);
  });

  it('logs overlapping-source duplicates and skipped AppleDouble files as separate counts', async () => {
    touch('A/Creator/Scene/Scene.mp4');
    touch('A/Creator/Scene/Scene.funscript');
    touch('A/Creator/Scene/._Scene.mp4');
    touch('A/Creator/Scene/._Scene.funscript');
    const lines = [];
    const log = { info: (m) => lines.push(m), warn: (m) => lines.push(m) };
    await scanLibrary([path.join(tmp, 'A'), path.join(tmp, 'A/Creator')], { log });
    // Creator/, Scene/ and Scene's two files are 4 entries; the second source lists 3 of them again.
    expect(lines[0]).toMatch(/Scanned 4 unique entries \(3 duplicates dropped from overlapping sources, 4 AppleDouble \._ files skipped\)/);
    lines.length = 0;
    await scanLibrary([path.join(tmp, 'A')], { log });
    expect(lines[0]).toMatch(/Scanned 4 entries \(2 AppleDouble \._ files skipped\)/);
  });
});

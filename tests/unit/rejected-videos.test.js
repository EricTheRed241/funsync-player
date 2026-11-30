import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rejected = require('../../shared/rejected-videos.js');

describe('rejection reasons', () => {
  it('knows the fetch\'s scene-level reasons', () => {
    for (const r of ['gone', 'broken', 'wrong-video', 'short', 'duplicate']) {
      expect(rejected.REASONS.has(r)).toBe(true);
      expect(rejected.SCENE_LEVEL.has(r)).toBe(true);
    }
    for (const r of ['low-rating', 'no-thank-you']) expect(rejected.SCENE_LEVEL.has(r)).toBe(false);
  });

  it('records a fetch rejection with its error, keyed by post and video', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-'));
    try {
      rejected.recordRejection(dir, { topicId: 7, video: 'a.mp4', reason: 'gone', error: 'mega: a.mp4 is gone', at: 'x' });
      const [e] = rejected.readRejected(dir).entries;
      expect(e).toMatchObject({ key: '7|a.mp4', reason: 'gone', error: 'mega: a.mp4 is gone' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes no video for a fetch-only reason', () => {
    for (const reason of ['gone', 'broken', 'wrong-video', 'short']) {
      expect(() => rejected.deleteRejectedVideo('/x/a.mp4', { sources: ['/x'], userDataDir: '/nowhere', reason })).toThrow(/unknown reason/);
    }
  });
});

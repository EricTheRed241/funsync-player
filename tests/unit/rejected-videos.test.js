import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rejected = require('../../shared/rejected-videos.js');

describe('rejection reasons', () => {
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

describe('deleting a video takes its subtitles', () => {
  it('removes the subtitle of every language and leaves other videos\' files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-subs-'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-ud-'));
    try {
      const dir = path.join(root, 'Artist', 'Scenes');
      fs.mkdirSync(dir, { recursive: true });
      for (const n of ['Scene.mp4', 'Scene.funscript', 'Scene.srt', 'Scene.EN.srt', 'Scene.ja.vtt', 'Scene.final.srt', 'Scene 2.mp4', 'Scene 2.en.srt']) {
        fs.writeFileSync(path.join(dir, n), 'x');
      }
      rejected.deleteRejectedVideo(path.join(dir, 'Scene.mp4'), { sources: [root], userDataDir: userData, reason: 'duplicate' });
      expect(fs.readdirSync(dir).sort()).toEqual(['Scene 2.en.srt', 'Scene 2.mp4', 'Scene.final.srt']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});

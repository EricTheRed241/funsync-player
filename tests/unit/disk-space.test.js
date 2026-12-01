/**
 * @vitest-environment node
 * No DOM required — skips jsdom construction.
 */
// scripts/disk-space.mjs: the scouts keep DISK.minFreePercent of the library drive free after every download.
// DISK is fixed at 5% here, so the cases follow the rule, not the current setting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { driveSpace, roomFor } from '../../scripts/disk-space.mjs';

vi.mock('../../shared/content-preferences.js', async (importOriginal) => ({
  ...(await importOriginal()),
  DISK: { minFreePercent: 5, warnFreePercent: 10 },
}));

const GB = 1e9;
const TOTAL = 1000 * GB; // 5% = 50 GB

describe('roomFor', () => {
  it('fits when free − in flight − the file keeps 5% of the drive', () => {
    expect(roomFor({ free: 80 * GB, total: TOTAL, bytes: 20 * GB, inFlight: 10 * GB })).toBeNull();
    expect(roomFor({ free: 80 * GB, total: TOTAL, bytes: 20 * GB, inFlight: 0 })).toBeNull();
  });

  it('gives the reason when it would leave less', () => {
    expect(roomFor({ free: 80 * GB, total: TOTAL, bytes: 20 * GB, inFlight: 10.5 * GB }))
      .toBe('not enough disk space (80 GB free, 80.5 GB needed to keep 5% (50 GB) free)');
  });

  it('scales with the drive size', () => {
    expect(roomFor({ free: 120 * GB, total: 2000 * GB, bytes: 20 * GB })).toBeNull();
    expect(roomFor({ free: 80 * GB, total: 2000 * GB, bytes: 1 * GB }))
      .toBe('not enough disk space (80 GB free, 101 GB needed to keep 5% (100 GB) free)');
  });

  it('checks the downloads in flight alone when the size is unknown', () => {
    expect(roomFor({ free: 60 * GB, total: TOTAL, bytes: null, inFlight: 10 * GB })).toBeNull();
    expect(roomFor({ free: 60 * GB, total: TOTAL, bytes: 0, inFlight: 11 * GB }))
      .toBe('not enough disk space (60 GB free, 61 GB needed to keep 5% (50 GB) free)');
    expect(roomFor({ free: 49 * GB, total: TOTAL })).toMatch(/^not enough disk space \(49 GB free/);
  });

  it('measures the drive of the folder (or its nearest parent) when not given', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-space-'));
    try {
      const { free, total } = driveSpace(tmp);
      expect(free).toBeGreaterThan(0);
      expect(total).toBeGreaterThanOrEqual(free);
      expect(driveSpace(path.join(tmp, 'not', 'made', 'yet')).free).toBeGreaterThan(0);
      expect(roomFor({ dir: tmp, bytes: free * 4 })).toMatch(/^not enough disk space/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

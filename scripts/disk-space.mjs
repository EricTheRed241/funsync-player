// Disk space for the scouts' downloads: the library drive keeps
// DISK.minFreePercent (content-preferences.json `disk.minFreePercent`, 5) of
// its size free after every download, counting the downloads still in flight
// in this process. A video or archive that wouldn't leave that much is skipped
// and left for a later run; scripts (tiny) aren't checked.

import fs from 'node:fs';
import path from 'node:path';
import { DISK } from '../shared/content-preferences.js';

/**
 * Bytes free for this user (statfs: bavail × bsize) and the size (blocks × bsize) of the drive holding
 * `dir`. A folder not made yet is measured at its nearest existing parent.
 */
export function driveSpace(dir) {
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const s = fs.statfsSync(at);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** Bytes free for this user on the drive holding `dir`. */
export function freeBytes(dir) {
  return driveSpace(dir).free;
}

const gb = (bytes) => `${Number((bytes / 1e9).toFixed(1))} GB`;

/**
 * Whether a download of `bytes` (0 / null: size unknown) fits on the drive of `dir` while `inFlight` bytes
 * are still coming: free − inFlight − bytes ≥ DISK.minFreePercent of the drive's `total`.
 * Null when it fits, else the reason (`not enough disk space (X GB free, Y GB needed to keep 5% (Z GB) free)`).
 * `free` and `total` (bytes) are measured with driveSpace unless given.
 */
export function roomFor({ dir, bytes = 0, inFlight = 0, free, total }) {
  if (free == null || total == null) {
    const s = driveSpace(dir);
    free ??= s.free;
    total ??= s.total;
  }
  const minFree = (total * DISK.minFreePercent) / 100;
  const needed = minFree + (inFlight || 0) + (bytes > 0 ? bytes : 0);
  if (free >= needed) return null;
  return `not enough disk space (${gb(free)} free, ${gb(needed)} needed to keep ${DISK.minFreePercent}% (${gb(minFree)}) free)`;
}

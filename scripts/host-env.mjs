// What the CLIs share about where they run: `FUNSYNC_USER_DATA` names the
// userData folder, `FUNSYNC_CONFIG_READONLY=1` keeps a CLI from ever writing
// config.json, and pid lock files keep two runs of one kind apart.

import fs from 'node:fs';
import path from 'node:path';

/**
 * The userData folder when no `--user-data` is given: `FUNSYNC_USER_DATA`, else
 * the funsync-player folder in ~/Library/Application Support.
 */
export function defaultUserDataDir(env = process.env, home = env.HOME || '') {
  if (env.FUNSYNC_USER_DATA) return path.resolve(env.FUNSYNC_USER_DATA);
  return path.join(home, 'Library', 'Application Support', 'funsync-player');
}

/** `FUNSYNC_CONFIG_READONLY=1`: never write config.json; the app counts as running. */
export const configReadonly = (env = process.env) => ['1', 'true', 'yes'].includes(String(env.FUNSYNC_CONFIG_READONLY || '').trim().toLowerCase());

/** Throws under FUNSYNC_CONFIG_READONLY; call before any config.json write. */
export function assertConfigWritable(env = process.env) {
  if (configReadonly(env)) throw new Error('FUNSYNC_CONFIG_READONLY is set: config.json is not written.');
}

/** Whether a process with this pid runs on this machine. */
export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** A lock file's holder (`{pid}`): a bare `<pid>`. Null when unreadable. */
export function parseLock(text) {
  const pid = Number(String(text ?? '').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid };
}

/** The lock file's contents for this process. */
export const lockText = (pid = process.pid) => String(pid);

/** Whether a lock still holds: while its pid runs. */
export const lockHolds = (holder, { alive = pidAlive } = {}) => alive(holder.pid);

/**
 * Take `file` (`<pid>`, freed at exit or by releasePidLock). Null when taken,
 * else the holder (`{pid}`) of the live run that has it. A lock whose pid is
 * gone, or that is unreadable, is taken over.
 */
export function takePidLock(file, { alive = pidAlive } = {}) {
  const mine = lockText();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx' });
      process.on('exit', () => releasePidLock(file));
      return null;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    let holder = null;
    try { holder = parseLock(fs.readFileSync(file, 'utf8')); } catch { /* gone meanwhile */ }
    if (holder && lockHolds(holder, { alive })) return holder;
    fs.rmSync(file, { force: true });
  }
  throw new Error(`Could not take ${file}`);
}

/** Free `file` when this process holds it (takePidLock), before the run ends; another holder's is left alone. */
export function releasePidLock(file) {
  try { if (fs.readFileSync(file, 'utf8') === lockText()) fs.rmSync(file); } catch { /* already gone */ }
}

/** `pid 12`, for messages. */
export const describeHolder = ({ pid }) => `pid ${pid}`;

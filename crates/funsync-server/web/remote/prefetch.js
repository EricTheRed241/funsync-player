// Whole-video prefetch (user, 2026-12-03: "download more of the video by
// default"; 2026-12-07: "i never want to see loading of video ideally"). While
// the original file plays, the whole file is also downloaded in the
// background; once it is in, the <video> can play that local copy, so the rest
// of the video (seeks included) never waits on Wi-Fi again. Browsers buffer
// only a little ahead on their own and give no setting for more.
//
// Two rules keep the download from causing the loading it is there to prevent:
// - It shares the link with the stream the player is reading, and two readers
//   get half each: a 52 Mbps file on a 110 Mbps link stalled 11 s in 70 that
//   way. So the download runs only while the stream has the link to spare
//   (`linkIsFree`), stops when it doesn't (`streamNeedsLink`) and carries on
//   from the same byte later. Stopping means aborting the request: left
//   unread, Chrome keeps taking in tens of MB.
// - Switching to the copy reloads the player (about half a second), so it
//   happens when the picture is interrupted anyway: paused, seeking or out of
//   buffer (`swapWhenQuiet`), never in the middle of smooth playback.
//
// Files over the cap are left to normal streaming: the copy lives in the tab
// (Chrome and Edge page it to disk) until the player closes.

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** HTMLMediaElement.HAVE_ENOUGH_DATA: the browser expects to play on without stopping. */
const ENOUGH = 4;
/** HTMLMediaElement.NETWORK_LOADING: the browser is fetching the stream (not: holds all it wants). */
const LOADING = 2;
/** Below this many seconds of stream buffered ahead, the download stops. */
export const LOW_AHEAD_S = 3;
/** It starts (again) with this many. */
export const HIGH_AHEAD_S = 8;
/**
 * The stream's fill rate: seconds of video it buffers per second. While the
 * stream is reading, sharing the link must leave it this much: enough for a
 * stretch well above the file's average bitrate, which `buffered` can't show
 * (Chrome derives it from the bytes it holds, counted at the average).
 */
export const SHARE_FILL = 1.8;
/** Reading alone it must fill twice as fast for the download to join in: half is left. */
export const START_FILL = 2 * SHARE_FILL;
/** Fill rates are measured over this long. */
const FILL_WINDOW_MS = 2000;
/** Fetching for this long on end is reading; a browser topping up a full buffer fetches in short bursts. */
const READING_MS = 1000;
const POLL_MS = 200;
/** Downloaded pieces are folded into the copy this often, so they don't pile up in the page's memory. */
const FOLD_BYTES = 64 * MB;

/**
 * Largest file to keep in the tab.
 * - Chrome / Edge (they report `navigator.deviceMemory`, in GB) on a computer:
 *   half the memory, at most 8 GB (they hold about 2 GB of it in memory and
 *   page the rest to disk); on a phone a quarter, at most 1.5 GB.
 * - Safari, Firefox: 400 MB. Safari holds the copy in memory, a 1 GB one came
 *   out empty, and it reads far ahead on its own (11 to 28 s on a slow link).
 */
export function prefetchCap(nav = globalThis.navigator) {
  const gb = Number(nav?.deviceMemory);
  if (!Number.isFinite(gb) || gb <= 0) return 400 * MB;
  const phone = nav?.userAgentData?.mobile ?? /Mobi|Android/.test(String(nav?.userAgent || ''));
  return phone ? Math.min(1536 * MB, (gb * GB) / 4) : Math.min(8 * GB, (gb * GB) / 2);
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The stream isn't being played: nothing on screen to starve. */
const idle = (video) => video.paused || video.ended || !!video.error;

/** Whether `video` has `seconds` (or what is left of it) buffered from its playhead on. */
function hasAhead(video, seconds) {
  const left = Number.isFinite(video.duration) ? video.duration - video.currentTime : Infinity;
  return bufferedEnd(video) - video.currentTime >= Math.min(seconds, left - 0.5);
}

/** Where the buffered stretch `video` is playing in ends (its playhead when it is in none). */
function bufferedEnd(video) {
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i += 1) {
    if (buffered.start(i) <= currentTime + 0.25 && buffered.end(i) > currentTime) return buffered.end(i);
  }
  return currentTime;
}

/**
 * Watches how `video`'s stream uses the link. `state()` gives `fill`, its fill
 * rate (seconds of video buffered per second) over the last `FILL_WINDOW_MS`
 * (null until watched that long, and again after a seek into another buffered
 * stretch), and `reading`, whether the browser has just been fetching it for
 * `READING_MS` on end.
 */
export function streamMeter(video) {
  let samples = [];
  let loadingSince = null;
  let readAt = null;
  const timer = setInterval(() => {
    const now = Date.now();
    const end = bufferedEnd(video);
    if (samples.length && end < samples.at(-1)[1] - 0.01) samples = [];
    samples.push([now, end]);
    while (samples.length > 2 && now - samples[1][0] >= FILL_WINDOW_MS) samples.shift();
    if (video.networkState === LOADING) {
      loadingSince ??= now;
      if (now - loadingSince >= READING_MS) readAt = now;
    } else {
      loadingSince = null;
    }
  }, POLL_MS);
  return {
    state() {
      const [t0, e0] = samples[0] ?? [0, 0];
      const [t1, e1] = samples.at(-1) ?? [0, 0];
      return {
        fill: t1 - t0 < FILL_WINDOW_MS ? null : (e1 - e0) / ((t1 - t0) / 1000),
        reading: readAt !== null && Date.now() - readAt < READING_MS,
      };
    },
    stop: () => clearInterval(timer),
  };
}

/**
 * True while the playing stream can't spare the link: the browser doesn't
 * expect to keep playing (`readyState` below HAVE_ENOUGH_DATA), less than
 * `LOW_AHEAD_S` is buffered ahead, or it is reading and fills slower than
 * `SHARE_FILL`.
 * @param {{fill: number | null, reading: boolean}} stream — `streamMeter().state()`
 */
export function streamNeedsLink(video, { fill, reading }) {
  if (idle(video)) return false;
  if (video.readyState < ENOUGH || !hasAhead(video, LOW_AHEAD_S)) return true;
  return reading && fill !== null && fill < SHARE_FILL;
}

/**
 * True when the download may start: the stream isn't being played, or the
 * browser expects to keep playing with `HIGH_AHEAD_S` buffered ahead and
 * either isn't reading (it holds all it wants) or fills at `START_FILL`.
 */
export function linkIsFree(video, { fill, reading }) {
  if (idle(video)) return true;
  if (video.readyState < ENOUGH || !hasAhead(video, HIGH_AHEAD_S) || fill === null) return false;
  return !reading || fill >= START_FILL;
}

/**
 * Download `url` whole and let `video` play the copy (see `swapWhenQuiet`).
 * @param {HTMLVideoElement} video — playing `url` (its `src`)
 * @param {string} url
 * @param {{maxBytes?: number, fetchImpl?: typeof fetch,
 *          onProgress?: (state: {loaded: number, total: number, done?: boolean, skipped?: string}) => void}} [opts]
 * @returns {{abort: () => void, done: Promise<boolean>}} — `done` is true once the whole copy is in
 */
export function prefetchWhole(video, url, { maxBytes = prefetchCap(), fetchImpl = globalThis.fetch, onProgress = () => {} } = {}) {
  const ctrl = new AbortController();
  // Stop once the player is gone or plays something else.
  const stillOurs = () => video.isConnected && !ctrl.signal.aborted && video.src.endsWith(url);
  const meter = streamMeter(video);
  const done = (async () => {
    let type = 'video/mp4';
    let copy = new Blob([]);
    let pieces = [];
    let pending = 0;
    let loaded = 0;
    let total = 0;
    const fold = () => {
      copy = new Blob([copy, ...pieces], { type });
      pieces = [];
      pending = 0;
    };
    // The caller may still be putting the player together: give it a moment to be on the page.
    for (let i = 0; i < 25 && !video.isConnected && !ctrl.signal.aborted; i += 1) await sleep(POLL_MS);
    // One request per stretch the link is free, each from the byte the last one reached.
    while (!total || loaded < total) {
      while (stillOurs() && !linkIsFree(video, meter.state())) await sleep(POLL_MS);
      if (!stillOurs()) return false;
      const part = new AbortController();
      const stop = () => part.abort();
      ctrl.signal.addEventListener('abort', stop);
      try {
        const res = await fetchImpl(url, { signal: part.signal, cache: 'no-store', headers: { Range: `bytes=${loaded}-` } });
        if (!res.ok || !res.body) {
          onProgress({ loaded: 0, total, skipped: 'error' });
          return false;
        }
        // 206 names the file's size after the slash; a server without ranges sends the whole file again.
        const whole = res.status === 206
          ? Number((res.headers.get('content-range') || '').split('/')[1])
          : Number(res.headers.get('content-length'));
        if (res.status !== 206 && loaded) {
          copy = new Blob([]);
          pieces = [];
          pending = 0;
          loaded = 0;
        }
        total = whole || 0;
        if (!total || total > maxBytes) {
          ctrl.abort();
          onProgress({ loaded: 0, total, skipped: 'too-big' });
          return false;
        }
        type = res.headers.get('content-type') || type;
        const reader = res.body.getReader();
        let yielded = false;
        while (!yielded) {
          const { value, done: end } = await reader.read();
          if (end) break;
          if (!stillOurs()) {
            ctrl.abort();
            return false;
          }
          pieces.push(value);
          pending += value.byteLength;
          loaded += value.byteLength;
          if (pending >= FOLD_BYTES) fold();
          onProgress({ loaded, total });
          yielded = loaded < total && streamNeedsLink(video, meter.state());
        }
        // Ended short of the file though the stream didn't need the link: the connection broke.
        if (loaded < total && !yielded) await sleep(1000);
      } catch {
        if (!stillOurs()) return false;
        await sleep(1000);
      } finally {
        part.abort();
        ctrl.signal.removeEventListener('abort', stop);
      }
    }
    if (loaded !== total || !stillOurs()) return false;
    fold();
    // The browser may still be taking the copy in (seconds for a few GB), or have had no room for
    // it (it then reads as empty or not at all): offer it once its last byte reads back.
    try {
      if (copy.size !== total) throw new Error('short copy');
      await copy.slice(total - 1).arrayBuffer();
    } catch {
      onProgress({ loaded: 0, total, skipped: 'error' });
      return false;
    }
    if (!stillOurs()) return false;
    const local = URL.createObjectURL(copy);
    swapWhenQuiet(video, url, local);
    // Free the copy when the player closes or moves on to another video.
    const timer = setInterval(() => {
      if (video.isConnected && (video.src === local || video.src.endsWith(url))) return;
      URL.revokeObjectURL(local);
      clearInterval(timer);
    }, 5000);
    onProgress({ loaded, total, done: true });
    return true;
  })();
  done.finally(meter.stop);
  return { abort: () => ctrl.abort(), done };
}

const QUIET_EVENTS = ['waiting', 'seeking', 'pause', 'ended'];

/**
 * Switch `video` from the stream `url` to its whole copy `local` the next time
 * its picture is interrupted anyway (paused, out of buffer, ended, a seek to
 * where the stream has nothing buffered; at once when it is now): the switch
 * reloads the player, which smooth playback would show as a freeze (half a
 * second in Chrome, 4 s for 700 MB in Safari). A copy the browser can't play
 * (it ran out of room for it) goes back to the stream.
 */
export function swapWhenQuiet(video, url, local) {
  const swap = (event) => {
    // A seek inside what the stream has buffered is instant as it is.
    if (event?.type === 'seeking' && bufferedEnd(video) - video.currentTime >= 1) return;
    for (const e of QUIET_EVENTS) video.removeEventListener(e, swap);
    if (!video.isConnected || !video.src.endsWith(url)) return;
    // The reload forgets the time and pauses: what to restore is read before it.
    const state = playState(video);
    const back = () => {
      if (video.src === local) swapSource(video, url, state);
    };
    swapSource(video, local, state);
    video.addEventListener('error', back, { once: true });
    video.addEventListener('loadedmetadata', () => video.removeEventListener('error', back), { once: true });
  };
  // readyState below HAVE_FUTURE_DATA (3): nothing to show beyond this frame.
  if (video.paused || video.ended || video.seeking || video.readyState < 3) swap();
  else for (const e of QUIET_EVENTS) video.addEventListener(e, swap);
}

/** `video`'s time, rate and whether it is playing. */
const playState = (video) => ({ at: video.currentTime, rate: video.playbackRate, playing: !video.paused && !video.ended });

/**
 * Point `video` at `src`, keeping its time, rate and play state (`state`: as
 * they are now). Seen by the rest of the page as a pause, a seek to the same
 * time and a play: the same events a transcode seek gives (stream-quality.js),
 * which the device sync already handles.
 */
export function swapSource(video, src, state = playState(video)) {
  video.src = src;
  video.addEventListener('loadedmetadata', () => {
    video.currentTime = state.at;
    video.playbackRate = state.rate;
    if (state.playing) video.play()?.catch(() => {});
  }, { once: true });
}

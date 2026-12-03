// Whole-video prefetch (user, 2026-12-03: "download more of the video by
// default"). While the original file plays, the whole file is downloaded in
// the background; once it is in, the <video> switches to that local copy at
// the same time and play state, so the rest of the video (seeks included)
// never waits on Wi-Fi again. Browsers buffer only a little ahead on their
// own and give no setting for more.
//
// Files over the memory cap are left to normal streaming: the copy lives in
// the tab's memory until the player closes.

const MB = 1024 * 1024;

/**
 * Largest file to keep in memory: a quarter of the device's memory where the
 * browser reports it (Chrome / Edge: `navigator.deviceMemory`, in GB, at most
 * 8), at most 1.5 GB; 400 MB where it doesn't (Safari, Firefox).
 */
export function prefetchCap(nav = globalThis.navigator) {
  const gb = Number(nav?.deviceMemory);
  if (!Number.isFinite(gb) || gb <= 0) return 400 * MB;
  return Math.min(1536 * MB, (gb * 1024 * MB) / 4);
}

/**
 * Download `url` whole and switch `video` to it when done.
 * @param {HTMLVideoElement} video — playing `url` (its `src`)
 * @param {string} url
 * @param {{maxBytes?: number, fetchImpl?: typeof fetch,
 *          onProgress?: (state: {loaded: number, total: number, done?: boolean, skipped?: string}) => void}} [opts]
 * @returns {{abort: () => void, done: Promise<boolean>}} — `done` is true once the video plays the local copy
 */
export function prefetchWhole(video, url, { maxBytes = prefetchCap(), fetchImpl = globalThis.fetch, onProgress = () => {} } = {}) {
  const ctrl = new AbortController();
  // Stop once the player is gone or plays something else.
  const stillOurs = () => video.isConnected && !ctrl.signal.aborted && video.src.endsWith(url);
  const done = (async () => {
    let res;
    try {
      res = await fetchImpl(url, { signal: ctrl.signal });
    } catch {
      return false;
    }
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.ok || !res.body) {
      onProgress({ loaded: 0, total, skipped: 'error' });
      return false;
    }
    if (!total || total > maxBytes) {
      ctrl.abort();
      onProgress({ loaded: 0, total, skipped: 'too-big' });
      return false;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        if (!stillOurs()) {
          ctrl.abort();
          return false;
        }
        chunks.push(value);
        loaded += value.byteLength;
        onProgress({ loaded, total });
      }
    } catch {
      return false;
    }
    if (loaded !== total || !stillOurs()) return false;
    const type = res.headers.get('content-type') || 'video/mp4';
    const local = URL.createObjectURL(new Blob(chunks, { type }));
    chunks.length = 0;
    swapSource(video, local);
    // Free the copy when the player closes or moves on.
    const release = () => {
      if (!video.isConnected || video.src !== local) {
        URL.revokeObjectURL(local);
        clearInterval(timer);
      }
    };
    const timer = setInterval(release, 5000);
    onProgress({ loaded, total, done: true });
    return true;
  })();
  return { abort: () => ctrl.abort(), done };
}

/**
 * Point `video` at `src`, keeping its time, rate and play state. Seen by the
 * rest of the page as a pause, a seek to the same time and a play: the same
 * events a transcode seek gives (stream-quality.js), which the device sync
 * already handles.
 */
export function swapSource(video, src) {
  const at = video.currentTime;
  const rate = video.playbackRate;
  const playing = !video.paused;
  video.src = src;
  video.addEventListener('loadedmetadata', () => {
    video.currentTime = at;
    video.playbackRate = rate;
    if (playing) video.play()?.catch(() => {});
  }, { once: true });
}

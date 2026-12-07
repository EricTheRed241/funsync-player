// The web remote's whole-video prefetch: the playing file is downloaded whole
// while the stream can spare the link, and the <video> switches to the local
// copy when its picture is interrupted anyway; too-big files and a closed
// player are left alone.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  prefetchWhole, prefetchCap, streamNeedsLink, linkIsFree, swapWhenQuiet,
} from '../../crates/funsync-server/web/remote/prefetch.js';

const URL_ = '/api/media/stream/ab';

/**
 * A fetch answering `bytes` in `chunks` pieces from the byte a `Range` header
 * names (206), with the given length header. `calls` collects the ranges asked.
 */
function fakeFetch(bytes, { chunks = 4, length = bytes.length, onChunk = () => {}, calls = [] } = {}) {
  return async (_url, { headers = {} } = {}) => {
    calls.push(headers.Range);
    const from = Number(/bytes=(\d+)-/.exec(headers.Range || '')?.[1] || 0);
    const rest = bytes.slice(from);
    let i = 0;
    const size = Math.ceil(bytes.length / chunks);
    return {
      ok: true,
      status: 206,
      headers: new Headers({
        'content-length': String(rest.length),
        'content-range': `bytes ${from}-${length - 1}/${length}`,
        'content-type': 'video/mp4',
      }),
      body: {
        getReader: () => ({
          read: async () => {
            if (i * size >= rest.length) return { done: true };
            onChunk(i);
            const value = rest.slice(i * size, (i + 1) * size);
            i += 1;
            return { done: false, value };
          },
        }),
      },
    };
  };
}

/** A <video> on the page with `URL_` as its source; `state` overrides what jsdom reports (a paused, empty player). */
function video(state = {}) {
  const v = document.createElement('video');
  v.src = URL_;
  document.body.appendChild(v);
  return set(v, state);
}

/** Set read-only media properties; `buffered: [[start, end], …]`. */
function set(v, state) {
  for (const [key, value] of Object.entries(state)) {
    const shown = key === 'buffered'
      ? { length: value.length, start: (i) => value[i][0], end: (i) => value[i][1] }
      : value;
    Object.defineProperty(v, key, { configurable: true, writable: true, value: shown });
  }
  return v;
}

/** Playing smoothly at 5 s with 30 s buffered. */
const SMOOTH = { paused: false, ended: false, readyState: 4, currentTime: 5, duration: 600, buffered: [[0, 35]] };

describe('whole-video prefetch', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:local-copy');
    globalThis.URL.revokeObjectURL = vi.fn();
  });

  it('downloads the whole file, then a paused player plays the local copy from the same time', async () => {
    const v = video();
    const progress = [];
    const job = prefetchWhole(v, URL_, {
      maxBytes: 1000,
      fetchImpl: fakeFetch(new Uint8Array(100)),
      onProgress: (p) => progress.push(p),
    });
    expect(await job.done).toBe(true);
    expect(v.src).toBe('blob:local-copy');
    expect(progress.at(-1)).toEqual({ loaded: 100, total: 100, done: true });

    // The time is restored once the local copy has loaded.
    let seeked = null;
    Object.defineProperty(v, 'currentTime', { configurable: true, get: () => seeked, set: (t) => { seeked = t; } });
    v.dispatchEvent(new Event('loadedmetadata'));
    expect(seeked).toBe(0);
  });

  it('leaves a file over the cap to normal streaming', async () => {
    const v = video();
    const progress = [];
    const job = prefetchWhole(v, URL_, {
      maxBytes: 50,
      fetchImpl: fakeFetch(new Uint8Array(100)),
      onProgress: (p) => progress.push(p),
    });
    expect(await job.done).toBe(false);
    expect(v.src).toContain(URL_);
    expect(progress).toEqual([{ loaded: 0, total: 100, skipped: 'too-big' }]);
  });

  it('stops when the player closes before the download ends', async () => {
    const v = video();
    const job = prefetchWhole(v, URL_, {
      maxBytes: 1000,
      fetchImpl: fakeFetch(new Uint8Array(100), { onChunk: (i) => { if (i === 2) v.remove(); } }),
    });
    expect(await job.done).toBe(false);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('stops while the stream is short of data and carries on from the same byte', async () => {
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
    const v = video();
    const calls = [];
    const job = prefetchWhole(v, URL_, {
      maxBytes: 1000,
      // After the first piece the player is playing and out of data …
      fetchImpl: fakeFetch(bytes, { calls, onChunk: (i) => { if (calls.length === 1 && i === 0) set(v, { paused: false, readyState: 2 }); } }),
    });
    // … until it is paused: the download asks for the rest.
    setTimeout(() => set(v, { paused: true }), 300);
    expect(await job.done).toBe(true);
    expect(calls).toEqual(['bytes=0-', 'bytes=25-']);
    const copy = URL.createObjectURL.mock.calls[0][0];
    expect(new Uint8Array(await copy.arrayBuffer())).toEqual(bytes);
  });

  it('the download yields to a stream that is short of data or fills too slowly', () => {
    const calm = { fill: 1, reading: false };
    expect(streamNeedsLink(video(SMOOTH), calm)).toBe(false);
    // Paused: nothing on screen to starve.
    expect(streamNeedsLink(video({ ...SMOOTH, paused: true, readyState: 2 }), calm)).toBe(false);
    // The browser doesn't expect to keep playing.
    expect(streamNeedsLink(video({ ...SMOOTH, readyState: 3 }), calm)).toBe(true);
    // Under 3 s buffered ahead; the last seconds of a video are all there is.
    expect(streamNeedsLink(video({ ...SMOOTH, buffered: [[0, 7]] }), calm)).toBe(true);
    expect(streamNeedsLink(video({ ...SMOOTH, currentTime: 598, buffered: [[0, 600]] }), calm)).toBe(false);
    // Reading and filling under 1.8 s a second: sharing would leave too little.
    expect(streamNeedsLink(video(SMOOTH), { fill: 1.1, reading: true })).toBe(true);
    expect(streamNeedsLink(video(SMOOTH), { fill: 2, reading: true })).toBe(false);
    // Not measured yet.
    expect(streamNeedsLink(video(SMOOTH), { fill: null, reading: true })).toBe(false);
  });

  it('the download starts when the stream holds all it wants or fills fast', () => {
    expect(linkIsFree(video(), { fill: null, reading: false })).toBe(true);
    // A full buffer the browser only tops up.
    expect(linkIsFree(video(SMOOTH), { fill: 1, reading: false })).toBe(true);
    // Reading: only at twice the rate sharing must leave.
    expect(linkIsFree(video(SMOOTH), { fill: 2.1, reading: true })).toBe(false);
    expect(linkIsFree(video(SMOOTH), { fill: 3.6, reading: true })).toBe(true);
    // Not measured yet, under 8 s ahead, or not expected to keep playing.
    expect(linkIsFree(video(SMOOTH), { fill: null, reading: false })).toBe(false);
    expect(linkIsFree(video({ ...SMOOTH, buffered: [[0, 12]] }), { fill: 1, reading: false })).toBe(false);
    expect(linkIsFree(video({ ...SMOOTH, readyState: 3 }), { fill: 1, reading: false })).toBe(false);
  });

  it('a smoothly playing video switches to the copy only when its picture is interrupted', () => {
    const v = video(SMOOTH);
    swapWhenQuiet(v, URL_, 'blob:local-copy');
    expect(v.src).toContain(URL_);
    // A seek inside what the stream has buffered is instant as it is.
    set(v, { currentTime: 20 });
    v.dispatchEvent(new Event('seeking'));
    expect(v.src).toContain(URL_);
    // Out of buffer: the copy takes over, playing from the same time.
    v.dispatchEvent(new Event('waiting'));
    expect(v.src).toBe('blob:local-copy');
    v.play = vi.fn();
    set(v, { currentTime: 0 });
    v.dispatchEvent(new Event('loadedmetadata'));
    expect(v.currentTime).toBe(20);
    expect(v.play).toHaveBeenCalled();
  });

  it('a seek to where the stream has nothing buffered switches to the copy', () => {
    const v = video(SMOOTH);
    swapWhenQuiet(v, URL_, 'blob:local-copy');
    set(v, { currentTime: 300 });
    v.dispatchEvent(new Event('seeking'));
    expect(v.src).toBe('blob:local-copy');
  });

  it('a copy the browser cannot play goes back to the stream at the same time', () => {
    const v = video({ ...SMOOTH, paused: true, currentTime: 42 });
    swapWhenQuiet(v, URL_, 'blob:local-copy');
    expect(v.src).toBe('blob:local-copy');
    set(v, { currentTime: 0 });
    v.dispatchEvent(new Event('error'));
    expect(v.src).toContain(URL_);
    v.dispatchEvent(new Event('loadedmetadata'));
    expect(v.currentTime).toBe(42);
  });

  it('keeps up to half the memory (8 GB) on a computer, a quarter (1.5 GB) on a phone, 400 MB when unknown', () => {
    const GB = 1024 * 1024 * 1024;
    expect(prefetchCap({ deviceMemory: 4 })).toBe(2 * GB);
    expect(prefetchCap({ deviceMemory: 16 })).toBe(8 * GB);
    expect(prefetchCap({ deviceMemory: 32 })).toBe(8 * GB);
    expect(prefetchCap({ deviceMemory: 8, userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537.36' })).toBe(1.5 * GB);
    expect(prefetchCap({ deviceMemory: 2, userAgentData: { mobile: true } })).toBe(0.5 * GB);
    expect(prefetchCap({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15' })).toBe(400 * 1024 * 1024);
    expect(prefetchCap({})).toBe(400 * 1024 * 1024);
  });
});

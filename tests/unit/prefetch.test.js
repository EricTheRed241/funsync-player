// The web remote's whole-video prefetch: the playing file is downloaded whole
// and the <video> switches to the local copy at the same time; too-big files
// and a closed player are left alone.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prefetchWhole, prefetchCap } from '../../crates/funsync-server/web/remote/prefetch.js';

const URL_ = '/api/media/stream/ab';

/** A fetch answering `bytes` in `chunks` pieces, with the given length header. */
function fakeFetch(bytes, { chunks = 4, length = bytes.length, onChunk = () => {} } = {}) {
  return async () => {
    let i = 0;
    const size = Math.ceil(bytes.length / chunks);
    return {
      ok: true,
      headers: new Headers({ 'content-length': String(length), 'content-type': 'video/mp4' }),
      body: {
        getReader: () => ({
          read: async () => {
            if (i * size >= bytes.length) return { done: true };
            onChunk(i);
            const value = bytes.slice(i * size, (i + 1) * size);
            i += 1;
            return { done: false, value };
          },
        }),
      },
    };
  };
}

function playingVideo() {
  const v = document.createElement('video');
  v.src = URL_;
  document.body.appendChild(v);
  return v;
}

describe('whole-video prefetch', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:local-copy');
    globalThis.URL.revokeObjectURL = vi.fn();
  });

  it('downloads the whole file, then plays the local copy from the same time', async () => {
    const v = playingVideo();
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

  it('leaves a file over the memory cap to normal streaming', async () => {
    const v = playingVideo();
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
    const v = playingVideo();
    const job = prefetchWhole(v, URL_, {
      maxBytes: 1000,
      fetchImpl: fakeFetch(new Uint8Array(100), { onChunk: (i) => { if (i === 2) v.remove(); } }),
    });
    expect(await job.done).toBe(false);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps at most a quarter of the reported memory, 1.5 GB, and 400 MB when unknown', () => {
    const MB = 1024 * 1024;
    expect(prefetchCap({ deviceMemory: 4 })).toBe(1024 * MB);
    expect(prefetchCap({ deviceMemory: 8 })).toBe(1536 * MB);
    expect(prefetchCap({})).toBe(400 * MB);
  });
});

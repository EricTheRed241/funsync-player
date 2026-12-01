// Funscript speed per time bin, for the scout's script previews (heat strip).

const DEFAULT_BINS = 100;

export function computeBins(actions, binCount = DEFAULT_BINS) {
  if (!actions || actions.length < 2 || binCount < 1) return new Float32Array(0);

  const start = actions[0].at;
  const end = actions[actions.length - 1].at;
  const span = end - start;
  if (span <= 0) return new Float32Array(0);

  const bins = new Float32Array(binCount);
  const counts = new Uint32Array(binCount);

  for (let i = 1; i < actions.length; i++) {
    const a = actions[i - 1];
    const b = actions[i];
    const dt = b.at - a.at;
    if (dt <= 0) continue;
    const dp = Math.abs(b.pos - a.pos);
    const speed = dp / dt;

    const mid = (a.at + b.at) / 2;
    let idx = Math.floor(((mid - start) / span) * binCount);
    if (idx < 0) idx = 0;
    if (idx >= binCount) idx = binCount - 1;

    bins[idx] += speed;
    counts[idx]++;
  }

  for (let i = 0; i < binCount; i++) {
    if (counts[i] > 0) bins[i] /= counts[i];
  }
  return bins;
}

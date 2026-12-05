/**
 * @vitest-environment node
 * Pure generator — no DOM.
 */
// The generated twist and roll: guided by a stroke model, styled by fitted
// knobs, randomness seeded per scene.

import { describe, it, expect } from 'vitest';
import {
  AXIS_MODELS,
  generateGuided,
  guidedTrack,
  axisFeatures,
  predictTrees,
  strokeSeries,
  strokeTemplates,
} from '../../shared/guided-axis.js';

const TWIST_MODEL = AXIS_MODELS.twist;

const HZ = TWIST_MODEL.hz;

/** Strokes whose speed drifts between 0.6 and 1.6 per second, `seconds` long. */
function stroke(seconds) {
  const out = [];
  let phase = 0;
  for (let ms = 0; ms <= seconds * 1000; ms += 50) {
    const s = ms / 1000;
    phase += 2 * Math.PI * (1.1 + 0.5 * Math.sin(s / 20)) * 0.05;
    out.push({ at: ms, pos: Math.round(50 + 45 * Math.sin(phase)) });
  }
  return out;
}

function corr(a, b) {
  const ma = a.reduce((s, v) => s + v, 0) / a.length;
  const mb = b.reduce((s, v) => s + v, 0) / b.length;
  let ab = 0; let aa = 0; let bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += (a[i] - ma) * (b[i] - mb); aa += (a[i] - ma) ** 2; bb += (b[i] - mb) ** 2;
  }
  return ab / Math.sqrt(aa * bb);
}

const std = (x) => {
  const m = x.reduce((s, v) => s + v, 0) / x.length;
  return Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / x.length);
};

describe('stroke templates', () => {
  it('the quarter shape is the stroke shifted by 90° (sin → −cos)', () => {
    const n = 20 * HZ;
    const L = Float64Array.from({ length: n }, (_, i) => 50 + 40 * Math.sin(2 * Math.PI * i / HZ));
    const T = strokeTemplates(L);
    const mid = Array.from({ length: n / 2 }, (_, i) => i + n / 4);
    const negCos = mid.map((i) => -40 * Math.cos(2 * Math.PI * i / HZ));
    expect(corr(mid.map((i) => T.quarter[i]), negCos)).toBeGreaterThan(0.99);
    expect(std(mid.map((i) => T.quarter[i]))).toBeCloseTo(std(negCos), 0);
  });
});

describe.each(['twist', 'roll'])('generateGuided %s', (axis) => {
  const script = stroke(180);
  const gen = (opts) => generateGuided(script, { axis, ...opts });

  it('writes a playable script over the stroke span: 0–100, in order, a point every 2 s or sooner (to the sample)', () => {
    const { actions } = gen({ vr: false, seed: 7 });
    expect(actions.length).toBeGreaterThan(50);
    expect(actions[0].at).toBe(0);
    expect(actions[actions.length - 1].at).toBeLessThanOrEqual(180_000);
    for (let i = 0; i < actions.length; i++) {
      expect(Number.isInteger(actions[i].pos)).toBe(true);
      expect(actions[i].pos).toBeGreaterThanOrEqual(0);
      expect(actions[i].pos).toBeLessThanOrEqual(100);
      if (i > 0) {
        expect(actions[i].at).toBeGreaterThanOrEqual(actions[i - 1].at);
        expect(actions[i].at - actions[i - 1].at).toBeLessThanOrEqual(2000 + Math.ceil(1000 / HZ));
      }
    }
  });

  it('the same seed gives the same track, another seed another one', () => {
    const a = gen({ seed: 11 }).actions;
    expect(gen({ seed: 11 }).actions).toEqual(a);
    expect(gen({ seed: 12 }).actions).not.toEqual(a);
  });

  it('VR stays gentler than flat', () => {
    const spread = (vr) => [1, 2, 3].map((seed) => std(gen({ vr, seed }).actions.map((a) => a.pos)));
    expect(Math.max(...spread(true))).toBeLessThan(Math.min(...spread(false)));
  });

  it('returns nothing for a stroke without a span', () => {
    expect(generateGuided([{ at: 0, pos: 10 }], { axis }).actions).toEqual([]);
  });
});

describe('guided steering', () => {
  // One tree on the stroke itself: the prediction is +1 while the stroke is
  // above its mean, −1 below (or the reverse), so every stretch should take
  // the direction that moves with (or against) the stroke.
  const lag0 = TWIST_MODEL.features.indexOf('stroke_lag0');
  const { L } = strokeSeries(stroke(120));
  const T = strokeTemplates(L);
  const settings = {
    habits: false,
    knobs: { p_copy: 1, p_quarter: 0, p_alt: 0, p_rest: 0, seg: 3, gain: 10, drift: 0.1, tau: 10, centre: 0 },
    trust: 1,
    follow: 1,
  };
  const pred = (sign) => Float64Array.from(L, (v) => (v >= 50 ? sign : -sign));

  it('stretches follow the prediction\'s direction', () => {
    expect(lag0).toBeGreaterThanOrEqual(0);
    expect(corr(Array.from(guidedTrack(L, T, pred(1), settings, 5)), Array.from(T.copy))).toBeGreaterThan(0.8);
    expect(corr(Array.from(guidedTrack(L, T, pred(-1), settings, 5)), Array.from(T.copy))).toBeLessThan(-0.8);
  });

  it('with no trust the direction is a coin flip per stretch', () => {
    const r = corr(Array.from(guidedTrack(L, T, pred(1), { ...settings, trust: 0 }, 5)), Array.from(T.copy));
    expect(Math.abs(r)).toBeLessThan(0.6);
  });
});

describe.each(['vr', 'flat'])('twist while the stroke is high (%s)', (group) => {
  const g = TWIST_MODEL.groups[group];
  const { L } = strokeSeries(stroke(180));
  const T = strokeTemplates(L);
  const pred = predictTrees(g.model, axisFeatures(L, T));
  const calm = guidedTrack(L, T, pred, g, 11);
  const plain = guidedTrack(L, T, pred, { ...g, calm: null }, 11);
  /** Mean step of a track over the samples where the stroke is on one side of 60. */
  const pace = (y, high) => {
    let sum = 0; let count = 0;
    for (let i = 1; i < y.length; i++) {
      if ((L[i] > 60) !== high) continue;
      sum += Math.abs(y[i] - y[i - 1]); count++;
    }
    return sum / count;
  };

  it('moves 30% slower above 60% of the stroke, and as before below it', () => {
    expect(g.calm).toEqual({ above: 60, speed: 0.7 });
    const high = pace(calm, true) / pace(plain, true);
    expect(high).toBeGreaterThan(0.64);
    expect(high).toBeLessThan(0.76);
    const low = pace(calm, false) / pace(plain, false);
    expect(low).toBeGreaterThan(0.95);
    expect(low).toBeLessThan(1.08);
  });

  it('the written script keeps that pace change (a point where the stroke crosses 60)', () => {
    /** A script's positions at the stroke samples. */
    const sampled = (actions) => {
      let j = 0;
      return Float64Array.from(L, (_, i) => {
        const ms = actions[0].at + (i * 1000) / HZ;
        while (j < actions.length - 2 && actions[j + 1].at <= ms) j++;
        const a = actions[j]; const b = actions[j + 1];
        return a.pos + (b.pos - a.pos) * Math.min(1, Math.max(0, (ms - a.at) / (b.at - a.at)));
      });
    };
    // generateGuided's own track with seed 11 is `calm`; `plain` is the same one uncalmed.
    const written = sampled(generateGuided(stroke(180), { vr: group === 'vr', seed: 11 }).actions);
    const high = pace(written, true) / pace(plain, true);
    const low = pace(written, false) / pace(plain, false);
    expect(high).toBeGreaterThan(0.62);
    expect(high).toBeLessThan(0.8);
    // Below 60 a script loses a little to its points (swings under 2 are not written).
    expect(low).toBeGreaterThan(0.8);
    expect(low).toBeLessThan(1.1);
  });

  it('keeps its place: no drift away from the uncalmed track', () => {
    // Averaged over 8 s the two tracks stay within 2 of each other, start to end.
    const span = 8 * HZ;
    let worst = 0;
    for (let from = 0; from + span <= calm.length; from += span) {
      let sum = 0;
      for (let i = from; i < from + span; i++) sum += calm[i] - plain[i];
      worst = Math.max(worst, Math.abs(sum / span));
    }
    expect(worst).toBeLessThan(2);
  });
});

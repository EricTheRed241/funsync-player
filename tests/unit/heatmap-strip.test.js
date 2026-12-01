import { describe, it, expect } from 'vitest';
import { computeBins } from '../../shared/heatmap-strip.js';

describe('computeBins', () => {
  it('returns empty array when actions are missing', () => {
    expect(computeBins(null).length).toBe(0);
    expect(computeBins([]).length).toBe(0);
    expect(computeBins([{ at: 0, pos: 0 }]).length).toBe(0);
  });

  it('returns empty array when span is zero', () => {
    const actions = [{ at: 0, pos: 0 }, { at: 0, pos: 100 }];
    expect(computeBins(actions).length).toBe(0);
  });

  it('produces binCount entries', () => {
    const actions = [];
    for (let i = 0; i < 200; i++) actions.push({ at: i * 100, pos: i % 2 === 0 ? 0 : 100 });
    const bins = computeBins(actions, 50);
    expect(bins.length).toBe(50);
  });

  it('averages speeds within each bin', () => {
    // Simple case: constant speed throughout
    const actions = [];
    for (let i = 0; i < 10; i++) actions.push({ at: i * 100, pos: i % 2 === 0 ? 0 : 100 });
    const bins = computeBins(actions, 5);
    // Every bin should see roughly the same speed (1 pos/ms).
    for (const v of bins) expect(v).toBeCloseTo(1, 3);
  });

  it('produces higher speed in the faster half', () => {
    const actions = [];
    // First half slow (speed 0.1), second half fast (speed 1.0)
    for (let i = 0; i < 10; i++) actions.push({ at: i * 1000, pos: i % 2 === 0 ? 0 : 100 });
    for (let i = 10; i < 20; i++) actions.push({ at: i * 100, pos: i % 2 === 0 ? 0 : 100 });
    const bins = computeBins(actions, 10);
    const firstAvg = bins.slice(0, 5).reduce((a, b) => a + b, 0) / 5;
    const lastAvg = bins.slice(5).reduce((a, b) => a + b, 0) / 5;
    expect(lastAvg).toBeGreaterThan(firstAvg);
  });
});

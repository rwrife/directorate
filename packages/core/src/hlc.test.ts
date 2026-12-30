import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import {
  compareHlc,
  decodeHlc,
  encodeHlc,
  type Hlc,
  HlcDriftError,
  HybridClock,
  isEncodedHlc,
} from './hlc.js';

describe('HybridClock', () => {
  it('follows physical time when it moves forward', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock);
    expect(hlc.now()).toEqual({ wall: 1000, logical: 0 });
    clock.advance(5);
    expect(hlc.now()).toEqual({ wall: 1005, logical: 0 });
  });

  it('stays monotonic when physical time stalls or goes backwards', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock);
    const a = hlc.now();
    const b = hlc.now();
    clock.set(900);
    const c = hlc.now();
    expect(b).toEqual({ wall: 1000, logical: 1 });
    expect(c).toEqual({ wall: 1000, logical: 2 });
    expect(compareHlc(a, b)).toBeLessThan(0);
    expect(compareHlc(b, c)).toBeLessThan(0);
  });

  it('orders events after anything it has received (causality)', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock);
    const remote: Hlc = { wall: 1500, logical: 7 };
    expect(hlc.receive(remote)).toEqual({ wall: 1500, logical: 8 });
    expect(compareHlc(hlc.now(), remote)).toBeGreaterThan(0);
  });

  it('merges logical counters when local and remote share a wall time', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock);
    hlc.now();
    hlc.now(); // { 1000, 1 }
    expect(hlc.receive({ wall: 1000, logical: 5 })).toEqual({ wall: 1000, logical: 6 });
    expect(hlc.receive({ wall: 1000, logical: 2 })).toEqual({ wall: 1000, logical: 7 });
  });

  it('uses physical time when it is ahead of both', () => {
    const clock = new VirtualClock(2000);
    const hlc = new HybridClock(clock, { last: { wall: 1000, logical: 3 } });
    expect(hlc.receive({ wall: 1500, logical: 9 })).toEqual({ wall: 2000, logical: 0 });
  });

  it('rejects remote timestamps too far in the future', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock, { maxDriftMs: 100 });
    expect(hlc.receive({ wall: 1100, logical: 0 }).wall).toBe(1100);
    expect(() => hlc.receive({ wall: 1201, logical: 0 })).toThrow(HlcDriftError);
    expect(hlc.last).toEqual({ wall: 1100, logical: 1 });
  });

  it('resumes from a persisted timestamp without going backwards', () => {
    const clock = new VirtualClock(1000);
    const hlc = new HybridClock(clock, { last: { wall: 5000, logical: 2 } });
    expect(hlc.now()).toEqual({ wall: 5000, logical: 3 });
  });
});

describe('HLC encoding', () => {
  it('round-trips', () => {
    const value = { wall: 1_767_225_600_123, logical: 42 };
    expect(encodeHlc(value)).toBe('001767225600123-000042');
    expect(decodeHlc(encodeHlc(value))).toEqual(value);
    expect(isEncodedHlc('001767225600123-000042')).toBe(true);
    expect(isEncodedHlc('1767225600123-42')).toBe(false);
  });

  it('sorts lexicographically in HLC order', () => {
    const values: Hlc[] = [];
    for (let i = 0; i < 200; i++) {
      values.push({
        wall: Math.floor(Math.random() * 1e13),
        logical: Math.floor(Math.random() * 1e4),
      });
    }
    const byHlc = [...values].sort(compareHlc).map(encodeHlc);
    const byString = values.map(encodeHlc).sort();
    expect(byString).toEqual(byHlc);
  });

  it('rejects out-of-range values and malformed strings', () => {
    expect(() => encodeHlc({ wall: -1, logical: 0 })).toThrow(RangeError);
    expect(() => encodeHlc({ wall: 1, logical: 1_000_000 })).toThrow(RangeError);
    expect(() => decodeHlc('nope')).toThrow(TypeError);
  });
});

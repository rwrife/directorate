import { describe, expect, it } from 'vitest';
import { isId, newId, ulid } from './ids.js';

describe('ids', () => {
  it('encodes a ULID from time and randomness', () => {
    expect(ulid(0, new Uint8Array(10))).toBe('00000000000000000000000000');
    expect(ulid(2 ** 48 - 1, new Uint8Array(10).fill(255))).toBe('7ZZZZZZZZZZZZZZZZZZZZZZZZZ');
    expect(ulid(1469918176385, new Uint8Array(10))).toMatch(/^01ARYZ6S41/);
  });

  it('rejects out-of-range input', () => {
    expect(() => ulid(-1, new Uint8Array(10))).toThrow(RangeError);
    expect(() => ulid(2 ** 48, new Uint8Array(10))).toThrow(RangeError);
    expect(() => ulid(0, new Uint8Array(9))).toThrow(RangeError);
  });

  it('generates deterministic prefixed ids from an injected source', () => {
    const source = { now: () => 1469918176385, randomBytes: (n: number) => new Uint8Array(n) };
    expect(newId('agt', source)).toBe('agt_01ARYZ6S410000000000000000');
  });

  it('generates unique ids by default', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('tsk')));
    expect(ids.size).toBe(1000);
  });

  it('validates ids and prefixes', () => {
    const id = newId('cmp');
    expect(isId(id)).toBe(true);
    expect(isId(id, 'cmp')).toBe(true);
    expect(isId(id, 'agt')).toBe(false);
    expect(isId('cmp_short')).toBe(false);
    expect(isId('xyz_01ARYZ6S410000000000000000')).toBe(false);
    expect(isId(42)).toBe(false);
  });
});

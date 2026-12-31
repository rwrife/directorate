import { describe, expect, it } from 'vitest';
import { cosineSimilarity, MemoryVectorStore } from './vectors.js';

describe('cosineSimilarity', () => {
  it('measures direction, not length', () => {
    expect(cosineSimilarity(Float32Array.of(1, 2), Float32Array.of(2, 4))).toBeCloseTo(1);
    expect(cosineSimilarity(Float32Array.of(1, 0), Float32Array.of(0, 3))).toBe(0);
    expect(cosineSimilarity(Float32Array.of(1, 0), Float32Array.of(-1, 0))).toBeCloseTo(-1);
  });

  it('is 0 for empty, zero or mismatched vectors', () => {
    expect(cosineSimilarity(new Float32Array(), new Float32Array())).toBe(0);
    expect(cosineSimilarity(Float32Array.of(0, 0), Float32Array.of(1, 1))).toBe(0);
    expect(cosineSimilarity(Float32Array.of(1), Float32Array.of(1, 1))).toBe(0);
  });
});

describe('MemoryVectorStore', () => {
  it('keeps vectors by model and text hash, and prunes what is not kept', () => {
    const store = new MemoryVectorStore();
    store.put(
      'local/a',
      new Map([
        ['h1', Float32Array.of(1)],
        ['h2', Float32Array.of(2)],
      ]),
    );
    store.put('local/b', new Map([['h1', Float32Array.of(9)]]));
    expect([...store.load('local/a').keys()]).toEqual(['h1', 'h2']);
    expect([...(store.load('local/b').get('h1') ?? [])]).toEqual([9]);

    store.prune('local/a', new Set(['h2']));
    expect([...store.load('local/a').keys()]).toEqual(['h2']);
    expect(store.load('local/b').size).toBe(1);
    expect(store.load('local/c').size).toBe(0);
  });
});

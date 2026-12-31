import { describe, expect, it } from 'vitest';
import { diffLines, mergeLines, splitLines } from './merge.js';

const lines = (...items: string[]) => items.map((line) => `${line}\n`).join('');

describe('mergeLines', () => {
  const base = lines('a', 'b', 'c', 'd', 'e');

  it('takes both sides’ changes to different lines', () => {
    expect(mergeLines(base, lines('a', 'B', 'c', 'd', 'e'), lines('a', 'b', 'c', 'd', 'E'))).toBe(
      lines('a', 'B', 'c', 'd', 'E'),
    );
    // An insertion on one side and a deletion on the other.
    expect(mergeLines(base, lines('a', 'a2', 'b', 'c', 'd', 'e'), lines('a', 'b', 'c', 'e'))).toBe(
      lines('a', 'a2', 'b', 'c', 'e'),
    );
  });

  it('takes a change both sides made once', () => {
    const both = lines('a', 'b', 'C', 'd', 'e');
    expect(mergeLines(base, both, both)).toBe(both);
    expect(mergeLines(base, lines('A', 'b', 'C', 'd', 'e'), both)).toBe(
      lines('A', 'b', 'C', 'd', 'e'),
    );
  });

  it('gives up when both sides changed the same lines differently', () => {
    expect(
      mergeLines(base, lines('a', 'B', 'c', 'd', 'e'), lines('a', 'X', 'c', 'd', 'e')),
    ).toBeNull();
    // Edits to adjacent lines touch the same chunk, as in git.
    expect(
      mergeLines(base, lines('a', 'B', 'c', 'd', 'e'), lines('a', 'b', 'C', 'd', 'e')),
    ).toBeNull();
  });

  it('treats a missing final newline as a change to the last line', () => {
    expect(mergeLines('a\nb\nc', 'A\nb\nc', 'a\nb\nc\nd\n')).toBe('A\nb\nc\nd\n');
    expect(mergeLines('a\nb', 'a\nb\n', 'a\nB')).toBeNull();
    expect(splitLines('a\nb\n')).toEqual(['a\n', 'b\n']);
    expect(splitLines('')).toEqual([]);
  });

  it('merges from an empty base and into an emptied file', () => {
    expect(mergeLines('', lines('x'), '')).toBe(lines('x'));
    expect(mergeLines('', lines('x'), lines('y'))).toBeNull();
    expect(mergeLines(base, '', lines('a', 'b', 'c', 'd', 'E'))).toBeNull();
  });

  it('gives up on rewrites too large to compare', () => {
    const many = (prefix: string) =>
      Array.from({ length: 2100 }, (_, i) => `${prefix}${i}\n`).join('');
    expect(mergeLines(many('a'), many('b'), many('c'))).toBeNull();
  });
});

describe('diffLines', () => {
  it('marks each line unchanged, removed or added, in order', () => {
    expect(diffLines(lines('a', 'b', 'c'), lines('a', 'B', 'c', 'd'))).toEqual([
      { op: ' ', text: 'a\n' },
      { op: '-', text: 'b\n' },
      { op: '+', text: 'B\n' },
      { op: ' ', text: 'c\n' },
      { op: '+', text: 'd\n' },
    ]);
    expect(diffLines('', lines('x'))).toEqual([{ op: '+', text: 'x\n' }]);
    expect(diffLines(lines('x'), '')).toEqual([{ op: '-', text: 'x\n' }]);
  });

  it('gives up on texts too far apart to compare', () => {
    const many = (prefix: string) =>
      Array.from({ length: 2100 }, (_, i) => `${prefix}${i}\n`).join('');
    expect(diffLines(many('a'), many('b'))).toBeNull();
  });
});

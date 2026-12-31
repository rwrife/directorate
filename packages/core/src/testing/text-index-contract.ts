import { describe, expect, it } from 'vitest';
import type { TextIndex } from '../text-index.js';

/**
 * Behavior every TextIndex adapter must have. Run it from each adapter's tests:
 * `describeTextIndexContract('sqlite', () => new SqliteTextIndex())`.
 */
export function describeTextIndexContract(name: string, create: () => TextIndex): void {
  describe(`TextIndex contract: ${name}`, () => {
    function withIndex(run: (index: TextIndex) => void): void {
      const index = create();
      try {
        run(index);
      } finally {
        index.close();
      }
    }

    const only = (index: TextIndex, query: string): string => {
      const terms = index.terms(query);
      expect(terms).toHaveLength(1);
      return terms[0] as string;
    };

    it('finds documents by stemmed, case-folded terms and counts them', () =>
      withIndex((index) => {
        index.put([
          { id: 'a', text: 'The release schedule: we RELEASE releases on Fridays.' },
          { id: 'b', text: 'Scheduled maintenance' },
          { id: 'c', text: 'Nothing relevant here' },
        ]);
        expect(index.size()).toBe(3);
        expect(Object.fromEntries(index.postings(only(index, 'Releases')))).toEqual({ a: 3 });
        for (const form of ['schedule', 'scheduled', 'Scheduling', 'schedules']) {
          expect([...index.postings(only(index, form)).keys()].sort(), form).toEqual(['a', 'b']);
        }
        expect(index.postings(only(index, 'missing')).size).toBe(0);
        expect(index.length('b')).toBe(2);
        expect(index.length('a')).toBe(8);
        expect(index.length('nope')).toBe(0);
      }));

    it('ignores punctuation and diacritics, and gives each query term once', () =>
      withIndex((index) => {
        index.put([{ id: 'a', text: 'Café crème' }]);
        expect(index.terms('  ...  ')).toEqual([]);
        // Queries are tokenized like text, never parsed as query syntax.
        expect(index.terms('"quoted" AND* NEAR(x')).toHaveLength(4);
        expect(index.terms('cafe, CAFÉ cafe')).toHaveLength(1);
        expect([...index.postings(only(index, 'cafe')).keys()]).toEqual(['a']);
      }));

    it('replaces and removes documents', () =>
      withIndex((index) => {
        index.put([
          { id: 'a', text: 'alpha beta' },
          { id: 'b', text: 'beta gamma' },
        ]);
        index.put([{ id: 'a', text: 'delta' }]);
        expect(index.postings(only(index, 'alpha')).size).toBe(0);
        expect([...index.postings(only(index, 'beta')).keys()]).toEqual(['b']);
        expect([...index.postings(only(index, 'delta')).keys()]).toEqual(['a']);
        expect(index.length('a')).toBe(1);

        index.remove(['b', 'never-added']);
        expect(index.postings(only(index, 'beta')).size).toBe(0);
        expect(index.length('b')).toBe(0);
        expect(index.size()).toBe(1);
      }));
  });
}

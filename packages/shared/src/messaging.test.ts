import { describe, expect, it } from 'vitest';
import { dmChannel, mentionedHandles, parseChannel } from './messaging.js';

const A = 'agt_01ARYZ6S41TSV4RRFFQ69G5FAV';
const B = 'agt_01BX5ZZKBKACTAV9WEVGEMMVRZ';

describe('channels', () => {
  it('names a direct conversation the same way from either side', () => {
    expect(dmChannel(B, A)).toBe(`dm:${A}:${B}`);
    expect(dmChannel(A, B)).toBe(dmChannel(B, A));
    expect(dmChannel(A, 'board')).toBe(`dm:${A}:board`);
  });

  it('parses canonical channel ids only', () => {
    expect(parseChannel('company')).toEqual({ kind: 'company', id: 'company' });
    expect(parseChannel('dept:design-ux')).toEqual({
      kind: 'department',
      id: 'dept:design-ux',
      department: 'design-ux',
    });
    expect(parseChannel(`dm:${A}:board`)).toEqual({
      kind: 'dm',
      id: `dm:${A}:board`,
      members: [A, 'board'],
    });
    for (const bad of [
      'Company',
      'dept:',
      'dept:Eng',
      `dm:board:${A}`,
      `dm:${A}:${A}`,
      'dm:board:board',
      `dm:${A}`,
      '#company',
    ]) {
      expect(parseChannel(bad), bad).toBeUndefined();
    }
  });
});

describe('mentions', () => {
  it('finds distinct handles in order and ignores email addresses and partial words', () => {
    expect(
      mentionedHandles(
        'Hi @dev and @eng-head. Mail a@b.com, ping @dev again (@ceo)! Not @@x, not @Bad, @qa-.',
      ),
    ).toEqual(['dev', 'eng-head', 'ceo']);
    expect(mentionedHandles('@design-head: see line 2\n@cto')).toEqual(['design-head', 'cto']);
    expect(mentionedHandles('no mentions')).toEqual([]);
  });
});

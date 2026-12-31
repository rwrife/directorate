import { type SignedEvent, type UnsignedEvent, utf8 } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  checkEventIntegrity,
  compareEventOrder,
  computeEventId,
  EventValidationError,
  signEvent,
  verifyBoardSignature,
  verifyEventSignature,
} from './events.js';
import { officeKeysFromSeed, signBytes } from './keys.js';

const keys = officeKeysFromSeed(new Uint8Array(32).fill(1));
const other = officeKeysFromSeed(new Uint8Array(32).fill(2));
const board = officeKeysFromSeed(new Uint8Array(32).fill(3));

function draft(overrides: Partial<UnsignedEvent> = {}): UnsignedEvent {
  return {
    v: 1,
    company: 'cmp_01ARYZ6S410000000000000000',
    office: keys.officeId,
    officeSeq: 1,
    hlc: '001767225600000-000000',
    parents: [],
    keyEpoch: 0,
    type: 'company.created',
    actor: 'board',
    subject: 'cmp_01ARYZ6S410000000000000000',
    payload: { name: 'Acme', nested: { b: 2, a: 1 } },
    causationId: null,
    correlationId: null,
    ts: 1_767_225_600_000,
    ...overrides,
  };
}

describe('signed events', () => {
  it('signs, passes integrity checks and verifies', () => {
    const event = signEvent(draft(), keys);
    expect(event.id).toMatch(/^[0-9a-f]{64}$/);
    expect(checkEventIntegrity(event)).toEqual({ ok: true, event });
    expect(verifyEventSignature(event, keys.publicKey)).toBe(true);
    expect(verifyEventSignature(event, other.publicKey)).toBe(false);
  });

  it('derives the id from content only, independent of key order and extra fields', () => {
    const a = draft({ payload: { x: 1, y: 2 } });
    const b = draft({ payload: { y: 2, x: 1 } });
    expect(computeEventId(a)).toBe(computeEventId(b));
    expect(computeEventId({ ...a, extra: true } as UnsignedEvent)).toBe(computeEventId(a));
    expect(computeEventId(draft({ officeSeq: 2 }))).not.toBe(computeEventId(a));
  });

  it('detects tampering with any field', () => {
    const event = signEvent(draft(), keys);
    const tampered: SignedEvent = { ...event, payload: { name: 'Evil' } };
    expect(checkEventIntegrity(tampered)).toEqual({
      ok: false,
      reason: 'Event id does not match its content',
    });
  });

  it('rejects a recomputed id signed by the wrong office', () => {
    const forged = { ...draft(), payload: { name: 'Evil' } };
    const id = computeEventId(forged);
    const event: SignedEvent = {
      ...forged,
      id,
      sig: signBytes(other, utf8(`directorate/event/v1:${id}`)),
    };
    expect(checkEventIntegrity(event).ok).toBe(true);
    expect(verifyEventSignature(event, keys.publicKey)).toBe(false);
  });

  it('carries a Board signature that the office signature covers (ADR-0030)', () => {
    const plain = signEvent(draft(), keys);
    const event = signEvent(draft(), keys, board);
    expect(event.board?.key).toBe(board.publicKey);
    expect(event.id).not.toBe(plain.id);
    expect(checkEventIntegrity(event)).toEqual({ ok: true, event });
    expect(verifyEventSignature(event, keys.publicKey)).toBe(true);
    expect(verifyBoardSignature(event)).toBe(true);
    expect(verifyBoardSignature(plain)).toBe(false);

    // Moving the Board signature to other content breaks it, even when the office signs anew.
    const moved = signEvent(
      draft({ payload: { name: 'Evil' }, ...(event.board && { board: event.board }) }),
      keys,
    );
    expect(verifyEventSignature(moved, keys.publicKey)).toBe(true);
    expect(verifyBoardSignature(moved)).toBe(false);
    // Changing it after the office signed changes the id.
    const swapped = { ...event, board: { key: other.publicKey, sig: event.board?.sig ?? '' } };
    expect(checkEventIntegrity(swapped)).toEqual({
      ok: false,
      reason: 'Event id does not match its content',
    });
  });

  it('refuses to sign for another office or a malformed envelope', () => {
    expect(() => signEvent(draft(), other)).toThrow(EventValidationError);
    expect(() => signEvent(draft({ officeSeq: 0 }), keys)).toThrow(/officeSeq/);
    expect(() => signEvent(draft({ type: 'NotAType' }), keys)).toThrow(/type/);
    expect(() => signEvent(draft({ actor: 'someone' as 'board' }), keys)).toThrow(/actor/);
  });

  it.each([
    ['a missing field', (e: SignedEvent) => ({ ...e, hlc: undefined })],
    ['an unknown field', (e: SignedEvent) => ({ ...e, extra: 1 })],
    [
      'duplicate parents',
      (e: SignedEvent) => ({ ...e, parents: ['a'.repeat(64), 'a'.repeat(64)] }),
    ],
    ['a bad hlc', (e: SignedEvent) => ({ ...e, hlc: '12-3' })],
    ['a bad signature encoding', (e: SignedEvent) => ({ ...e, sig: 'xyz' })],
    ['a non-object', () => 'event'],
  ])('fails integrity for %s', (_label, mutate) => {
    const result = checkEventIntegrity(mutate(signEvent(draft(), keys)));
    expect(result.ok).toBe(false);
  });

  it('orders by HLC, then office, then sequence, then id', () => {
    const e = (hlc: string, office: string, officeSeq: number, id = 'evt_1') => ({
      hlc,
      office,
      officeSeq,
      id,
    });
    const events = [
      e('001767225600001-000000', 'ofc_B', 1),
      e('001767225600000-000001', 'ofc_A', 2),
      e('001767225600001-000000', 'ofc_A', 3, 'evt_2'),
      e('001767225600000-000001', 'ofc_A', 1),
      // A forked office's two entries at one sequence number, signed at the same moment.
      e('001767225600001-000000', 'ofc_A', 3, 'evt_1'),
    ];
    expect(events.sort(compareEventOrder)).toEqual([
      e('001767225600000-000001', 'ofc_A', 1),
      e('001767225600000-000001', 'ofc_A', 2),
      e('001767225600001-000000', 'ofc_A', 3, 'evt_1'),
      e('001767225600001-000000', 'ofc_A', 3, 'evt_2'),
      e('001767225600001-000000', 'ofc_B', 1),
    ]);
  });
});

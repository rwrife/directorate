import type { SignedEvent, UnsignedEvent } from '@directorate/shared';
import { signEvent } from '../events.js';
import { decodeHlc, encodeHlc } from '../hlc.js';
import { type OfficeKeys, officeKeysFromSeed } from '../keys.js';
import type { TrustResolver } from '../ledger.js';

export const TEST_COMPANY = 'cmp_01ARYZ6S410000000000000000';
export const TEST_EPOCH_MS = 1_767_225_600_000;

/** Deterministic office keys: the same `n` always yields the same office. */
export function testOfficeKeys(n: number): OfficeKeys {
  if (!Number.isInteger(n) || n < 1 || n > 255) throw new RangeError('n must be 1..255');
  return officeKeysFromSeed(new Uint8Array(32).fill(n));
}

/** Deterministic Board keys (ADR-0030), distinct from every `testOfficeKeys(n)`. */
export function testBoardKeys(n: number): OfficeKeys {
  if (!Number.isInteger(n) || n < 1 || n > 127) throw new RangeError('n must be 1..127');
  return officeKeysFromSeed(new Uint8Array(32).fill(128 + n));
}

export function staticTrust(...keys: OfficeKeys[]): TrustResolver {
  const map = new Map(keys.map((k) => [k.officeId, k.publicKey]));
  return { publicKeyFor: (office) => map.get(office) };
}

export interface ChainOptions {
  company?: string;
  /** Wall time of the first entry; each following entry is 1ms later. Defaults to just after `after`. */
  startMs?: number;
  /** Continue after an existing entry of the same office. */
  after?: SignedEvent | undefined;
  /** Extra (cross-office) parents for the first entry. */
  crossParents?: string[];
  type?: string;
}

/** Builds a valid chain of signed entries for one office, without a ledger. */
export function buildChain(
  keys: OfficeKeys,
  count: number,
  options: ChainOptions = {},
): SignedEvent[] {
  const events: SignedEvent[] = [];
  let previous = options.after;
  const start = options.startMs ?? (previous ? decodeHlc(previous.hlc).wall + 1 : TEST_EPOCH_MS);
  for (let i = 0; i < count; i++) {
    const parents = previous ? [previous.id] : [];
    if (i === 0 && options.crossParents) parents.push(...options.crossParents);
    const unsigned: UnsignedEvent = {
      v: 1,
      company: options.company ?? TEST_COMPANY,
      office: keys.officeId,
      officeSeq: (previous?.officeSeq ?? 0) + 1,
      hlc: encodeHlc({ wall: start + i, logical: 0 }),
      parents,
      keyEpoch: 0,
      type: options.type ?? 'test.happened',
      actor: 'system',
      subject: null,
      payload: { n: (previous?.officeSeq ?? 0) + 1 },
      causationId: null,
      correlationId: null,
      ts: start + i,
    };
    previous = signEvent(unsigned, keys);
    events.push(previous);
  }
  return events;
}

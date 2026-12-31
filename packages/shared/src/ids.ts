import { CROCKFORD_ALPHABET, toCrockford32 } from './encoding.js';

/**
 * Entity ids are `<prefix>_<ulid>`: a short type prefix plus a ULID (48-bit millisecond time,
 * 80 random bits, Crockford base32). They sort roughly by creation time and are opaque elsewhere.
 * Time and randomness are injected so tests can produce deterministic ids.
 */

export const ID_PREFIXES = [
  'cmp', // company
  'dpt', // department
  'agt', // agent
  'gol', // goal
  'ini', // initiative
  'tsk', // task
  'msg', // message
  'apr', // approval
  'pol', // security rule
  'req', // request / idempotency key
  'wak', // wake: one run of an agent's loop
  'pag', // wiki page
  'kcd', // knowledge candidate
  'qst', // question
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

const ULID_PATTERN = '[0-9A-HJKMNP-TV-Z]{26}';
const MAX_ULID_TIME = 2 ** 48 - 1;

export interface IdSource {
  now(): number;
  randomBytes(length: number): Uint8Array;
}

export const systemIdSource: IdSource = {
  now: () => Date.now(),
  randomBytes: (length) => globalThis.crypto.getRandomValues(new Uint8Array(length)),
};

export function ulid(timeMs: number, random: Uint8Array): string {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > MAX_ULID_TIME) {
    throw new RangeError('ULID time must be a 48-bit non-negative integer');
  }
  if (random.length !== 10) throw new RangeError('ULID randomness must be 10 bytes');

  let time = '';
  let t = timeMs;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD_ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  // 80 random bits encode to exactly 16 Crockford characters.
  return time + toCrockford32(random);
}

export function newId(prefix: IdPrefix, source: IdSource = systemIdSource): string {
  return `${prefix}_${ulid(source.now(), source.randomBytes(10))}`;
}

const ANY_ID = new RegExp(`^(${ID_PREFIXES.join('|')})_${ULID_PATTERN}$`);

export function isId(value: unknown, prefix?: IdPrefix): value is string {
  if (typeof value !== 'string') return false;
  if (prefix) return new RegExp(`^${prefix}_${ULID_PATTERN}$`).test(value);
  return ANY_ID.test(value);
}

/** Office ids are derived from the office's public key (see `officeIdFromPublicKey` in core). */
/** A company's slug: lowercase letters, digits and single hyphens. */
export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const OFFICE_ID_REGEX = /^ofc_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isOfficeId(value: unknown): value is string {
  return typeof value === 'string' && OFFICE_ID_REGEX.test(value);
}

export const AGENT_ID_REGEX = /^agt_[0-9A-HJKMNP-TV-Z]{26}$/;

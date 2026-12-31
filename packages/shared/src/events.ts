import { z } from 'zod';
import type { JsonValue } from './canonical-json.js';
import { OFFICE_ID_REGEX } from './ids.js';

/**
 * The signed event envelope (ADR-0016, docs/MESH.md section 6.1).
 *
 * Each office appends only to its own log. `officeSeq` numbers that log without gaps, and
 * `parents[0]` links to the office's previous entry. Further parents record the latest entries the
 * office had seen from other offices, which turns the per-office logs into a DAG.
 *
 * `id` is the SHA-256 (hex) of the canonical JSON of every other field except `sig`; `sig` is the
 * office's Ed25519 signature over `EVENT_SIGNATURE_DOMAIN + id`.
 *
 * An entry the Board makes also carries `board`: a Board key and its Ed25519 signature over
 * `BOARD_SIGNATURE_DOMAIN` and the hash of every field but `board` and `sig` (ADR-0030). The office
 * signature covers it, so nobody can move a Board signature to another entry.
 */

export const ENVELOPE_VERSION = 1;
export const EVENT_SIGNATURE_DOMAIN = 'directorate/event/v1:';
export const BOARD_SIGNATURE_DOMAIN = 'directorate/board/v1:';
export const MAX_EVENT_PARENTS = 64;

export const EVENT_ID_REGEX = /^[0-9a-f]{64}$/;
export const EVENT_TYPE_REGEX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const ACTOR_REGEX = /^(board|system|overseer|agt_[0-9A-HJKMNP-TV-Z]{26})$/;
export const COMPANY_ID_REGEX = /^cmp_[0-9A-HJKMNP-TV-Z]{26}$/;
const HLC_REGEX = /^\d{15}-\d{6}$/;
export const ED25519_PUBLIC_KEY_REGEX = /^[A-Za-z0-9_-]{43}$/;
const ED25519_SIGNATURE_REGEX = /^[A-Za-z0-9_-]{86}$/;

/** Who performed an action: the Board, the deterministic system or Overseer, or an agent. */
export type Actor = 'board' | 'system' | 'overseer' | `agt_${string}`;

/** A Board key's signature on an entry (ADR-0030). */
export interface BoardSignature {
  /** The Board key's raw Ed25519 public key, base64url. */
  key: string;
  sig: string;
}

export interface UnsignedEvent<P = JsonValue> {
  v: typeof ENVELOPE_VERSION;
  company: string;
  office: string;
  officeSeq: number;
  hlc: string;
  parents: string[];
  keyEpoch: number;
  type: string;
  actor: Actor;
  subject: string | null;
  payload: P;
  causationId: string | null;
  correlationId: string | null;
  /** Wall-clock milliseconds when written. Informational only; ordering uses `hlc`. */
  ts: number;
  /** Present on entries the Board makes; see above. */
  board?: BoardSignature;
}

export interface SignedEvent<P = JsonValue> extends UnsignedEvent<P> {
  id: string;
  sig: string;
}

const eventId = z.string().regex(EVENT_ID_REGEX, 'Expected a 64-character hex event id');
const nullableRef = z.string().min(1).max(200).nullable();

export const unsignedEventSchema = z.strictObject({
  v: z.literal(ENVELOPE_VERSION),
  company: z.string().regex(COMPANY_ID_REGEX),
  office: z.string().regex(OFFICE_ID_REGEX),
  officeSeq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  hlc: z.string().regex(HLC_REGEX),
  parents: z
    .array(eventId)
    .max(MAX_EVENT_PARENTS)
    .refine((ids) => new Set(ids).size === ids.length, 'Parents must be unique'),
  keyEpoch: z.number().int().min(0),
  type: z.string().max(100).regex(EVENT_TYPE_REGEX),
  actor: z.string().regex(ACTOR_REGEX) as z.ZodType<Actor>,
  subject: nullableRef,
  payload: z.json(),
  causationId: z.union([eventId, z.null()]),
  correlationId: nullableRef,
  ts: z.number().int().min(0),
  board: z
    .strictObject({
      key: z.string().regex(ED25519_PUBLIC_KEY_REGEX, 'Expected a base64url Ed25519 public key'),
      sig: z.string().regex(ED25519_SIGNATURE_REGEX, 'Expected a base64url Ed25519 signature'),
    })
    .optional(),
});

export const signedEventSchema = unsignedEventSchema.extend({
  id: eventId,
  sig: z.string().regex(ED25519_SIGNATURE_REGEX, 'Expected a base64url Ed25519 signature'),
});

/** What callers supply; the ledger fills in company, office, sequence, clock and parents. */
export interface EventDraft<P = JsonValue> {
  type: string;
  actor: Actor;
  subject?: string | null;
  payload: P;
  causationId?: string | null;
  correlationId?: string | null;
}

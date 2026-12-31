import {
  BOARD_SIGNATURE_DOMAIN,
  canonicalJson,
  EVENT_SIGNATURE_DOMAIN,
  type SignedEvent,
  signedEventSchema,
  type UnsignedEvent,
  unsignedEventSchema,
  utf8,
} from '@directorate/shared';
import { type OfficeKeys, sha256Hex, signBytes, verifyBytes } from './keys.js';

export class EventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventValidationError';
  }
}

/** Copies exactly the hashed fields, so extra properties can never influence an id. */
function unsignedPart(event: UnsignedEvent): UnsignedEvent {
  return {
    v: event.v,
    company: event.company,
    office: event.office,
    officeSeq: event.officeSeq,
    hlc: event.hlc,
    parents: event.parents,
    keyEpoch: event.keyEpoch,
    type: event.type,
    actor: event.actor,
    subject: event.subject,
    payload: event.payload,
    causationId: event.causationId,
    correlationId: event.correlationId,
    ts: event.ts,
    ...(event.board && { board: { key: event.board.key, sig: event.board.sig } }),
  };
}

export function computeEventId(event: UnsignedEvent): string {
  return sha256Hex(canonicalJson(unsignedPart(event)));
}

function signatureMessage(id: string): Uint8Array {
  return utf8(EVENT_SIGNATURE_DOMAIN + id);
}

/** What a Board key signs: the hash of the entry without its signatures. */
function boardSignatureMessage(event: UnsignedEvent): Uint8Array {
  const { board: _, ...rest } = unsignedPart(event);
  return utf8(BOARD_SIGNATURE_DOMAIN + computeEventId(rest));
}

/**
 * Signs an entry with the office's key and, with `board`, first with that Board key (ADR-0030),
 * so the office signature covers the Board's.
 */
export function signEvent(event: UnsignedEvent, keys: OfficeKeys, board?: OfficeKeys): SignedEvent {
  if (keys.officeId !== event.office) {
    throw new EventValidationError(`Keys for ${keys.officeId} cannot sign for ${event.office}`);
  }
  const parsed = unsignedEventSchema.safeParse(event);
  if (!parsed.success) throw new EventValidationError(describeIssue(parsed.error.issues[0]));
  const unsigned = unsignedPart(event);
  if (board) {
    unsigned.board = { key: board.publicKey, sig: signBytes(board, boardSignatureMessage(event)) };
  }
  const id = computeEventId(unsigned);
  return { ...unsigned, id, sig: signBytes(keys, signatureMessage(id)) };
}

export type IntegrityResult = { ok: true; event: SignedEvent } | { ok: false; reason: string };

/**
 * Structural checks that need no context: the envelope is well formed and its id matches its
 * content. Signatures are checked separately because they need the office's public key.
 */
export function checkEventIntegrity(input: unknown): IntegrityResult {
  const parsed = signedEventSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: describeIssue(parsed.error.issues[0]) };
  const event = parsed.data as SignedEvent;
  let id: string;
  try {
    id = computeEventId(event);
  } catch (error) {
    return { ok: false, reason: `Payload is not canonical JSON: ${(error as Error).message}` };
  }
  if (id !== event.id) return { ok: false, reason: 'Event id does not match its content' };
  return { ok: true, event };
}

export function verifyEventSignature(event: SignedEvent, publicKey: string): boolean {
  return verifyBytes(publicKey, signatureMessage(event.id), event.sig);
}

/** Whether the entry carries a Board signature that holds for the key it names. */
export function verifyBoardSignature(event: UnsignedEvent): boolean {
  return (
    event.board !== undefined &&
    verifyBytes(event.board.key, boardSignatureMessage(event), event.board.sig)
  );
}

/**
 * The global total order: hybrid logical clock, then office id, then per-office sequence, then
 * entry id, which only a forked office's branches can need (ADR-0030).
 */
export function compareEventOrder(
  a: Pick<SignedEvent, 'hlc' | 'office' | 'officeSeq' | 'id'>,
  b: Pick<SignedEvent, 'hlc' | 'office' | 'officeSeq' | 'id'>,
): number {
  if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
  if (a.office !== b.office) return a.office < b.office ? -1 : 1;
  if (a.officeSeq !== b.officeSeq) return a.officeSeq - b.officeSeq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function describeIssue(issue: { path: PropertyKey[]; message: string } | undefined): string {
  if (!issue) return 'Invalid event';
  const path = issue.path.map(String).join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

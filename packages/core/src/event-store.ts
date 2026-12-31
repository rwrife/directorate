import type { SignedEvent } from '@directorate/shared';

/** The latest entry of one office's log. */
export interface OfficeHead {
  readonly officeSeq: number;
  readonly id: string;
  readonly hlc: string;
}

/** Position in the global order (see `compareEventOrder`). */
export interface OrderCursor {
  readonly hlc: string;
  readonly office: string;
  readonly officeSeq: number;
  readonly id: string;
}

export interface StoredEvent {
  /** Local insertion order on this office. Not comparable across offices. */
  readonly localSeq: number;
  readonly event: SignedEvent;
}

/** An office whose log forked: it signed two entries at one sequence number (ADR-0030). */
export interface ForkInfo {
  /** The lowest sequence number with more than one entry. */
  readonly forkedAt: number;
  /** The highest sequence number on any of its branches. */
  readonly highest: number;
}

export interface AppendResult {
  readonly appended: SignedEvent[];
  readonly duplicates: string[];
}

export class EventStoreConflictError extends Error {
  constructor(
    readonly kind: 'gap' | 'equivocation',
    readonly office: string,
    readonly officeSeq: number,
  ) {
    super(
      kind === 'gap'
        ? `Gap in ${office}'s log before sequence ${officeSeq}`
        : `${office} already has a different entry at sequence ${officeSeq}`,
    );
    this.name = 'EventStoreConflictError';
  }
}

/**
 * Persistence port for the ledger. Stores signed entries and guards per-office chain continuity
 * (no gaps, no two entries at one sequence). It does not verify signatures or causality; the
 * ledger does that before appending.
 *
 * When an office forks, its entries that do not continue its chain are kept beside it as evidence
 * (ADR-0030). Evidence is read by id and in global and insertion order like any entry, but not by
 * `frontier` and `readOffice`, which follow the chain.
 */
export interface EventStore {
  /**
   * Appends atomically: either every new event is stored or none is. Events already stored (same
   * id) are reported as duplicates. Throws `EventStoreConflictError` on a gap or equivocation.
   */
  append(events: readonly SignedEvent[]): Promise<AppendResult>;
  /**
   * Stores entries beside their office's chain, atomically and without chain checks: entries at a
   * sequence number the chain already holds, and entries that descend from them. Entries already
   * stored are reported as duplicates.
   */
  appendEvidence(events: readonly SignedEvent[]): Promise<AppendResult>;
  /** Every office with evidence beside its chain. */
  forks(): Promise<Map<string, ForkInfo>>;
  /**
   * Up to `limit` of one office's entries on every branch, by sequence number then id, after
   * `afterSeq`: after every entry at that sequence number, or, given `afterId`, after that entry.
   */
  readBranches(
    office: string,
    afterSeq: number,
    limit: number,
    afterId?: string,
  ): Promise<SignedEvent[]>;
  get(id: string): Promise<SignedEvent | undefined>;
  getMany(ids: readonly string[]): Promise<Map<string, SignedEvent>>;
  /** Head of every office's log. */
  frontier(): Promise<Map<string, OfficeHead>>;
  /** One office's entries with `officeSeq > afterSeq`, ascending. */
  readOffice(office: string, afterSeq: number, limit: number): Promise<SignedEvent[]>;
  /** Entries in local insertion order after a cursor; used to stream to clients. */
  readSince(afterLocalSeq: number, limit: number): Promise<StoredEvent[]>;
  /** Entries in global order after a cursor; used to rebuild projections. */
  readOrdered(after: OrderCursor | null, limit: number): Promise<SignedEvent[]>;
  count(): Promise<number>;
  close(): Promise<void>;
}

/** Orders one office's entries by sequence number, then id, as `readBranches` returns them. */
export function compareBranchOrder(a: SignedEvent, b: SignedEvent): number {
  if (a.officeSeq !== b.officeSeq) return a.officeSeq - b.officeSeq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Whether an entry comes after a `readBranches` position. */
export function isAfterBranchPosition(
  event: Pick<SignedEvent, 'officeSeq' | 'id'>,
  afterSeq: number,
  afterId?: string,
): boolean {
  if (event.officeSeq !== afterSeq) return event.officeSeq > afterSeq;
  return afterId !== undefined && event.id > afterId;
}

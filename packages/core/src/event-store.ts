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
}

export interface StoredEvent {
  /** Local insertion order on this office. Not comparable across offices. */
  readonly localSeq: number;
  readonly event: SignedEvent;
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
 */
export interface EventStore {
  /**
   * Appends atomically: either every new event is stored or none is. Events already stored (same
   * id) are reported as duplicates. Throws `EventStoreConflictError` on a gap or equivocation.
   */
  append(events: readonly SignedEvent[]): Promise<AppendResult>;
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

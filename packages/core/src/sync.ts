import type { SignedEvent } from '@directorate/shared';
import type { OfficeHead } from './event-store.js';
import type { IngestReport, Ledger } from './ledger.js';

/** One office's head as a peer reports it. */
export interface FrontierHead {
  readonly officeSeq: number;
  readonly id: string;
}

/** The head of every office's log a peer holds, keyed by office id. Plain data, for transports. */
export type Frontier = Readonly<Record<string, FrontierHead>>;

/** Where a read continues: the last sequence the reader holds of each office it names. */
export type SyncCursor = Readonly<Record<string, number>>;

export interface SyncPage {
  /** Untrusted until the ledger has ingested them. */
  readonly entries: readonly unknown[];
  /** Whether the peer holds more entries beyond the cursor than it returned. */
  readonly more: boolean;
}

export interface SyncRejection {
  readonly id: string | null;
  readonly reason: string;
  readonly security: boolean;
}

export interface WriteResult {
  readonly accepted: number;
  readonly duplicates: number;
  readonly deferred: number;
  readonly rejected: readonly SyncRejection[];
}

/**
 * The transport port of anti-entropy (ADR-0022, ADR-0029): another office's ledger, reached over
 * HTTP, a relay or, in tests, memory. Every call is idempotent.
 */
export interface MeshPeer {
  frontier(): Promise<Frontier>;
  /** Entries after the cursor, each office's in ascending sequence, at most `limit` of them. */
  read(from: SyncCursor, limit: number): Promise<SyncPage>;
  /** Entries the peer lacks, for its ledger to verify and store. */
  write(entries: readonly SignedEvent[]): Promise<WriteResult>;
}

/** Two offices signed different entries at one position of an office's log. */
export interface SyncFork {
  readonly office: string;
  readonly officeSeq: number;
  readonly ours: string;
  readonly theirs: string;
}

export interface SyncTally {
  accepted: number;
  duplicates: number;
  deferred: number;
  rejected: SyncRejection[];
}

export interface SyncReport {
  /** What this office accepted from the peer. */
  readonly pulled: SyncTally;
  /** What the peer accepted from this office. */
  readonly pushed: SyncTally;
  readonly forks: SyncFork[];
  /** Why the sync stopped early: a fork, or a forged or equivocating entry on either side. */
  stopped: string | null;
}

export interface SyncOptions {
  /** Entries per read or write. Default 500. */
  pageSize?: number;
  /** Take what the peer has. Default true. */
  pull?: boolean;
  /** Give the peer what it lacks. Default true. */
  push?: boolean;
}

export const DEFAULT_SYNC_PAGE_SIZE = 500;

/**
 * One round of anti-entropy with a peer (ADR-0029): compares frontiers, pulls what this office
 * lacks, then pushes what the peer lacks, a page at a time. Entries the ledger cannot place yet
 * wait in its pending set and are retried as later pages arrive, so they never stop a sync. A
 * fork, a forged entry or equivocation stops it. Interrupting it loses nothing: the next round
 * continues from the frontiers.
 */
export async function syncWith(
  ledger: Ledger,
  peer: MeshPeer,
  options: SyncOptions = {},
): Promise<SyncReport> {
  const pageSize = options.pageSize ?? DEFAULT_SYNC_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('The page size must be a positive whole number');
  }
  const report: SyncReport = {
    pulled: emptyTally(),
    pushed: emptyTally(),
    forks: [],
    stopped: null,
  };
  const theirs = checkFrontier(await peer.frontier());

  const mine = ledger.frontier();
  for (const [office, head] of Object.entries(theirs)) {
    const fork = await findFork(ledger, office, head, mine.get(office));
    if (fork) report.forks.push(fork);
  }
  if (report.forks.length > 0) {
    report.stopped = `Fork in ${report.forks.map((f) => f.office).join(', ')}'s log`;
    return report;
  }

  if (options.pull !== false && lacks(mine, theirs)) {
    const cursor: Record<string, number> = {};
    for (const [office, head] of mine) cursor[office] = head.officeSeq;
    for (;;) {
      const page = await peer.read(cursor, pageSize);
      if (!Array.isArray(page.entries)) throw new TypeError('The peer sent a malformed page');
      const ingested = await ledger.ingest(page.entries);
      tally(report.pulled, ingested);
      const security = ingested.rejected.find((r) => r.security);
      if (security) {
        report.stopped = `The peer sent an entry that was refused: ${security.reason}`;
        return report;
      }
      // Pages advance the cursor, not the frontier: deferred entries wait in the ledger.
      const advanced = advance(cursor, page.entries);
      if (!page.more || !advanced) break;
    }
  }

  if (options.push !== false) {
    for (const [office, head] of ledger.frontier()) {
      let after = theirs[office]?.officeSeq ?? 0;
      while (after < head.officeSeq) {
        const entries = await ledger.store.readOffice(office, after, pageSize);
        const last = entries.at(-1);
        if (!last) break;
        const written = await peer.write(entries);
        addWrite(report.pushed, written);
        const security = written.rejected.find((r) => r.security);
        if (security) {
          report.stopped = `The peer refused an entry: ${security.reason}`;
          return report;
        }
        after = last.officeSeq;
      }
    }
  }
  return report;
}

/** Serves this office's ledger to a peer. Transports wrap it on the receiving side. */
export function ledgerPeer(ledger: Ledger): MeshPeer {
  return {
    frontier: async () => toFrontier(ledger.frontier()),
    read: async (from, limit) => {
      const entries: SignedEvent[] = [];
      let more = false;
      const heads = [...ledger.frontier()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [office, head] of heads) {
        const after = Math.max(0, from[office] ?? 0);
        if (head.officeSeq <= after) continue;
        const room = limit - entries.length;
        if (room <= 0) {
          more = true;
          break;
        }
        const batch = await ledger.store.readOffice(office, after, room);
        entries.push(...batch);
        if ((batch.at(-1)?.officeSeq ?? after) < head.officeSeq) more = true;
      }
      return { entries, more };
    },
    write: async (entries) => writeResult(await ledger.ingest(entries)),
  };
}

export function toFrontier(heads: ReadonlyMap<string, OfficeHead>): Frontier {
  const frontier: Record<string, FrontierHead> = {};
  for (const [office, head] of heads) frontier[office] = { officeSeq: head.officeSeq, id: head.id };
  return frontier;
}

export function writeResult(report: IngestReport): WriteResult {
  return {
    accepted: report.accepted.length,
    duplicates: report.duplicates.length,
    deferred: report.deferred.length,
    rejected: report.rejected,
  };
}

/**
 * Compares a peer's head with this office's log at the same position. A longer peer log is
 * checked as its entries arrive: the ledger refuses one that does not follow this office's head.
 */
async function findFork(
  ledger: Ledger,
  office: string,
  theirs: FrontierHead,
  ours: OfficeHead | undefined,
): Promise<SyncFork | null> {
  if (!ours || theirs.officeSeq > ours.officeSeq) return null;
  const id =
    theirs.officeSeq === ours.officeSeq
      ? ours.id
      : (await ledger.store.readOffice(office, theirs.officeSeq - 1, 1))[0]?.id;
  if (id === undefined || id === theirs.id) return null;
  return { office, officeSeq: theirs.officeSeq, ours: id, theirs: theirs.id };
}

function lacks(mine: ReadonlyMap<string, OfficeHead>, theirs: Frontier): boolean {
  return Object.entries(theirs).some(
    ([office, head]) => head.officeSeq > (mine.get(office)?.officeSeq ?? 0),
  );
}

/** Moves the cursor past every entry the page claims to hold; false if it did not move. */
function advance(cursor: Record<string, number>, entries: readonly unknown[]): boolean {
  let moved = false;
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { office, officeSeq } = entry as { office?: unknown; officeSeq?: unknown };
    if (typeof office !== 'string' || !Number.isSafeInteger(officeSeq)) continue;
    const seq = officeSeq as number;
    if (seq > (cursor[office] ?? 0)) {
      cursor[office] = seq;
      moved = true;
    }
  }
  return moved;
}

function checkFrontier(value: unknown): Frontier {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('The peer sent a malformed frontier');
  }
  for (const head of Object.values(value)) {
    const { officeSeq, id } = (head ?? {}) as { officeSeq?: unknown; id?: unknown };
    if (!Number.isSafeInteger(officeSeq) || (officeSeq as number) < 1 || typeof id !== 'string') {
      throw new TypeError('The peer sent a malformed frontier');
    }
  }
  return value as Frontier;
}

function emptyTally(): SyncTally {
  return { accepted: 0, duplicates: 0, deferred: 0, rejected: [] };
}

function tally(into: SyncTally, report: IngestReport): void {
  addWrite(into, writeResult(report));
}

function addWrite(into: SyncTally, result: WriteResult): void {
  into.accepted += result.accepted;
  into.duplicates += result.duplicates;
  into.deferred += result.deferred;
  into.rejected.push(...result.rejected);
}

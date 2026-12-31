import { MESH_TIPS_MAX, type SignedEvent } from '@directorate/shared';
import { isAfterBranchPosition, type OfficeHead } from './event-store.js';
import type { IngestReport, Ledger, LedgerFork } from './ledger.js';

/** One office's head as a peer reports it. */
export interface FrontierHead {
  readonly officeSeq: number;
  readonly id: string;
  /** The lowest sequence number at which the peer holds two entries of this office (ADR-0030). */
  readonly forkedAt?: number | undefined;
  /** With `forkedAt`, the newest entry of each branch, unless there are too many to list. */
  readonly tips?: readonly string[] | undefined;
}

/** The head of every office's log a peer holds, keyed by office id. Plain data, for transports. */
export type Frontier = Readonly<Record<string, FrontierHead>>;

/** Where a read continues: the last sequence the reader holds of each office it names. */
export type SyncCursor = Readonly<Record<string, number>>;

/** Narrows a read. */
export interface ReadScope {
  /** Only these offices; otherwise every office, those the cursor does not name from the start. */
  readonly offices?: readonly string[] | undefined;
  /**
   * The last entry read at the cursor's sequence number, by office. A forked office's read goes on
   * after it, rather than after every entry at that sequence number.
   */
  readonly afterIds?: Readonly<Record<string, string>> | undefined;
}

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
  /** Written entries deferred for want of their own office's previous entry. */
  readonly waiting: number;
  readonly rejected: readonly SyncRejection[];
}

/**
 * The transport port of anti-entropy (ADR-0022, ADR-0029): another office's ledger, reached over
 * HTTP, a relay or, in tests, memory. Every call is idempotent.
 */
export interface MeshPeer {
  frontier(): Promise<Frontier>;
  /**
   * At most `limit` entries after the cursor, each office's in ascending sequence: a forked
   * office's on every branch, by sequence number then id.
   */
  read(from: SyncCursor, limit: number, scope?: ReadScope): Promise<SyncPage>;
  /** Entries the peer lacks, for its ledger to verify and store. */
  write(entries: readonly SignedEvent[]): Promise<WriteResult>;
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
  /** Offices whose logs forked, as either side knows; their branches are exchanged by id. */
  forked: string[];
  /** Why the sync stopped early: a forged entry on either side. */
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
 * wait in its pending set and are retried as later pages arrive. A forked office's log is read
 * and written on every branch from before the fork (ADR-0030); when entries still wait for their
 * own office's previous entry, that office is read or written again from further back. A forged
 * entry stops the sync. Interrupting it loses nothing: the next round continues from the frontiers.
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
    forked: [],
    stopped: null,
  };
  const theirs = checkFrontier(await peer.frontier());
  const mine = ledger.frontier();

  // Where each office's log may have forked: the lowest such sequence number either side knows.
  const forkAt = new Map<string, number>();
  const suspect = (office: string, seq: number) =>
    forkAt.set(office, Math.min(seq, forkAt.get(office) ?? seq));
  for (const [office, fork] of await ledger.forks()) suspect(office, fork.forkedAt);
  for (const [office, head] of Object.entries(theirs)) {
    if (head.forkedAt !== undefined) suspect(office, head.forkedAt);
    const differs = await differsAt(ledger, office, head, mine.get(office));
    if (differs !== null) suspect(office, differs);
  }

  /** Reads the offices from the cursor; null if the sync stopped, else the offices still waiting. */
  const pull = async (cursor: Record<string, number>, offices: string[]) => {
    const afterIds: Record<string, string> = {};
    const waiting = new Set<string>();
    let reading = offices;
    while (reading.length > 0) {
      const page = await peer.read(cursor, pageSize, { offices: reading, afterIds });
      if (!Array.isArray(page.entries)) throw new TypeError('The peer sent a malformed page');
      const ingested = await ledger.ingest(page.entries);
      tally(report.pulled, ingested);
      const security = ingested.rejected.find((r) => r.security);
      if (security) {
        report.stopped = `The peer sent an entry that was refused: ${security.reason}`;
        return null;
      }
      const sent = entryOffices(page.entries);
      for (const deferred of ingested.deferred) {
        const office = deferred.needsPrevious ? sent.get(deferred.id) : undefined;
        if (office !== undefined) waiting.add(office);
      }
      // Pages advance the cursor, not the frontier: deferred entries wait in the ledger.
      const advanced = advance(cursor, afterIds, page.entries);
      if (!page.more || !advanced) break;
      reading = reading.filter((office) => !waiting.has(office));
    }
    return waiting;
  };

  if (options.pull !== false) {
    const cursor: Record<string, number> = {};
    for (const [office, head] of Object.entries(theirs)) {
      if (await holdsAll(ledger, head)) continue;
      const have = mine.get(office)?.officeSeq ?? 0;
      cursor[office] = Math.min(have, (forkAt.get(office) ?? Number.POSITIVE_INFINITY) - 1);
    }
    const start = { ...cursor };
    const waiting = await pull(cursor, Object.keys(cursor));
    if (!waiting) return report;
    for (const office of [...waiting].sort()) {
      let after = start[office] ?? 0;
      let still = true;
      for (let gap = 1; still && after > 0; gap *= 2) {
        after = Math.max(0, after - gap);
        const again = await pull({ [office]: after }, [office]);
        if (!again) return report;
        still = again.has(office);
      }
    }
  }

  const ours = await ledger.forks();
  for (const [office, fork] of ours) suspect(office, fork.forkedAt);
  report.forked = [...forkAt.keys()].sort();

  if (options.push !== false) {
    /** Writes one office's entries after `afterSeq`; null if the sync stopped, else whether any wait. */
    const push = async (office: string, afterSeq: number): Promise<boolean | null> => {
      let position: { seq: number; id?: string } = { seq: afterSeq };
      for (;;) {
        const entries = ours.has(office)
          ? await ledger.store.readBranches(office, position.seq, pageSize, position.id)
          : await ledger.store.readOffice(office, position.seq, pageSize);
        const last = entries.at(-1);
        if (!last) return false;
        const written = await peer.write(entries);
        addWrite(report.pushed, written);
        const security = written.rejected.find((r) => r.security);
        if (security) {
          report.stopped = `The peer refused an entry: ${security.reason}`;
          return null;
        }
        if (written.waiting > 0) return true;
        position = { seq: last.officeSeq, id: last.id };
      }
    };

    // Unforked offices first: a forked office's entries may name theirs as parents.
    const offices = [...ledger.frontier()]
      .map(([office, head]) => ({ office, head, fork: forkAt.get(office) }))
      .sort((x, y) => Number(x.fork !== undefined) - Number(y.fork !== undefined));
    for (const { office, head, fork } of offices) {
      const theirHead = theirs[office];
      const after = Math.min(theirHead?.officeSeq ?? 0, (fork ?? Number.POSITIVE_INFINITY) - 1);
      const ourTips = ours.get(office)?.tips ?? [head.id];
      if (fork === undefined ? head.officeSeq <= after : sameTips(ourTips, theirHead)) continue;
      let from = after;
      for (let gap = 1; ; gap *= 2) {
        const waiting = await push(office, from);
        if (waiting === null) return report;
        if (!waiting || from === 0) break;
        from = Math.max(0, from - gap);
      }
    }
  }
  return report;
}

/**
 * The entries this office holds that an office whose frontier is `theirs` lacks, worked out as a
 * sync's push works them out but without asking the other office, as for a relay (ADR-0034): each
 * office's log after the other's head, and every branch of a forked office from before the fork,
 * or from the start when the heads differ and neither side knows where the logs part.
 * `heads` and `forks` are this office's, as of when the caller took them; an unforked office's log
 * is read no further than its head there.
 */
export async function entriesBeyond(
  ledger: Ledger,
  theirs: Frontier,
  options: {
    heads?: ReadonlyMap<string, OfficeHead>;
    forks?: ReadonlyMap<string, LedgerFork>;
    pageSize?: number;
  } = {},
): Promise<SignedEvent[]> {
  const heads = options.heads ?? ledger.frontier();
  const ours = options.forks ?? (await ledger.forks());
  const pageSize = options.pageSize ?? DEFAULT_SYNC_PAGE_SIZE;
  const forkAt = new Map<string, number>();
  const suspect = (office: string, seq: number) =>
    forkAt.set(office, Math.min(seq, forkAt.get(office) ?? seq));
  for (const [office, fork] of ours) suspect(office, fork.forkedAt);
  for (const [office, head] of Object.entries(theirs)) {
    if (head.forkedAt !== undefined) suspect(office, head.forkedAt);
    const differs = await differsAt(ledger, office, head, heads.get(office));
    // Where two logs part is known only to a side that holds both branches. Without an answer
    // to say what still waits, as a sync has, the other office gets the whole log once.
    if (differs !== null) suspect(office, forkAt.has(office) ? differs : 1);
  }

  const lacking: SignedEvent[] = [];
  const offices = [...heads]
    .map(([office, head]) => ({ office, head, fork: forkAt.get(office) }))
    .sort((x, y) => Number(x.fork !== undefined) - Number(y.fork !== undefined));
  for (const { office, head, fork } of offices) {
    const theirHead = theirs[office];
    const after = Math.min(theirHead?.officeSeq ?? 0, (fork ?? Number.POSITIVE_INFINITY) - 1);
    const ourTips = ours.get(office)?.tips ?? [head.id];
    if (fork === undefined ? head.officeSeq <= after : sameTips(ourTips, theirHead)) continue;
    let position: { seq: number; id?: string } = { seq: after };
    for (;;) {
      const page = ours.has(office)
        ? await ledger.store.readBranches(office, position.seq, pageSize, position.id)
        : (await ledger.store.readOffice(office, position.seq, pageSize)).filter(
            (e) => e.officeSeq <= head.officeSeq,
          );
      lacking.push(...page);
      const last = page.at(-1);
      if (!last || page.length < pageSize) break;
      position = { seq: last.officeSeq, id: last.id };
    }
  }
  return lacking;
}

/** Serves this office's ledger to a peer. Transports wrap it on the receiving side. */
export function ledgerPeer(ledger: Ledger): MeshPeer {
  return {
    frontier: async () => toFrontier(ledger.frontier(), await ledger.forks()),
    read: async (from, limit, scope = {}) => {
      const forks = await ledger.store.forks();
      const only = scope.offices ? new Set(scope.offices) : null;
      const entries: SignedEvent[] = [];
      let more = false;
      const heads = [...ledger.frontier()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [office, head] of heads) {
        if (only && !only.has(office)) continue;
        const after = Math.max(0, from[office] ?? 0);
        const fork = forks.get(office);
        const done = fork
          ? fork.highest < after || (fork.highest === after && !scope.afterIds?.[office])
          : head.officeSeq <= after;
        if (done) continue;
        const room = limit - entries.length;
        if (room <= 0) {
          more = true;
          break;
        }
        if (fork) {
          const batch = await ledger.store.readBranches(
            office,
            after,
            room,
            scope.afterIds?.[office],
          );
          entries.push(...batch);
          if (batch.length === room) more = true;
        } else {
          const batch = await ledger.store.readOffice(office, after, room);
          entries.push(...batch);
          if ((batch.at(-1)?.officeSeq ?? after) < head.officeSeq) more = true;
        }
      }
      return { entries, more };
    },
    write: async (entries) => writeResult(await ledger.ingest(entries), entries),
  };
}

export function toFrontier(
  heads: ReadonlyMap<string, OfficeHead>,
  forks: ReadonlyMap<string, LedgerFork> = new Map(),
): Frontier {
  const frontier: Record<string, FrontierHead> = {};
  for (const [office, head] of heads) {
    const fork = forks.get(office);
    frontier[office] = {
      officeSeq: head.officeSeq,
      id: head.id,
      ...(fork && { forkedAt: fork.forkedAt }),
      ...(fork && fork.tips.length <= MESH_TIPS_MAX && { tips: fork.tips }),
    };
  }
  return frontier;
}

/** A write's outcome; `written` narrows `waiting` to those entries, not others the ledger holds. */
export function writeResult(report: IngestReport, written?: readonly unknown[]): WriteResult {
  const ids = written ? new Set(entryOffices(written).keys()) : null;
  return {
    accepted: report.accepted.length,
    duplicates: report.duplicates.length,
    deferred: report.deferred.length,
    waiting: report.deferred.filter((d) => d.needsPrevious && (!ids || ids.has(d.id))).length,
    rejected: report.rejected,
  };
}

/**
 * Where the peer's head differs from this office's log at the same position, if it does. A
 * longer peer log is checked as its entries arrive.
 */
async function differsAt(
  ledger: Ledger,
  office: string,
  theirs: FrontierHead,
  ours: OfficeHead | undefined,
): Promise<number | null> {
  if (!ours || theirs.officeSeq > ours.officeSeq) return null;
  const id =
    theirs.officeSeq === ours.officeSeq
      ? ours.id
      : (await ledger.store.readOffice(office, theirs.officeSeq - 1, 1))[0]?.id;
  return id === undefined || id === theirs.id ? null : theirs.officeSeq;
}

/** Whether this office holds every entry of the office the peer does: the head of each branch. */
async function holdsAll(ledger: Ledger, head: FrontierHead): Promise<boolean> {
  const tips = head.forkedAt === undefined ? [head.id] : head.tips;
  if (!tips) return false;
  return (await ledger.store.getMany(tips)).size === tips.length;
}

function sameTips(ours: readonly string[], theirs: FrontierHead | undefined): boolean {
  if (!theirs) return ours.length === 0;
  const tips = theirs.forkedAt === undefined ? [theirs.id] : theirs.tips;
  if (!tips || tips.length !== ours.length) return false;
  const set = new Set(tips);
  return ours.every((id) => set.has(id));
}

/** The office of each well-formed entry, by id. */
function entryOffices(entries: readonly unknown[]): Map<string, string> {
  const offices = new Map<string, string>();
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, office } = entry as { id?: unknown; office?: unknown };
    if (typeof id === 'string' && typeof office === 'string') offices.set(id, office);
  }
  return offices;
}

/** Moves the cursor past every entry the page claims to hold; false if it did not move. */
function advance(
  cursor: Record<string, number>,
  afterIds: Record<string, string>,
  entries: readonly unknown[],
): boolean {
  let moved = false;
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, office, officeSeq } = entry as {
      id?: unknown;
      office?: unknown;
      officeSeq?: unknown;
    };
    if (typeof id !== 'string' || typeof office !== 'string') continue;
    if (!Number.isSafeInteger(officeSeq)) continue;
    const position = { id, officeSeq: officeSeq as number };
    if (isAfterBranchPosition(position, cursor[office] ?? 0, afterIds[office])) {
      cursor[office] = position.officeSeq;
      afterIds[office] = id;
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

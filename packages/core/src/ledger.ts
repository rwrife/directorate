import {
  ENVELOPE_VERSION,
  type EventDraft,
  type JsonValue,
  needsBoardSignature,
  type SignedEvent,
  type UnsignedEvent,
} from '@directorate/shared';
import type { Clock } from './clock.js';
import type { EventStore, ForkInfo, OfficeHead } from './event-store.js';
import { checkEventIntegrity, signEvent, verifyEventSignature } from './events.js';
import { compareHlc, decodeHlc, encodeHlc, type Hlc, HybridClock } from './hlc.js';
import type { OfficeKeys } from './keys.js';

/** Resolves an office's signing key from the trust list. */
export interface TrustResolver {
  publicKeyFor(office: string): string | undefined;
  /** Called with every entry right after it is stored, so keys introduced by it can be learned. */
  observe?(event: SignedEvent): void;
}

export interface LedgerOptions {
  company: string;
  keys: OfficeKeys;
  /**
   * This office's Board key (ADR-0030). Entries the Board makes are signed with it as well; they
   * take effect only once the company has enrolled the key.
   */
  boardKeys?: OfficeKeys | undefined;
  /** Called with local drafts before they are signed; throws to refuse them, appending none. */
  authorize?: ((drafts: readonly EventDraft[]) => void) | undefined;
  store: EventStore;
  clock: Clock;
  trust: TrustResolver;
  keyEpoch?: number;
  /** Remote entries further than this in the future are deferred. Default 5 minutes. */
  maxDriftMs?: number;
  /** Entries waiting on missing predecessors are kept in memory up to this many. Default 10 000. */
  maxPending?: number;
  /** Called when a subscriber throws. Defaults to rethrowing asynchronously so bugs surface. */
  onListenerError?: (error: unknown) => void;
}

export type EventOrigin = 'local' | 'remote';
export type LedgerListener = (events: readonly SignedEvent[], origin: EventOrigin) => void;

export interface IngestReport {
  /** Everything stored, including `forked` entries. */
  accepted: SignedEvent[];
  /**
   * Entries stored beside their office's chain because the office signed another entry at that
   * sequence number, or descend from one that did (ADR-0030). Every office keeps both branches.
   */
  forked: string[];
  duplicates: string[];
  /**
   * Not accepted yet but may be later (missing predecessors, unknown office, clock drift).
   * `needsPrevious` marks an entry waiting for an earlier entry of its own office that this office
   * does not hold, not even among those waiting with it: whoever sent it holds that office's log
   * further back, or on a branch this office lacks. An entry whose previous entry merely waits for
   * another office's entry is not marked.
   */
  deferred: { id: string; reason: string; needsPrevious?: true }[];
  /** Never acceptable. `security` marks forgery that the Board should see. */
  rejected: { id: string | null; reason: string; security: boolean }[];
}

/** A forked office's log as this office holds it (ADR-0030). */
export interface LedgerFork extends ForkInfo {
  /** The newest entry of each branch, sorted. Offices with the same tips hold the same entries. */
  readonly tips: readonly string[];
}

type Outcome =
  | { status: 'accepted'; forked: boolean }
  | { status: 'duplicate' }
  | { status: 'deferred'; reason: string; needsPrevious?: true }
  | { status: 'rejected'; reason: string; security: boolean };

/**
 * The office's view of the company ledger (docs/MESH.md section 6).
 *
 * Local writes are signed and appended to this office's own log, linking to its previous entry and
 * to the newest heads of other offices it has seen. Entries from other offices are verified before
 * they are stored: integrity, company, trust list signature, per-office chain continuity, causal
 * parents and clock drift. Writes and ingests are serialized.
 *
 * An entry that follows its office's previous entry but not the office's chain, because the office
 * signed another entry at that position or one before it, is a fork. It is kept beside the chain
 * as evidence, so entries that name it as a parent can still be accepted and every office ends up
 * with every branch; the office's entries from the fork on are void (ADR-0030).
 */
export class Ledger {
  readonly company: string;
  readonly #keys: OfficeKeys;
  readonly #boardKeys: OfficeKeys | undefined;
  readonly #authorize: ((drafts: readonly EventDraft[]) => void) | undefined;
  readonly #store: EventStore;
  readonly #clock: Clock;
  readonly #trust: TrustResolver;
  readonly #hlc: HybridClock;
  readonly #keyEpoch: number;
  readonly #maxDriftMs: number;
  readonly #maxPending: number;
  readonly #onListenerError: (error: unknown) => void;
  readonly #heads: Map<string, OfficeHead>;
  readonly #lastReferenced: Map<string, string>;
  readonly #pending = new Map<string, SignedEvent>();
  /** Branch tips of forked offices, dropped whenever that office's log changes. */
  readonly #tips = new Map<string, { forkedAt: number; tips: string[] }>();
  readonly #listeners = new Set<LedgerListener>();
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(
    options: LedgerOptions,
    heads: Map<string, OfficeHead>,
    lastReferenced: Map<string, string>,
    last: Hlc,
  ) {
    this.company = options.company;
    this.#keys = options.keys;
    this.#boardKeys = options.boardKeys;
    this.#authorize = options.authorize;
    this.#store = options.store;
    this.#clock = options.clock;
    this.#trust = options.trust;
    this.#keyEpoch = options.keyEpoch ?? 0;
    this.#maxDriftMs = options.maxDriftMs ?? 5 * 60_000;
    this.#maxPending = options.maxPending ?? 10_000;
    this.#onListenerError =
      options.onListenerError ??
      ((error) =>
        queueMicrotask(() => {
          throw error;
        }));
    this.#heads = heads;
    this.#lastReferenced = lastReferenced;
    this.#hlc = new HybridClock(options.clock, { maxDriftMs: this.#maxDriftMs, last });
  }

  static async open(options: LedgerOptions): Promise<Ledger> {
    const heads = await options.store.frontier();
    let last: Hlc = { wall: 0, logical: 0 };
    for (const head of heads.values()) {
      const hlc = decodeHlc(head.hlc);
      if (compareHlc(hlc, last) > 0) last = hlc;
    }
    const lastReferenced = await findLastReferenced(options.store, options.keys.officeId, heads);
    return new Ledger(options, heads, lastReferenced, last);
  }

  get officeId(): string {
    return this.#keys.officeId;
  }

  /** The public half of this office's Board key, if it has one. */
  get boardKey(): string | null {
    return this.#boardKeys?.publicKey ?? null;
  }

  get store(): EventStore {
    return this.#store;
  }

  /** Heads of every office's log as this office currently sees them. */
  frontier(): ReadonlyMap<string, OfficeHead> {
    return new Map(this.#heads);
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  /**
   * Every office whose log this office holds two entries of at one sequence number (ADR-0030):
   * where it forked and the newest entry of each branch.
   */
  forks(): Promise<Map<string, LedgerFork>> {
    return this.#exclusive(async () => {
      const forks = new Map<string, LedgerFork>();
      for (const [office, info] of await this.#store.forks()) {
        let known = this.#tips.get(office);
        if (known?.forkedAt !== info.forkedAt) {
          known = { forkedAt: info.forkedAt, tips: await branchTips(this.#store, office, info) };
          this.#tips.set(office, known);
        }
        forks.set(office, { ...info, tips: known.tips });
      }
      return forks;
    });
  }

  subscribe(listener: LedgerListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Signs and appends local events atomically, in order. */
  append(drafts: EventDraft | readonly EventDraft[]): Promise<SignedEvent[]> {
    const list = Array.isArray(drafts) ? drafts : [drafts as EventDraft];
    return this.#exclusive(async () => {
      if (list.length === 0) return [];
      this.#authorize?.(list);
      const events: SignedEvent[] = [];
      let head = this.#heads.get(this.officeId);
      const otherParents = this.#unreferencedHeads();
      for (const [index, draft] of list.entries()) {
        const parents = head ? [head.id] : [];
        if (index === 0) parents.push(...otherParents.map(([, id]) => id));
        const unsigned: UnsignedEvent = {
          v: ENVELOPE_VERSION,
          company: this.company,
          office: this.officeId,
          officeSeq: (head?.officeSeq ?? 0) + 1,
          hlc: encodeHlc(this.#hlc.now()),
          parents,
          keyEpoch: this.#keyEpoch,
          type: draft.type,
          actor: draft.actor,
          subject: draft.subject ?? null,
          payload: draft.payload as JsonValue,
          causationId: draft.causationId ?? null,
          correlationId: draft.correlationId ?? null,
          ts: this.#clock.now(),
        };
        const board = needsBoardSignature(draft) ? this.#boardKeys : undefined;
        const event = signEvent(unsigned, this.#keys, board);
        events.push(event);
        head = { officeSeq: event.officeSeq, id: event.id, hlc: event.hlc };
      }
      await this.#store.append(events);
      this.#heads.set(this.officeId, head as OfficeHead);
      this.#tips.delete(this.officeId);
      for (const [office, id] of otherParents) this.#lastReferenced.set(office, id);
      for (const event of events) this.#trust.observe?.(event);
      this.#emit(events, 'local');
      return events;
    });
  }

  /**
   * Verifies and stores entries received from other offices. Accepts them in any order: entries
   * waiting on a predecessor are held in memory and retried on every later ingest.
   */
  ingest(inputs: readonly unknown[]): Promise<IngestReport> {
    return this.#exclusive(async () => {
      const report: IngestReport = {
        accepted: [],
        forked: [],
        duplicates: [],
        deferred: [],
        rejected: [],
      };
      const candidates = new Map(this.#pending);
      this.#pending.clear();

      for (const input of inputs) {
        const checked = this.#precheck(input);
        if ('reason' in checked) report.rejected.push(checked);
        else if (!candidates.has(checked.id)) candidates.set(checked.id, checked);
      }

      const deferredReasons = new Map<string, { reason: string; needsPrevious?: true }>();
      let progress = true;
      while (progress && candidates.size > 0) {
        progress = false;
        const ordered = [...candidates.values()].sort((a, b) =>
          a.office < b.office ? -1 : a.office > b.office ? 1 : a.officeSeq - b.officeSeq,
        );
        for (const event of ordered) {
          const outcome = await this.#tryAccept(event);
          if (outcome.status === 'deferred') {
            const { status: _, ...why } = outcome;
            deferredReasons.set(event.id, why);
            continue;
          }
          candidates.delete(event.id);
          deferredReasons.delete(event.id);
          if (outcome.status === 'accepted') {
            report.accepted.push(event);
            if (outcome.forked) report.forked.push(event.id);
            progress = true;
          } else if (outcome.status === 'duplicate') {
            report.duplicates.push(event.id);
          } else {
            report.rejected.push({
              id: event.id,
              reason: outcome.reason,
              security: outcome.security,
            });
          }
        }
      }

      const needsPrevious = lacksPrevious(candidates, deferredReasons);
      for (const event of candidates.values()) {
        const { reason } = deferredReasons.get(event.id) ?? { reason: 'deferred' };
        report.deferred.push({
          id: event.id,
          reason,
          ...(needsPrevious.has(event.id) && { needsPrevious: true as const }),
        });
        if (this.#pending.size < this.#maxPending) this.#pending.set(event.id, event);
      }
      if (report.accepted.length > 0) this.#emit(report.accepted, 'remote');
      return report;
    });
  }

  #precheck(
    input: unknown,
  ): SignedEvent | { id: string | null; reason: string; security: boolean } {
    const rawId =
      typeof input === 'object' &&
      input !== null &&
      typeof (input as { id?: unknown }).id === 'string'
        ? (input as { id: string }).id
        : null;
    const integrity = checkEventIntegrity(input);
    if (!integrity.ok) return { id: rawId, reason: integrity.reason, security: false };
    const event = integrity.event;
    if (event.company !== this.company) {
      return { id: event.id, reason: `Entry belongs to company ${event.company}`, security: false };
    }
    return event;
  }

  async #tryAccept(event: SignedEvent): Promise<Outcome> {
    const publicKey = this.#trust.publicKeyFor(event.office);
    if (!publicKey) return { status: 'deferred', reason: `Unknown office ${event.office}` };
    if (!verifyEventSignature(event, publicKey)) {
      return { status: 'rejected', reason: 'Invalid signature', security: true };
    }
    if (await this.#store.get(event.id)) return { status: 'duplicate' };

    // An office's first entry has no previous entry; every later one names it first.
    const seq = event.officeSeq;
    const own = seq > 1 ? event.parents[0] : undefined;
    const crossParents = seq > 1 ? event.parents.slice(1) : event.parents;
    if (seq > 1 && own === undefined) {
      return {
        status: 'rejected',
        reason: 'First parent must be the previous entry of the same office',
        security: true,
      };
    }
    const parents = await this.#store.getMany(event.parents);
    if (own !== undefined) {
      const previous = parents.get(own);
      if (!previous) {
        return {
          status: 'deferred',
          reason: `Waiting for ${event.office} sequence ${seq - 1}`,
          needsPrevious: true,
        };
      }
      if (previous.office !== event.office || previous.officeSeq !== seq - 1) {
        return {
          status: 'rejected',
          reason: 'First parent must be the previous entry of the same office',
          security: true,
        };
      }
    }
    const missing = crossParents.filter((id) => !parents.has(id));
    if (missing.length > 0) {
      return { status: 'deferred', reason: `Missing ${missing.length} parent entries` };
    }
    for (const id of crossParents) {
      if ((parents.get(id) as SignedEvent).office === event.office) {
        return {
          status: 'rejected',
          reason: 'Only the previous entry of the same office may be an own parent',
          security: false,
        };
      }
    }
    for (const parent of parents.values()) {
      if (parent.hlc >= event.hlc) {
        return {
          status: 'rejected',
          reason: 'Entry is not later than its parents',
          security: false,
        };
      }
    }

    const remote = decodeHlc(event.hlc);
    if (remote.wall - this.#clock.now() > this.#maxDriftMs) {
      return { status: 'deferred', reason: 'Timestamp is too far in the future' };
    }

    const head = this.#heads.get(event.office);
    const headSeq = head?.officeSeq ?? 0;
    const continues = seq === headSeq + 1 && (own === undefined || own === head?.id);
    if (continues) {
      await this.#store.append([event]);
      this.#heads.set(event.office, { officeSeq: seq, id: event.id, hlc: event.hlc });
    } else {
      await this.#store.appendEvidence([event]);
    }
    this.#tips.delete(event.office);
    this.#hlc.receive(remote);
    this.#trust.observe?.(event);
    return { status: 'accepted', forked: !continues };
  }

  #unreferencedHeads(): [string, string][] {
    const result: [string, string][] = [];
    for (const [office, head] of this.#heads) {
      if (office !== this.officeId && this.#lastReferenced.get(office) !== head.id) {
        result.push([office, head.id]);
      }
    }
    return result.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  #emit(events: readonly SignedEvent[], origin: EventOrigin): void {
    for (const listener of this.#listeners) {
      try {
        listener(events, origin);
      } catch (error) {
        this.#onListenerError(error);
      }
    }
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

/** How far back to look for this office's newest link to each other office after a restart. */
const REFERENCE_SCAN_LIMIT = 256;

/**
 * Rebuilds which head of each other office this office last linked to, by walking its own chain
 * back from the head. Offices not found within the limit are simply linked again on the next write.
 */
async function findLastReferenced(
  store: EventStore,
  officeId: string,
  heads: ReadonlyMap<string, OfficeHead>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const others = [...heads.keys()].filter((office) => office !== officeId).length;
  let cursor = heads.get(officeId)?.id;
  for (let i = 0; i < REFERENCE_SCAN_LIMIT && cursor && found.size < others; i++) {
    const event = await store.get(cursor);
    if (!event) break;
    const cross = event.officeSeq > 1 ? event.parents.slice(1) : event.parents;
    for (const parent of (await store.getMany(cross)).values()) {
      if (!found.has(parent.office)) found.set(parent.office, parent.id);
    }
    cursor = event.officeSeq > 1 ? event.parents[0] : undefined;
  }
  return found;
}

/** The entries of a forked office that no later entry of it follows, one per branch. */
async function branchTips(store: EventStore, office: string, fork: ForkInfo): Promise<string[]> {
  const tips = new Set<string>();
  let position: { seq: number; id?: string } = { seq: fork.forkedAt - 1 };
  for (;;) {
    const page = await store.readBranches(office, position.seq, 1000, position.id);
    for (const event of page) {
      tips.add(event.id);
      if (event.officeSeq > 1) tips.delete(event.parents[0] as string);
    }
    const last = page.at(-1);
    if (!last) break;
    position = { seq: last.officeSeq, id: last.id };
  }
  return [...tips].sort();
}

/**
 * The waiting entries that lack an earlier entry of their own office: those whose chain of
 * previous entries, followed through the other waiting entries, ends at one missing its previous
 * entry. A chain that ends at an entry waiting on another office's entry lacks nothing of its own.
 */
function lacksPrevious(
  waiting: ReadonlyMap<string, SignedEvent>,
  reasons: ReadonlyMap<string, { needsPrevious?: true }>,
): Set<string> {
  const known = new Map<string, boolean>();
  for (const start of waiting.values()) {
    const chain: string[] = [];
    let event: SignedEvent | undefined = start;
    let lacks = false;
    while (event) {
      const settled = known.get(event.id);
      if (settled !== undefined) {
        lacks = settled;
        break;
      }
      chain.push(event.id);
      const id: string | undefined = event.officeSeq > 1 ? event.parents[0] : undefined;
      const previous: SignedEvent | undefined = id === undefined ? undefined : waiting.get(id);
      // Sequence numbers fall along the chain, so it ends.
      if (previous?.office !== event.office || previous.officeSeq !== event.officeSeq - 1) {
        lacks = reasons.get(event.id)?.needsPrevious === true;
        break;
      }
      event = previous;
    }
    for (const id of chain) known.set(id, lacks);
  }
  return new Set([...known].filter(([, lacks]) => lacks).map(([id]) => id));
}

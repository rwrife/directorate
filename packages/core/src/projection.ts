import type { SignedEvent } from '@directorate/shared';
import type { EventStore, OrderCursor } from './event-store.js';
import { compareEventOrder } from './events.js';
import type { Ledger } from './ledger.js';

/**
 * A deterministic fold over the ledger in global order (docs/MESH.md section 6.3). `apply` must be
 * pure and must not mutate `state`: the runner keeps earlier states as snapshots to rewind to.
 */
export interface Projection<S> {
  readonly name: string;
  initial(): S;
  apply(state: S, event: SignedEvent): S;
  /**
   * Records an entry the runner's judge found void, instead of applying it. Without it a void
   * entry leaves the state unchanged.
   */
  void?(state: S, event: SignedEvent, reason: string): S;
}

/**
 * Decides which entries are void before a projection sees them, from facts that can sort after
 * the entry they void, such as a revocation reaching back over a revoked office's entries
 * (ADR-0030).
 */
export interface Judge {
  /**
   * Learns from entries just stored, or from the whole store the first time. Returns the earliest
   * entry whose verdict changed, if any, so the runner can rewind before it.
   */
  refresh(stored: readonly SignedEvent[]): Promise<OrderCursor | null>;
  /** Why an entry is void, or null if it may take effect. */
  verdict(event: SignedEvent): string | null;
}

export interface ProjectionRunnerOptions {
  /** Keep a snapshot every this many entries. Default 256. */
  snapshotEvery?: number;
  /** Snapshots kept; rewinding past the oldest rebuilds from scratch. Default 32. */
  maxSnapshots?: number;
  /** Entries read from the store at a time. Default 500. */
  pageSize?: number;
  /** Decides which entries are void. Without one every entry is applied. */
  judge?: Judge;
}

export interface ProjectionStats {
  /** Times a late entry sorted before the current position. */
  rewinds: number;
  /** Entries undone by rewinds and applied again. */
  replayed: number;
}

interface Snapshot<S> {
  cursor: OrderCursor;
  state: S;
  applied: number;
}

const RECENT_LIMIT = 10_000;

/**
 * Keeps a projection's state current with an event store. When entries arrive that sort before the
 * entries already applied, which happens whenever another office's entries are late, it rewinds to
 * the newest snapshot before them and replays. Every office therefore computes the same state from
 * the same entries, whatever order they arrived in.
 */
export class ProjectionRunner<S> {
  readonly projection: Projection<S>;
  readonly #store: EventStore;
  readonly #snapshotEvery: number;
  readonly #maxSnapshots: number;
  readonly #pageSize: number;
  readonly #judge: Judge | undefined;
  #state: S;
  #cursor: OrderCursor | null = null;
  #applied = 0;
  #snapshots: Snapshot<S>[] = [];
  /** Ids applied lately, so entries already folded in are not mistaken for late ones. */
  readonly #recent = new Set<string>();
  readonly #stats: ProjectionStats = { rewinds: 0, replayed: 0 };
  #queue: Promise<unknown> = Promise.resolve();

  constructor(store: EventStore, projection: Projection<S>, options: ProjectionRunnerOptions = {}) {
    this.#store = store;
    this.projection = projection;
    this.#snapshotEvery = positive(options.snapshotEvery ?? 256, 'snapshotEvery');
    this.#maxSnapshots = positive(options.maxSnapshots ?? 32, 'maxSnapshots');
    this.#pageSize = positive(options.pageSize ?? 500, 'pageSize');
    this.#judge = options.judge;
    this.#state = projection.initial();
  }

  get state(): S {
    return this.#state;
  }

  /** The last entry applied, in global order. */
  get position(): OrderCursor | null {
    return this.#cursor;
  }

  /** Entries folded into the current state. */
  get applied(): number {
    return this.#applied;
  }

  get stats(): Readonly<ProjectionStats> {
    return { ...this.#stats };
  }

  /**
   * Applies every stored entry past the current position. Pass the entries stored since the last
   * update so the runner can rewind if any of them sorts earlier.
   */
  update(stored: readonly SignedEvent[] = []): Promise<S> {
    return this.#exclusive(async () => {
      const late = this.#earliestLate(stored);
      const changed = this.#judge ? await this.#judge.refresh(stored) : null;
      const cursor = this.#cursor;
      const rejudged =
        changed && cursor && compareEventOrder(changed, cursor) <= 0 ? changed : null;
      const earliest =
        late && rejudged
          ? compareEventOrder(late, rejudged) <= 0
            ? late
            : rejudged
          : (late ?? rejudged);
      if (earliest) this.#rewindBefore(earliest);
      await this.#catchUp();
      return this.#state;
    });
  }

  /** Discards all state and folds the whole store again. */
  rebuild(): Promise<S> {
    return this.#exclusive(async () => {
      if (this.#judge) await this.#judge.refresh([]);
      this.#reset();
      await this.#catchUp();
      return this.#state;
    });
  }

  /** Catches up, then updates after every ledger write or sync. Returns a function that stops following. */
  follow(ledger: Ledger, onError: (error: unknown) => void = rethrowLater): () => void {
    const unsubscribe = ledger.subscribe((events) => {
      this.update(events).catch(onError);
    });
    this.update().catch(onError);
    return unsubscribe;
  }

  /** Resolves once queued updates have finished. */
  async idle(): Promise<void> {
    let queue: Promise<unknown>;
    do {
      queue = this.#queue;
      await queue;
    } while (queue !== this.#queue);
  }

  #earliestLate(stored: readonly SignedEvent[]): SignedEvent | undefined {
    const cursor = this.#cursor;
    if (!cursor) return undefined;
    let earliest: SignedEvent | undefined;
    for (const event of stored) {
      if (compareEventOrder(event, cursor) >= 0 || this.#recent.has(event.id)) continue;
      if (!earliest || compareEventOrder(event, earliest) < 0) earliest = event;
    }
    return earliest;
  }

  #rewindBefore(event: OrderCursor): void {
    while (this.#snapshots.length > 0) {
      const last = this.#snapshots.at(-1) as Snapshot<S>;
      if (compareEventOrder(last.cursor, event) < 0) break;
      this.#snapshots.pop();
    }
    const before = this.#applied;
    const snapshot = this.#snapshots.at(-1);
    if (snapshot) {
      this.#state = snapshot.state;
      this.#cursor = snapshot.cursor;
      this.#applied = snapshot.applied;
    } else {
      this.#reset();
    }
    this.#recent.clear();
    this.#stats.rewinds++;
    this.#stats.replayed += before - this.#applied;
  }

  async #catchUp(): Promise<void> {
    for (;;) {
      const page = await this.#store.readOrdered(this.#cursor, this.#pageSize);
      for (const event of page) {
        const reason = this.#judge?.verdict(event) ?? null;
        if (reason === null) this.#state = this.projection.apply(this.#state, event);
        else if (this.projection.void)
          this.#state = this.projection.void(this.#state, event, reason);
        this.#cursor = {
          hlc: event.hlc,
          office: event.office,
          officeSeq: event.officeSeq,
          id: event.id,
        };
        this.#applied++;
        this.#remember(event.id);
        if (this.#applied % this.#snapshotEvery === 0) {
          this.#snapshots.push({
            cursor: this.#cursor,
            state: this.#state,
            applied: this.#applied,
          });
          if (this.#snapshots.length > this.#maxSnapshots) this.#snapshots.shift();
        }
      }
      if (page.length < this.#pageSize) return;
    }
  }

  #remember(id: string): void {
    this.#recent.add(id);
    if (this.#recent.size > RECENT_LIMIT) {
      const oldest = this.#recent.values().next().value;
      if (oldest !== undefined) this.#recent.delete(oldest);
    }
  }

  #reset(): void {
    this.#state = this.projection.initial();
    this.#cursor = null;
    this.#applied = 0;
    this.#snapshots = [];
    this.#recent.clear();
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

function positive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function rethrowLater(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

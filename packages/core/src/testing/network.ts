import { EVENT_TYPES, type EventDraft, type IdSource, type SignedEvent } from '@directorate/shared';
import { VirtualClock } from '../clock.js';
import { type CompanyLedger, foundCompany, openCompany } from '../company.js';
import { type CompanyModel, companyModelRunner } from '../company-model.js';
import type { KeyDirectory } from '../key-directory.js';
import type { OfficeKeys } from '../keys.js';
import type { Ledger } from '../ledger.js';
import { MemoryEventStore } from '../memory-event-store.js';
import { type BoxKeys, generateBoxKeys } from '../mesh-message.js';
import type { ProjectionRunner } from '../projection.js';
import { emptyRelayMemory, type RelayMemory, type RelayReport, runRelayRound } from '../relay.js';
import {
  type Frontier,
  ledgerPeer,
  type MeshPeer,
  type ReadScope,
  type SyncCursor,
  type SyncPage,
  type SyncReport,
  syncWith,
  type WriteResult,
} from '../sync.js';
import { TEST_EPOCH_MS, testBoardKeys, testOfficeKeys } from './fixtures.js';
import { MemoryRelay } from './relay.js';

/** Small, fast, seedable PRNG (mulberry32) so simulations are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface SimulatedOffice {
  readonly index: number;
  readonly name: string;
  readonly keys: OfficeKeys;
  /** Its Board key, enrolled when the network is made, if it has one (ADR-0030). */
  readonly boardKeys: OfficeKeys | null;
  /** Its box keys, which relay bundles are sealed to (ADR-0034). */
  readonly box: BoxKeys;
  /** What it remembers between rounds with the relay, and the box keys it has learned. */
  readonly relay: { readonly memory: RelayMemory; readonly boxKeys: Map<string, string> };
  readonly clock: VirtualClock;
  readonly store: MemoryEventStore;
  readonly ledger: Ledger;
  readonly directory: KeyDirectory;
  readonly runner: ProjectionRunner<CompanyModel>;
}

export interface NetworkOptions {
  /** Number of offices, all enrolled by the first. Default 3. */
  offices?: number;
  /**
   * How many offices, from the first, are Board devices (ADR-0030). Default all of them. With 0,
   * the company is one made before Board keys.
   */
  boards?: number;
  seed?: number;
  /** Per-office clock offset from the shared start time, in ms. */
  skewMs?: readonly number[];
}

/** What goes wrong on a link between two offices. Every fault is drawn from the network's seed. */
export interface LinkFaults {
  /** Deliver each page's entries in random order. Default true. */
  shuffle?: boolean;
  /** Probability of losing each entry in transit. Default 0. */
  dropRate?: number;
  /** Probability of delivering each entry twice. Default 0. */
  duplicateRate?: number;
  /** Probability that a call fails, losing its request or its reply. Default 0. */
  interruptRate?: number;
  /** Entries per page. Default 500. */
  pageSize?: number;
}

/** A call on a simulated link failed, as when a connection drops mid-sync. */
export class LinkInterruptedError extends Error {
  constructor() {
    super('The link dropped');
    this.name = 'LinkInterruptedError';
  }
}

/**
 * An in-memory mesh of offices for convergence tests (docs/MESH.md section 16). Each office has
 * its own store, ledger, clock and company projection. Entries move only when a test syncs two
 * offices, through the real sync engine over a link that can reorder, drop, duplicate and
 * interrupt, so delivery order, loss, partitions and clock skew are all under the test's control.
 */
export class SimulatedNetwork {
  readonly company: string;
  readonly offices: readonly SimulatedOffice[];
  readonly random: () => number;
  /** Syncs a dropped link cut short. */
  interruptions = 0;
  /** A relay every office can push to and fetch from, unless it is in `offRelay` (ADR-0034). */
  readonly relay = new MemoryRelay();
  /** Offices that cannot reach the relay. */
  readonly offRelay = new Set<number>();
  #groups: number[] | null = null;

  private constructor(company: string, offices: SimulatedOffice[], random: () => number) {
    this.company = company;
    this.offices = offices;
    this.random = random;
  }

  static async create(options: NetworkOptions = {}): Promise<SimulatedNetwork> {
    const count = options.offices ?? 3;
    if (!Number.isInteger(count) || count < 1)
      throw new RangeError('A network needs at least one office');
    const random = seededRandom(options.seed ?? 1);
    const keys = Array.from({ length: count }, (_, i) => testOfficeKeys(i + 1));
    const boards = options.boards ?? count;
    const boardKeys = keys.map((_, i) => (i < boards ? testBoardKeys(i + 1) : null));
    const clocks = keys.map((_, i) => new VirtualClock(TEST_EPOCH_MS + (options.skewMs?.[i] ?? 0)));
    const founderKeys = keys[0] as OfficeKeys;
    const founderClock = clocks[0] as VirtualClock;
    const ids: IdSource = {
      now: () => founderClock.now(),
      randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256)),
    };

    const offices: SimulatedOffice[] = [];
    const add = (index: number, opened: CompanyLedger, store: MemoryEventStore): void => {
      const runner = companyModelRunner(store, { snapshotEvery: 8 });
      runner.follow(opened.ledger);
      offices.push({
        index,
        name: `office-${index + 1}`,
        keys: keys[index] as OfficeKeys,
        boardKeys: boardKeys[index] ?? null,
        box: generateBoxKeys(),
        relay: { memory: emptyRelayMemory(), boxKeys: new Map() },
        clock: clocks[index] as VirtualClock,
        store,
        ledger: opened.ledger,
        directory: opened.directory,
        runner,
      });
    };

    const founderStore = new MemoryEventStore();
    const founded = await foundCompany({
      keys: founderKeys,
      boardKeys: boardKeys[0] ?? undefined,
      store: founderStore,
      clock: founderClock,
      name: 'Simulated Studio',
      slug: 'simulated-studio',
      officeName: 'office-1',
      ids,
    });
    add(0, founded, founderStore);
    for (let i = 1; i < count; i++) {
      const store = new MemoryEventStore();
      const opened = await openCompany({
        keys: keys[i] as OfficeKeys,
        boardKeys: boardKeys[i] ?? undefined,
        store,
        clock: clocks[i] as VirtualClock,
        company: founded.company,
        bootstrap: [{ office: founderKeys.officeId, publicKey: founderKeys.publicKey }],
      });
      add(i, opened, store);
    }

    const network = new SimulatedNetwork(founded.company, offices, random);
    for (const office of offices.slice(1)) {
      await network.append(0, {
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        subject: office.keys.officeId,
        payload: {
          office: office.keys.officeId,
          publicKey: office.keys.publicKey,
          name: office.name,
        },
      });
    }
    for (const office of offices.slice(1)) {
      if (!office.boardKeys) continue;
      await network.append(0, {
        type: EVENT_TYPES.boardEnrolled,
        actor: 'board',
        subject: office.keys.officeId,
        payload: {
          key: office.boardKeys.publicKey,
          office: office.keys.officeId,
          name: office.name,
        },
      });
    }
    await network.syncAll();
    return network;
  }

  office(index: number): SimulatedOffice {
    const office = this.offices[index];
    if (!office) throw new RangeError(`No office ${index}`);
    return office;
  }

  /** Every entry an office holds, as a backup taken now would. */
  async backup(index: number): Promise<SignedEvent[]> {
    const stored = await this.office(index).store.readSince(0, Number.MAX_SAFE_INTEGER);
    return stored.map((s) => s.event);
  }

  /**
   * Starts a second device with an office's keys from a backup, as when someone restores one while
   * the original still runs: both write on, so the office's log forks (ADR-0030). It joins the
   * network as a new office, named after the original, and can reach every other.
   */
  async restore(index: number, backup: readonly SignedEvent[]): Promise<SimulatedOffice> {
    const original = this.office(index);
    const founder = this.office(0).keys;
    const store = new MemoryEventStore();
    const clock = new VirtualClock(original.clock.now());
    const opened = await openCompany({
      keys: original.keys,
      boardKeys: original.boardKeys ?? undefined,
      store,
      clock,
      company: this.company,
      bootstrap: [{ office: founder.officeId, publicKey: founder.publicKey }],
    });
    const runner = companyModelRunner(store, { snapshotEvery: 8 });
    runner.follow(opened.ledger);
    const report = await opened.ledger.ingest(backup);
    if (report.accepted.length !== backup.length) throw new Error('The backup did not restore');
    await runner.idle();
    const office: SimulatedOffice = {
      index: this.offices.length,
      name: `${original.name} (restored)`,
      keys: original.keys,
      boardKeys: original.boardKeys,
      box: original.box,
      relay: { memory: emptyRelayMemory(), boxKeys: new Map() },
      clock,
      store,
      ledger: opened.ledger,
      directory: opened.directory,
      runner,
    };
    (this.offices as SimulatedOffice[]).push(office);
    this.#groups?.push(-1 - office.index);
    return office;
  }

  /** Writes at one office and waits for its projection. */
  async append(index: number, drafts: EventDraft | readonly EventDraft[]): Promise<SignedEvent[]> {
    const office = this.office(index);
    const events = await office.ledger.append(drafts);
    await office.runner.idle();
    return events;
  }

  /** Splits the network: offices can only reach offices in the same group. Unlisted offices are isolated. */
  partition(...groups: readonly number[][]): void {
    const assignment = this.offices.map((_, i) => -1 - i);
    groups.forEach((group, g) => {
      for (const index of group) assignment[index] = g;
    });
    this.#groups = assignment;
  }

  heal(): void {
    this.#groups = null;
  }

  canReach(from: number, to: number): boolean {
    return this.#groups === null || this.#groups[from] === this.#groups[to];
  }

  /** The link `to` uses to reach `from`'s ledger. */
  link(from: number, faults: LinkFaults = {}): MeshPeer {
    const inner = ledgerPeer(this.office(from).ledger);
    // Half the interruptions lose the request, half lose the reply after the peer acted on it.
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
      const roll = this.random();
      const rate = faults.interruptRate ?? 0;
      if (roll < rate / 2) throw new LinkInterruptedError();
      const result = await run();
      if (roll < rate) throw new LinkInterruptedError();
      return result;
    };
    const mangle = <T>(entries: readonly T[]): T[] => {
      const out: T[] = [];
      for (const entry of entries) {
        if (this.random() < (faults.dropRate ?? 0)) continue;
        out.push(entry);
        if (this.random() < (faults.duplicateRate ?? 0)) out.push(entry);
      }
      if (faults.shuffle ?? true) this.#shuffle(out);
      return out;
    };
    return {
      frontier: (): Promise<Frontier> => call(() => inner.frontier()),
      read: (cursor: SyncCursor, limit: number, scope?: ReadScope): Promise<SyncPage> =>
        call(async () => {
          const page = await inner.read(cursor, limit, scope);
          return { entries: mangle(page.entries), more: page.more };
        }),
      write: (entries: readonly SignedEvent[]): Promise<WriteResult> =>
        call(() => inner.write(mangle(entries))),
    };
  }

  /**
   * One sync between two offices, `to` taking what `from` has and, unless `oneWay`, giving back
   * what `from` lacks. Returns null if they cannot reach each other or the link dropped.
   */
  async sync(
    to: number,
    from: number,
    faults: LinkFaults & { oneWay?: boolean } = {},
  ): Promise<SyncReport | null> {
    if (from === to || !this.canReach(from, to)) return null;
    try {
      return await syncWith(this.office(to).ledger, this.link(from, faults), {
        ...(faults.pageSize === undefined ? {} : { pageSize: faults.pageSize }),
        push: !faults.oneWay,
      });
    } catch (error) {
      if (error instanceof LinkInterruptedError) {
        this.interruptions++;
        return null;
      }
      throw error;
    } finally {
      await Promise.all([this.office(to).runner.idle(), this.office(from).runner.idle()]);
    }
  }

  /**
   * One round of an office with the relay: it takes what is sealed to it and pushes what others
   * lack. Returns null if it cannot reach the relay.
   */
  async relayRound(
    index: number,
    options: { bundleSize?: number; compactAt?: number } = {},
  ): Promise<RelayReport | null> {
    if (this.offRelay.has(index)) return null;
    const office = this.office(index);
    try {
      return await runRelayRound({
        ledger: office.ledger,
        keys: office.keys,
        box: office.box,
        store: this.relay.store(office.keys.officeId),
        memory: office.relay.memory,
        boxKeys: office.relay.boxKeys,
        offices: () => office.runner.state.offices,
        idle: () => office.runner.idle(),
        now: office.clock.now(),
        ...options,
      });
    } finally {
      await office.runner.idle();
    }
  }

  /** Sends `to` the entries `from` has that `to` lacks. Returns null if they cannot reach each other. */
  deliver(from: number, to: number, faults: LinkFaults = {}): Promise<SyncReport | null> {
    return this.sync(to, from, { ...faults, oneWay: true });
  }

  /** One sync between a random pair of offices. */
  async gossip(faults: LinkFaults = {}): Promise<SyncReport | null> {
    if (this.offices.length < 2) return null;
    const from = Math.floor(this.random() * this.offices.length);
    const to =
      (from + 1 + Math.floor(this.random() * (this.offices.length - 1))) % this.offices.length;
    return this.sync(to, from, faults);
  }

  /** Syncs every reachable pair, without faults, until nothing new is accepted. */
  async syncAll(faults: Pick<LinkFaults, 'shuffle' | 'pageSize'> = {}): Promise<void> {
    for (let round = 0; round < 100; round++) {
      let accepted = 0;
      for (const to of this.offices) {
        for (const from of this.offices) {
          const report = await this.sync(to.index, from.index, faults);
          if (report?.stopped) throw new Error(`Sync stopped: ${report.stopped}`);
          accepted += (report?.pulled.accepted ?? 0) + (report?.pushed.accepted ?? 0);
        }
      }
      if (accepted === 0) return;
    }
    throw new Error('The network did not settle');
  }

  #shuffle<T>(items: T[]): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [items[i], items[j]] = [items[j] as T, items[i] as T];
    }
  }
}

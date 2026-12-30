import { EVENT_TYPES, type EventDraft, type IdSource, type SignedEvent } from '@directorate/shared';
import { VirtualClock } from '../clock.js';
import {
  type CompanyLedger,
  type CompanyState,
  companyProjection,
  foundCompany,
  openCompany,
} from '../company.js';
import type { KeyDirectory } from '../key-directory.js';
import type { OfficeKeys } from '../keys.js';
import type { IngestReport, Ledger } from '../ledger.js';
import { MemoryEventStore } from '../memory-event-store.js';
import { ProjectionRunner } from '../projection.js';
import { TEST_EPOCH_MS, testOfficeKeys } from './fixtures.js';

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
  readonly clock: VirtualClock;
  readonly store: MemoryEventStore;
  readonly ledger: Ledger;
  readonly directory: KeyDirectory;
  readonly runner: ProjectionRunner<CompanyState>;
}

export interface NetworkOptions {
  /** Number of offices, all enrolled by the first. Default 3. */
  offices?: number;
  seed?: number;
  /** Per-office clock offset from the shared start time, in ms. */
  skewMs?: readonly number[];
}

export interface DeliveryOptions {
  /** Deliver entries in random order. Default true. */
  shuffle?: boolean;
  /** Probability of losing each entry in transit. Default 0. */
  dropRate?: number;
}

/**
 * An in-memory mesh of offices for convergence tests (docs/MESH.md section 16). Each office has
 * its own store, ledger, clock and company projection; entries move only when a test delivers
 * them, so delivery order, loss, partitions and clock skew are all under the test's control.
 */
export class SimulatedNetwork {
  readonly company: string;
  readonly offices: readonly SimulatedOffice[];
  readonly random: () => number;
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
    const clocks = keys.map((_, i) => new VirtualClock(TEST_EPOCH_MS + (options.skewMs?.[i] ?? 0)));
    const founderKeys = keys[0] as OfficeKeys;
    const founderClock = clocks[0] as VirtualClock;
    const ids: IdSource = {
      now: () => founderClock.now(),
      randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256)),
    };

    const offices: SimulatedOffice[] = [];
    const add = (index: number, opened: CompanyLedger, store: MemoryEventStore): void => {
      const runner = new ProjectionRunner(store, companyProjection, { snapshotEvery: 8 });
      runner.follow(opened.ledger);
      offices.push({
        index,
        name: `office-${index + 1}`,
        keys: keys[index] as OfficeKeys,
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
    await network.syncAll();
    return network;
  }

  office(index: number): SimulatedOffice {
    const office = this.offices[index];
    if (!office) throw new RangeError(`No office ${index}`);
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

  /** Sends `to` the entries `from` has that `to` lacks. Returns null if they cannot reach each other. */
  async deliver(
    from: number,
    to: number,
    options: DeliveryOptions = {},
  ): Promise<IngestReport | null> {
    if (from === to || !this.canReach(from, to)) return null;
    const source = this.office(from);
    const target = this.office(to);
    const known = target.ledger.frontier();
    let entries: SignedEvent[] = [];
    for (const [office, head] of source.ledger.frontier()) {
      const after = known.get(office)?.officeSeq ?? 0;
      if (head.officeSeq > after) {
        entries.push(...(await source.store.readOffice(office, after, head.officeSeq - after)));
      }
    }
    const dropRate = options.dropRate ?? 0;
    if (dropRate > 0) entries = entries.filter(() => this.random() >= dropRate);
    if (options.shuffle ?? true) this.#shuffle(entries);
    const report = await target.ledger.ingest(entries);
    await target.runner.idle();
    return report;
  }

  /** One delivery between a random pair of offices. */
  async gossip(options: DeliveryOptions = {}): Promise<IngestReport | null> {
    if (this.offices.length < 2) return null;
    const from = Math.floor(this.random() * this.offices.length);
    const to =
      (from + 1 + Math.floor(this.random() * (this.offices.length - 1))) % this.offices.length;
    return this.deliver(from, to, options);
  }

  /** Delivers between every reachable pair until nothing new is accepted. */
  async syncAll(options: Omit<DeliveryOptions, 'dropRate'> = {}): Promise<void> {
    for (let round = 0; round < 100; round++) {
      let accepted = 0;
      for (const from of this.offices) {
        for (const to of this.offices) {
          const report = await this.deliver(from.index, to.index, options);
          accepted += report?.accepted.length ?? 0;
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

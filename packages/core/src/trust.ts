import { EVENT_TYPES, type SignedEvent } from '@directorate/shared';
import { inCausalPast, newestInPast } from './causal.js';
import { type CompanyState, companyProjection } from './company.js';
import type { EventStore, OrderCursor } from './event-store.js';
import { compareEventOrder } from './events.js';
import type { Judge } from './projection.js';

/** The entries that enroll and remove offices: the trust facts of ADR-0030. */
const TRUST_FACTS: ReadonlySet<string> = new Set([
  EVENT_TYPES.companyCreated,
  EVENT_TYPES.officeEnrolled,
  EVENT_TYPES.officeRevoked,
  EVENT_TYPES.officeRetired,
]);

export function isTrustFact(event: Pick<SignedEvent, 'type'>): boolean {
  return TRUST_FACTS.has(event.type);
}

/** Which of an office's entries may take effect, by sequence number. */
export interface OfficeRange {
  readonly name: string;
  /** Its first entry with its enrollment in its causal past; Infinity until it writes one. */
  readonly from: number;
  /** Its last entry within the frontier of its removal; Infinity while it is not removed. */
  readonly through: number;
  /** Its lowest sequence number with two entries, from which none count; Infinity unless forked. */
  readonly forkedAt: number;
  readonly removal: 'revoked' | 'retired' | null;
}

const PAGE = 1000;

/**
 * Decides trust between offices in two passes (ADR-0030), from the entries in a store whatever
 * order they arrived in.
 *
 * 1. Trust facts, in fold order. A fact is void if its author's enrollment is not in its causal
 *    past; otherwise the company projection judges it against the facts accepted before it. A
 *    removal that sorts later voids none of the facts before it.
 * 2. Every other entry, against the accepted facts wherever they sort. An office's entries count
 *    from its first one with its enrollment in its past through the last one its remover had seen
 *    (the removal's frontier is its causal past), however their timestamps sort.
 *
 * An office that signed two entries at one sequence number has forked: none of its entries from
 * there on count, on any branch, trust facts included.
 */
export class TrustJudge implements Judge {
  readonly #store: EventStore;
  #loaded = false;
  readonly #facts = new Map<string, SignedEvent>();
  #ordered: SignedEvent[] = [];
  #voids: ReadonlyMap<string, string> = new Map();
  #ranges: ReadonlyMap<string, OfficeRange> = new Map();
  #forkedAt: ReadonlyMap<string, number> = new Map();
  readonly #inPast = new Map<string, boolean>();
  readonly #frontiers = new Map<string, number>();
  readonly #firsts = new Map<string, number>();

  constructor(store: EventStore) {
    this.#store = store;
  }

  /** Each office's range as decided so far. */
  ranges(): ReadonlyMap<string, OfficeRange> {
    return this.#ranges;
  }

  async refresh(stored: readonly SignedEvent[]): Promise<OrderCursor | null> {
    let factsChanged = false;
    if (!this.#loaded) {
      this.#loaded = true;
      for (let after: OrderCursor | null = null; ; ) {
        const page: SignedEvent[] = await this.#store.readOrdered(after, PAGE);
        for (const event of page) factsChanged = this.#learn(event) || factsChanged;
        const last = page.at(-1);
        if (!last || page.length < PAGE) break;
        after = last;
      }
      factsChanged = true;
    } else {
      for (const event of stored) factsChanged = this.#learn(event) || factsChanged;
    }
    let forksChanged = false;
    if (stored.length > 0 || factsChanged) {
      const forkedAt = new Map(
        [...(await this.#store.forks())].map(([office, fork]) => [office, fork.forkedAt]),
      );
      forksChanged =
        forkedAt.size !== this.#forkedAt.size ||
        [...forkedAt].some(([office, seq]) => this.#forkedAt.get(office) !== seq);
      this.#forkedAt = forkedAt;
    }
    const waiting = stored.some((event) => this.#ranges.get(event.office)?.from === Infinity);
    if (!factsChanged && !forksChanged && !waiting) return null;
    if (factsChanged) this.#ordered = [...this.#facts.values()].sort(compareEventOrder);

    const voids = this.#voids;
    const ranges = this.#ranges;
    await this.#decide();
    return this.#earliestChange(voids, ranges);
  }

  verdict(event: SignedEvent): string | null {
    if (isTrustFact(event)) return this.#voids.get(event.id) ?? null;
    const range = this.#ranges.get(event.office);
    if (!range) return null;
    if (event.officeSeq >= range.forkedAt) return `Written by ${range.name} after it forked`;
    if (event.officeSeq < range.from) return `Written by ${range.name} before it was enrolled`;
    if (event.officeSeq > range.through)
      return `Written by ${range.name} after it was ${range.removal}`;
    return null;
  }

  #learn(event: SignedEvent): boolean {
    if (!isTrustFact(event) || this.#facts.has(event.id)) return false;
    this.#facts.set(event.id, event);
    return true;
  }

  async #decide(): Promise<void> {
    let state: CompanyState = companyProjection.initial();
    const voids = new Map<string, string>();
    for (const fact of this.#ordered) {
      const author = state.offices[fact.office];
      if (fact.officeSeq >= (this.#forkedAt.get(fact.office) ?? Infinity)) {
        voids.set(fact.id, `Written by ${author?.name ?? fact.office} after it forked`);
        continue;
      }
      const enrollment = author ? this.#facts.get(author.enrolledBy) : undefined;
      if (author && enrollment && !(await this.#past(enrollment, fact))) {
        voids.set(fact.id, `Written by ${author.name} before it was enrolled`);
        continue;
      }
      state = companyProjection.apply(state, fact);
    }

    const ranges = new Map<string, OfficeRange>();
    for (const office of Object.values(state.offices)) {
      const enrollment = this.#facts.get(office.enrolledBy);
      if (!enrollment) continue;
      const removal = office.removedBy ? this.#facts.get(office.removedBy) : undefined;
      ranges.set(office.id, {
        name: office.name,
        from: await this.#first(office.id, enrollment),
        through: removal ? await this.#frontier(removal, office.id, enrollment) : Infinity,
        forkedAt: this.#forkedAt.get(office.id) ?? Infinity,
        removal: office.status === 'enrolled' ? null : office.status,
      });
    }
    this.#voids = voids;
    this.#ranges = ranges;
  }

  /** The first sequence number of `office` with `enrollment` in its past, or Infinity. */
  async #first(office: string, enrollment: SignedEvent): Promise<number> {
    const key = `${enrollment.id}:${office}`;
    const known = this.#firsts.get(key);
    if (known !== undefined) return known;
    if (enrollment.office === office) return enrollment.officeSeq;
    const head = (await this.#store.frontier()).get(office)?.officeSeq ?? 0;
    const has = async (seq: number): Promise<boolean> => {
      const [entry] = await this.#store.readOffice(office, seq - 1, 1);
      return entry !== undefined && (await this.#past(enrollment, entry));
    };
    if (head === 0 || !(await has(head))) return Infinity;
    let low = 1;
    let high = head;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (await has(middle)) high = middle;
      else low = middle + 1;
    }
    this.#firsts.set(key, low);
    return low;
  }

  /** The newest entry of `office` in `removal`'s past: the last one that keeps its effect. */
  async #frontier(removal: SignedEvent, office: string, enrollment: SignedEvent): Promise<number> {
    const known = this.#frontiers.get(removal.id);
    if (known !== undefined) return known;
    const seq = await newestInPast(this.#store, removal, office, enrollment.hlc);
    this.#frontiers.set(removal.id, seq);
    return seq;
  }

  async #past(ancestor: SignedEvent, from: SignedEvent): Promise<boolean> {
    const key = `${ancestor.id}>${from.id}`;
    const known = this.#inPast.get(key);
    if (known !== undefined) return known;
    const result = await inCausalPast(this.#store, ancestor, from);
    this.#inPast.set(key, result);
    return result;
  }

  async #earliestChange(
    voids: ReadonlyMap<string, string>,
    ranges: ReadonlyMap<string, OfficeRange>,
  ): Promise<OrderCursor | null> {
    let earliest: OrderCursor | null = null;
    const consider = (entry: OrderCursor | undefined): void => {
      if (entry && (!earliest || compareEventOrder(entry, earliest) < 0)) earliest = entry;
    };
    for (const id of new Set([...voids.keys(), ...this.#voids.keys()])) {
      if (voids.get(id) !== this.#voids.get(id)) consider(this.#facts.get(id));
    }
    for (const office of new Set([...ranges.keys(), ...this.#ranges.keys()])) {
      const seq = firstAffected(ranges.get(office), this.#ranges.get(office));
      if (seq !== null) consider(await this.#earliestAt(office, seq));
    }
    return earliest;
  }

  /**
   * The earliest of an office's entries at a sequence number on any branch. Every later entry of
   * the office descends from one of them, so sorts after it.
   */
  async #earliestAt(office: string, seq: number): Promise<SignedEvent | undefined> {
    let earliest: SignedEvent | undefined;
    let position: { seq: number; id?: string } = { seq: seq - 1 };
    for (;;) {
      const page = await this.#store.readBranches(office, position.seq, PAGE, position.id);
      for (const entry of page) {
        if (entry.officeSeq !== seq) return earliest;
        if (!earliest || compareEventOrder(entry, earliest) < 0) earliest = entry;
      }
      const last = page.at(-1);
      if (!last) return earliest;
      position = { seq: last.officeSeq, id: last.id };
    }
  }
}

/** The first sequence number whose verdict differs between two ranges, or null if none does. */
function firstAffected(before: OfficeRange | undefined, after: OfficeRange | undefined) {
  if (!before || !after) return before || after ? 1 : null;
  let seq = Infinity;
  if (before.from !== after.from) seq = Math.min(seq, before.from, after.from);
  if (before.through !== after.through || before.removal !== after.removal)
    seq = Math.min(seq, before.through + 1, after.through + 1);
  if (before.forkedAt !== after.forkedAt) seq = Math.min(seq, before.forkedAt, after.forkedAt);
  return seq === Infinity ? null : seq;
}

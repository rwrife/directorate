import {
  EVENT_TYPES,
  needsBoardSignature,
  officeAdvertisedPayloadSchema,
  type SignedEvent,
} from '@directorate/shared';
import { inCausalPast, newestInPast } from './causal.js';
import { type CompanyState, companyProjection } from './company.js';
import type { EventStore, OrderCursor } from './event-store.js';
import { compareEventOrder, verifyBoardSignature } from './events.js';
import type { Judge } from './projection.js';

/**
 * The entries that enroll and remove offices and Board keys, and raise the protocol floor: the
 * trust facts of ADR-0030.
 */
const TRUST_FACTS: ReadonlySet<string> = new Set([
  EVENT_TYPES.companyCreated,
  EVENT_TYPES.officeEnrolled,
  EVENT_TYPES.officeRevoked,
  EVENT_TYPES.officeRetired,
  EVENT_TYPES.boardEnrolled,
  EVENT_TYPES.boardRevoked,
  EVENT_TYPES.protocolRaised,
]);

const NOT_SIGNED = 'Not signed by a Board key';
const EXCLUDED = 'Excluded when the Board adopted Board keys';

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

/** Which of an office's entries its Board key signs with effect, by sequence number. */
export interface BoardRange {
  readonly office: string;
  readonly name: string;
  /** Its office's first entry with the key's enrollment in its causal past; Infinity until then. */
  readonly from: number;
  /** Its office's last entry within the frontier of the key's removal; Infinity until removed. */
  readonly through: number;
}

const PAGE = 1000;

/** A protocol floor the Board raised, and which of each office's entries it holds back. */
interface FloorRange {
  readonly id: string;
  readonly floor: number;
  /**
   * Each office's first entry with the floor in its causal past, if it is one of the office's
   * entries below the floor or comes before one; Infinity if none of those has it in its past.
   */
  readonly firsts: ReadonlyMap<string, number>;
}

/** A floor raise that pass 1 accepted. */
interface Raised {
  readonly event: SignedEvent;
  readonly floor: number;
}

/** An office's advertisement of the protocol it speaks. */
interface Advertised {
  readonly id: string;
  readonly seq: number;
  readonly protocol: number;
}

/** The adoption of Board keys by a company made before them, and what it counts unsigned. */
interface Adoption {
  readonly id: string;
  readonly excluded: ReadonlySet<string>;
  /** Each office's newest entry in the adoption's causal past, by sequence number. */
  readonly through: ReadonlyMap<string, number>;
}

/**
 * Decides trust between offices in two passes (ADR-0030), from the entries in a store whatever
 * order they arrived in.
 *
 * 1. Trust facts, in fold order. A fact is void if its author's enrollment is not in its causal
 *    past, or if it is below the protocol floor; otherwise the company projection judges it
 *    against the facts accepted before it. A removal that sorts later voids none of the facts
 *    before it.
 * 2. Every other entry, against the accepted facts wherever they sort. An office's entries count
 *    from its first one with its enrollment in its past through the last one its remover had seen
 *    (the removal's frontier is its causal past), however their timestamps sort.
 *
 * An office that signed two entries at one sequence number has forked: none of its entries from
 * there on count, on any branch, trust facts included.
 *
 * In a company founded with a Board key, the Board's entries count only with a valid signature by
 * a Board key of their author, trusted at the entry in the same way: trust facts by the keys
 * accepted before them, every other entry by its office's range for the key.
 *
 * An entry is below the protocol floor if its causal past holds a floor raise above the protocol
 * its author last advertised before it, in its own log. An office that had not heard of a raise
 * loses nothing, and `office.advertised` is never below the floor, so an office can say it was
 * upgraded.
 *
 * A company made before Board keys counts unsigned Board entries until its founding office adopts
 * Board keys, enrolling its own (`board.enrolled` with `adoption`). From then on, unsigned Board
 * entries count only if they are in the adoption's causal past and it does not exclude them,
 * trust facts included, wherever they sort. The founder's first adoption that the projection
 * accepts is the one; pass 1 tries each in fold order.
 */
export class TrustJudge implements Judge {
  readonly #store: EventStore;
  #loaded = false;
  readonly #facts = new Map<string, SignedEvent>();
  #ordered: SignedEvent[] = [];
  #voids: ReadonlyMap<string, string> = new Map();
  #ranges: ReadonlyMap<string, OfficeRange> = new Map();
  #forkedAt: ReadonlyMap<string, number> = new Map();
  #boards: ReadonlyMap<string, BoardRange> = new Map();
  #boardSince: string | null = null;
  #adoption: Adoption | null = null;
  /** Floors accepted, highest first. */
  #floors: readonly FloorRange[] = [];
  /** Each office's advertisements, by sequence number. */
  readonly #advertised = new Map<string, Advertised[]>();
  readonly #boardSigned = new Map<string, boolean>();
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

  /** Each Board key's range as decided so far, by key. */
  boardRanges(): ReadonlyMap<string, BoardRange> {
    return this.#boards;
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
    const unplaced = new Set(
      [...this.#boards.values()].filter((b) => b.from === Infinity).map((b) => b.office),
    );
    const waiting = stored.some(
      (event) =>
        this.#ranges.get(event.office)?.from === Infinity ||
        unplaced.has(event.office) ||
        this.#belowUnplaced(event),
    );
    if (!factsChanged && !forksChanged && !waiting) return null;
    if (factsChanged) this.#ordered = [...this.#facts.values()].sort(compareEventOrder);

    const before = {
      voids: this.#voids,
      ranges: this.#ranges,
      boards: this.#boards,
      floors: this.#floors,
    };
    const boardSince = this.#boardSince;
    const adoption = this.#adoption?.id ?? null;
    await this.#decide();
    const earliest = await this.#earliestChange(before, boardSince);
    // An adoption changes which unsigned entries count, however early they sort.
    return adoption === (this.#adoption?.id ?? null) ? earliest : (this.#ordered[0] ?? earliest);
  }

  verdict(event: SignedEvent): string | null {
    if (isTrustFact(event)) return this.#voids.get(event.id) ?? null;
    const range = this.#ranges.get(event.office);
    if (!range) return null;
    if (event.officeSeq >= range.forkedAt) return `Written by ${range.name} after it forked`;
    if (event.officeSeq < range.from) return `Written by ${range.name} before it was enrolled`;
    if (event.officeSeq > range.through)
      return `Written by ${range.name} after it was ${range.removal}`;
    const floor = this.#belowFloor(event);
    if (floor !== null) return `Written by ${range.name} below the protocol floor of ${floor}`;
    if (this.#boardSince && needsBoardSignature(event)) return this.#boardVerdict(event);
    return null;
  }

  /** The highest floor in the entry's past above the protocol its author last advertised. */
  #belowFloor(event: SignedEvent): number | null {
    if (this.#floors.length === 0 || event.type === EVENT_TYPES.officeAdvertised) return null;
    const protocol = this.#protocolOf(event.office, event.officeSeq);
    for (const floor of this.#floors) {
      if (floor.floor <= protocol) return null;
      if (event.officeSeq >= (floor.firsts.get(event.office) ?? Infinity)) return floor.floor;
    }
    return null;
  }

  /**
   * Whether an entry that may count is below a floor not yet found in the past of any of its
   * office's entries, so the floor's reach must be looked for again.
   */
  #belowUnplaced(event: SignedEvent): boolean {
    if (this.#floors.length === 0 || event.type === EVENT_TYPES.officeAdvertised) return false;
    const range = this.#ranges.get(event.office);
    if (!range || range.through !== Infinity || event.officeSeq >= range.forkedAt) return false;
    const protocol = this.#protocolOf(event.office, event.officeSeq);
    return this.#floors.some(
      (floor) => floor.floor > protocol && floor.firsts.get(event.office) === Infinity,
    );
  }

  /** The protocol an office last advertised before its entry at `seq`; 0 if it had not. */
  #protocolOf(office: string, seq: number): number {
    let protocol = 0;
    for (const ad of this.#advertised.get(office) ?? []) {
      if (ad.seq >= seq) break;
      protocol = ad.protocol;
    }
    return protocol;
  }

  /** The highest of an office's sequence numbers up to `head` at which it is below `floor`; 0 if none. */
  #belowThrough(office: string, floor: number, head: number): number {
    const advertised = this.#advertised.get(office) ?? [];
    let upper = head;
    for (let i = advertised.length - 1; i >= -1; i--) {
      const ad = advertised[i];
      const after = ad?.seq ?? 0;
      if (upper > after && (ad?.protocol ?? 0) < floor) return upper;
      upper = Math.min(upper, after);
    }
    return 0;
  }

  #boardVerdict(event: SignedEvent): string | null {
    const verdict = this.#keyVerdict(event);
    const adoption = this.#adoption;
    if (verdict === null || !adoption) return verdict;
    if (adoption.excluded.has(event.id)) return EXCLUDED;
    return event.officeSeq <= (adoption.through.get(event.office) ?? 0) ? null : verdict;
  }

  /** Why the entry's Board signature does not count; null if it does. */
  #keyVerdict(event: SignedEvent): string | null {
    const board = event.board && this.#boards.get(event.board.key);
    if (!board || board.office !== event.office || !this.#signed(event)) return NOT_SIGNED;
    if (event.officeSeq < board.from)
      return `Signed by the Board key of ${board.name} before it was enrolled`;
    if (event.officeSeq > board.through)
      return `Signed by the Board key of ${board.name} after it was revoked`;
    return null;
  }

  /** Whether the entry's Board signature holds. */
  #signed(event: SignedEvent): boolean {
    let signed = this.#boardSigned.get(event.id);
    if (signed === undefined) {
      signed = verifyBoardSignature(event);
      this.#boardSigned.set(event.id, signed);
    }
    return signed;
  }

  /**
   * Why a trust fact is not the Board's, judged by the facts accepted before it and the adoption
   * being tried; null if it is.
   */
  async #factVerdict(
    state: CompanyState,
    fact: SignedEvent,
    tried: { adoption: SignedEvent; excluded: ReadonlySet<string> } | null,
  ): Promise<string | null> {
    if (!state.company) {
      // The genesis entry enrolls the Board key that signs it.
      const { boardKey } = (isRecord(fact.payload) ? fact.payload : {}) as { boardKey?: unknown };
      if (boardKey === undefined) return null;
      return fact.board?.key === boardKey && this.#signed(fact) ? null : NOT_SIGNED;
    }
    if (!state.company.boardSince) {
      // An adoption is signed by the key it enrolls, as the genesis entry is.
      if (isAdoption(fact)) {
        const { key } = fact.payload as { key?: unknown };
        if (fact.board?.key !== key || !this.#signed(fact)) return NOT_SIGNED;
        if (fact.id === tried?.adoption.id) return null;
      }
      if (!tried) return null;
      if (tried.excluded.has(fact.id)) return EXCLUDED;
      return (await this.#past(fact, tried.adoption)) ? null : NOT_SIGNED;
    }
    // The projection refuses facts from offices it does not trust, saying why.
    if (state.offices[fact.office]?.status !== 'enrolled') return null;
    const board = fact.board && state.boards[fact.board.key];
    if (!board || board.office !== fact.office || !this.#signed(fact)) return NOT_SIGNED;
    if (board.status !== 'enrolled')
      return `Signed by the Board key of ${board.name} after it was revoked`;
    const enrollment = this.#facts.get(board.enrolledBy);
    if (enrollment && !(await this.#past(enrollment, fact)))
      return `Signed by the Board key of ${board.name} before it was enrolled`;
    return null;
  }

  #learn(event: SignedEvent): boolean {
    if (event.type === EVENT_TYPES.officeAdvertised) this.#learnAdvertisement(event);
    if (!isTrustFact(event) || this.#facts.has(event.id)) return false;
    this.#facts.set(event.id, event);
    return true;
  }

  /** Records the protocol an office advertised, as the company projection would apply it. */
  #learnAdvertisement(event: SignedEvent): void {
    const parsed = officeAdvertisedPayloadSchema.safeParse(event.payload);
    if (!parsed.success || parsed.data.office !== event.office || event.actor !== 'system') return;
    const advertised = this.#advertised.get(event.office) ?? [];
    if (advertised.some((ad) => ad.id === event.id)) return;
    advertised.push({ id: event.id, seq: event.officeSeq, protocol: parsed.data.protocol });
    advertised.sort((a, b) => a.seq - b.seq);
    this.#advertised.set(event.office, advertised);
  }

  /** The highest floor accepted before a trust fact, in its past and above its author's protocol. */
  async #factBelow(fact: SignedEvent, floors: readonly Raised[]): Promise<number | null> {
    const protocol = this.#protocolOf(fact.office, fact.officeSeq);
    let highest: number | null = null;
    for (const raised of floors) {
      if (raised.floor <= protocol || (highest !== null && raised.floor <= highest)) continue;
      if (await this.#past(raised.event, fact)) highest = raised.floor;
    }
    return highest;
  }

  async #decide(): Promise<void> {
    const founder = this.#ordered.find((f) => f.type === EVENT_TYPES.companyCreated)?.office;
    let decided: Folded | null = null;
    let adoption: SignedEvent | null = null;
    for (const candidate of this.#ordered) {
      if (candidate.office !== founder || !isAdoption(candidate)) continue;
      const folded = await this.#fold(candidate);
      if (folded.state.company?.adoption?.entry === candidate.id) {
        decided = folded;
        adoption = candidate;
        break;
      }
    }
    const { state, voids, floors: raised } = decided ?? (await this.#fold(null));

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
    const boards = new Map<string, BoardRange>();
    for (const board of Object.values(state.boards)) {
      const enrollment = this.#facts.get(board.enrolledBy);
      if (!enrollment) continue;
      const removal = board.removedBy ? this.#facts.get(board.removedBy) : undefined;
      boards.set(board.key, {
        office: board.office,
        name: board.name,
        from: await this.#first(board.office, enrollment),
        through: removal ? await this.#frontier(removal, board.office, enrollment) : Infinity,
      });
    }
    const heads = await this.#store.frontier();
    const floors: FloorRange[] = [];
    for (const { event, floor } of raised) {
      const firsts = new Map<string, number>();
      for (const office of ranges.keys()) {
        const below = this.#belowThrough(office, floor, heads.get(office)?.officeSeq ?? 0);
        firsts.set(office, below === 0 ? Infinity : await this.#first(office, event, below));
      }
      floors.push({ id: event.id, floor, firsts });
    }
    this.#voids = voids;
    this.#ranges = ranges;
    this.#boards = boards;
    this.#floors = floors.sort((a, b) => b.floor - a.floor);
    this.#boardSince = state.company?.boardSince ?? null;
    this.#adoption =
      adoption === null
        ? null
        : this.#adoption?.id === adoption.id
          ? this.#adoption
          : {
              id: adoption.id,
              excluded: excludedBy(adoption),
              through: await this.#reach(adoption),
            };
  }

  /** Pass 1: the trust facts in fold order, trying `adoption` as the company's adoption. */
  async #fold(adoption: SignedEvent | null): Promise<Folded> {
    let state: CompanyState = companyProjection.initial();
    const voids = new Map<string, string>();
    const tried = adoption ? { adoption, excluded: excludedBy(adoption) } : null;
    const floors: Raised[] = [];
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
      const below = author ? await this.#factBelow(fact, floors) : null;
      if (author && below !== null) {
        voids.set(fact.id, `Written by ${author.name} below the protocol floor of ${below}`);
        continue;
      }
      const unsigned = await this.#factVerdict(state, fact, tried);
      if (unsigned) {
        voids.set(fact.id, unsigned);
        continue;
      }
      const next = companyProjection.apply(state, fact);
      if (fact.type === EVENT_TYPES.protocolRaised && next.rejected === state.rejected) {
        floors.push({ event: fact, floor: (fact.payload as { floor: number }).floor });
      }
      state = next;
    }
    return { state, voids, floors };
  }

  /** Each office's newest entry in `from`'s causal past, `from` included, in one walk. */
  async #reach(from: SignedEvent): Promise<Map<string, number>> {
    const through = new Map<string, number>();
    const seen = new Set<string>([from.id]);
    for (let level: SignedEvent[] = [from]; level.length > 0; ) {
      const next: string[] = [];
      for (const event of level) {
        if ((through.get(event.office) ?? 0) < event.officeSeq) {
          through.set(event.office, event.officeSeq);
        }
        for (const id of event.parents) {
          if (seen.has(id)) continue;
          seen.add(id);
          next.push(id);
        }
      }
      level = [];
      for (let i = 0; i < next.length; i += PAGE) {
        level.push(...(await this.#store.getMany(next.slice(i, i + PAGE))).values());
      }
    }
    return through;
  }

  /**
   * The first sequence number of `office` with `enrollment` in its past, or Infinity; with `upTo`,
   * Infinity unless its entry at `upTo` has it.
   */
  async #first(office: string, enrollment: SignedEvent, upTo?: number): Promise<number> {
    const key = `${enrollment.id}:${office}`;
    const known = this.#firsts.get(key);
    if (known !== undefined) return known;
    if (enrollment.office === office) return enrollment.officeSeq;
    const head = upTo ?? (await this.#store.frontier()).get(office)?.officeSeq ?? 0;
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
    const key = `${removal.id}>${enrollment.id}`;
    const known = this.#frontiers.get(key);
    if (known !== undefined) return known;
    const seq = await newestInPast(this.#store, removal, office, enrollment.hlc);
    this.#frontiers.set(key, seq);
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
    before: {
      voids: ReadonlyMap<string, string>;
      ranges: ReadonlyMap<string, OfficeRange>;
      boards: ReadonlyMap<string, BoardRange>;
      floors: readonly FloorRange[];
    },
    boardSince: string | null,
  ): Promise<OrderCursor | null> {
    let earliest: OrderCursor | null = null;
    const consider = (entry: OrderCursor | undefined): void => {
      if (entry && (!earliest || compareEventOrder(entry, earliest) < 0)) earliest = entry;
    };
    for (const id of new Set([...before.voids.keys(), ...this.#voids.keys()])) {
      if (before.voids.get(id) !== this.#voids.get(id)) consider(this.#facts.get(id));
    }
    for (const office of new Set([...before.ranges.keys(), ...this.#ranges.keys()])) {
      const seq = firstAffected(before.ranges.get(office), this.#ranges.get(office));
      if (seq !== null) consider(await this.#earliestAt(office, seq));
    }
    for (const key of new Set([...before.boards.keys(), ...this.#boards.keys()])) {
      const [was, is] = [before.boards.get(key), this.#boards.get(key)];
      const seq = firstAffected(was, is);
      const office = (is ?? was)?.office;
      if (seq !== null && office) consider(await this.#earliestAt(office, seq));
    }
    if (boardSince !== this.#boardSince) {
      for (const id of [boardSince, this.#boardSince]) if (id) consider(this.#facts.get(id));
    }
    const [was, is] = [floorReach(before.floors), floorReach(this.#floors)];
    for (const key of new Set([...was.keys(), ...is.keys()])) {
      const [a, b] = [was.get(key), is.get(key)];
      const office = (a ?? b)?.office;
      if (a?.seq === b?.seq || !office) continue;
      consider(await this.#earliestAt(office, Math.min(a?.seq ?? Infinity, b?.seq ?? Infinity)));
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

type Range = Pick<OfficeRange, 'from' | 'through'> & Partial<OfficeRange>;

interface Folded {
  readonly state: CompanyState;
  readonly voids: Map<string, string>;
  /** The floor raises accepted, in fold order. */
  readonly floors: readonly Raised[];
}

/** Where each floor's reach starts in each office, by floor and office. */
function floorReach(floors: readonly FloorRange[]): Map<string, { office: string; seq: number }> {
  const reach = new Map<string, { office: string; seq: number }>();
  for (const floor of floors) {
    for (const [office, seq] of floor.firsts) {
      if (seq !== Infinity) reach.set(`${floor.id}:${office}`, { office, seq });
    }
  }
  return reach;
}

/** Whether a trust fact adopts Board keys in a company made before them. */
function isAdoption(fact: SignedEvent): boolean {
  return (
    fact.type === EVENT_TYPES.boardEnrolled &&
    isRecord(fact.payload) &&
    isRecord(fact.payload.adoption)
  );
}

/** The ids an adoption excludes. */
function excludedBy(adoption: SignedEvent): ReadonlySet<string> {
  const { adoption: adopted } = (isRecord(adoption.payload) ? adoption.payload : {}) as {
    adoption?: { excluded?: unknown };
  };
  const excluded = adopted?.excluded;
  return new Set(Array.isArray(excluded) ? excluded.filter((id) => typeof id === 'string') : []);
}

/** The first sequence number whose verdict differs between two ranges, or null if none does. */
function firstAffected(before: Range | undefined, after: Range | undefined) {
  if (!before || !after) return before || after ? 1 : null;
  let seq = Infinity;
  if (before.from !== after.from) seq = Math.min(seq, before.from, after.from);
  if (before.through !== after.through || before.removal !== after.removal)
    seq = Math.min(seq, before.through + 1, after.through + 1);
  if (before.forkedAt !== after.forkedAt)
    seq = Math.min(seq, before.forkedAt ?? Infinity, after.forkedAt ?? Infinity);
  return seq === Infinity ? null : seq;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

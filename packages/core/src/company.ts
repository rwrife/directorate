import {
  type Autonomy,
  autonomyChangedPayloadSchema,
  boardEnrolledPayloadSchema,
  boardRevokedPayloadSchema,
  type CompanyCreatedPayload,
  companyCreatedPayloadSchema,
  EVENT_TYPES,
  type IdSource,
  type JsonValue,
  newId,
  type OfficeAwayReason,
  type OfficeCapabilities,
  officeAdvertisedPayloadSchema,
  officeAwayPayloadSchema,
  officeEnrolledPayloadSchema,
  officeRemovedPayloadSchema,
  parsePayload,
  protocolRaisedPayloadSchema,
  type SignedEvent,
  systemIdSource,
} from '@directorate/shared';
import type { Clock } from './clock.js';
import type { EventStore } from './event-store.js';
import { KeyDirectory } from './key-directory.js';
import { type OfficeKeys, officeIdFromPublicKey } from './keys.js';
import { Ledger, type LedgerOptions } from './ledger.js';
import type { Projection } from './projection.js';

export type OfficeStatus = 'enrolled' | 'revoked' | 'retired';

export interface OfficeRecord {
  readonly id: string;
  readonly name: string;
  readonly publicKey: string;
  readonly status: OfficeStatus;
  /** Entry that enrolled the office (the genesis entry for the founding office). */
  readonly enrolledBy: string;
  /** Entry that revoked or retired it, if any. */
  readonly removedBy: string | null;
  /** Where other offices reach it, as it last advertised (ADR-0029). */
  readonly addresses: readonly string[];
  /** The mesh protocol it last said it speaks; null until it advertises. */
  readonly protocol: number | null;
  /** The public half of its Board key, as it last advertised; null until it does (ADR-0030). */
  readonly boardKey: string | null;
  /** What it can do, as it last advertised; null until it does (ADR-0031). */
  readonly capabilities: OfficeCapabilities | null;
  /** The Overseer's reports that it was away or below the floor, oldest first (ADR-0031). */
  readonly awayReports: readonly OfficeAwayReport[];
}

/** An `office.away` entry about an office (ADR-0031). */
export interface OfficeAwayReport {
  readonly entry: string;
  readonly reason: OfficeAwayReason;
  /** When the reporting office last heard from it; null if it never had. */
  readonly lastHeard: number | null;
  /** The office that reported it. */
  readonly by: string;
  readonly at: number;
}

export interface CompanyProfile {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly template: string | null;
  readonly autonomy: Autonomy;
  readonly foundingOffice: string;
  readonly createdAt: number;
  readonly genesis: string;
  /**
   * The entry from which the Board's entries need a Board signature (ADR-0030): the genesis entry
   * of a company founded with a Board key, or the adoption of one made before Board keys. Null in
   * a company made before Board keys until it is adopted.
   */
  readonly boardSince: string | null;
  /** The decisions the Board excluded when it adopted Board keys; null unless it did. */
  readonly adoption: { readonly entry: string; readonly excluded: readonly string[] } | null;
  /**
   * The lowest protocol the company's offices need: the highest floor the Board raised
   * (ADR-0030). Null in a company made before the floor until the Board raises one.
   */
  readonly floor: number | null;
}

/** A Board device: an office's Board key, which lets it act for the Board (ADR-0030). */
export interface BoardRecord {
  readonly key: string;
  readonly office: string;
  readonly name: string;
  readonly status: 'enrolled' | 'revoked';
  /** Entry that enrolled the key (the genesis entry for the founding office's). */
  readonly enrolledBy: string;
  /** Entry that revoked it, or revoked or retired its office, if any. */
  readonly removedBy: string | null;
}

/** An entry that is kept in the ledger but had no effect, because it was invalid when applied. */
export interface RejectedEntry {
  readonly id: string;
  readonly type: string;
  readonly office: string;
  readonly reason: string;
}

export interface CompanyState {
  readonly company: CompanyProfile | null;
  readonly offices: Readonly<Record<string, OfficeRecord>>;
  /** Board keys by public key. */
  readonly boards: Readonly<Record<string, BoardRecord>>;
  readonly rejected: readonly RejectedEntry[];
}

/**
 * Company profile and mesh membership. It also decides which entries are valid at their position
 * in history: entries before the company exists, from offices that are not enrolled (or were
 * revoked or retired), and membership changes not made by the Board are rejected.
 *
 * On its own it judges a removal by fold order. Run with a `TrustJudge` (ADR-0030), a removal also
 * voids the removed office's entries beyond its frontier, however early they sort, and the Board's
 * entries count only with a Board key's signature.
 */
/** Why a company made before Board keys refuses Board keys until the Board adopts them. */
export const ADOPT_FIRST = 'Run `board adopt` at the office that founded this company';

export const companyProjection: Projection<CompanyState> = {
  name: 'company',
  initial: () => ({ company: null, offices: {}, boards: {}, rejected: [] }),
  apply: applyCompanyEvent,
  void: (state, event, reason) => ({
    ...state,
    rejected: [...state.rejected, { id: event.id, type: event.type, office: event.office, reason }],
  }),
};

/** Offices whose entries are currently accepted. */
export function enrolledOffices(state: CompanyState): OfficeRecord[] {
  return Object.values(state.offices).filter((office) => office.status === 'enrolled');
}

/**
 * Whether an office is below the company's protocol floor, or has not said which protocol it
 * speaks under one, which leaves it read-only (ADR-0030).
 */
export function belowFloor(state: CompanyState, office: string): boolean {
  const floor = state.company?.floor ?? null;
  if (floor === null) return false;
  const protocol = state.offices[office]?.protocol ?? null;
  return protocol === null || protocol < floor;
}

/** Board keys that can currently act for the Board. */
export function enrolledBoards(state: CompanyState): BoardRecord[] {
  return Object.values(state.boards).filter((board) => board.status === 'enrolled');
}

function applyCompanyEvent(state: CompanyState, event: SignedEvent): CompanyState {
  const reject = (reason: string): CompanyState => ({
    ...state,
    rejected: [...state.rejected, { id: event.id, type: event.type, office: event.office, reason }],
  });

  if (!state.company) {
    if (event.type !== EVENT_TYPES.companyCreated) return reject('The company does not exist yet');
    const parsed = parsePayload(companyCreatedPayloadSchema, event.payload);
    if (!parsed.ok) return reject(parsed.reason);
    const payload = parsed.value;
    if (event.actor !== 'board') return reject('Only the Board can create a company');
    const founder = payload.foundingOffice;
    if (founder.office !== event.office)
      return reject('The founding office must write company.created');
    if (!keyMatches(founder.office, founder.publicKey))
      return reject('Public key does not match the office');
    const boardKey = payload.boardKey;
    return {
      ...state,
      company: {
        id: event.company,
        name: payload.name,
        slug: payload.slug,
        template: payload.template,
        autonomy: payload.autonomy,
        foundingOffice: founder.office,
        createdAt: event.ts,
        genesis: event.id,
        boardSince: boardKey ? event.id : null,
        adoption: null,
        floor: null,
      },
      boards: boardKey
        ? {
            [boardKey]: {
              key: boardKey,
              office: founder.office,
              name: founder.name,
              status: 'enrolled',
              enrolledBy: event.id,
              removedBy: null,
            },
          }
        : {},
      offices: {
        [founder.office]: {
          id: founder.office,
          name: founder.name,
          publicKey: founder.publicKey,
          status: 'enrolled',
          enrolledBy: event.id,
          removedBy: null,
          addresses: [],
          protocol: null,
          boardKey: boardKey ?? null,
          capabilities: null,
          awayReports: [],
        },
      },
    };
  }

  const author = state.offices[event.office];
  if (!author) return reject('Office is not enrolled');
  if (author.status !== 'enrolled') return reject(`Office is ${author.status}`);

  switch (event.type) {
    case EVENT_TYPES.companyCreated:
      return reject('The company already exists');

    case EVENT_TYPES.autonomyChanged: {
      const parsed = parsePayload(autonomyChangedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const payload = parsed.value;
      if (event.actor !== 'board') return reject('Only the Board can change autonomy');
      return { ...state, company: { ...state.company, autonomy: payload.autonomy } };
    }

    case EVENT_TYPES.officeEnrolled: {
      const parsed = parsePayload(officeEnrolledPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const payload = parsed.value;
      if (event.actor !== 'board') return reject('Only the Board can enroll an office');
      if (!keyMatches(payload.office, payload.publicKey))
        return reject('Public key does not match the office');
      const existing = state.offices[payload.office];
      if (existing) return reject(`Office is already ${existing.status}`);
      return {
        ...state,
        offices: {
          ...state.offices,
          [payload.office]: {
            id: payload.office,
            name: payload.name,
            publicKey: payload.publicKey,
            status: 'enrolled',
            enrolledBy: event.id,
            removedBy: null,
            addresses: [],
            protocol: null,
            boardKey: null,
            capabilities: null,
            awayReports: [],
          },
        },
      };
    }

    case EVENT_TYPES.officeAdvertised: {
      const parsed = parsePayload(officeAdvertisedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const { office, addresses, protocol, boardKey, capabilities } = parsed.value;
      if (event.actor !== 'system') return reject('Offices advertise themselves as the system');
      if (office !== event.office) return reject('An office advertises only itself');
      return {
        ...state,
        offices: {
          ...state.offices,
          [office]: {
            ...author,
            addresses: [...addresses],
            protocol,
            boardKey: boardKey ?? author.boardKey,
            capabilities: capabilities ?? author.capabilities,
          },
        },
      };
    }

    case EVENT_TYPES.officeAway: {
      const parsed = parsePayload(officeAwayPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const { office, lastHeard, reason } = parsed.value;
      if (event.actor !== 'overseer') return reject('Only the Overseer reports an office away');
      if (office === event.office) return reject('An office does not report itself away');
      const target = state.offices[office];
      if (!target) return reject('Office is not enrolled');
      if (target.status !== 'enrolled') return reject(`Office is ${target.status}`);
      const report: OfficeAwayReport = {
        entry: event.id,
        reason,
        lastHeard,
        by: event.office,
        at: event.ts,
      };
      return {
        ...state,
        offices: {
          ...state.offices,
          [office]: { ...target, awayReports: [...target.awayReports, report] },
        },
      };
    }

    case EVENT_TYPES.boardEnrolled: {
      const parsed = parsePayload(boardEnrolledPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const { key, office, name, adoption } = parsed.value;
      if (event.actor !== 'board') return reject('Only the Board can enroll a Board key');
      const company = state.company;
      if (adoption) {
        if (company.boardSince) return reject('The company already has Board keys');
        if (event.office !== company.foundingOffice || office !== company.foundingOffice)
          return reject('Only the office that founded the company adopts Board keys, with its own');
      } else if (!company.boardSince) {
        return reject(ADOPT_FIRST);
      }
      if (state.offices[office]?.status !== 'enrolled') return reject('Office is not enrolled');
      const existing = state.boards[key];
      if (existing) return reject(`Board key is already ${existing.status}`);
      if (enrolledBoards(state).some((board) => board.office === office))
        return reject('The office already has a Board key');
      return {
        ...state,
        company: adoption
          ? {
              ...company,
              boardSince: event.id,
              adoption: { entry: event.id, excluded: [...adoption.excluded] },
            }
          : company,
        boards: {
          ...state.boards,
          [key]: { key, office, name, status: 'enrolled', enrolledBy: event.id, removedBy: null },
        },
      };
    }

    case EVENT_TYPES.protocolRaised: {
      const parsed = parsePayload(protocolRaisedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      if (event.actor !== 'board') return reject('Only the Board can raise the protocol floor');
      // A floor no higher than one before it changes nothing.
      const floor = Math.max(state.company.floor ?? 0, parsed.value.floor);
      return { ...state, company: { ...state.company, floor } };
    }

    case EVENT_TYPES.boardRevoked: {
      const parsed = parsePayload(boardRevokedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      if (event.actor !== 'board') return reject('Only the Board can revoke a Board key');
      const target = state.boards[parsed.value.key];
      if (!target) return reject('Board key is not enrolled');
      if (target.status !== 'enrolled') return reject(`Board key is already ${target.status}`);
      if (enrolledBoards(state).length === 1) return reject('Cannot revoke the last Board key');
      return {
        ...state,
        boards: {
          ...state.boards,
          [target.key]: { ...target, status: 'revoked', removedBy: event.id },
        },
      };
    }

    case EVENT_TYPES.officeRevoked:
    case EVENT_TYPES.officeRetired: {
      const parsed = parsePayload(officeRemovedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const payload = parsed.value;
      const verb = event.type === EVENT_TYPES.officeRevoked ? 'revoke' : 'retire';
      if (event.actor !== 'board') return reject(`Only the Board can ${verb} an office`);
      const target = state.offices[payload.office];
      if (!target) return reject('Office is not enrolled');
      if (target.status !== 'enrolled') return reject(`Office is already ${target.status}`);
      if (enrolledOffices(state).length === 1)
        return reject('Cannot remove the last enrolled office');
      // Removing an office removes its Board key too.
      const boards = { ...state.boards };
      for (const board of enrolledBoards(state)) {
        if (board.office === payload.office)
          boards[board.key] = { ...board, status: 'revoked', removedBy: event.id };
      }
      if (state.company.boardSince && enrolledBoards({ ...state, boards }).length === 0)
        return reject('Cannot remove the office with the last Board key');
      return {
        ...state,
        offices: {
          ...state.offices,
          [payload.office]: {
            ...target,
            status: verb === 'revoke' ? 'revoked' : 'retired',
            removedBy: event.id,
          },
        },
        boards,
      };
    }

    default:
      return state;
  }
}

function keyMatches(office: string, publicKey: string): boolean {
  try {
    return officeIdFromPublicKey(publicKey) === office;
  } catch {
    return false;
  }
}

export interface FoundCompanyOptions {
  keys: OfficeKeys;
  /** The founding office's Board key: the company's first Board device (ADR-0030). */
  boardKeys?: OfficeKeys | undefined;
  /** Passed to the ledger: refuses local drafts. */
  authorize?: LedgerOptions['authorize'];
  store: EventStore;
  clock: Clock;
  name: string;
  slug: string;
  officeName: string;
  template?: string | null;
  autonomy?: Autonomy;
  ids?: IdSource;
}

export interface CompanyLedger {
  readonly company: string;
  readonly ledger: Ledger;
  readonly directory: KeyDirectory;
}

/** Creates a company whose first member is this office, by writing the genesis entry. */
export async function foundCompany(
  options: FoundCompanyOptions,
): Promise<CompanyLedger & { genesis: SignedEvent }> {
  if ((await options.store.count()) > 0)
    throw new Error('This store already holds a company ledger');
  const parsed = parsePayload(companyCreatedPayloadSchema, {
    name: options.name,
    slug: options.slug,
    template: options.template ?? null,
    autonomy: options.autonomy ?? 'balanced',
    foundingOffice: {
      office: options.keys.officeId,
      publicKey: options.keys.publicKey,
      name: options.officeName,
    },
    ...(options.boardKeys && { boardKey: options.boardKeys.publicKey }),
  });
  if (!parsed.ok) throw new TypeError(parsed.reason);
  const payload: CompanyCreatedPayload = parsed.value;
  const ids = options.ids ?? {
    now: () => options.clock.now(),
    randomBytes: systemIdSource.randomBytes,
  };
  const company = newId('cmp', ids);
  const directory = new KeyDirectory([
    { office: options.keys.officeId, publicKey: options.keys.publicKey },
  ]);
  const ledger = await Ledger.open({
    company,
    keys: options.keys,
    boardKeys: options.boardKeys,
    authorize: options.authorize,
    store: options.store,
    clock: options.clock,
    trust: directory,
  });
  const [genesis] = await ledger.append({
    type: EVENT_TYPES.companyCreated,
    actor: 'board',
    subject: company,
    payload: payload as JsonValue,
  });
  return { company, ledger, directory, genesis: genesis as SignedEvent };
}

export interface OpenCompanyOptions {
  keys: OfficeKeys;
  /** This office's Board key (ADR-0030), which has authority only once enrolled. */
  boardKeys?: OfficeKeys | undefined;
  /** Passed to the ledger: refuses local drafts. */
  authorize?: LedgerOptions['authorize'];
  store: EventStore;
  clock: Clock;
  /** Required when the store is empty, as on an office that is joining. */
  company?: string;
  /** Keys known out of band, such as the office met during pairing. */
  bootstrap?: Iterable<{ office: string; publicKey: string }>;
  maxDriftMs?: number;
}

/** Opens the ledger of an existing company, or of one this office is joining. */
export async function openCompany(options: OpenCompanyOptions): Promise<CompanyLedger> {
  const [first] = await options.store.readSince(0, 1);
  const company = first?.event.company ?? options.company;
  if (!company) throw new Error('The store is empty; pass the id of the company to join');
  if (options.company && options.company !== company) {
    throw new Error(`This store holds company ${company}, not ${options.company}`);
  }
  const directory = await KeyDirectory.load(options.store, [
    { office: options.keys.officeId, publicKey: options.keys.publicKey },
    ...(options.bootstrap ?? []),
  ]);
  const ledger = await Ledger.open({
    company,
    keys: options.keys,
    boardKeys: options.boardKeys,
    authorize: options.authorize,
    store: options.store,
    clock: options.clock,
    trust: directory,
    ...(options.maxDriftMs === undefined ? {} : { maxDriftMs: options.maxDriftMs }),
  });
  return { company, ledger, directory };
}

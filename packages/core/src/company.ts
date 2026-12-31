import {
  type Autonomy,
  autonomyChangedPayloadSchema,
  type CompanyCreatedPayload,
  companyCreatedPayloadSchema,
  EVENT_TYPES,
  type IdSource,
  newId,
  officeAdvertisedPayloadSchema,
  officeEnrolledPayloadSchema,
  officeRemovedPayloadSchema,
  parsePayload,
  type SignedEvent,
  systemIdSource,
} from '@directorate/shared';
import type { Clock } from './clock.js';
import type { EventStore } from './event-store.js';
import { KeyDirectory } from './key-directory.js';
import { type OfficeKeys, officeIdFromPublicKey } from './keys.js';
import { Ledger } from './ledger.js';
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
  readonly rejected: readonly RejectedEntry[];
}

/**
 * Company profile and mesh membership. It also decides which entries are valid at their position
 * in history: entries before the company exists, from offices that are not enrolled (or were
 * revoked or retired), and membership changes not made by the Board are rejected.
 *
 * On its own it judges a removal by fold order. Run with a `TrustJudge` (ADR-0030), a removal also
 * voids the removed office's entries beyond its frontier, however early they sort.
 */
export const companyProjection: Projection<CompanyState> = {
  name: 'company',
  initial: () => ({ company: null, offices: {}, rejected: [] }),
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
      },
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
          },
        },
      };
    }

    case EVENT_TYPES.officeAdvertised: {
      const parsed = parsePayload(officeAdvertisedPayloadSchema, event.payload);
      if (!parsed.ok) return reject(parsed.reason);
      const { office, addresses, protocol } = parsed.value;
      if (event.actor !== 'system') return reject('Offices advertise themselves as the system');
      if (office !== event.office) return reject('An office advertises only itself');
      return {
        ...state,
        offices: { ...state.offices, [office]: { ...author, addresses: [...addresses], protocol } },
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
    store: options.store,
    clock: options.clock,
    trust: directory,
  });
  const [genesis] = await ledger.append({
    type: EVENT_TYPES.companyCreated,
    actor: 'board',
    subject: company,
    payload,
  });
  return { company, ledger, directory, genesis: genesis as SignedEvent };
}

export interface OpenCompanyOptions {
  keys: OfficeKeys;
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
    store: options.store,
    clock: options.clock,
    trust: directory,
    ...(options.maxDriftMs === undefined ? {} : { maxDriftMs: options.maxDriftMs }),
  });
  return { company, ledger, directory };
}

import {
  companyCreatedPayloadSchema,
  EVENT_TYPES,
  officeEnrolledPayloadSchema,
  type SignedEvent,
} from '@directorate/shared';
import type { EventStore } from './event-store.js';
import { officeIdFromPublicKey } from './keys.js';
import type { TrustResolver } from './ledger.js';

/**
 * Every office public key the company's ledger has ever introduced, for verifying signatures.
 *
 * Keys are learned from `company.created` and `office.enrolled` entries as soon as the ledger
 * stores them, so entries from a newly enrolled office in the same sync are accepted. Knowing a key
 * only means a signature can be checked: whether the office was allowed to write at that point in
 * history (enrolled, not revoked, enrollment authorized) is judged when projections apply the entry.
 */
export class KeyDirectory implements TrustResolver {
  readonly #keys = new Map<string, string>();

  /** `bootstrap` holds keys known out of band, such as the peer met during pairing. */
  constructor(bootstrap: Iterable<{ office: string; publicKey: string }> = []) {
    for (const { office, publicKey } of bootstrap) this.add(office, publicKey);
  }

  /** Rebuilds the directory from every entry in a store. */
  static async load(
    store: EventStore,
    bootstrap: Iterable<{ office: string; publicKey: string }> = [],
    pageSize = 1000,
  ): Promise<KeyDirectory> {
    const directory = new KeyDirectory(bootstrap);
    for (let after = 0; ; ) {
      const page = await store.readSince(after, pageSize);
      for (const { event } of page) directory.observe(event);
      const last = page.at(-1);
      if (!last || page.length < pageSize) break;
      after = last.localSeq;
    }
    return directory;
  }

  get size(): number {
    return this.#keys.size;
  }

  publicKeyFor(office: string): string | undefined {
    return this.#keys.get(office);
  }

  /** Adds a key after checking that it is the one the office id was derived from. */
  add(office: string, publicKey: string): void {
    let derived: string;
    try {
      derived = officeIdFromPublicKey(publicKey);
    } catch {
      throw new TypeError(`Invalid public key for ${office}`);
    }
    if (derived !== office) throw new TypeError(`Public key does not belong to ${office}`);
    this.#keys.set(office, publicKey);
  }

  observe(event: SignedEvent): void {
    let identity: { office: string; publicKey: string } | undefined;
    if (event.type === EVENT_TYPES.companyCreated) {
      identity = companyCreatedPayloadSchema.safeParse(event.payload).data?.foundingOffice;
    } else if (event.type === EVENT_TYPES.officeEnrolled) {
      identity = officeEnrolledPayloadSchema.safeParse(event.payload).data;
    }
    if (!identity || this.#keys.has(identity.office)) return;
    try {
      this.add(identity.office, identity.publicKey);
    } catch {
      // A mismatched key is ignored here; the projection marks the entry rejected.
    }
  }
}

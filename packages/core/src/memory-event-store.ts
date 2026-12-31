import type { SignedEvent } from '@directorate/shared';
import {
  type AppendResult,
  compareBranchOrder,
  type EventStore,
  EventStoreConflictError,
  type ForkInfo,
  isAfterBranchPosition,
  type OfficeHead,
  type OrderCursor,
  type StoredEvent,
} from './event-store.js';
import { compareEventOrder } from './events.js';

/** Reference in-memory adapter. Used by tests and the network simulator. */
export class MemoryEventStore implements EventStore {
  readonly #byId = new Map<string, StoredEvent>();
  readonly #byOffice = new Map<string, SignedEvent[]>();
  readonly #evidence = new Map<string, SignedEvent[]>();
  readonly #log: StoredEvent[] = [];
  #ordered: SignedEvent[] | null = null;

  async append(events: readonly SignedEvent[]): Promise<AppendResult> {
    const staged = new Map<string, number>();
    const appended: SignedEvent[] = [];
    const duplicates: string[] = [];
    const inBatch = new Set<string>();

    for (const event of events) {
      if (this.#byId.has(event.id) || inBatch.has(event.id)) {
        duplicates.push(event.id);
        continue;
      }
      const headSeq = staged.get(event.office) ?? this.#byOffice.get(event.office)?.length ?? 0;
      if (event.officeSeq <= headSeq) {
        throw new EventStoreConflictError('equivocation', event.office, event.officeSeq);
      }
      if (event.officeSeq > headSeq + 1) {
        throw new EventStoreConflictError('gap', event.office, event.officeSeq);
      }
      staged.set(event.office, event.officeSeq);
      inBatch.add(event.id);
      appended.push(event);
    }

    for (const event of appended) {
      const stored = { localSeq: this.#log.length + 1, event };
      this.#log.push(stored);
      this.#byId.set(event.id, stored);
      const chain = this.#byOffice.get(event.office) ?? [];
      chain.push(event);
      this.#byOffice.set(event.office, chain);
    }
    if (appended.length > 0) this.#ordered = null;
    return { appended, duplicates };
  }

  async appendEvidence(events: readonly SignedEvent[]): Promise<AppendResult> {
    const appended: SignedEvent[] = [];
    const duplicates: string[] = [];
    for (const event of events) {
      if (this.#byId.has(event.id)) {
        duplicates.push(event.id);
        continue;
      }
      const stored = { localSeq: this.#log.length + 1, event };
      this.#log.push(stored);
      this.#byId.set(event.id, stored);
      const branch = this.#evidence.get(event.office) ?? [];
      branch.push(event);
      this.#evidence.set(event.office, branch);
      appended.push(event);
    }
    if (appended.length > 0) this.#ordered = null;
    return { appended, duplicates };
  }

  async forks(): Promise<Map<string, ForkInfo>> {
    const forks = new Map<string, ForkInfo>();
    for (const [office, evidence] of this.#evidence) {
      const seqs = evidence.map((event) => event.officeSeq);
      const head = this.#byOffice.get(office)?.length ?? 0;
      forks.set(office, { forkedAt: Math.min(...seqs), highest: Math.max(head, ...seqs) });
    }
    return forks;
  }

  async readBranches(
    office: string,
    afterSeq: number,
    limit: number,
    afterId?: string,
  ): Promise<SignedEvent[]> {
    return [...(this.#byOffice.get(office) ?? []), ...(this.#evidence.get(office) ?? [])]
      .filter((event) => isAfterBranchPosition(event, afterSeq, afterId))
      .sort(compareBranchOrder)
      .slice(0, limit);
  }

  async get(id: string): Promise<SignedEvent | undefined> {
    return this.#byId.get(id)?.event;
  }

  async getMany(ids: readonly string[]): Promise<Map<string, SignedEvent>> {
    const found = new Map<string, SignedEvent>();
    for (const id of ids) {
      const stored = this.#byId.get(id);
      if (stored) found.set(id, stored.event);
    }
    return found;
  }

  async frontier(): Promise<Map<string, OfficeHead>> {
    const heads = new Map<string, OfficeHead>();
    for (const [office, chain] of this.#byOffice) {
      const last = chain.at(-1);
      if (last) heads.set(office, { officeSeq: last.officeSeq, id: last.id, hlc: last.hlc });
    }
    return heads;
  }

  async readOffice(office: string, afterSeq: number, limit: number): Promise<SignedEvent[]> {
    return (this.#byOffice.get(office) ?? []).slice(Math.max(0, afterSeq), afterSeq + limit);
  }

  async readSince(afterLocalSeq: number, limit: number): Promise<StoredEvent[]> {
    return this.#log.slice(Math.max(0, afterLocalSeq), afterLocalSeq + limit);
  }

  async readOrdered(after: OrderCursor | null, limit: number): Promise<SignedEvent[]> {
    this.#ordered ??= this.#log.map((s) => s.event).sort(compareEventOrder);
    const ordered = this.#ordered;
    let start = 0;
    if (after) {
      start = ordered.findIndex((event) => compareEventOrder(event, after) > 0);
      if (start === -1) return [];
    }
    return ordered.slice(start, start + limit);
  }

  async count(): Promise<number> {
    return this.#log.length;
  }

  async close(): Promise<void> {}
}

import type { SignedEvent } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { compareBranchOrder, type EventStore, EventStoreConflictError } from '../event-store.js';
import { compareEventOrder } from '../events.js';
import { buildChain, TEST_EPOCH_MS, testOfficeKeys } from './fixtures.js';

/**
 * Behavior every EventStore adapter must have. Run it from each adapter's tests:
 * `describeEventStoreContract('sqlite', () => new SqliteEventStore(':memory:'))`.
 */
export function describeEventStoreContract(
  name: string,
  create: () => EventStore | Promise<EventStore>,
): void {
  describe(`EventStore contract: ${name}`, () => {
    const a = testOfficeKeys(1);
    const b = testOfficeKeys(2);

    async function withStore(run: (store: EventStore) => Promise<void>): Promise<void> {
      const store = await create();
      try {
        await run(store);
      } finally {
        await store.close();
      }
    }

    it('appends, reads back and reports the frontier', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 3);
        const result = await store.append(chain);
        expect(result.appended.map((e) => e.id)).toEqual(chain.map((e) => e.id));
        expect(result.duplicates).toEqual([]);
        expect(await store.get(chain[1]?.id ?? '')).toEqual(chain[1]);
        expect(await store.get('f'.repeat(64))).toBeUndefined();
        expect(await store.count()).toBe(3);
        const last = chain[2];
        expect(await store.frontier()).toEqual(
          new Map([[a.officeId, { officeSeq: 3, id: last?.id, hlc: last?.hlc }]]),
        );
      }));

    it('returns stored events with exact content', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 1);
        await store.append(chain);
        const read = await store.get(chain[0]?.id ?? '');
        expect(JSON.stringify(read)).toBe(JSON.stringify(chain[0]));
      }));

    it('treats re-appending the same entries as idempotent', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 2);
        await store.append(chain);
        const again = await store.append([...chain, ...buildChain(a, 1, { after: chain[1] })]);
        expect(again.duplicates).toEqual(chain.map((e) => e.id));
        expect(again.appended).toHaveLength(1);
        expect(await store.count()).toBe(3);
      }));

    it('rejects gaps and equivocation atomically', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 3);
        await store.append(chain.slice(0, 1));
        await expect(store.append(chain.slice(2))).rejects.toMatchObject({ kind: 'gap' });
        const fork = buildChain(a, 1, { startMs: 99 });
        await expect(store.append([...chain.slice(1, 2), ...fork])).rejects.toBeInstanceOf(
          EventStoreConflictError,
        );
        expect(await store.count()).toBe(1);
        await expect(store.append(fork)).rejects.toMatchObject({ kind: 'equivocation' });
        expect(await store.count()).toBe(1);
      }));

    it('pages through one office and through local insertion order', () =>
      withStore(async (store) => {
        const chainA = buildChain(a, 4);
        const chainB = buildChain(b, 2);
        await store.append(chainA.slice(0, 2));
        await store.append(chainB);
        await store.append(chainA.slice(2));
        expect((await store.readOffice(a.officeId, 1, 2)).map((e) => e.officeSeq)).toEqual([2, 3]);
        expect(await store.readOffice(testOfficeKeys(9).officeId, 0, 10)).toEqual([]);
        const page1 = await store.readSince(0, 3);
        const page2 = await store.readSince(page1.at(-1)?.localSeq ?? 0, 10);
        expect([...page1, ...page2].map((s) => s.event.id)).toEqual(
          [...chainA.slice(0, 2), ...chainB, ...chainA.slice(2)].map((e) => e.id),
        );
        expect(page1.map((s) => s.localSeq)).toEqual([1, 2, 3]);
        expect(await store.readSince(6, 10)).toEqual([]);
      }));

    it('reads in global order with a cursor', () =>
      withStore(async (store) => {
        // Both offices start at the same wall time, so the order falls back to office id.
        const chainA = buildChain(a, 3, { startMs: 1000 });
        const chainB = buildChain(b, 3, { startMs: 1000 });
        await store.append(chainB);
        await store.append(chainA);
        const expected = [...chainA, ...chainB].sort(compareEventOrder).map((e) => e.id);
        const first = await store.readOrdered(null, 4);
        const last = first.at(-1);
        if (!last) throw new Error('expected a page');
        const rest = await store.readOrdered(
          { hlc: last.hlc, office: last.office, officeSeq: last.officeSeq, id: last.id },
          10,
        );
        expect([...first, ...rest].map((e) => e.id)).toEqual(expected);
      }));

    it('keeps a forked office’s other branch beside its chain', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 3);
        await store.append(chain);
        expect(await store.forks()).toEqual(new Map());
        // Another branch from the first entry, sequence numbers 2 to 4, signed at the same moments
        // as the chain's: the global order falls back to ids.
        const branch = buildChain(a, 3, {
          after: chain[0],
          startMs: TEST_EPOCH_MS + 1,
          type: 'test.branched',
        });
        expect(branch[0]?.hlc).toBe(chain[1]?.hlc);
        expect((await store.appendEvidence(branch)).appended).toEqual(branch);
        const head = chain[2];
        if (!head) throw new Error('expected a chain');
        expect((await store.appendEvidence([...branch, head])).duplicates).toEqual(
          [...branch, head].map((e) => e.id),
        );

        // The chain is what it was; reads by id and in order include the branch.
        expect(await store.frontier()).toEqual(
          new Map([[a.officeId, { officeSeq: 3, id: head?.id, hlc: head?.hlc }]]),
        );
        expect(await store.readOffice(a.officeId, 0, 10)).toEqual(chain);
        expect(await store.get(branch[1]?.id ?? '')).toEqual(branch[1]);
        expect((await store.getMany(branch.map((e) => e.id))).size).toBe(3);
        expect(await store.count()).toBe(6);
        const all = [...chain, ...branch];
        const ordered = [...all].sort(compareEventOrder).map((e) => e.id);
        expect((await store.readOrdered(null, 10)).map((e) => e.id)).toEqual(ordered);
        const stepped: string[] = [];
        for (let after = null as SignedEvent | null; ; ) {
          const [next] = await store.readOrdered(after, 1);
          if (!next) break;
          stepped.push(next.id);
          after = next;
        }
        expect(stepped).toEqual(ordered);
        expect((await store.readSince(0, 10)).map((s) => s.event.id)).toEqual(all.map((e) => e.id));
        expect(await store.forks()).toEqual(new Map([[a.officeId, { forkedAt: 2, highest: 4 }]]));

        // Every branch, by sequence number then id, a page at a time.
        const ids = (events: readonly { id: string }[]) => events.map((e) => e.id);
        const after1 = [...all.slice(1)].sort(compareBranchOrder);
        expect(ids(await store.readBranches(a.officeId, 1, 10))).toEqual(ids(after1));
        expect(ids(await store.readBranches(a.officeId, 3, 10))).toEqual(ids(after1.slice(4)));
        const paged: string[] = [];
        let position: { officeSeq: number; id?: string } = { officeSeq: 1 };
        for (;;) {
          const page = await store.readBranches(a.officeId, position.officeSeq, 1, position.id);
          const [last] = page;
          if (!last) break;
          expect(page).toHaveLength(1);
          paged.push(last.id);
          position = { officeSeq: last.officeSeq, id: last.id };
        }
        expect(paged).toEqual(ids(after1));
        expect(await store.readBranches(b.officeId, 0, 10)).toEqual([]);

        // The chain grows on, and evidence is not appended to it again.
        expect((await store.append(branch.slice(0, 1))).duplicates).toEqual([branch[0]?.id]);
        const next = buildChain(a, 1, { after: head });
        expect((await store.append(next)).appended).toEqual(next);
        expect((await store.frontier()).get(a.officeId)?.id).toBe(next[0]?.id);
      }));

    it('reads many by id, ignoring unknown ids', () =>
      withStore(async (store) => {
        const chain = buildChain(a, 2);
        await store.append(chain);
        const found = await store.getMany([chain[0]?.id ?? '', 'e'.repeat(64)]);
        expect([...found.keys()]).toEqual([chain[0]?.id]);
      }));
  });
}

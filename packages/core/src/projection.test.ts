import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { Ledger } from './ledger.js';
import { MemoryEventStore } from './memory-event-store.js';
import { type Projection, ProjectionRunner } from './projection.js';
import { buildChain, staticTrust, TEST_COMPANY, testOfficeKeys } from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);

const ids: Projection<readonly string[]> = {
  name: 'ids',
  initial: () => [],
  apply: (state, event) => [...state, event.id],
};

async function orderedIds(store: MemoryEventStore): Promise<string[]> {
  return (await store.readOrdered(null, 10_000)).map((e) => e.id);
}

describe('ProjectionRunner', () => {
  it('folds stored entries in global order', async () => {
    const store = new MemoryEventStore();
    await store.append(buildChain(B, 2, { startMs: 1000 }));
    await store.append(buildChain(A, 3, { startMs: 1000 }));
    const runner = new ProjectionRunner(store, ids);
    expect(await runner.update()).toEqual(await orderedIds(store));
    expect(runner.applied).toBe(5);
    expect(runner.position).toMatchObject({ office: A.officeId, officeSeq: 3 });
  });

  it('rewinds to the newest snapshot before a late entry and replays', async () => {
    const store = new MemoryEventStore();
    const runner = new ProjectionRunner(store, ids, { snapshotEvery: 2 });
    await store.append(buildChain(A, 6, { startMs: 1000 }));
    await runner.update();

    const late = buildChain(B, 1, { startMs: 1002 });
    await store.append(late);
    expect(await runner.update(late)).toEqual(await orderedIds(store));
    // Snapshots sat after entries 2, 4 and 6 (t=1001, 1003, 1005); the late entry at t=1002 restores
    // the one after entry 2 and replays the four entries after it.
    expect(runner.stats).toEqual({ rewinds: 1, replayed: 4 });
    expect(runner.applied).toBe(7);
  });

  it('rebuilds from scratch when the late entry is older than every snapshot', async () => {
    const store = new MemoryEventStore();
    const runner = new ProjectionRunner(store, ids, { snapshotEvery: 2, maxSnapshots: 1 });
    await store.append(buildChain(A, 6, { startMs: 1000 }));
    await runner.update();
    const late = buildChain(B, 1, { startMs: 999 });
    await store.append(late);
    expect(await runner.update(late)).toEqual(await orderedIds(store));
    expect(runner.stats).toEqual({ rewinds: 1, replayed: 6 });
  });

  it('does not rewind for entries it has already applied', async () => {
    const store = new MemoryEventStore();
    const chain = buildChain(A, 3);
    await store.append(chain);
    const runner = new ProjectionRunner(store, ids);
    await runner.update();
    await runner.update(chain);
    expect(runner.stats.rewinds).toBe(0);
  });

  it('rebuilds on request', async () => {
    const store = new MemoryEventStore();
    await store.append(buildChain(A, 3));
    const runner = new ProjectionRunner(store, ids);
    await runner.update();
    expect(await runner.rebuild()).toEqual(await orderedIds(store));
    expect(runner.applied).toBe(3);
  });

  it('follows a ledger', async () => {
    const store = new MemoryEventStore();
    const ledger = await Ledger.open({
      company: TEST_COMPANY,
      keys: A,
      store,
      clock: new VirtualClock(),
      trust: staticTrust(A, B),
    });
    const runner = new ProjectionRunner(store, ids);
    const stop = runner.follow(ledger);
    await ledger.append({ type: 'test.happened', actor: 'system', payload: {} });
    await ledger.ingest(buildChain(B, 2));
    await runner.idle();
    expect(runner.state).toEqual(await orderedIds(store));
    stop();
    await ledger.append({ type: 'test.happened', actor: 'system', payload: {} });
    await runner.idle();
    expect(runner.applied).toBe(3);
  });

  it('reports failures of followed updates', async () => {
    const store = new MemoryEventStore();
    const ledger = await Ledger.open({
      company: TEST_COMPANY,
      keys: A,
      store,
      clock: new VirtualClock(),
      trust: staticTrust(A),
    });
    const failing: Projection<number> = {
      name: 'failing',
      initial: () => 0,
      apply: () => {
        throw new Error('bad projection');
      },
    };
    const errors: unknown[] = [];
    new ProjectionRunner(store, failing).follow(ledger, (e) => errors.push(e));
    await ledger.append({ type: 'test.happened', actor: 'system', payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toEqual([new Error('bad projection')]);
  });

  it('validates its options', () => {
    expect(() => new ProjectionRunner(new MemoryEventStore(), ids, { snapshotEvery: 0 })).toThrow(
      RangeError,
    );
  });
});

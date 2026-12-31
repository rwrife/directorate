import type { EventDraft, SignedEvent } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { Ledger } from './ledger.js';
import { MemoryEventStore } from './memory-event-store.js';
import { entriesBeyond, ledgerPeer, type MeshPeer, syncWith, toFrontier } from './sync.js';
import {
  buildChain,
  staticTrust,
  TEST_COMPANY,
  TEST_EPOCH_MS,
  testOfficeKeys,
} from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);
const D = testOfficeKeys(4);

async function office(keys: typeof A, ...entries: SignedEvent[]): Promise<Ledger> {
  const ledger = await Ledger.open({
    company: TEST_COMPANY,
    keys,
    store: new MemoryEventStore(),
    clock: new VirtualClock(TEST_EPOCH_MS + 60_000),
    trust: staticTrust(A, B, C),
  });
  if (entries.length > 0)
    expect((await ledger.ingest(entries)).accepted).toHaveLength(entries.length);
  return ledger;
}

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

function counting(peer: MeshPeer): MeshPeer & { reads: number; writes: number } {
  const counted = {
    reads: 0,
    writes: 0,
    frontier: () => peer.frontier(),
    read: (...args: Parameters<MeshPeer['read']>) => {
      counted.reads++;
      return peer.read(...args);
    },
    write: (...args: Parameters<MeshPeer['write']>) => {
      counted.writes++;
      return peer.write(...args);
    },
  };
  return counted;
}

describe('syncWith', () => {
  it('pulls and pushes a page at a time until both hold the same entries', async () => {
    const shared = buildChain(C, 5);
    const a = await office(A, ...shared);
    const b = await office(B, ...shared.slice(0, 2));
    await a.append(Array.from({ length: 7 }, (_, n) => noted(n)));
    await b.append(Array.from({ length: 4 }, (_, n) => noted(n)));
    const peer = counting(ledgerPeer(b));

    const report = await syncWith(a, peer, { pageSize: 2 });

    expect(report.stopped).toBeNull();
    expect(report.pulled).toMatchObject({ accepted: 4, rejected: [] });
    // a's 7 entries cite C's head, which b gets in the same sync: they wait, then go in.
    expect(report.pushed).toMatchObject({ accepted: 10, rejected: [] });
    expect(peer.reads).toBe(2);
    expect(peer.writes).toBe(6);
    expect(toFrontier(a.frontier())).toEqual(toFrontier(b.frontier()));
    expect(b.pendingCount).toBe(0);

    // Nothing is left to do, so the next sync does no reads or writes.
    const again = counting(ledgerPeer(b));
    expect((await syncWith(a, again)).pulled.accepted).toBe(0);
    expect([again.reads, again.writes]).toEqual([0, 0]);
  });

  it('exchanges both branches of a forked office, wherever the logs part', async () => {
    // C wrote 1 to 6; a restored backup of C wrote on from its second entry.
    const ours = buildChain(C, 6);
    const branch = buildChain(C, 4, { after: ours[1], startMs: TEST_EPOCH_MS + 500 });
    const all = new Set([...ours, ...branch].map((e) => e.id));
    // The peer's head below, at and above this office's, on the other branch.
    for (const [mineLength, theirsLength] of [
      [6, 4],
      [5, 5],
      [3, 6],
    ] as const) {
      const a = await office(A, ...ours.slice(0, mineLength));
      const b = await office(B, ...ours.slice(0, 2), ...branch.slice(0, theirsLength - 2));
      await b.append(noted(1));
      const report = await syncWith(a, ledgerPeer(b), { pageSize: 2 });
      expect(report.stopped).toBeNull();
      expect(report.forked).toEqual([C.officeId]);
      for (const ledger of [a, b]) {
        const held = (await ledger.store.readBranches(C.officeId, 0, 100)).map((e) => e.id);
        const expected = [...ours.slice(0, mineLength), ...branch.slice(0, theirsLength - 2)];
        expect(new Set(held)).toEqual(new Set(expected.map((e) => e.id)));
        expect(held.every((id) => all.has(id))).toBe(true);
        expect([...(await ledger.forks()).values()]).toMatchObject([{ forkedAt: 3 }]);
      }
      expect(a.frontier().get(B.officeId)?.officeSeq).toBe(1);
      expect(b.pendingCount + a.pendingCount).toBe(0);

      // Holding the same branches, they exchange nothing more.
      const again = counting(ledgerPeer(b));
      const quiet = await syncWith(a, again);
      expect(quiet.forked).toEqual([C.officeId]);
      expect([again.reads, again.writes]).toEqual([0, 0]);
    }
  });

  it('writes a forked office from further back when the peer lacks the branch point', async () => {
    const ours = buildChain(C, 8);
    const branch = buildChain(C, 2, { after: ours[1], startMs: TEST_EPOCH_MS + 500 });
    const a = await office(A, ...ours, ...branch);
    // The peer claims C's entries up to 7 but holds only the first, so a starts at the fork.
    const b = await office(B, ...ours.slice(0, 1));
    const inner = ledgerPeer(b);
    const writes: number[] = [];
    const peer: MeshPeer = {
      ...inner,
      frontier: async () => ({ [C.officeId]: { officeSeq: 7, id: ours[6]?.id ?? '' } }),
      write: async (entries) => {
        writes.push(Math.min(...entries.map((e) => e.officeSeq)));
        return inner.write(entries);
      },
    };
    const report = await syncWith(a, peer, { pull: false });
    expect(report).toMatchObject({ stopped: null, forked: [C.officeId] });
    expect(writes).toEqual([3, 2]);
    expect((await b.forks()).get(C.officeId)?.tips).toEqual(
      (await a.forks()).get(C.officeId)?.tips,
    );
    expect(b.pendingCount).toBe(0);
  });

  it('stops when the peer sends a forged entry', async () => {
    const chain = buildChain(C, 2);
    const forged = { ...(chain[0] as SignedEvent), sig: (chain[1] as SignedEvent).sig };
    const a = await office(A);
    const peer: MeshPeer = {
      ...ledgerPeer(await office(B, ...chain)),
      read: async () => ({ entries: [forged], more: true }),
    };
    const report = await syncWith(a, peer);
    expect(report.stopped).toBe('The peer sent an entry that was refused: Invalid signature');
    expect(a.frontier().size).toBe(0);
  });

  it('resumes an interrupted sync without losing or repeating anything', async () => {
    const a = await office(A);
    const b = await office(B);
    await b.append(Array.from({ length: 6 }, (_, n) => noted(n)));
    const inner = ledgerPeer(b);
    let reads = 0;
    const flaky: MeshPeer = {
      ...inner,
      read: async (...args) => {
        if (++reads === 2) throw new Error('The connection dropped');
        return inner.read(...args);
      },
    };
    await expect(syncWith(a, flaky, { pageSize: 2 })).rejects.toThrow('The connection dropped');
    expect(a.frontier().get(B.officeId)?.officeSeq).toBe(2);

    const report = await syncWith(a, inner, { pageSize: 2 });
    expect(report.pulled).toMatchObject({ accepted: 4, duplicates: 0 });
    expect(toFrontier(a.frontier())).toEqual(toFrontier(b.frontier()));
  });

  it('holds entries whose predecessors are on a later page, then accepts them', async () => {
    // The office read first cites the head of the office read second.
    const [early, late] = [B, C].sort((x, y) => (x.officeId < y.officeId ? -1 : 1)) as [
      typeof B,
      typeof C,
    ];
    const cited = buildChain(late, 3);
    const citing = buildChain(early, 2, {
      startMs: TEST_EPOCH_MS + 10,
      crossParents: [(cited[2] as SignedEvent).id],
    });
    const a = await office(A);
    const report = await syncWith(a, ledgerPeer(await office(D, ...cited, ...citing)), {
      pageSize: 2,
    });
    expect(report.stopped).toBeNull();
    expect(report.pulled.accepted).toBe(5);
    expect(report.pulled.deferred).toBeGreaterThan(0);
    expect(a.pendingCount).toBe(0);
  });

  it('reads and writes past entries that wait on another office, in one round', async () => {
    // a and b take turns, so each entry cites the other office's newest: logs that span pages.
    const a = await office(A);
    const b = await office(B);
    for (let n = 0; n < 20; n++) {
      await a.append(noted(n));
      await syncWith(b, ledgerPeer(a), { push: false });
      await b.append(noted(n));
      await syncWith(a, ledgerPeer(b), { push: false });
    }

    const pulling = await office(C);
    const source = counting(ledgerPeer(b));
    const pulled = await syncWith(pulling, source, { pageSize: 4, push: false });
    expect(pulled).toMatchObject({ stopped: null, pulled: { accepted: 40 } });
    expect(toFrontier(pulling.frontier())).toEqual(toFrontier(b.frontier()));
    expect(source.reads).toBe(10);

    const pushed = await office(C);
    const target = counting(ledgerPeer(pushed));
    const report = await syncWith(b, target, { pageSize: 4, pull: false });
    expect(report).toMatchObject({ stopped: null, pushed: { accepted: 40, duplicates: 0 } });
    expect(toFrontier(pushed.frontier())).toEqual(toFrontier(b.frontier()));
    expect(target.writes).toBe(10);
    expect(pulling.pendingCount + pushed.pendingCount).toBe(0);
  });

  it('refuses a malformed frontier', async () => {
    const peer: MeshPeer = {
      ...ledgerPeer(await office(B)),
      frontier: async () => ({ [C.officeId]: { officeSeq: 0, id: 'x' } }),
    };
    await expect(syncWith(await office(A), peer)).rejects.toThrow(
      'The peer sent a malformed frontier',
    );
  });
});

const ids = (entries: readonly SignedEvent[]) => entries.map((e) => e.id);

describe('entriesBeyond', () => {
  it('works out what an office at a frontier lacks, as a sync would', async () => {
    const chain = buildChain(C, 5);
    const a = await office(A, ...chain);
    const heads = a.frontier();
    const own = await a.append([noted(1), noted(2)]);
    const at2 = { [C.officeId]: { officeSeq: 2, id: chain[1]?.id ?? '' } };
    expect(ids(await entriesBeyond(a, at2))).toEqual(ids([...chain.slice(2), ...own]));
    // As of a frontier taken before its own entries, it reads no further.
    expect(ids(await entriesBeyond(a, at2, { heads }))).toEqual(ids(chain.slice(2)));
    expect(await entriesBeyond(a, toFrontier(a.frontier()))).toEqual([]);
  });

  it('gives every branch of a forked office from before the fork', async () => {
    const ours = buildChain(C, 6);
    const branch = buildChain(C, 3, { after: ours[1], startMs: TEST_EPOCH_MS + 500 });
    const a = await office(A, ...ours, ...branch);
    const atFive = { [C.officeId]: { officeSeq: 5, id: ours[4]?.id ?? '' } };
    expect(new Set(ids(await entriesBeyond(a, atFive)))).toEqual(
      new Set(ids([...ours.slice(2), ...branch])),
    );
    expect(await entriesBeyond(a, toFrontier(a.frontier(), await a.forks()))).toEqual([]);

    // Neither side knows where the logs part, so the office whose head differs gets all of it.
    const b = await office(B, ...ours);
    const onBranch = { [C.officeId]: { officeSeq: 4, id: branch[1]?.id ?? '' } };
    expect(ids(await entriesBeyond(b, onBranch))).toEqual(ids(ours));
    const c = await office(C, ...ours.slice(0, 2), ...branch.slice(0, 2));
    await c.ingest(await entriesBeyond(b, onBranch));
    expect((await c.forks()).get(C.officeId)?.forkedAt).toBe(3);
  });
});

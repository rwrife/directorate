import type { EventDraft, SignedEvent } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { Ledger } from './ledger.js';
import { MemoryEventStore } from './memory-event-store.js';
import { ledgerPeer, type MeshPeer, syncWith, toFrontier } from './sync.js';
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

  it('finds a fork below or at the peer’s head and stops before taking anything', async () => {
    const ours = buildChain(C, 3);
    const theirs = buildChain(C, 3, { startMs: TEST_EPOCH_MS + 500 });
    const a = await office(A, ...ours);
    for (const length of [2, 3]) {
      const b = await office(B, ...theirs.slice(0, length));
      await b.append(noted(1));
      const report = await syncWith(a, ledgerPeer(b));
      expect(report.forks).toEqual([
        {
          office: C.officeId,
          officeSeq: length,
          ours: ours[length - 1]?.id,
          theirs: theirs[length - 1]?.id,
        },
      ]);
      expect(report.stopped).toBe(`Fork in ${C.officeId}'s log`);
      expect(a.frontier().has(B.officeId)).toBe(false);
      expect(b.frontier().has(A.officeId)).toBe(false);
    }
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

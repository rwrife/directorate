import type { EventDraft, SignedEvent } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { signEvent, verifyEventSignature } from './events.js';
import type { OfficeKeys } from './keys.js';
import { Ledger, type LedgerOptions, type TrustResolver } from './ledger.js';
import { MemoryEventStore } from './memory-event-store.js';
import { buildChain, staticTrust, TEST_COMPANY, testOfficeKeys } from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);
const MINUTE = 60_000;

const draft = (n: number): EventDraft => ({
  type: 'test.happened',
  actor: 'system',
  payload: { n },
});

async function office(
  keys: OfficeKeys,
  overrides: Partial<LedgerOptions> = {},
): Promise<{ ledger: Ledger; clock: VirtualClock; store: MemoryEventStore }> {
  const clock = new VirtualClock();
  const store = new MemoryEventStore();
  const ledger = await Ledger.open({
    company: TEST_COMPANY,
    keys,
    store,
    clock,
    trust: staticTrust(A, B, C),
    ...overrides,
  });
  return { ledger, clock, store };
}

async function allEvents(store: MemoryEventStore): Promise<SignedEvent[]> {
  return (await store.readSince(0, 10_000)).map((s) => s.event);
}

describe('Ledger.append', () => {
  it('appends none of a batch the authorize hook refuses', async () => {
    const seen: number[] = [];
    const { ledger, store } = await office(A, {
      authorize: (drafts) => {
        seen.push(drafts.length);
        if (drafts.some((d) => d.actor === 'board')) throw new Error('Not the Board');
      },
    });
    await expect(ledger.append([draft(1), { ...draft(2), actor: 'board' }])).rejects.toThrow(
      'Not the Board',
    );
    expect(await store.count()).toBe(0);
    await ledger.append(draft(3));
    expect(seen).toEqual([2, 1]);
    expect((await allEvents(store)).map((e) => e.officeSeq)).toEqual([1]);
  });

  it('signs, chains and timestamps local entries', async () => {
    const { ledger, clock, store } = await office(A);
    const [first] = await ledger.append(draft(1));
    clock.advance(5);
    const [second, third] = await ledger.append([draft(2), draft(3)]);

    expect(first).toMatchObject({
      company: TEST_COMPANY,
      office: A.officeId,
      officeSeq: 1,
      parents: [],
    });
    expect(second).toMatchObject({ officeSeq: 2, parents: [first?.id] });
    expect(third).toMatchObject({ officeSeq: 3, parents: [second?.id] });
    expect(first?.hlc).toBe(`00${clock.now() - 5}-000000`);
    expect(second?.hlc).toBe(`00${clock.now()}-000000`);
    expect(third?.hlc).toBe(`00${clock.now()}-000001`);
    for (const event of [first, second, third]) {
      expect(verifyEventSignature(event as SignedEvent, A.publicKey)).toBe(true);
    }
    expect(await store.count()).toBe(3);
    expect(ledger.frontier().get(A.officeId)).toEqual({
      officeSeq: 3,
      id: third?.id,
      hlc: third?.hlc,
    });
  });

  it('fills defaults from the draft', async () => {
    const { ledger, clock } = await office(A, { keyEpoch: 2 });
    const [event] = await ledger.append({
      type: 'task.created',
      actor: 'board',
      subject: 'tsk_1',
      payload: { title: 'x' },
      correlationId: 'c1',
    });
    expect(event).toMatchObject({
      keyEpoch: 2,
      type: 'task.created',
      actor: 'board',
      subject: 'tsk_1',
      causationId: null,
      correlationId: 'c1',
      ts: clock.now(),
    });
  });

  it('returns nothing for an empty batch', async () => {
    const { ledger, store } = await office(A);
    expect(await ledger.append([])).toEqual([]);
    expect(await store.count()).toBe(0);
  });

  it('serializes concurrent appends into one chain', async () => {
    const { ledger, store } = await office(A);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ledger.append(draft(i))),
    );
    const events = results.flat();
    expect(events.map((e) => e.officeSeq).sort((x, y) => x - y)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    const stored = await allEvents(store);
    for (let i = 1; i < stored.length; i++) {
      expect(stored[i]?.parents[0]).toBe(stored[i - 1]?.id);
      expect((stored[i]?.hlc ?? '') > (stored[i - 1]?.hlc ?? '')).toBe(true);
    }
  });

  it('notifies subscribers and isolates their errors', async () => {
    const errors: unknown[] = [];
    const { ledger } = await office(A, { onListenerError: (e) => errors.push(e) });
    const seen: [number, string][] = [];
    ledger.subscribe(() => {
      throw new Error('listener bug');
    });
    const unsubscribe = ledger.subscribe((events, origin) => seen.push([events.length, origin]));
    await ledger.append([draft(1), draft(2)]);
    unsubscribe();
    await ledger.append(draft(3));
    expect(seen).toEqual([[2, 'local']]);
    expect(errors).toHaveLength(2);
  });

  it('continues the chain and clock after a restart, even if the wall clock went back', async () => {
    const { ledger, clock, store } = await office(A);
    clock.advance(1000);
    const [, last] = await ledger.append([draft(1), draft(2)]);
    clock.set(clock.now() - 10 * MINUTE);
    const reopened = await Ledger.open({
      company: TEST_COMPANY,
      keys: A,
      store,
      clock,
      trust: staticTrust(A),
    });
    const [next] = await reopened.append(draft(3));
    expect(next).toMatchObject({ officeSeq: 3, parents: [last?.id] });
    expect((next?.hlc ?? '') > (last?.hlc ?? '')).toBe(true);
  });

  it('remembers which remote heads it linked to across a restart', async () => {
    const { ledger, clock, store } = await office(B);
    const fromA = buildChain(A, 2);
    const fromC = buildChain(C, 1);
    await ledger.ingest([...fromA.slice(0, 1), ...fromC]);
    await ledger.append(draft(1));
    await ledger.ingest(fromA.slice(1));
    const [b2] = await ledger.append(draft(2));
    expect(b2?.parents).toEqual([expect.any(String), fromA[1]?.id]);

    const reopen = () =>
      Ledger.open({ company: TEST_COMPANY, keys: B, store, clock, trust: staticTrust(A, C) });
    const [b3] = await (await reopen()).append(draft(3));
    expect(b3?.parents).toEqual([b2?.id]);

    const [a3] = buildChain(A, 1, { after: fromA[1] });
    const restarted = await reopen();
    await restarted.ingest([a3]);
    const [b4] = await restarted.append(draft(4));
    expect(b4?.parents).toEqual([b3?.id, a3?.id]);
  });

  it('links to new heads of other offices once', async () => {
    const a = await office(A);
    const b = await office(B);
    const fromA = await a.ledger.append([draft(1), draft(2)]);
    await b.ledger.ingest(fromA);

    const [b1, b2] = await b.ledger.append([draft(1), draft(2)]);
    expect(b1?.parents).toEqual([fromA[1]?.id]);
    expect(b2?.parents).toEqual([b1?.id]);
    const [b3] = await b.ledger.append(draft(3));
    expect(b3?.parents).toEqual([b2?.id]);

    const c = await office(C);
    const fromC = await c.ledger.append(draft(1));
    const [a3] = await a.ledger.append(draft(3));
    await b.ledger.ingest([...fromC, a3]);
    const [b4] = await b.ledger.append(draft(4));
    const crossParents = [
      [A.officeId, a3?.id],
      [C.officeId, fromC[0]?.id],
    ]
      .sort(([x], [y]) => ((x ?? '') < (y ?? '') ? -1 : 1))
      .map(([, id]) => id);
    expect(b4?.parents).toEqual([b3?.id, ...crossParents]);
  });
});

describe('Ledger.ingest', () => {
  it('accepts valid entries from another office in any order', async () => {
    const { ledger, store } = await office(B);
    const remote: [number, string][] = [];
    ledger.subscribe((events, origin) => remote.push([events.length, origin]));
    const chain = buildChain(A, 4);
    const report = await ledger.ingest([...chain].reverse());
    expect(report.accepted.map((e) => e.officeSeq)).toEqual([1, 2, 3, 4]);
    expect(report).toMatchObject({ duplicates: [], deferred: [], rejected: [] });
    expect(await store.count()).toBe(4);
    expect(ledger.frontier().get(A.officeId)?.id).toBe(chain[3]?.id);
    expect(remote).toEqual([[4, 'remote']]);
  });

  it('reports entries it already has as duplicates', async () => {
    const { ledger } = await office(B);
    const chain = buildChain(A, 2);
    await ledger.ingest(chain);
    const report = await ledger.ingest(chain);
    expect(report.accepted).toEqual([]);
    expect(report.duplicates).toEqual(chain.map((e) => e.id));
  });

  it('holds entries after a gap until the gap is filled', async () => {
    const { ledger } = await office(B);
    const chain = buildChain(A, 3);
    const first = await ledger.ingest(chain.slice(1));
    expect(first.accepted).toEqual([]);
    expect(first.deferred.map((d) => d.reason)).toEqual([
      `Waiting for ${A.officeId} sequence 1`,
      `Waiting for ${A.officeId} sequence 2`,
    ]);
    // Neither is held, so whoever sent them should send A's log from further back.
    expect(first.deferred.map((d) => d.needsPrevious)).toEqual([true, true]);
    expect(ledger.pendingCount).toBe(2);
    const second = await ledger.ingest(chain.slice(0, 1));
    expect(second.accepted.map((e) => e.officeSeq)).toEqual([1, 2, 3]);
    expect(ledger.pendingCount).toBe(0);
  });

  it('waits for missing cross-office parents', async () => {
    const { ledger } = await office(B);
    const fromC = buildChain(C, 1);
    const fromA = buildChain(A, 2, {
      startMs: (fromC[0]?.ts ?? 0) + 10,
      crossParents: [fromC[0]?.id ?? ''],
    });
    const first = await ledger.ingest(fromA);
    // A's second entry waits behind its first, which A's sender need not send again.
    expect(first.deferred).toEqual([
      { id: fromA[0]?.id, reason: 'Missing 1 parent entries' },
      { id: fromA[1]?.id, reason: `Waiting for ${A.officeId} sequence 1` },
    ]);
    const second = await ledger.ingest(fromC);
    expect(second.accepted.map((e) => e.office)).toEqual([C.officeId, A.officeId, A.officeId]);
  });

  it('defers entries from offices it does not trust yet', async () => {
    const trusted = new Map([[A.officeId, A.publicKey]]);
    const trust: TrustResolver = { publicKeyFor: (o) => trusted.get(o) };
    const { ledger } = await office(A, { trust });
    const fromB = buildChain(B, 1);
    expect((await ledger.ingest(fromB)).deferred).toEqual([
      { id: fromB[0]?.id, reason: `Unknown office ${B.officeId}` },
    ]);
    trusted.set(B.officeId, B.publicKey);
    expect((await ledger.ingest([])).accepted).toEqual(fromB);
  });

  it('defers entries too far in the future until local time catches up', async () => {
    const { ledger, clock } = await office(B);
    const ahead = buildChain(A, 1, { startMs: clock.now() + 10 * MINUTE });
    expect((await ledger.ingest(ahead)).deferred[0]?.reason).toBe(
      'Timestamp is too far in the future',
    );
    clock.advance(6 * MINUTE);
    expect((await ledger.ingest([])).accepted).toEqual(ahead);
  });

  it('bounds the number of held entries', async () => {
    const { ledger } = await office(B, { maxPending: 2 });
    const report = await ledger.ingest(buildChain(A, 5).slice(1));
    expect(report.deferred).toHaveLength(4);
    expect(ledger.pendingCount).toBe(2);
  });

  it('rejects malformed, tampered and foreign entries', async () => {
    const { ledger, store } = await office(B);
    const [event] = buildChain(A, 1);
    const [foreign] = buildChain(A, 1, { company: 'cmp_01ARYZ6S410000000000000001' });
    const report = await ledger.ingest([
      'not an event',
      { ...event, payload: { n: 999 } },
      foreign,
    ]);
    expect(report.rejected).toEqual([
      { id: null, reason: expect.any(String), security: false },
      { id: event?.id, reason: expect.stringMatching(/id/i), security: false },
      {
        id: foreign?.id,
        reason: 'Entry belongs to company cmp_01ARYZ6S410000000000000001',
        security: false,
      },
    ]);
    expect(await store.count()).toBe(0);
  });

  it('rejects forged signatures as a security problem', async () => {
    const { ledger } = await office(C);
    const [fromA] = buildChain(A, 1);
    const [fromB] = buildChain(B, 1);
    const report = await ledger.ingest([{ ...fromA, sig: fromB?.sig }]);
    expect(report.rejected).toEqual([
      { id: fromA?.id, reason: 'Invalid signature', security: true },
    ]);
  });

  it('keeps another branch of a forked office beside its chain', async () => {
    const { ledger, store } = await office(B);
    const chain = buildChain(A, 3);
    await ledger.ingest(chain);
    // A restored backup of A wrote on from its first entry.
    const branch = buildChain(A, 2, { after: chain[0], startMs: (chain[2]?.ts ?? 0) + 5 });
    const fromC = buildChain(C, 1, {
      startMs: (branch[1]?.ts ?? 0) + 5,
      crossParents: [branch[1]?.id ?? ''],
    });
    const report = await ledger.ingest([...fromC, ...branch].reverse());
    expect(report.accepted.map((e) => e.id)).toEqual([...branch, ...fromC].map((e) => e.id));
    expect(report.forked).toEqual(branch.map((e) => e.id));
    expect(report).toMatchObject({ duplicates: [], deferred: [], rejected: [] });
    expect(ledger.frontier().get(A.officeId)?.id).toBe(chain[2]?.id);
    expect(await store.forks()).toEqual(new Map([[A.officeId, { forkedAt: 2, highest: 3 }]]));

    // The chain still grows from its own head, and the branch from its own.
    const [next] = buildChain(A, 1, { after: chain[2] });
    const [deeper] = buildChain(A, 1, { after: branch[1] });
    const more = await ledger.ingest([next, deeper]);
    expect(more.forked).toEqual([deeper?.id]);
    expect(ledger.frontier().get(A.officeId)?.id).toBe(next?.id);
    expect((await ledger.ingest([...branch, deeper])).duplicates).toHaveLength(3);
  });

  it('keeps a second first entry as a fork', async () => {
    const { ledger, store } = await office(B);
    await ledger.ingest(buildChain(A, 2));
    const [other] = buildChain(A, 1, { startMs: 5 });
    expect((await ledger.ingest([other])).forked).toEqual([other?.id]);
    expect(await store.forks()).toEqual(new Map([[A.officeId, { forkedAt: 1, highest: 2 }]]));
  });

  it('rejects entries whose first parent is not the previous entry', async () => {
    const { ledger } = await office(C);
    const chain = buildChain(A, 1);
    const fromB = buildChain(B, 1, { startMs: (chain[0]?.ts ?? 0) + 1 });
    await ledger.ingest([...chain, ...fromB]);
    const [second] = buildChain(A, 1, { after: chain[0], startMs: (fromB[0]?.ts ?? 0) + 1 });
    const reasons = (events: SignedEvent[]) =>
      ledger
        .ingest(events)
        .then((r) => r.rejected.map(({ reason, security }) => [reason, security]));
    const expected = [['First parent must be the previous entry of the same office', true]];

    // Its own office's entry, but not the one before it.
    const { id: _id, sig: _sig, ...unsigned } = second as SignedEvent;
    expect(await reasons([signEvent({ ...unsigned, officeSeq: 3 }, A)])).toEqual(expected);
    // Another office's entry.
    expect(await reasons([signEvent({ ...unsigned, parents: [fromB[0]?.id ?? ''] }, A)])).toEqual(
      expected,
    );
    // No previous entry at all.
    expect(await reasons([signEvent({ ...unsigned, parents: [] }, A)])).toEqual(expected);
  });

  it('rejects own-office entries used as cross-office parents', async () => {
    const { ledger } = await office(B);
    const chain = buildChain(A, 2);
    await ledger.ingest(chain);
    const [third] = buildChain(A, 1, { after: chain[1], crossParents: [chain[0]?.id ?? ''] });
    const report = await ledger.ingest([third]);
    expect(report.rejected[0]?.reason).toBe(
      'Only the previous entry of the same office may be an own parent',
    );
  });

  it('rejects entries that are not later than their parents', async () => {
    const { ledger } = await office(B);
    const fromC = buildChain(C, 1, { startMs: 2000 });
    const fromA = buildChain(A, 1, { startMs: 1000, crossParents: [fromC[0]?.id ?? ''] });
    const report = await ledger.ingest([...fromC, ...fromA]);
    expect(report.accepted).toEqual(fromC);
    expect(report.rejected).toEqual([
      { id: fromA[0]?.id, reason: 'Entry is not later than its parents', security: false },
    ]);
  });
});

describe('Ledger replication', () => {
  it('converges when offices exchange their logs', async () => {
    const offices = await Promise.all([office(A), office(B), office(C)]);
    for (let round = 0; round < 3; round++) {
      for (const [i, o] of offices.entries()) {
        o.clock.advance(1 + i);
        await o.ledger.append([draft(round), draft(round + 100)]);
      }
      // Each office ships its whole log to the next one, in reverse order.
      for (const [i, o] of offices.entries()) {
        const next = offices[(i + 1) % offices.length];
        await next?.ledger.ingest((await allEvents(o.store)).reverse());
      }
    }
    for (const o of offices) {
      for (const other of offices) await o.ledger.ingest(await allEvents(other.store));
    }
    const orders = await Promise.all(
      offices.map(async (o) => (await o.store.readOrdered(null, 1000)).map((e) => e.id)),
    );
    expect(orders[0]).toHaveLength(18);
    expect(orders[1]).toEqual(orders[0]);
    expect(orders[2]).toEqual(orders[0]);
    for (const o of offices) expect(o.ledger.pendingCount).toBe(0);
  });
});

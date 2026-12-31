import { EVENT_TYPES, type EventDraft, type SignedEvent } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { inCausalPast, newestInPast } from './causal.js';
import { VirtualClock } from './clock.js';
import { openCompany } from './company.js';
import { type CompanyModel, companyModelRunner } from './company-model.js';
import { compareEventOrder } from './events.js';
import { MemoryEventStore } from './memory-event-store.js';
import {
  meshViolations,
  SimulatedNetwork,
  seededRandom,
  TEST_EPOCH_MS,
  testOfficeKeys,
} from './testing/index.js';

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

const revoke = (office: string): EventDraft => ({
  type: EVENT_TYPES.officeRevoked,
  actor: 'board',
  subject: office,
  payload: { office, reason: 'laptop lost' },
});

const everything = async (network: SimulatedNetwork, index: number): Promise<SignedEvent[]> =>
  network.office(index).store.readOrdered(null, 100_000);

const reasons = (state: CompanyModel) => state.rejected.map((r) => [r.id, r.reason]);

/** Folds entries at a fresh office that receives them in the given batches, in that order. */
async function foldDelivered(
  network: SimulatedNetwork,
  batches: SignedEvent[][],
): Promise<CompanyModel> {
  const founder = network.office(0).keys;
  const store = new MemoryEventStore();
  const opened = await openCompany({
    keys: testOfficeKeys(9),
    store,
    clock: new VirtualClock(TEST_EPOCH_MS + 3_600_000),
    company: network.company,
    bootstrap: [{ office: founder.officeId, publicKey: founder.publicKey }],
  });
  const runner = companyModelRunner(store, { snapshotEvery: 2 });
  runner.follow(opened.ledger);
  for (const batch of batches) {
    await opened.ledger.ingest(batch);
    await runner.idle();
  }
  expect(opened.ledger.pendingCount).toBe(0);
  return runner.state;
}

/** Splits shuffled entries into random batches. */
function shuffledBatches(entries: readonly SignedEvent[], seed: number): SignedEvent[][] {
  const random = seededRandom(seed);
  const items = [...entries];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j] as SignedEvent, items[i] as SignedEvent];
  }
  const batches: SignedEvent[][] = [];
  while (items.length > 0) batches.push(items.splice(0, 1 + Math.floor(random() * 4)));
  return batches;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

describe('causal past', () => {
  it('finds the newest entry of an office in an entry’s past, no older than a floor', async () => {
    const network = await SimulatedNetwork.create({ offices: 2, seed: 3 });
    const [b1, b2] = await network.append(1, [noted(1), noted(2)]);
    await network.deliver(1, 0);
    network.office(0).clock.advance(5);
    const [a] = await network.append(0, noted(3));
    network.office(1).clock.advance(10);
    const [b3] = await network.append(1, noted(4));
    await network.syncAll();
    const store = network.office(0).store;
    const [entryA, entryB1, entryB2, entryB3] = [a, b1, b2, b3] as [
      SignedEvent,
      SignedEvent,
      SignedEvent,
      SignedEvent,
    ];

    expect(await newestInPast(store, entryA, network.office(1).keys.officeId)).toBe(
      entryB2.officeSeq,
    );
    expect(await newestInPast(store, entryA, network.office(0).keys.officeId)).toBe(
      entryA.officeSeq,
    );
    expect(await newestInPast(store, entryA, network.office(1).keys.officeId, entryB3.hlc)).toBe(0);
    expect(await inCausalPast(store, entryB1, entryA)).toBe(true);
    expect(await inCausalPast(store, entryA, entryA)).toBe(true);
    expect(await inCausalPast(store, entryB3, entryA)).toBe(false);
    expect(await inCausalPast(store, entryA, entryB3)).toBe(false);
  });
});

describe('trust between offices (ADR-0030)', () => {
  it('voids a revoked office’s backdated entries everywhere, in any order', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 5 });
    const lost = network.office(2);
    const [synced] = await network.append(2, noted(1));
    await network.syncAll();

    network.partition([0], [1, 2]);
    network.office(0).clock.advance(60_000);
    const [revocation] = await network.append(0, revoke(lost.keys.officeId));
    // The laptop's clock is stopped, so its entries sort before the revocation.
    const backdated = await network.append(2, [noted(2), noted(3)]);
    expect(compareEventOrder(backdated[1] as SignedEvent, revocation as SignedEvent)).toBe(-1);
    await network.sync(1, 2);
    expect(network.office(1).runner.state.rejected).toEqual([]);

    // The revocation sorts after everything office-2 has applied, and still reaches back.
    network.heal();
    await network.deliver(0, 1);
    const expected = backdated.map((e) => [e.id, 'Written by office-3 after it was revoked']);
    expect(reasons(network.office(1).runner.state)).toEqual(expected);

    await network.syncAll();
    for (const office of network.offices) {
      expect(reasons(office.runner.state)).toEqual(expected);
      expect(office.runner.state).toEqual(network.office(0).runner.state);
    }
    expect(network.office(1).runner.stats.rewinds).toBeGreaterThan(0);
    expect(reasons(network.office(0).runner.state).map(([id]) => id)).not.toContain(synced?.id);
    expect(await meshViolations(network)).toEqual([]);

    const fresh = companyModelRunner(network.office(1).store);
    expect(await fresh.rebuild()).toEqual(network.office(1).runner.state);
    const entries = await everything(network, 0);
    for (const seed of [1, 2, 3, 4, 5]) {
      expect(await foldDelivered(network, shuffledBatches(entries, seed))).toEqual(
        network.office(0).runner.state,
      );
    }
  });

  it('voids entries an office wrote before its enrollment was in their past', async () => {
    const network = await SimulatedNetwork.create({ offices: 1, seed: 2 });
    const founder = network.office(0);
    const keys = testOfficeKeys(4);
    await network.append(0, {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: keys.officeId,
      payload: { office: keys.officeId, publicKey: keys.publicKey, name: 'Late' },
    });
    const late = await openCompany({
      keys,
      store: new MemoryEventStore(),
      clock: new VirtualClock(TEST_EPOCH_MS + 1000),
      company: network.company,
      bootstrap: [{ office: founder.keys.officeId, publicKey: founder.keys.publicKey }],
    });
    const [early] = await late.ledger.append(noted(1));
    await late.ledger.ingest(await everything(network, 0));
    const [after] = await late.ledger.append(noted(2));

    await founder.ledger.ingest([early, after]);
    await founder.runner.idle();
    expect(reasons(founder.runner.state)).toEqual([
      [early?.id, 'Written by Late before it was enrolled'],
    ]);
  });

  it('lets the first of two Board devices revoking each other win', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 9 });
    const [desk, laptop] = [network.office(0).keys.officeId, network.office(1).keys.officeId];
    network.partition([0], [1], [2]);
    network.office(0).clock.advance(10);
    const [first] = await network.append(0, revoke(laptop));
    network.office(1).clock.advance(20);
    const [second, meanwhile] = await network.append(1, [revoke(desk), noted(1)]);
    network.heal();
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(state.offices[desk]?.status).toBe('enrolled');
      expect(state.offices[laptop]).toMatchObject({ status: 'revoked', removedBy: first?.id });
      expect(reasons(state)).toEqual([
        [second?.id, 'Office is revoked'],
        [meanwhile?.id, 'Written by office-2 after it was revoked'],
      ]);
    }
    expect(await meshViolations(network)).toEqual([]);
  });

  it('settles three Board devices revoking each other in a ring the same way in every order', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 13 });
    const ids = network.offices.map((o) => o.keys.officeId);
    network.partition([0], [1], [2]);
    const revocations: SignedEvent[] = [];
    for (const i of [0, 1, 2]) {
      network.office(i).clock.advance(10 * (i + 1));
      revocations.push(...(await network.append(i, revoke(ids[(i + 1) % 3] as string))));
    }
    const stores = await Promise.all([0, 1, 2].map((i) => everything(network, i)));

    // In fold order: office-1 revokes office-2, whose revocation of office-3 then does not count,
    // and office-3 revokes office-1. Office-1's revocation sorts first, so it stands.
    const expectOutcome = (state: CompanyModel): void => {
      expect(ids.map((id) => state.offices[id]?.status)).toEqual([
        'revoked',
        'revoked',
        'enrolled',
      ]);
      expect(state.offices[ids[1] as string]?.removedBy).toBe(revocations[0]?.id);
      expect(reasons(state)).toEqual([[revocations[1]?.id, 'Office is revoked']]);
    };
    const states: CompanyModel[] = [];
    for (const order of permutations([0, 1, 2])) {
      states.push(
        await foldDelivered(
          network,
          order.map((i) => stores[i] as SignedEvent[]),
        ),
      );
    }
    for (const state of states) {
      expectOutcome(state);
      expect(state).toEqual(states[0]);
    }

    network.heal();
    await network.syncAll();
    for (const office of network.offices) expect(office.runner.state).toEqual(states[0]);
    expect(await meshViolations(network)).toEqual([]);
  });
});

describe('forks (ADR-0030)', () => {
  it('voids a forked office’s entries from the fork on, on both branches, everywhere', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 11 });
    const [kept] = await network.append(2, noted(1));
    await network.syncAll();
    const restored = await network.restore(2, await network.backup(2));

    // The original and the restored device both write on from the same entry.
    network.office(2).clock.advance(10);
    restored.clock.advance(20);
    const original = await network.append(2, [noted(2), noted(3)]);
    const [copy] = await network.append(restored.index, noted(4));
    // office-2 sees only the restored branch, applies it, and writes after it.
    await network.sync(1, restored.index);
    expect(reasons(network.office(1).runner.state)).toEqual([]);
    network.office(1).clock.advance(30);
    const [citing] = await network.append(1, noted(5));
    expect(citing?.parents).toContain(copy?.id);

    await network.syncAll();
    const forkedAt = (copy as SignedEvent).officeSeq;
    const expected = [...original, copy as SignedEvent]
      .sort(compareEventOrder)
      .map((e) => [e.id, 'Written by office-3 after it forked']);
    for (const office of network.offices) {
      expect(reasons(office.runner.state)).toEqual(expected);
      expect(office.runner.state).toEqual(network.office(0).runner.state);
      expect([...(await office.ledger.forks()).values()]).toMatchObject([{ forkedAt }]);
    }
    expect(network.office(1).runner.stats.rewinds).toBeGreaterThan(0);
    const voided = expected.map(([id]) => id);
    expect(voided).not.toContain(kept?.id);
    expect(voided).not.toContain(citing?.id);
    expect(await meshViolations(network)).toEqual([]);

    const entries = await everything(network, 0);
    for (const seed of [1, 2, 3, 4, 5]) {
      expect(await foldDelivered(network, shuffledBatches(entries, seed))).toEqual(
        network.office(0).runner.state,
      );
    }
  });

  it('voids trust facts a forked office signs after the fork', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 12 });
    const restored = await network.restore(0, await network.backup(0));
    restored.clock.advance(10);
    const [revocation] = await network.append(
      restored.index,
      revoke(network.office(1).keys.officeId),
    );
    network.office(0).clock.advance(20);
    const [noise] = await network.append(0, noted(1));
    network.office(1).clock.advance(30);
    const [later] = await network.append(1, noted(2));
    await network.syncAll();

    for (const office of network.offices) {
      expect(reasons(office.runner.state)).toEqual(
        [revocation, noise]
          .sort((x, y) => compareEventOrder(x as SignedEvent, y as SignedEvent))
          .map((e) => [e?.id, 'Written by office-1 after it forked']),
      );
      expect(office.runner.state.offices[network.office(1).keys.officeId]?.status).toBe('enrolled');
    }
    expect(reasons(network.office(0).runner.state).map(([id]) => id)).not.toContain(later?.id);
    expect(await meshViolations(network)).toEqual([]);
  });
});

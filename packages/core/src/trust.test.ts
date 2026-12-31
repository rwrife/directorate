import {
  type Autonomy,
  EVENT_TYPES,
  type EventDraft,
  type JsonValue,
  type SignedEvent,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { inCausalPast, newestInPast } from './causal.js';
import { VirtualClock } from './clock.js';
import { ADOPT_FIRST, openCompany } from './company.js';
import { type CompanyModel, companyModelRunner } from './company-model.js';
import { compareEventOrder, signEvent } from './events.js';
import { decodeHlc, encodeHlc } from './hlc.js';
import type { OfficeKeys } from './keys.js';
import { MemoryEventStore } from './memory-event-store.js';
import {
  meshViolations,
  SimulatedNetwork,
  type SimulatedOffice,
  seededRandom,
  TEST_EPOCH_MS,
  testBoardKeys,
  testOfficeKeys,
} from './testing/index.js';

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

const revoke = (office: string): EventDraft => ({
  type: EVENT_TYPES.officeRevoked,
  actor: 'board',
  subject: office,
  payload: { office, reason: 'laptop lost' },
});

const autonomy = (level: Autonomy): EventDraft => ({
  type: EVENT_TYPES.autonomyChanged,
  actor: 'board',
  payload: { autonomy: level },
});

const revokeBoard = (key: string): EventDraft => ({
  type: EVENT_TYPES.boardRevoked,
  actor: 'board',
  payload: { key },
});

/**
 * The office's next entry, citing every head it holds, signed outside its ledger with a Board key
 * of the test's choosing, and stored at the office.
 */
async function signNext(
  office: SimulatedOffice,
  draft: EventDraft,
  board: OfficeKeys,
): Promise<SignedEvent> {
  const heads = [...office.ledger.frontier()];
  const own = office.ledger.frontier().get(office.keys.officeId);
  const others = heads.filter(([id]) => id !== office.keys.officeId).map(([, head]) => head.id);
  const wall = Math.max(...heads.map(([, head]) => decodeHlc(head.hlc).wall)) + 1;
  const entry = signEvent(
    {
      v: 1,
      company: office.ledger.company,
      office: office.keys.officeId,
      officeSeq: (own?.officeSeq ?? 0) + 1,
      hlc: encodeHlc({ wall, logical: 0 }),
      parents: [...(own ? [own.id] : []), ...others],
      keyEpoch: 0,
      type: draft.type,
      actor: draft.actor,
      subject: draft.subject ?? null,
      payload: draft.payload as JsonValue,
      causationId: null,
      correlationId: null,
      ts: wall,
    },
    office.keys,
    board,
  );
  expect((await office.ledger.ingest([entry])).accepted).toHaveLength(1);
  await office.runner.idle();
  return entry;
}

/** The founding office's adoption of Board keys, enrolling `key` for `office`. */
const adopt = (office: string, key: OfficeKeys, excluded: string[] = []): EventDraft => ({
  type: EVENT_TYPES.boardEnrolled,
  actor: 'board',
  subject: office,
  payload: { key: key.publicKey, office, name: 'office-1', adoption: { excluded } },
});

const NOT_SIGNED = 'Not signed by a Board key';

const advertise = (office: string, protocol: number): EventDraft => ({
  type: EVENT_TYPES.officeAdvertised,
  actor: 'system',
  subject: office,
  payload: { office, addresses: [], protocol },
});

const raiseFloor = (floor: number): EventDraft => ({
  type: EVENT_TYPES.protocolRaised,
  actor: 'board',
  payload: { floor },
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

describe('Board keys (ADR-0030)', () => {
  it('refuses the Board’s entries from an office without an enrolled Board key, everywhere', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, boards: 1, seed: 21 });
    const server = network.office(1);
    const bystander = network.office(2).keys.officeId;
    expect(server.boardKeys).toBeNull();
    server.clock.advance(10);
    const unsigned = await network.append(1, [autonomy('autonomous'), revoke(bystander)]);
    // A key of its own making, which the company never enrolled.
    const forged = await signNext(server, autonomy('supervised'), testBoardKeys(9));
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(reasons(state)).toEqual(
        [...unsigned, forged].map((e) => [e.id, 'Not signed by a Board key']),
      );
      expect(state.company?.autonomy).toBe('balanced');
      expect(state.offices[bystander]?.status).toBe('enrolled');
    }
    network.office(0).clock.advance(50);
    await network.append(0, autonomy('supervised'));
    await network.syncAll();
    expect(network.office(2).runner.state.company?.autonomy).toBe('supervised');
    expect(await meshViolations(network)).toEqual([]);
  });

  it('voids a Board key’s entries beyond its revocation, however early they sort, and keeps its office', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 22 });
    const laptop = network.office(1);
    const key = (laptop.boardKeys as OfficeKeys).publicKey;
    laptop.clock.advance(5);
    await network.append(1, autonomy('supervised'));
    await network.syncAll();

    network.partition([0], [1, 2]);
    network.office(0).clock.advance(60_000);
    const [revocation] = await network.append(0, revokeBoard(key));
    const [late] = await network.append(1, [autonomy('autonomous'), noted(1)]);
    expect(compareEventOrder(late as SignedEvent, revocation as SignedEvent)).toBe(-1);
    network.heal();
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(reasons(state)).toEqual([
        [late?.id, 'Signed by the Board key of office-2 after it was revoked'],
      ]);
      expect(state.company?.autonomy).toBe('supervised');
      expect(state.boards[key]).toMatchObject({ status: 'revoked', removedBy: revocation?.id });
      expect(state.offices[laptop.keys.officeId]?.status).toBe('enrolled');
      expect(state).toEqual(network.office(0).runner.state);
    }
    expect(await meshViolations(network)).toEqual([]);
    const entries = await everything(network, 0);
    for (const seed of [1, 2, 3]) {
      expect(await foldDelivered(network, shuffledBatches(entries, seed))).toEqual(
        network.office(0).runner.state,
      );
    }
  });

  it('lets the first of two Board devices revoking each other’s keys win, in every order', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 23 });
    const [desk, laptop] = [network.office(0), network.office(1)];
    const [deskKey, laptopKey] = [desk, laptop].map((o) => (o.boardKeys as OfficeKeys).publicKey);
    network.partition([0], [1], [2]);
    desk.clock.advance(10);
    const [first] = await network.append(0, revokeBoard(laptopKey as string));
    laptop.clock.advance(20);
    const [second] = await network.append(1, revokeBoard(deskKey as string));
    const stores = await Promise.all([0, 1].map((i) => everything(network, i)));

    const states: CompanyModel[] = [];
    for (const order of [stores, [...stores].reverse()]) {
      states.push(await foldDelivered(network, order));
    }
    network.heal();
    await network.syncAll();
    states.push(...network.offices.map((o) => o.runner.state));
    for (const state of states) {
      expect(state.boards[deskKey as string]?.status).toBe('enrolled');
      expect(state.boards[laptopKey as string]).toMatchObject({
        status: 'revoked',
        removedBy: first?.id,
      });
      expect(reasons(state)).toEqual([
        [second?.id, 'Signed by the Board key of office-2 after it was revoked'],
      ]);
      expect(state).toEqual(states[0]);
    }
    expect(await meshViolations(network)).toEqual([]);
  });

  it('revokes an office’s Board key with the office, and never the last Board key', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, boards: 2, seed: 24 });
    const [desk, laptop] = [network.office(0), network.office(1)];
    const [removal] = await network.append(0, revoke(laptop.keys.officeId));
    const [last, self] = await network.append(0, [
      revokeBoard((desk.boardKeys as OfficeKeys).publicKey),
      revoke(desk.keys.officeId),
    ]);
    const state = desk.runner.state;
    expect(state.boards[(laptop.boardKeys as OfficeKeys).publicKey]).toMatchObject({
      status: 'revoked',
      removedBy: removal?.id,
    });
    expect(reasons(state)).toEqual([
      [last?.id, 'Cannot revoke the last Board key'],
      [self?.id, 'Cannot remove the office with the last Board key'],
    ]);
  });

  it('counts a Board key’s entries only once its enrollment is in their past', async () => {
    const network = await SimulatedNetwork.create({ offices: 2, boards: 1, seed: 25 });
    const server = network.office(1);
    const key = testBoardKeys(2);
    const office = server.keys.officeId;
    network.partition([0], [1]);
    network.office(0).clock.advance(10);
    await network.append(0, {
      type: EVENT_TYPES.boardEnrolled,
      actor: 'board',
      subject: office,
      payload: { key: key.publicKey, office, name: 'office-2' },
    });
    server.clock.advance(20);
    const early = await signNext(server, autonomy('autonomous'), key);
    network.heal();
    await network.syncAll();
    await signNext(server, autonomy('supervised'), key);
    await network.syncAll();

    for (const each of network.offices) {
      expect(reasons(each.runner.state)).toEqual([
        [early.id, 'Signed by the Board key of office-2 before it was enrolled'],
      ]);
      expect(each.runner.state.company?.autonomy).toBe('supervised');
    }
    expect(await meshViolations(network)).toEqual([]);
  });

  it('counts unsigned Board entries in a company made before Board keys', async () => {
    const network = await SimulatedNetwork.create({ offices: 2, boards: 0, seed: 26 });
    const office = network.office(1).keys.officeId;
    network.office(1).clock.advance(10);
    const [, enrolled] = await network.append(1, [
      autonomy('autonomous'),
      {
        type: EVENT_TYPES.boardEnrolled,
        actor: 'board',
        subject: office,
        payload: { key: testBoardKeys(2).publicKey, office, name: 'office-2' },
      },
    ]);
    await network.syncAll();
    const state = network.office(0).runner.state;
    expect(state.company?.boardSince).toBeNull();
    expect(state.company?.autonomy).toBe('autonomous');
    expect(reasons(state)).toEqual([[enrolled?.id, ADOPT_FIRST]]);
  });
});

describe('adopting Board keys (ADR-0030)', () => {
  it('counts only the unsigned Board entries in the adoption’s past, however early they sort', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, boards: 0, seed: 27 });
    const [founder, server] = [network.office(0), network.office(1)];
    const third = network.office(2).keys.officeId;
    const key = testBoardKeys(1);
    server.clock.advance(10);
    await network.append(1, autonomy('autonomous'));
    await network.syncAll();

    network.partition([0], [1, 2]);
    founder.clock.advance(60_000);
    const adoption = await signNext(founder, adopt(founder.keys.officeId, key), key);
    // Unsigned, concurrent with the adoption, and sorting before it.
    const [changed, , , removal] = await network.append(1, [
      autonomy('supervised'),
      noted(1),
      noted(2),
      revoke(third),
    ]);
    expect(compareEventOrder(removal as SignedEvent, adoption)).toBe(-1);
    network.heal();
    await network.syncAll();
    const unsigned = await network.append(0, autonomy('supervised'));
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(state.company).toMatchObject({
        boardSince: adoption.id,
        adoption: { entry: adoption.id, excluded: [] },
        autonomy: 'autonomous',
      });
      expect(state.boards[key.publicKey]).toMatchObject({
        office: founder.keys.officeId,
        status: 'enrolled',
      });
      expect(state.offices[third]?.status).toBe('enrolled');
      expect(reasons(state)).toEqual(
        [changed, removal, ...unsigned].map((e) => [e?.id, NOT_SIGNED]),
      );
      expect(state).toEqual(founder.runner.state);
    }
    await signNext(founder, autonomy('supervised'), key);
    await network.syncAll();
    expect(network.office(2).runner.state.company?.autonomy).toBe('supervised');
    expect(await meshViolations(network)).toEqual([]);
    const entries = await everything(network, 0);
    const at = entries.findIndex((e) => e.id === adoption.id);
    const batches = [
      [entries.slice(0, at), entries.slice(at)],
      ...[4, 5, 6].map((seed) => shuffledBatches(entries, seed)),
    ];
    for (const delivered of batches) {
      expect(await foldDelivered(network, delivered)).toEqual(founder.runner.state);
    }
  });

  it('voids the entries the adoption excludes, undoing an unsigned revocation', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, boards: 0, seed: 28 });
    const founder = network.office(0);
    const third = network.office(2).keys.officeId;
    const key = testBoardKeys(1);
    network.office(1).clock.advance(10);
    const [, changed, removal] = await network.append(1, [
      autonomy('autonomous'),
      autonomy('supervised'),
      revoke(third),
    ]);
    await network.syncAll();
    expect(founder.runner.state.offices[third]?.status).toBe('revoked');

    const excluded = [changed?.id, removal?.id] as string[];
    await signNext(founder, adopt(founder.keys.officeId, key, excluded), key);
    await network.syncAll();
    const [after] = await network.append(2, noted(1));
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(state.company?.adoption?.excluded).toEqual(excluded);
      expect(state.company?.autonomy).toBe('autonomous');
      expect(state.offices[third]?.status).toBe('enrolled');
      expect(reasons(state)).toEqual(
        excluded.map((id) => [id, 'Excluded when the Board adopted Board keys']),
      );
      expect(state.rejected.map((r) => r.id)).not.toContain(after?.id);
      expect(state).toEqual(founder.runner.state);
    }
    expect(await meshViolations(network)).toEqual([]);
    const entries = await everything(network, 0);
    for (const seed of [7, 8]) {
      expect(await foldDelivered(network, shuffledBatches(entries, seed))).toEqual(
        founder.runner.state,
      );
    }
  });

  it('lets only the founding office adopt Board keys, once, signed by the key it enrolls', async () => {
    const network = await SimulatedNetwork.create({ offices: 2, boards: 0, seed: 29 });
    const [founder, server] = [network.office(0), network.office(1)];
    const [key, other] = [testBoardKeys(1), testBoardKeys(2)];
    const own = founder.keys.officeId;
    server.clock.advance(10);
    const byServer = await signNext(server, adopt(server.keys.officeId, other), other);
    await network.syncAll();
    const [unsigned] = await network.append(0, adopt(own, key));
    const forServer = await signNext(founder, adopt(server.keys.officeId, other), other);
    const adoption = await signNext(founder, adopt(own, key), key);
    const again = await signNext(founder, adopt(own, other), key);
    await network.syncAll();

    const founded = 'Only the office that founded the company adopts Board keys, with its own';
    for (const office of network.offices) {
      const state = office.runner.state;
      expect(state.company?.boardSince).toBe(adoption.id);
      expect(Object.keys(state.boards)).toEqual([key.publicKey]);
      expect(reasons(state)).toEqual([
        [byServer.id, founded],
        [unsigned?.id, NOT_SIGNED],
        [forServer.id, founded],
        [again.id, 'The company already has Board keys'],
      ]);
    }
    expect(await meshViolations(network)).toEqual([]);
  });
});

describe('the protocol floor (ADR-0030)', () => {
  it('voids entries written below a floor in their past, everywhere, in any order', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 11 });
    const [desk, laptop, old] = network.offices.map((o) => o.keys.officeId) as [
      string,
      string,
      string,
    ];
    await network.append(0, advertise(desk, 2));
    await network.append(1, advertise(laptop, 2));
    await network.append(2, advertise(old, 1));
    await network.syncAll();

    network.partition([0, 1], [2]);
    await network.append(0, raiseFloor(2));
    await network.sync(0, 1);
    // The old office has not heard of the floor, so what it writes counts.
    await network.append(2, noted(1));
    await network.append(1, noted(2));
    network.heal();
    await network.syncAll();
    // Once it has, its entries are void, trust facts included, until it says it was upgraded.
    const [below, revocation] = await network.append(2, [noted(3), revoke(laptop)]);
    await network.syncAll();
    await network.append(2, [advertise(old, 2), noted(4)]);
    await network.syncAll();

    const why = 'Written by office-3 below the protocol floor of 2';
    const expected = [
      [below?.id, why],
      [revocation?.id, why],
    ];
    for (const office of network.offices) {
      const state = office.runner.state;
      expect(reasons(state)).toEqual(expected);
      expect(state.company?.floor).toBe(2);
      expect(state.offices[laptop]?.status).toBe('enrolled');
      expect(state.offices[old]?.protocol).toBe(2);
      expect(state).toEqual(network.office(0).runner.state);
    }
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

  it('keeps the highest floor raised, holds back the office that raised it too, and only the Board raises one', async () => {
    const network = await SimulatedNetwork.create({ offices: 2, seed: 4 });
    const [desk, laptop] = network.offices.map((o) => o.keys.officeId) as [string, string];
    await network.append(0, advertise(desk, 2));
    await network.append(1, advertise(laptop, 3));
    await network.syncAll();

    network.partition([0], [1]);
    await network.append(1, raiseFloor(3));
    network.office(0).clock.advance(50);
    await network.append(0, [raiseFloor(2), noted(1)]);
    network.heal();
    await network.syncAll();
    // Desk advertised 2, so once it hears of 3 its entries are void until it says it speaks 3.
    const [held] = await network.append(0, noted(2));
    expect(reasons(network.office(0).runner.state)).toEqual([
      [held?.id, 'Written by office-1 below the protocol floor of 3'],
    ]);
    const [agent] = await network.append(0, { ...raiseFloor(4), actor: 'system' });
    await network.append(0, advertise(desk, 3));
    await network.append(0, noted(3));
    await network.syncAll();

    for (const office of network.offices) {
      const state = office.runner.state;
      expect(state.company?.floor).toBe(3);
      expect(reasons(state)).toEqual([
        [held?.id, 'Written by office-1 below the protocol floor of 3'],
        [agent?.id, 'Written by office-1 below the protocol floor of 3'],
      ]);
    }
    expect(await meshViolations(network)).toEqual([]);

    // On its own, the projection refuses a floor from anyone but the Board.
    const [refused] = await network.append(1, { ...raiseFloor(4), actor: 'system' });
    await network.syncAll();
    expect(reasons(network.office(0).runner.state).at(-1)).toEqual([
      refused?.id,
      'Only the Board can raise the protocol floor',
    ]);
    expect(network.office(0).runner.state.company?.floor).toBe(3);
  });
});

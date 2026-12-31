import {
  EVENT_TYPES,
  type EventDraft,
  RELAY_OFFICE_FILE,
  RELAY_STATE_FILE,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { generateBoxKeys } from './mesh-message.js';
import {
  openRelayFile,
  type RelayOpenContext,
  type RelayRecipient,
  relayBundleName,
  runRelayRound,
  sealRelayFile,
} from './relay.js';
import {
  MemoryRelay,
  meshViolations,
  SimulatedNetwork,
  TEST_COMPANY,
  testOfficeKeys,
} from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);
const boxA = generateBoxKeys();
const boxB = generateBoxKeys();
const boxC = generateBoxKeys();
const enrolled: Record<string, string> = {
  [A.officeId]: A.publicKey,
  [B.officeId]: B.publicKey,
  [C.officeId]: C.publicKey,
};
const NAME = 'bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed';
const toAandB: RelayRecipient[] = [
  { office: A.officeId, boxKey: boxA.publicKey },
  { office: B.officeId, boxKey: boxB.publicKey },
];
const payload = { entries: [{ id: 'x' }] };

const sealed = (recipients = toAandB) =>
  sealRelayFile({ company: TEST_COMPANY, name: NAME, payload, recipients, keys: A });

function at(
  self: typeof A,
  box: typeof boxA,
  overrides: Partial<RelayOpenContext> = {},
): RelayOpenContext {
  return {
    company: TEST_COMPANY,
    office: A.officeId,
    name: NAME,
    self: self.officeId,
    box,
    publicKeyFor: (office) => enrolled[office],
    ...overrides,
  };
}

/** The file with one field changed. */
function edited(text: string, change: (file: Record<string, unknown>) => void): string {
  const file = JSON.parse(text) as Record<string, unknown>;
  change(file);
  return JSON.stringify(file);
}

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

describe('sealing files for a relay', () => {
  it('opens for each office it is sealed to, and no other', () => {
    const text = sealed();
    expect(openRelayFile(text, at(A, boxA))).toEqual({ ok: true, payload });
    expect(openRelayFile(text, at(B, boxB))).toEqual({ ok: true, payload });
    expect(openRelayFile(text, at(C, boxC))).toMatchObject({ ok: false, failure: 'not-sealed' });
    // Signed by its office, so a file sealed to a box key this office had before is not forged.
    expect(openRelayFile(text, at(B, generateBoxKeys()))).toMatchObject({
      ok: false,
      failure: 'not-sealed',
    });
  });

  it('refuses a file from an office that is not enrolled', () => {
    const without = { ...enrolled, [A.officeId]: undefined };
    expect(
      openRelayFile(sealed(), at(B, boxB, { publicKeyFor: (office) => without[office] })),
    ).toMatchObject({ ok: false, failure: 'unknown-office' });
  });

  it('refuses a file that was tampered with, moved or forged', () => {
    const text = sealed();
    const forged = (file: string, context = at(B, boxB)) =>
      openRelayFile(file, context) as { failure?: string };
    const flip = (value: string) =>
      value.startsWith('A') ? `B${value.slice(1)}` : `A${value.slice(1)}`;
    expect(forged(edited(text, (f) => (f.body = flip(String(f.body)))))).toMatchObject({
      failure: 'forged',
    });
    expect(
      forged(
        edited(text, (f) => {
          const keys = f.keys as { to: string; key: string }[];
          (keys[1] as { key: string }).key = flip((keys[1] as { key: string }).key);
        }),
      ),
    ).toMatchObject({ failure: 'forged' });
    // Dropping a recipient changes what was signed.
    expect(
      forged(
        edited(text, (f) => (f.keys = (f.keys as unknown[]).slice(1))),
        at(A, boxA),
      ),
    ).toMatchObject({ failure: 'forged' });
    // Another office cannot pass its file off as A's.
    const byB = sealRelayFile({
      company: TEST_COMPANY,
      name: NAME,
      payload,
      recipients: toAandB,
      keys: B,
    });
    expect(forged(edited(byB, (f) => (f.office = A.officeId)))).toMatchObject({
      failure: 'forged',
    });
    expect(forged(text, at(B, boxB, { name: RELAY_STATE_FILE }))).toMatchObject({
      failure: 'forged',
    });
    expect(forged(text, at(B, boxB, { office: C.officeId }))).toMatchObject({ failure: 'forged' });
    expect(forged(text, at(B, boxB, { company: 'cmp_other' }))).toMatchObject({
      failure: 'malformed',
    });
    expect(forged('not json')).toMatchObject({ failure: 'malformed' });
    expect(forged(edited(text, (f) => (f.v = 2)))).toMatchObject({ failure: 'malformed' });
  });

  it('names bundles by time and a salted hash, so names never repeat', () => {
    const a = relayBundleName(1_700_000_000_000, []);
    const b = relayBundleName(1_700_000_000_000, []);
    expect(a).toMatch(/^bundles\/1700000000000-[A-Za-z0-9_-]{22}\.sealed$/);
    expect(a).not.toBe(b);
  });
});

/** Offices that reach each other only through the relay. */
async function apart(offices = 2): Promise<SimulatedNetwork> {
  const network = await SimulatedNetwork.create({ offices });
  network.partition(...network.offices.map((o) => [o.index]));
  return network;
}

async function held(network: SimulatedNetwork, index: number): Promise<string[]> {
  return (await network.office(index).store.readOrdered(null, 100_000)).map((e) => e.id);
}

describe('rounds with a relay', () => {
  it('pushes to an office once it has written its state, then only what is new', async () => {
    const network = await apart();
    const [desk, laptop] = network.offices.map((o) => o.keys.officeId) as [string, string];
    await network.append(0, noted(1));

    // The desk knows no box key but its own yet, so it seals only to itself.
    expect((await network.relayRound(0))?.pushed).toEqual({
      bundles: 0,
      entries: 0,
      to: [],
      files: 2,
      dropped: 0,
      repacked: 0,
    });
    // The laptop learns the desk's box key, but cannot open the desk's state, so pushes nothing.
    expect((await network.relayRound(1))?.pushed).toEqual({
      bundles: 0,
      entries: 0,
      to: [desk],
      files: 2,
      dropped: 0,
      repacked: 0,
    });
    // The desk opens the laptop's state, and pushes what it lacks, sealed to both.
    expect((await network.relayRound(0))?.pushed).toEqual({
      bundles: 1,
      entries: 1,
      to: [laptop],
      files: 2,
      dropped: 0,
      repacked: 0,
    });
    expect((await network.relayRound(1))?.took).toMatchObject({ bundles: 1, accepted: 1 });
    expect(await held(network, 1)).toEqual(await held(network, 0));

    // Nothing more is pushed until there is something new, and then only that.
    expect((await network.relayRound(0))?.pushed.files).toBe(0);
    await network.append(0, [noted(2), noted(3)]);
    expect((await network.relayRound(0))?.pushed).toMatchObject({ bundles: 1, entries: 2 });
    expect((await network.relayRound(0))?.pushed.bundles).toBe(0);
    // The laptop takes them and says so in its state; the desk pushes nothing again.
    expect((await network.relayRound(1))?.took.accepted).toBe(2);
    expect((await network.relayRound(0))?.pushed.bundles).toBe(0);
    expect(await held(network, 1)).toEqual(await held(network, 0));
    expect(network.relay.files(desk).has(RELAY_OFFICE_FILE)).toBe(true);
  });

  it('passes on entries other offices wrote to an office that has only the relay', async () => {
    const network = await apart(3);
    network.partition([0, 1], [2]);
    network.offRelay.add(1);
    for (const index of [0, 2, 0, 2]) await network.relayRound(index);
    await network.append(1, noted(1));
    await network.sync(0, 1);
    await network.relayRound(0);
    expect((await network.relayRound(2))?.took.accepted).toBe(1);
    expect(await held(network, 2)).toEqual(await held(network, 1));
  });

  it('seals nothing more to a revoked office, and skips what it pushes', async () => {
    const network = await apart(3);
    for (const index of [0, 1, 2, 0, 1, 2]) await network.relayRound(index);
    const [, laptop, lost] = network.offices.map((o) => o.keys.officeId) as [
      string,
      string,
      string,
    ];
    await network.append(0, {
      type: EVENT_TYPES.officeRevoked,
      actor: 'board',
      subject: lost,
      payload: { office: lost, reason: 'stolen' },
    });
    // Before it hears, the lost office pushes an entry.
    network.office(2).clock.advance(1000);
    const late = (await network.append(2, noted(2)))[0]?.id;
    expect((await network.relayRound(2))?.pushed.bundles).toBe(1);

    const skipped = [
      expect.objectContaining({
        office: lost,
        security: false,
        reason: `${lost} is not an enrolled office`,
      }),
    ];
    const desk = await network.relayRound(0);
    expect(desk?.pushed.to).toEqual([laptop]);
    expect(desk?.skipped).toEqual(skipped);
    expect((await network.relayRound(0))?.skipped).toEqual([]);
    // The laptop opens the revocation first, so it skips the lost office's bundle too.
    expect(await network.relayRound(1)).toMatchObject({ took: { accepted: 1 }, skipped });

    // The lost office cannot open what the desk pushes after the revocation.
    const [after] = await network.append(0, noted(1));
    await network.relayRound(0);
    expect((await network.relayRound(2))?.took.bundles).toBe(0);
    expect((await network.relayRound(1))?.took.accepted).toBe(1);
    expect(await held(network, 1)).toEqual(await held(network, 0));
    expect(await held(network, 0)).not.toContain(late);
    expect(await held(network, 2)).not.toContain(after?.id);
    expect(await meshViolations(network)).toEqual([]);
  });

  it('seals nothing more to an office whose log forked', async () => {
    const network = await apart();
    for (const index of [0, 1, 0, 1]) await network.relayRound(index);
    const laptop = network.office(1).keys.officeId;
    // A device restored from a backup of the laptop writes on beside it, on the same ref.
    await network.restore(1, await network.backup(1));
    await network.append(1, noted(1));
    await network.append(2, noted(2));
    expect((await network.relayRound(1))?.pushed.bundles).toBe(1);
    expect((await network.relayRound(2))?.pushed.bundles).toBe(1);
    const desk = await network.relayRound(0);
    expect(desk?.took.accepted).toBe(2);
    expect([...(await network.office(0).ledger.forks()).keys()]).toEqual([laptop]);
    expect(desk?.pushed.to).toEqual([]);
  });

  it('opens a bundle from an office it has not heard of once other bundles enroll it', async () => {
    const network = await apart(3);
    for (const index of [0, 1, 2, 0, 1, 2]) await network.relayRound(index);
    const laptop = network.office(1);
    const third = network.office(2).keys.officeId;
    await network.append(2, noted(2));
    await network.relayRound(2);
    // The desk's bundle sorts after the third office's, and stands in for its enrollment.
    network.office(0).clock.advance(1000);
    const [marker] = await network.append(0, noted(1));
    await network.relayRound(0);
    let heard = false;
    const report = await runRelayRound({
      ledger: laptop.ledger,
      keys: laptop.keys,
      box: laptop.box,
      store: network.relay.store(laptop.keys.officeId),
      memory: laptop.relay.memory,
      boxKeys: laptop.relay.boxKeys,
      offices: () => {
        const { [third]: _, ...others } = laptop.runner.state.offices;
        return heard ? laptop.runner.state.offices : others;
      },
      idle: async () => {
        await laptop.runner.idle();
        heard = Boolean(await laptop.store.get(marker?.id ?? ''));
      },
      now: laptop.clock.now(),
    });
    // It opens the third office's bundle once the desk's has enrolled it, though that came first.
    expect(report).toMatchObject({ took: { bundles: 2, accepted: 2, duplicates: 1 }, skipped: [] });
  });

  it('takes a bundle again while its entries wait', async () => {
    const network = await apart();
    for (const index of [0, 1, 0, 1]) await network.relayRound(index);
    // The desk's clock runs ten minutes ahead, so the laptop holds its entry back for now.
    network.office(0).clock.advance(10 * 60_000);
    await network.append(0, noted(1));
    await network.relayRound(0);
    expect((await network.relayRound(1))?.took).toMatchObject({
      bundles: 1,
      accepted: 0,
      deferred: 1,
    });
    network.office(1).clock.advance(10 * 60_000);
    expect((await network.relayRound(1))?.took).toMatchObject({
      bundles: 1,
      accepted: 1,
      deferred: 0,
    });
    expect((await network.relayRound(1))?.took.bundles).toBe(0);
  });

  it('skips a malformed or forged file once, and starts over on a relay made afresh', async () => {
    const network = await apart();
    for (const index of [0, 1, 0, 1]) await network.relayRound(index);
    const laptop = network.office(1).keys.officeId;
    network.relay.put(laptop, 'bundles/0000000000002-AAAAAAAAAAAAAAAAAAAAAA.sealed', '{}');
    expect((await network.relayRound(0))?.skipped).toEqual([
      expect.objectContaining({ office: laptop, security: false, reason: 'The file is malformed' }),
    ]);
    expect((await network.relayRound(0))?.skipped).toEqual([]);

    // A new, empty relay: the desk's memory names bundles it no longer has, so it pushes afresh.
    const desk = network.office(0);
    await network.append(0, noted(1));
    await network.relayRound(0);
    const fresh = new MemoryRelay();
    const report = await runRelayRound({
      ledger: desk.ledger,
      keys: desk.keys,
      box: desk.box,
      store: fresh.store(desk.keys.officeId),
      memory: desk.relay.memory,
      boxKeys: desk.relay.boxKeys,
      offices: () => desk.runner.state.offices,
      now: desk.clock.now(),
    });
    expect(report.pushed.files).toBe(2);
    expect([...fresh.files(desk.keys.officeId).keys()].sort()).toEqual([
      RELAY_OFFICE_FILE,
      RELAY_STATE_FILE,
    ]);
    expect(desk.relay.memory.taken).toEqual({});
    // The laptop never pushed a bundle, but sees its state is gone and pushes it again.
    const other = network.office(1);
    const again = await runRelayRound({
      ledger: other.ledger,
      keys: other.keys,
      box: other.box,
      store: fresh.store(laptop),
      memory: other.relay.memory,
      boxKeys: other.relay.boxKeys,
      offices: () => other.runner.state.offices,
      now: other.clock.now(),
    });
    expect(again.pushed.files).toBe(2);
  });
});

describe('compacting the relay', () => {
  const bundlesOf = (network: SimulatedNetwork, office: string) =>
    [...network.relay.files(office).keys()].filter((name) => name.startsWith('bundles/'));

  it('drops the bundles every office it pushes for holds, keeping its own entries for itself', async () => {
    const network = await apart();
    const [desk, laptop] = network.offices.map((o) => o.keys.officeId) as [string, string];
    await network.relayRound(1);
    const backup = await network.backup(0);
    let dropped = 0;
    let repacked = 0;
    for (let n = 0; n < 8; n++) {
      await network.append(0, noted(n));
      const report = await network.relayRound(0, { compactAt: n < 4 ? 16 : 3 });
      if (n < 4) expect(report?.pushed.dropped).toBe(0);
      dropped += report?.pushed.dropped ?? 0;
      repacked += report?.pushed.repacked ?? 0;
      await network.relayRound(1);
    }
    expect(dropped).toBeGreaterThanOrEqual(3);
    expect(repacked).toBeGreaterThan(0);
    expect(await held(network, 1)).toEqual(await held(network, 0));
    expect(bundlesOf(network, desk).length).toBeLessThan(8);
    expect(network.relay.compactions).toBeGreaterThan(0);

    // What it repacked is sealed to itself alone; the laptop forgets the bundles that went.
    const memory = network.office(1).relay.memory;
    expect(memory.taken[desk]?.every((name) => network.relay.files(desk).has(name))).toBe(true);
    const repackedFiles = [...network.relay.files(desk)].filter(
      ([name, text]) =>
        name.startsWith('bundles/') &&
        openRelayFile(text, {
          company: TEST_COMPANY,
          office: desk,
          name,
          self: laptop,
          box: network.office(1).box,
          publicKeyFor: (office) => network.office(0).runner.state.offices[office]?.publicKey,
        }).ok === false,
    );
    expect(repackedFiles.length).toBeGreaterThan(0);

    // A device restored from an older backup takes back what the desk wrote since, from the relay.
    const restored = await network.restore(0, backup);
    network.partition(...network.offices.map((o) => [o.index]));
    await network.relayRound(restored.index);
    const ownOf = async (index: number) => {
      const entries = await network.office(index).store.readOrdered(null, 100_000);
      return entries.filter((e) => e.office === desk).map((e) => e.id);
    };
    expect(await ownOf(restored.index)).toEqual(await ownOf(0));
  });

  it('keeps what an office has not taken by its own state, however long it is away', async () => {
    const network = await apart(3);
    const desk = network.office(0).keys.officeId;
    for (const index of [1, 2]) await network.relayRound(index);
    await network.relayRound(0);
    for (const index of [1, 2]) await network.relayRound(index);
    network.offRelay.add(2);
    for (let n = 0; n < 6; n++) {
      await network.append(0, noted(n));
      // The desk pushed for the server and assumes it will take it, but its state says otherwise.
      expect((await network.relayRound(0, { compactAt: 1 }))?.pushed.dropped).toBe(0);
      await network.relayRound(1);
    }
    expect(bundlesOf(network, desk).length).toBeGreaterThanOrEqual(6);

    network.offRelay.delete(2);
    await network.relayRound(2);
    expect(await held(network, 2)).toEqual(await held(network, 0));
    const report = await network.relayRound(0, { compactAt: 1 });
    expect(report?.pushed.dropped).toBeGreaterThanOrEqual(6);
    for (const index of [1, 2]) await network.relayRound(index);
    expect(await held(network, 1)).toEqual(await held(network, 0));
    expect(await meshViolations(network)).toEqual([]);
  });

  it('remembers what its bundles hold, and opens those it does not know', async () => {
    const network = await apart();
    const desk = network.office(0).keys.officeId;
    await network.relayRound(1);
    for (let n = 0; n < 3; n++) {
      await network.append(0, noted(n));
      await network.relayRound(0);
      await network.relayRound(1);
    }
    const memory = network.office(0).relay.memory;
    const names = bundlesOf(network, desk);
    expect(Object.keys(memory.bundles).sort()).toEqual(names.sort());
    for (const summary of Object.values(memory.bundles)) {
      expect(summary.heads[desk]).toBeGreaterThan(0);
      expect(summary.entries).toBeGreaterThan(0);
    }
    // Forgotten, as after an upgrade, it opens its bundles again to compact them.
    memory.bundles = {};
    expect(names.length).toBeGreaterThan(1);
    const report = await network.relayRound(0, { compactAt: names.length });
    expect(report?.pushed.dropped).toBe(names.length);
    expect(Object.keys(memory.bundles)).toEqual(bundlesOf(network, desk));
  });

  it('keeps everything while an office it pushed for has no state it can read', async () => {
    const network = await apart();
    const laptop = network.office(1).keys.officeId;
    await network.relayRound(1);
    for (let n = 0; n < 3; n++) {
      await network.append(0, noted(n));
      await network.relayRound(0);
      await network.relayRound(1);
    }
    network.relay.put(laptop, RELAY_STATE_FILE, 'not a state');
    expect((await network.relayRound(0, { compactAt: 1 }))?.pushed.dropped).toBe(0);
  });

  it('leaves full bundles of its own entries as they are', async () => {
    const network = await apart();
    const desk = network.office(0).keys.officeId;
    await network.relayRound(1);
    await network.relayRound(0, { bundleSize: 2 });
    await network.relayRound(1);
    await network.append(0, [noted(1), noted(2), noted(3), noted(4), noted(5)]);
    await network.relayRound(0, { bundleSize: 2 });
    await network.relayRound(1);
    const memory = network.office(0).relay.memory;
    const full = bundlesOf(network, desk).filter((name) => memory.bundles[name]?.entries === 2);
    expect(full.length).toBeGreaterThan(1);
    for (let n = 0; n < 2; n++) {
      await network.relayRound(0, { bundleSize: 2, compactAt: 1 });
      await network.relayRound(1);
    }
    expect(bundlesOf(network, desk)).toEqual(expect.arrayContaining(full));
    expect(await held(network, 1)).toEqual(await held(network, 0));
  });

  it("keeps bundles holding a forked office's entries until each office's state shows it took them", async () => {
    const network = await apart(3);
    const laptop = network.office(1).keys.officeId;
    for (const index of [1, 2, 0, 1, 2]) await network.relayRound(index);
    const backup = await network.backup(1);
    await network.append(1, [noted(1), noted(2), noted(3)]);
    for (const index of [1, 0, 2, 0]) await network.relayRound(index);

    // A device restored from the backup writes beside the laptop, and only the desk hears of it.
    const restored = await network.restore(1, backup);
    network.offRelay.add(restored.index);
    await network.append(restored.index, [noted(4), noted(5)]);
    network.partition([0, restored.index], [1], [2]);
    await network.sync(0, restored.index);
    expect((await network.office(0).ledger.forks()).has(laptop)).toBe(true);

    // The desk pushes the other branch for the server, whose state does not know of the fork yet.
    expect((await network.relayRound(0, { compactAt: 1 }))?.pushed.entries).toBeGreaterThan(0);
    await network.relayRound(0, { compactAt: 1 });
    await network.relayRound(2);
    const ids = (await network.office(0).store.readOrdered(null, 100_000)).map((e) => e.id);
    expect(await held(network, 2)).toEqual(expect.arrayContaining(ids));
  });
});

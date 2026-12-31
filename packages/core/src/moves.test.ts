import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  MESH_PROTOCOL,
  type SignedEvent,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { openCompany } from './company.js';
import { type CompanyModel, companyModelRunner } from './company-model.js';
import { MemoryEventStore } from './memory-event-store.js';
import {
  meshViolations,
  SimulatedNetwork,
  seededRandom,
  TEST_EPOCH_MS,
  testOfficeKeys,
} from './testing/index.js';

const CEO = 'agt_01ARYZ6S41TSV4RRFFQ69G5FA1';
const CTO = 'agt_01ARYZ6S41TSV4RRFFQ69G5FA2';

const hire = (agent: string, handle: string, office: string, reportsTo = 'board'): EventDraft => ({
  type: EVENT_TYPES.agentHired,
  actor: 'board',
  subject: agent,
  payload: {
    agent,
    handle,
    name: handle.toUpperCase(),
    role: handle,
    tier: 1,
    department: null,
    reportsTo,
    homeOffice: office,
    source: 'template',
  },
});

const away = (office: string, lastHeard: number | null = null): EventDraft => ({
  type: EVENT_TYPES.officeAway,
  actor: 'overseer',
  subject: office,
  payload: { office, lastHeard, reason: 'away' },
});

const move = (
  office: string,
  actor: Actor,
  more: { from?: string; away?: string; reason?: string } = {},
): EventDraft => ({
  type: EVENT_TYPES.agentRehomed,
  actor,
  subject: CTO,
  payload: { agent: CTO, office, ...more },
});

const woke = (wake: string): EventDraft => ({
  type: EVENT_TYPES.agentWoke,
  actor: CTO,
  payload: { wake, trigger: { kind: 'manual', message: null } },
});

/**
 * Three offices: the desk, where the CEO works, the laptop, where the CTO works, and the server.
 * Every office is a Board device.
 */
async function company(skewMs: readonly number[] = []) {
  const network = await SimulatedNetwork.create({ offices: 3, seed: 5, skewMs });
  const [desk, laptop, server] = network.offices.map((o) => o.keys.officeId) as [
    string,
    string,
    string,
  ];
  await network.append(0, [hire(CEO, 'ceo', desk), hire(CTO, 'cto', laptop, 'ceo')]);
  await network.syncAll();
  const at = (index: number) => network.office(index).runner.state;
  const reasons = (index: number) => at(index).rejected.map((r) => r.reason);
  return { network, desk, laptop, server, at, reasons };
}

/** Folds entries at a fresh office that receives them in random batches, in random order. */
async function foldShuffled(
  network: SimulatedNetwork,
  entries: readonly SignedEvent[],
  seed: number,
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
  const random = seededRandom(seed);
  const items = [...entries];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j] as SignedEvent, items[i] as SignedEvent];
  }
  while (items.length > 0) {
    await opened.ledger.ingest(items.splice(0, 1 + Math.floor(random() * 4)));
    await runner.idle();
  }
  expect(opened.ledger.pendingCount).toBe(0);
  return runner.state;
}

describe('who may move agents (ADR-0031)', () => {
  it('lets the Board move an agent anywhere enrolled, unless it names an office the agent left', async () => {
    const { network, laptop, server, at, reasons } = await company();
    await network.append(0, [
      move(server, 'board', { from: server }),
      move(server, 'board', { from: laptop, reason: 'The server has the GPU' }),
      move(laptop, 'board'),
    ]);
    expect(reasons(0)).toEqual(['@cto no longer works from office-3']);
    expect(at(0).org.agents[CTO]?.homeOffice).toBe(laptop);
  });

  it('lets the CEO move an agent from the office it works from to one at the protocol floor', async () => {
    const { network, desk, laptop, server, at, reasons } = await company();
    const advertise = (office: string): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: office,
      payload: { office, addresses: [], protocol: MESH_PROTOCOL },
    });
    await network.append(0, [
      advertise(desk),
      { type: EVENT_TYPES.protocolRaised, actor: 'board', payload: { floor: MESH_PROTOCOL } },
      move(server, CEO),
      move(server, CEO, { from: desk }),
      move(server, 'system', { from: laptop }),
      move(server, CEO, { from: laptop }),
    ]);
    expect(reasons(0)).toEqual([
      'Name the office the agent works from',
      '@cto no longer works from office-1',
      'Only the Board, the CEO or the Overseer moves agents',
      'office-3 is below the protocol floor',
    ]);

    await network.append(2, advertise(server));
    await network.syncAll();
    await network.append(0, move(server, CEO, { from: laptop, reason: 'The server has the GPU' }));
    expect(reasons(0)).toHaveLength(4);
    expect(at(0).org.agents[CTO]?.homeOffice).toBe(server);
  });

  it('lets the Overseer move an agent only from an office reported away, revoked or retired', async () => {
    const { network, desk, laptop, server, at, reasons } = await company();
    const [report] = await network.append(0, away(laptop, TEST_EPOCH_MS));
    const [other] = await network.append(0, away(server));
    await network.append(0, [
      away(desk),
      { ...away(server), actor: 'board' },
      move(desk, 'overseer', { from: laptop }),
      move(desk, 'overseer', { from: laptop, away: other?.id ?? '' }),
    ]);
    const unreported =
      'The Overseer moves @cto only once office-2 is reported away, revoked or retired';
    expect(reasons(0)).toEqual([
      'An office does not report itself away',
      'Only the Overseer reports an office away',
      unreported,
      unreported,
    ]);
    expect(at(0).offices[laptop]?.awayReports).toEqual([
      { entry: report?.id, reason: 'away', lastHeard: TEST_EPOCH_MS, by: desk, at: report?.ts },
    ]);
    // Each report the projection accepts wakes the CEO, who decides where the agents go.
    const notice = (event: SignedEvent | undefined) => ({
      entry: event?.id,
      item: event?.id,
      reason: 'office_away',
      by: 'overseer',
      at: event?.ts,
    });
    expect(at(0).governance.notices[CEO]).toEqual([notice(report), notice(other)]);

    await network.append(0, [
      move(desk, 'overseer', { from: laptop, away: report?.id ?? '', reason: 'office-2 is away' }),
      move(server, 'overseer', { from: laptop, away: report?.id ?? '' }),
    ]);
    expect(reasons(0).slice(4)).toEqual(['@cto no longer works from office-2']);
    expect(at(0).org.agents[CTO]?.homeOffice).toBe(desk);

    // An office that will not come back needs no report.
    await network.append(0, [
      move(server, 'board'),
      {
        type: EVENT_TYPES.officeRetired,
        actor: 'board',
        subject: server,
        payload: { office: server, reason: 'Decommissioned' },
      },
      move(desk, 'overseer', { from: server }),
    ]);
    expect(reasons(0)).toHaveLength(5);
    expect(at(0).org.agents[CTO]?.homeOffice).toBe(desk);
  });

  it('counts the first of two failovers made apart, whatever the away office wrote, in any arrival order', async () => {
    // The laptop's clock is behind, so what it writes at first sorts before the failovers.
    const { network, desk, laptop, server, at } = await company([0, -60_000, 0]);
    network.partition([0], [1], [2]);
    network.office(0).clock.advance(100);
    const [deskReport] = await network.append(0, away(laptop));
    await network.append(0, move(desk, 'overseer', { from: laptop, away: deskReport?.id ?? '' }));
    network.office(2).clock.advance(200);
    const [serverReport] = await network.append(2, away(laptop));
    await network.append(
      2,
      move(server, 'overseer', { from: laptop, away: serverReport?.id ?? '' }),
    );
    // The laptop works on while away; later, past both failovers.
    const [early] = await network.append(1, woke('wak_01ARYZ6S41TSV4RRFFQ69G5FA1'));
    network.office(1).clock.advance(120_000);
    const [late] = await network.append(1, woke('wak_01ARYZ6S41TSV4RRFFQ69G5FA2'));

    network.heal();
    await network.syncAll();
    expect(await meshViolations(network)).toEqual([]);
    const state = at(0);
    expect(state.org.agents[CTO]?.homeOffice).toBe(desk);
    expect(state.rejected.map((r) => [r.office, r.reason])).toEqual([
      [server, '@cto no longer works from office-2'],
      [laptop, '@cto works from another office'],
    ]);
    expect(state.rejected[1]?.id).toBe(late?.id);
    expect(state.rejected.some((r) => r.id === early?.id)).toBe(false);
    for (const office of network.offices) expect(office.runner.state).toEqual(state);

    const entries = await network.office(0).store.readOrdered(null, 100_000);
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      expect(await foldShuffled(network, entries, seed)).toEqual(state);
    }
  });
});

describe('invariant 10', () => {
  it('flags a move by the Overseer from an office nobody reported away', async () => {
    const { network, laptop, desk, at } = await company();
    const [report] = await network.append(0, away(laptop));
    const [moved] = await network.append(
      0,
      move(desk, 'overseer', { from: laptop, away: report?.id ?? '' }),
    );
    expect(await meshViolations(network)).toEqual([]);

    // Had the projection rejected the report but taken the move, the check would say so.
    const office = network.office(0);
    const rejected = [{ id: report?.id, type: EVENT_TYPES.officeAway, office: desk, reason: '' }];
    const broken = {
      offices: [{ ...office, runner: { state: { ...at(0), rejected } } }],
    } as unknown as SimulatedNetwork;
    expect(await meshViolations(broken)).toContain(
      `office-1: agent.rehomed ${moved?.id.slice(0, 12)} from ${desk.slice(0, 12)} took an agent from an office that was not reported away, revoked or retired`,
    );
  });
});

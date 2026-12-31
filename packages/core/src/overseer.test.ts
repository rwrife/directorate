import {
  type AgentPlacement,
  EVENT_TYPES,
  type EventDraft,
  MESH_PROTOCOL,
  type OfficeCapabilities,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import type { OfficeAwayReport, OfficeRecord } from './company.js';
import type { CompanyModel } from './company-model.js';
import { Overseer, type OverseerInput, overseerReport } from './overseer.js';
import type { PlacementSubject } from './placement.js';
import {
  foundTestCompany,
  meshViolations,
  SimulatedNetwork,
  TEST_EPOCH_MS,
} from './testing/index.js';

const LINUX: OfficeCapabilities = {
  os: 'linux',
  arch: 'x64',
  providers: ['mock'],
  tools: ['git'],
  labels: {},
};

const DESK = 'ofc_a_desk';
const LAPTOP = 'ofc_b_laptop';
const SERVER = 'ofc_c_server';
const NOW = TEST_EPOCH_MS + 10 * 3_600_000;
const MINUTE = 60_000;
const FALLBACK = 30 * MINUTE;

function office(id: string, name: string, more: Partial<OfficeRecord> = {}): OfficeRecord {
  return {
    id,
    name,
    publicKey: `key-${id}`,
    status: 'enrolled',
    enrolledBy: 'evt_genesis',
    removedBy: null,
    addresses: [],
    protocol: MESH_PROTOCOL,
    boardKey: null,
    capabilities: LINUX,
    awayReports: [],
    ...more,
  };
}

const reported = (
  at: number,
  lastHeard: number | null = NOW - 2 * 3_600_000,
): OfficeAwayReport => ({
  entry: 'a'.repeat(64),
  reason: 'away',
  lastHeard,
  by: DESK,
  at,
});

/**
 * The mini template's company (@ceo, @eng-head and @dev) on these offices, with each agent homed
 * where `homes` says, at the desk otherwise.
 */
async function world(
  offices: readonly OfficeRecord[],
  homes: Record<string, string> = {},
  placements: Record<string, AgentPlacement> = {},
) {
  const test = await foundTestCompany();
  const model = await test.model();
  if (!model.company) throw new Error('No company');
  const agents = Object.fromEntries(
    Object.values(model.org.agents).map((agent) => [
      agent.id,
      { ...agent, homeOffice: homes[agent.handle] ?? DESK },
    ]),
  );
  const state: CompanyModel = {
    ...model,
    company: { ...model.company, floor: MESH_PROTOCOL },
    offices: Object.fromEntries(offices.map((o) => [o.id, o])),
    org: { ...model.org, agents },
  };
  const subjects = new Map<string, PlacementSubject>(
    Object.values(agents).map((agent) => [
      agent.id,
      {
        id: agent.id,
        handle: agent.handle,
        model: 'mock/scripted',
        placement: placements[agent.handle] ?? null,
      },
    ]),
  );
  const id = (handle: string) => model.org.handles[handle] as string;
  return { state, subjects, id };
}

function input(
  world: { state: CompanyModel; subjects: Map<string, PlacementSubject> },
  more: Partial<OverseerInput> & { awayOffices?: readonly string[] } = {},
): OverseerInput {
  const away = new Set(more.awayOffices ?? [LAPTOP]);
  const self = more.self ?? DESK;
  return {
    state: world.state,
    subject: (agent) => world.subjects.get(agent) ?? null,
    self,
    now: NOW,
    lastHeard: (o) => (o === self ? NOW : away.has(o) ? NOW - 2 * 3_600_000 : NOW - MINUTE),
    away: (o) => o !== self && away.has(o),
    fallbackMs: FALLBACK,
    ...more,
  };
}

const types = (drafts: readonly EventDraft[]) =>
  drafts.map((d) => [d.type, (d.payload as { office: string }).office]);

describe('the Overseer', () => {
  it('reports an office that went away with agents there, from the acting office, or any once overdue', async () => {
    const offices = [office(DESK, 'Desk'), office(LAPTOP, 'Laptop'), office(SERVER, 'Server')];
    const w = await world(offices, { dev: LAPTOP });

    const desk = new Overseer().review(input(w));
    expect(desk.report.acting).toBe(DESK);
    expect(desk.drafts).toEqual([
      {
        type: EVENT_TYPES.officeAway,
        actor: 'overseer',
        subject: LAPTOP,
        payload: { office: LAPTOP, lastHeard: NOW - 2 * 3_600_000, reason: 'away' },
      },
    ]);
    expect(desk.report.stranded).toMatchObject([
      { handle: 'dev', office: LAPTOP, reason: 'away', report: null, movesAt: null },
    ]);

    // The server leaves it to the desk, until the desk has left it undone for the fallback's time.
    const server = new Overseer();
    expect(server.review(input(w, { self: SERVER })).drafts).toEqual([]);
    expect(server.review(input(w, { self: SERVER, now: NOW + FALLBACK - 1 })).drafts).toEqual([]);
    expect(types(server.review(input(w, { self: SERVER, now: NOW + FALLBACK })).drafts)).toEqual([
      [EVENT_TYPES.officeAway, LAPTOP],
    ]);

    // An office with no agents is not reported.
    expect(new Overseer().review(input(await world(offices))).drafts).toEqual([]);
  });

  it('reports each absence once: a report covers it until someone hears from the office again', async () => {
    const report = reported(NOW - MINUTE);
    const offices = [office(DESK, 'Desk'), office(LAPTOP, 'Laptop', { awayReports: [report] })];
    const w = await world(offices, { dev: LAPTOP });
    expect(new Overseer().review(input(w)).drafts).toEqual([]);
    expect(overseerReport(input(w)).stranded[0]?.report).toEqual(report);

    // Heard from since, then away again: a new absence.
    const later = input(w, { lastHeard: (o) => (o === LAPTOP ? NOW - 90 * MINUTE : NOW) });
    expect(types(new Overseer().review(later).drafts)).toEqual([[EVENT_TYPES.officeAway, LAPTOP]]);
  });

  it('moves the agents of an away office once the fallback’s time has passed, spreading them, unless pinned', async () => {
    const report = reported(NOW - FALLBACK + MINUTE);
    const offices = [
      office(DESK, 'Desk'),
      office(LAPTOP, 'Laptop', { awayReports: [report] }),
      office(SERVER, 'Server'),
    ];
    const w = await world(offices, { dev: LAPTOP, 'eng-head': LAPTOP });

    const early = new Overseer().review(input(w));
    expect(early.drafts).toEqual([]);
    expect(early.report.stranded.map((s) => [s.handle, s.movesAt])).toEqual(
      expect.arrayContaining([
        ['dev', report.at + FALLBACK],
        ['eng-head', report.at + FALLBACK],
      ]),
    );

    const due = new Overseer().review(input(w, { now: report.at + FALLBACK }));
    const moves = due.drafts.map((d) => d.payload as Record<string, string>);
    // The CEO works at the desk, so the first goes to the server, the second to the desk.
    const [first, second] = [...w.subjects.values()]
      .filter((s) => s.handle !== 'ceo')
      .map((s) => s.id as string)
      .sort();
    expect(moves).toEqual([
      {
        agent: first,
        office: SERVER,
        from: LAPTOP,
        reason: `Laptop is away; Server can host @${w.subjects.get(first as string)?.handle}; 0 other agents work there`,
        away: report.entry,
      },
      {
        agent: second,
        office: DESK,
        from: LAPTOP,
        reason: `Laptop is away; Desk can host @${w.subjects.get(second as string)?.handle}; 1 other agent works there`,
        away: report.entry,
      },
    ]);
    expect(
      due.drafts.every((d) => d.actor === 'overseer' && d.type === EVENT_TYPES.agentRehomed),
    ).toBe(true);

    // A pinned agent stays, and so does one no office can host.
    const pinned = await world(
      offices,
      { dev: LAPTOP, 'eng-head': LAPTOP },
      {
        dev: { requires: { tools: [], labels: {} }, prefers: { labels: {} }, pin: 'Laptop' },
        'eng-head': { requires: { os: 'darwin', tools: [], labels: {} }, prefers: { labels: {} } },
      },
    );
    const stays = new Overseer().review(input(pinned, { now: report.at + FALLBACK }));
    expect(stays.drafts).toEqual([]);
    expect(
      stays.report.stranded.map((s) => [s.handle, s.pinned, s.eligible, s.choice, s.movesAt]),
    ).toEqual(
      expect.arrayContaining([
        ['dev', true, [], null, null],
        ['eng-head', false, [], null, null],
      ]),
    );
  });

  it('moves the agents of a revoked or retired office at once, and only reports those whose office cannot host them', async () => {
    const offices = [
      office(DESK, 'Desk'),
      office(LAPTOP, 'Laptop', { status: 'retired', removedBy: 'b'.repeat(64) }),
      office(SERVER, 'Server', { capabilities: { ...LINUX, providers: ['ollama'] } }),
    ];
    const w = await world(offices, { dev: LAPTOP, 'eng-head': SERVER });
    const review = new Overseer().review(input(w, { awayOffices: [] }));
    expect(review.drafts.map((d) => d.payload)).toEqual([
      {
        agent: w.id('dev'),
        office: DESK,
        from: LAPTOP,
        reason: 'Laptop was retired; Desk can host @dev; 1 other agent works there',
      },
    ]);
    // By agent id.
    expect(review.report.stranded).toMatchObject([
      {
        handle: 'eng-head',
        reason: 'ineligible',
        reasons: ['Server does not serve mock'],
        movesAt: null,
      },
      { handle: 'dev', reason: 'retired', movesAt: NOW },
    ]);
  });

  it('reports an office below the floor and moves its agents, even when it is present', async () => {
    const offices = [
      office(DESK, 'Desk'),
      office(LAPTOP, 'Laptop', { protocol: MESH_PROTOCOL - 1 }),
    ];
    const below = {
      type: EVENT_TYPES.officeAway,
      actor: 'overseer',
      subject: LAPTOP,
      payload: { office: LAPTOP, lastHeard: NOW - MINUTE, reason: 'below_floor' },
    };
    const w = await world(offices, { dev: LAPTOP });
    expect(new Overseer().review(input(w, { awayOffices: [] })).drafts).toEqual([below]);
    // A report that it was away does not cover it.
    const wasAway = await world(
      [office(DESK, 'Desk'), { ...(offices[1] as OfficeRecord), awayReports: [reported(NOW)] }],
      { dev: LAPTOP },
    );
    expect(new Overseer().review(input(wasAway, { awayOffices: [] })).drafts).toEqual([below]);
  });

  it('leaves the agents of away offices where they are while it hears from no other office', async () => {
    const report = reported(NOW - FALLBACK);
    const offices = [
      office(DESK, 'Desk'),
      office(LAPTOP, 'Laptop', { awayReports: [report] }),
      office(SERVER, 'Server', { awayReports: [{ ...report, entry: 'c'.repeat(64) }] }),
    ];
    const w = await world(offices, { dev: LAPTOP, 'eng-head': SERVER });
    const alone = new Overseer().review(input(w, { awayOffices: [LAPTOP, SERVER] }));
    expect(alone.report).toMatchObject({ acting: DESK, isolated: true });
    expect(alone.report.stranded.map((s) => [s.handle, s.choice?.office, s.movesAt])).toEqual(
      [
        ['dev', DESK, null],
        ['eng-head', DESK, null],
      ].sort((a, b) => (w.id(a[0] as string) < w.id(b[0] as string) ? -1 : 1)),
    );
    expect(alone.drafts).toEqual([]);
  });

  it('acts from the lowest office it believes present and able to write, and writes nothing when it cannot', async () => {
    const offices = [
      office(DESK, 'Desk', { protocol: MESH_PROTOCOL - 1 }),
      office(LAPTOP, 'Laptop'),
      office(SERVER, 'Server'),
      office('ofc_d_old', 'Old'),
    ];
    const w = await world(offices, { dev: 'ofc_d_old' });
    const at = (self: string, more: Partial<OverseerInput> = {}) =>
      new Overseer().review(input(w, { self, awayOffices: ['ofc_d_old'], ...more }));
    // The desk is below the floor, so the laptop acts; the desk sees the same and writes nothing.
    expect(at(LAPTOP).report.acting).toBe(LAPTOP);
    expect(types(at(LAPTOP).drafts)).toEqual([
      [EVENT_TYPES.officeAway, DESK],
      [EVENT_TYPES.officeAway, 'ofc_d_old'],
    ]);
    expect(at(SERVER).drafts).toEqual([]);
    const desk = new Overseer();
    const atDesk = (now: number) =>
      desk.review(input(w, { self: DESK, awayOffices: ['ofc_d_old'], now }));
    expect(atDesk(NOW).report.acting).toBe(LAPTOP);
    expect(atDesk(NOW + FALLBACK).drafts).toEqual([]);
    // A forked laptop cannot write either, so the server acts.
    expect(at(SERVER, { forked: (o) => o === LAPTOP }).report.acting).toBe(SERVER);
  });
});

describe('the Overseer across offices', () => {
  it('fails an away office’s agent over, once, and every office converges with invariant 10 holding', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 9 });
    const ids = network.offices.map((o) => o.keys.officeId);
    for (const [i, id] of ids.entries()) {
      await network.append(i, {
        type: EVENT_TYPES.officeAdvertised,
        actor: 'system',
        subject: id,
        payload: { office: id, addresses: [], protocol: MESH_PROTOCOL, capabilities: LINUX },
      });
    }
    const cto = 'agt_01ARYZ6S41TSV4RRFFQ69G5FA2';
    await network.append(0, {
      type: EVENT_TYPES.agentHired,
      actor: 'board',
      subject: cto,
      payload: {
        agent: cto,
        handle: 'cto',
        name: 'CTO',
        role: 'cto',
        tier: 1,
        department: null,
        reportsTo: 'board',
        homeOffice: ids[1] as string,
        source: 'template',
      },
    });
    await network.syncAll();

    // Office 2 goes dark; offices 1 and 3 still hear from each other.
    network.partition([0, 2], [1]);
    const laptop = ids[1] as string;
    const overseers = [new Overseer(), new Overseer(), new Overseer()];
    const review = async (index: number) => {
      const office = network.office(index);
      const now = office.clock.now();
      const { drafts } = overseers[index]?.review({
        state: office.runner.state,
        subject: (agent) =>
          agent === cto
            ? { id: cto, handle: 'cto', model: 'mock/scripted', placement: null }
            : null,
        self: office.keys.officeId,
        now,
        lastHeard: (o) => (o === laptop ? TEST_EPOCH_MS : now),
        away: (o) => o === laptop,
        fallbackMs: FALLBACK,
      }) ?? { drafts: [] };
      if (drafts.length > 0) await network.append(index, drafts);
      return drafts.map((d) => d.type);
    };
    const round = async () => {
      const written = [await review(0), await review(2)];
      await network.syncAll();
      return written;
    };
    const acting = [ids[0], ids[2]].sort()[0] === ids[0] ? 0 : 1;
    const expected = (type: string) => (acting === 0 ? [[type], []] : [[], [type]]);

    expect(await round()).toEqual(expected(EVENT_TYPES.officeAway));
    expect(await round()).toEqual([[], []]);
    for (const o of network.offices) o.clock.advance(FALLBACK);
    expect(await round()).toEqual(expected(EVENT_TYPES.agentRehomed));
    expect(await round()).toEqual([[], []]);

    // The laptop comes back to find its agent gone, and every office agrees.
    network.office(1).clock.advance(FALLBACK);
    network.heal();
    await network.syncAll();
    const states = network.offices.map((o) => o.runner.state);
    expect(states[0]?.org.agents[cto]?.homeOffice).not.toBe(laptop);
    expect(states[0]?.rejected).toEqual([]);
    for (const state of states) expect(state).toEqual(states[0]);
    expect(await meshViolations(network)).toEqual([]);
  });
});

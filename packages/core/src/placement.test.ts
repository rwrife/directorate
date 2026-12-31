import {
  type Actor,
  type AgentPlacement,
  hireRequestSchema,
  MESH_PROTOCOL,
  type OfficeCapabilities,
  parsePayload,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import type { OfficeRecord } from './company.js';
import type { CompanyModel } from './company-model.js';
import { draftHire } from './hiring.js';
import { choosePlacement, eligibility, type PlacementSubject } from './placement.js';
import { foundTestCompany, seededIds, type TestCompany } from './testing/index.js';

const LINUX: OfficeCapabilities = {
  os: 'linux',
  arch: 'x64',
  providers: ['mock'],
  tools: ['docker', 'git', 'go'],
  labels: { gpu: 'rtx-4090' },
};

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

/** The test company's state with these offices instead of its own, at the current floor. */
async function withOffices(
  test: TestCompany,
  offices: readonly OfficeRecord[],
): Promise<CompanyModel> {
  const model = await test.model();
  if (!model.company) throw new Error('No company');
  return {
    ...model,
    company: { ...model.company, floor: MESH_PROTOCOL },
    offices: Object.fromEntries(offices.map((o) => [o.id, o])),
  };
}

function subject(placement: AgentPlacement | null, more: Partial<PlacementSubject> = {}) {
  return { handle: 'dev', model: 'mock/scripted', placement, ...more };
}

const reasons = (fits: ReturnType<typeof eligibility>) =>
  Object.fromEntries(fits.map((fit) => [fit.name, fit.reasons]));

describe('placement', () => {
  it('lists every enrolled office by name, and why each one that cannot host an agent cannot', async () => {
    const test = await foundTestCompany();
    const desk = test.keys.officeId;
    const state = await withOffices(test, [
      office('ofc_quiet', 'Quiet', { protocol: null, capabilities: { ...LINUX, arch: 'arm64' } }),
      office('ofc_laptop', 'Laptop', {
        capabilities: { os: 'darwin', arch: 'arm64', providers: ['ollama'], tools: [], labels: {} },
      }),
      office(desk, 'Desk'),
      office('ofc_old', 'Old', { protocol: MESH_PROTOCOL - 1, capabilities: null }),
      office('ofc_away', 'Away'),
      office('ofc_gone', 'Gone', { status: 'revoked' }),
    ]);
    const fits = eligibility(
      {
        state,
        away: (id) => id === 'ofc_away',
        forked: (id) => id === 'ofc_laptop',
      },
      subject({
        requires: {
          os: 'linux',
          arch: 'x64',
          tools: ['docker', 'go'],
          labels: { gpu: 'rtx-4090' },
        },
      }),
    );
    expect(reasons(fits)).toEqual({
      Away: ['Away is away'],
      Desk: [],
      Laptop: [
        'Laptop forked',
        'Laptop does not serve mock',
        'Laptop runs darwin, not linux',
        'Laptop is arm64, not x64',
        'Laptop does not have docker or go',
        'Laptop is not labelled gpu: rtx-4090',
      ],
      Old: [
        `Old speaks protocol ${MESH_PROTOCOL - 1}, below the floor of ${MESH_PROTOCOL}`,
        'Old has not said what it can do',
      ],
      Quiet: ['Quiet has not said which protocol it speaks', 'Quiet is arm64, not x64'],
    });
    expect(fits.map((fit) => fit.name)).toEqual(['Away', 'Desk', 'Laptop', 'Old', 'Quiet']);
    expect(fits.filter((fit) => fit.eligible).map((fit) => fit.office)).toEqual([desk]);
    // The template's agents all work from the desk.
    const agents = Object.keys(state.org.agents).length;
    expect(fits.find((fit) => fit.office === desk)?.agents).toBe(agents);
    const dev = state.org.handles.dev as string;
    const self = eligibility({ state }, subject(null, { id: dev }));
    expect(self.find((fit) => fit.office === desk)?.agents).toBe(agents - 1);
  });

  it('keeps a pinned agent to its office, named by id or any case of its name', async () => {
    const test = await foundTestCompany();
    const state = await withOffices(test, [
      office('ofc_a', 'Desk'),
      office('ofc_b', 'Laptop'),
      office('ofc_c', 'Gone', { status: 'retired' }),
    ]);
    for (const pin of ['laptop', 'ofc_b']) {
      expect(reasons(eligibility({ state }, subject({ pin })))).toEqual({
        Desk: ['@dev is pinned to Laptop'],
        Laptop: [],
      });
    }
    const unknown = "@dev is pinned to Gone, which is not one of the company's offices";
    expect(reasons(eligibility({ state }, subject({ pin: 'Gone' })))).toEqual({
      Desk: [unknown],
      Laptop: [unknown],
    });
  });

  it('chooses the office with the most preferred labels, then the fewest agents, then the lowest id', async () => {
    const test = await foundTestCompany();
    const desk = test.keys.officeId;
    const lab = { ...LINUX, labels: { gpu: 'rtx-4090', location: 'lab' } };
    const offices = [
      office(desk, 'Desk'),
      office('ofc_z', 'Spare'),
      office('ofc_y', 'Other spare'),
      office('ofc_x', 'Lab', { capabilities: lab, protocol: null }),
    ];
    const state = await withOffices(test, offices);
    const agent = subject({ prefers: { labels: { location: 'lab', gpu: 'rtx-4090' } } });
    // The lab has both labels but cannot host the agent yet, so the spares win on the one label
    // all share, and the one with the lower id of those with no agents.
    expect(choosePlacement(eligibility({ state }, agent), agent)).toEqual({
      office: 'ofc_y',
      reason:
        'Other spare can host @dev and has 1 of the 2 labels it prefers; 0 other agents work there',
    });
    const ready = await withOffices(test, [
      ...offices.slice(0, 3),
      office('ofc_x', 'Lab', { capabilities: lab }),
    ]);
    expect(choosePlacement(eligibility({ state: ready }, agent), agent)?.office).toBe('ofc_x');
    // Labels count before agents: the desk, where every other agent works, has both.
    const busy = await withOffices(test, [
      office(desk, 'Desk', { capabilities: lab }),
      office('ofc_z', 'Spare'),
    ]);
    expect(choosePlacement(eligibility({ state: busy }, agent), agent)?.office).toBe(desk);
    // The same however the offices were listed.
    const reversed = await withOffices(test, [...offices].reverse());
    expect(choosePlacement(eligibility({ state: reversed }, agent), agent)?.office).toBe('ofc_y');
    // Without preferences, the fewest agents.
    const plain = subject(null);
    expect(choosePlacement(eligibility({ state }, plain), plain)?.reason).toBe(
      'Other spare can host @dev; 0 other agents work there',
    );
    expect(choosePlacement(eligibility({ state }, subject({ pin: 'nowhere' })), plain)).toBeNull();
  });
});

describe('placing a hire', () => {
  async function hire(
    test: TestCompany,
    model: CompanyModel,
    forked?: (office: string) => boolean,
  ) {
    const parsed = parsePayload(hireRequestSchema, {
      handle: 'dev-2',
      name: 'Second Dev',
      department: '#eng',
      reason: 'The backlog is growing.',
      like: '@dev',
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    const result = draftHire({
      model,
      definition: test.definition,
      request: parsed.value,
      actor: model.org.handles.ceo as Actor,
      homeOffice: test.keys.officeId,
      ...(forked ? { placement: { forked } } : {}),
      ids: seededIds(40),
    });
    if (!result.ok) throw new Error(result.reason);
    return result.payload.homeOffice;
  }

  it('works from the hiring office if it can, else from the fallback choice, else from it anyway', async () => {
    const test = await foundTestCompany();
    const desk = test.keys.officeId;
    const ollama = { ...LINUX, providers: ['ollama'] };
    // The hiring office can host the hire, though another has fewer agents.
    expect(
      await hire(test, await withOffices(test, [office(desk, 'Desk'), office('ofc_b', 'B')])),
    ).toBe(desk);
    // It does not serve the hire's model, so the hire works from an office that does.
    const elsewhere = await withOffices(test, [
      office(desk, 'Desk', { capabilities: ollama }),
      office('ofc_b', 'B'),
    ]);
    expect(await hire(test, elsewhere)).toBe('ofc_b');
    // Nowhere can host it, so it works from the hiring office until an office can.
    expect(await hire(test, elsewhere, (id) => id === 'ofc_b')).toBe(desk);
    // A company whose offices have not said what they can do hires as before.
    expect(await hire(test, await test.model())).toBe(desk);
  });
});

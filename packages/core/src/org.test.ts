import { type Actor, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { companyModelProjection } from './company-model.js';
import { buildOrgIndex, orgSeedDrafts } from './org.js';
import { foundTestCompany, testOfficeKeys } from './testing/index.js';

const hire = (overrides: Record<string, unknown> = {}, actor: Actor = 'board'): EventDraft => ({
  type: EVENT_TYPES.agentHired,
  actor,
  payload: {
    agent: 'agt_01ARYZ6S41TSV4RRFFQ69G5FAV',
    handle: 'qa',
    name: 'QA',
    role: 'qa',
    tier: 3,
    department: 'eng',
    reportsTo: 'eng-head',
    homeOffice: testOfficeKeys(1).officeId,
    source: 'hire',
    ...overrides,
  },
});

describe('org records', () => {
  it('records every department and agent when a company is founded', async () => {
    const company = await foundTestCompany();
    const model = await company.model();

    expect(model.rejected).toEqual([]);
    expect(Object.keys(model.org.departments)).toEqual(['eng']);
    expect(model.org.departments.eng).toMatchObject({
      name: 'Eng',
      head: 'eng-head',
      sponsor: 'ceo',
    });
    const agents = Object.values(model.org.agents);
    expect(agents.map((a) => a.handle).sort()).toEqual(['ceo', 'dev', 'eng-head']);
    for (const agent of agents) {
      expect(agent).toMatchObject({
        status: 'active',
        source: 'template',
        homeOffice: company.keys.officeId,
      });
    }
    expect(model.org.handles.ceo).toBe(
      company.definition.agents.find((a) => a.frontmatter.handle === 'ceo')?.frontmatter.id,
    );
    // Departments come first so agents can name them; all are caused by the genesis entry.
    expect(company.seed.map((e) => e.type)).toEqual([
      EVENT_TYPES.departmentConfigLoaded,
      EVENT_TYPES.agentHired,
      EVENT_TYPES.agentHired,
      EVENT_TYPES.agentHired,
    ]);
    expect(company.seed.every((e) => e.causationId === company.genesis.id)).toBe(true);
  });

  it('orders the seed by tier then handle and skips agents without an id', async () => {
    const company = await foundTestCompany();
    const withoutId = {
      ...company.definition,
      agents: company.definition.agents.map((a) =>
        a.frontmatter.handle === 'dev'
          ? { ...a, frontmatter: { ...a.frontmatter, id: undefined } }
          : a,
      ),
    };
    const drafts = orgSeedDrafts(withoutId as typeof company.definition, {
      homeOffice: company.keys.officeId,
    });
    expect(drafts.map((d) => d.subject)).toEqual([
      'eng',
      ...['ceo', 'eng-head'].map(
        (h) => company.definition.agents.find((a) => a.frontmatter.handle === h)?.frontmatter.id,
      ),
    ]);
    expect(drafts.every((d) => d.causationId === null)).toBe(true);
  });

  it('accepts a later hire by the Board', async () => {
    const company = await foundTestCompany();
    await company.ledger.append(hire());
    const model = await company.model();
    expect(model.rejected).toEqual([]);
    expect(model.org.handles.qa).toBe('agt_01ARYZ6S41TSV4RRFFQ69G5FAV');
  });

  it.each([
    ['an actor other than the Board', hire({}, 'system'), 'Only the Board or a director hires'],
    ['a taken handle', hire({ handle: 'dev' }), '@dev is already taken'],
    ['an unknown department', hire({ department: 'sales' }), 'no department "sales"'],
    ['a director in a department', hire({ tier: 1 }), 'Directors do not belong'],
    [
      'a home office that is not enrolled',
      hire({ homeOffice: testOfficeKeys(2).officeId }),
      'not enrolled',
    ],
    ['a malformed payload', hire({ tier: 4 }), 'tier'],
  ])('rejects a hire with %s', async (_, draft, reason) => {
    const company = await foundTestCompany();
    const before = await company.model();
    const [event] = await company.ledger.append(draft);
    const model = await company.model();
    expect(model.org).toBe(before.org);
    expect(model.rejected).toHaveLength(1);
    expect(model.rejected[0]).toMatchObject({ id: event?.id, type: EVENT_TYPES.agentHired });
    expect(model.rejected[0]?.reason).toContain(reason);
  });

  it('rejects a second hire of the same agent', async () => {
    const company = await foundTestCompany();
    await company.ledger.append(hire());
    await company.ledger.append(hire({ handle: 'qa2' }));
    const model = await company.model();
    expect(model.rejected.map((r) => r.reason)).toEqual(['The agent is already hired']);
  });

  it('only lets the Board or the system load department config', async () => {
    const company = await foundTestCompany();
    const ceo = (await company.model()).org.handles.ceo as Actor;
    await company.ledger.append({
      type: EVENT_TYPES.departmentConfigLoaded,
      actor: ceo,
      payload: { department: 'sales', name: 'Sales', head: 'ceo', sponsor: 'ceo' },
    });
    const model = await company.model();
    expect(model.org.departments.sales).toBeUndefined();
    expect(model.rejected[0]?.reason).toContain('Board or the system');
  });

  it('leaves the org alone when the company state rejects an entry', async () => {
    const company = await foundTestCompany();
    const hired = company.seed.find((e) => e.type === EVENT_TYPES.agentHired);
    if (!hired) throw new Error('no hire in the seed');
    // Before company.created the company state rejects the entry; the org must not see it.
    const state = companyModelProjection.apply(companyModelProjection.initial(), hired);
    expect(state.rejected).toEqual([
      {
        id: hired.id,
        type: hired.type,
        office: hired.office,
        reason: 'The company does not exist yet',
      },
    ]);
    expect(state.org.agents).toEqual({});
  });
});

describe('org index', () => {
  it('joins ledger identity with the agent files', async () => {
    const company = await foundTestCompany();
    const index = buildOrgIndex(company.definition, (await company.model()).org);
    expect(index.problems).toEqual([]);
    expect(index.agents.map((a) => a.handle)).toEqual(['ceo', 'eng-head', 'dev']);
    expect(index.agents[0]).toMatchObject({
      tier: 1,
      model: 'mock/scripted',
      tools: ['org.propose_hire'],
      definitionPath: 'agents/ceo.md',
      persona: 'Persona.',
      status: 'active',
    });
  });

  it('reports files that were never hired, hires without files and disagreements', async () => {
    const company = await foundTestCompany();
    const org = (await company.model()).org;
    const dev = company.definition.agents.find((a) => a.frontmatter.handle === 'dev');
    const head = company.definition.agents.find((a) => a.frontmatter.handle === 'eng-head');
    if (!dev || !head) throw new Error('mini template changed');
    const definition = {
      ...company.definition,
      agents: [
        // dev's file is gone; the head's file says something else; two files were never hired.
        ...company.definition.agents.filter((a) => a !== dev && a !== head),
        { ...head, frontmatter: { ...head.frontmatter, role: 'lead', reports_to: 'board' } },
        {
          ...dev,
          path: 'agents/new.md',
          frontmatter: { ...dev.frontmatter, id: 'agt_01ARYZ6S41TSV4RRFFQ69G5FAV', handle: 'new' },
        },
        {
          ...dev,
          path: 'agents/draft.md',
          frontmatter: { ...dev.frontmatter, id: undefined, handle: 'draft' },
        },
      ],
    };
    const index = buildOrgIndex(definition as typeof company.definition, org);
    expect(index.problems).toEqual([
      {
        kind: 'mismatch',
        handle: 'eng-head',
        message:
          'agents/eng-head.md disagrees with the ledger on role, reports_to; the ledger wins',
      },
      {
        kind: 'missing_definition',
        handle: 'dev',
        message: '@dev is hired but has no file in agents/',
      },
      {
        kind: 'not_hired',
        handle: 'new',
        message: 'agents/new.md describes an agent that was never hired',
      },
      {
        kind: 'not_hired',
        handle: 'draft',
        message: 'agents/draft.md has no id, so it cannot be hired',
      },
    ]);
    const missing = index.agents.find((a) => a.handle === 'dev');
    expect(missing).toMatchObject({
      definitionPath: null,
      tools: [],
      persona: '',
      model: 'mock/scripted',
    });
    expect(index.agents.find((a) => a.handle === 'eng-head')?.role).toBe('eng-head');
  });
});

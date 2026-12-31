import { type Actor, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import { openCompany } from './company.js';
import { companyModelProjection } from './company-model.js';
import { draftMove, officeByRef } from './lifecycle.js';
import { MemoryEventStore } from './memory-event-store.js';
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

describe('home offices', () => {
  const laptopKeys = testOfficeKeys(2);
  const W1 = 'wak_01ARYZ6S41TSV4RRFFQ69G5FA1';
  const W2 = 'wak_01ARYZ6S41TSV4RRFFQ69G5FA2';
  const woke = (agent: string, wake: string): EventDraft => ({
    type: EVENT_TYPES.agentWoke,
    actor: agent as Actor,
    payload: { wake, trigger: { kind: 'manual', message: null } },
  });
  const slept = (agent: string, wake: string): EventDraft => ({
    type: EVENT_TYPES.agentSlept,
    actor: agent as Actor,
    payload: {
      wake,
      outcome: 'failed',
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      read: [],
      error: 'interrupted',
    },
  });
  const move = (agent: string, office: string, actor: Actor = 'board'): EventDraft => ({
    type: EVENT_TYPES.agentRehomed,
    actor,
    subject: agent,
    payload: { agent, office },
  });

  /** A company on a desktop with a laptop enrolled, both holding the same entries. */
  async function twoOffices() {
    const desk = await foundTestCompany();
    await desk.ledger.append({
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptopKeys.officeId,
      payload: { office: laptopKeys.officeId, publicKey: laptopKeys.publicKey, name: 'Laptop' },
    });
    const store = new MemoryEventStore();
    const laptop = await openCompany({
      keys: laptopKeys,
      store,
      clock: new VirtualClock(desk.clock.now()),
      company: desk.company,
      bootstrap: [{ office: desk.keys.officeId, publicKey: desk.keys.publicKey }],
    });
    const everything = async (from: MemoryEventStore) =>
      (await from.readSince(0, 1000)).map((s) => s.event);
    await laptop.ledger.ingest(await everything(desk.store));
    const exchange = async () => {
      await laptop.ledger.ingest(await everything(desk.store));
      await desk.ledger.ingest(await everything(store));
    };
    const dev = (await desk.model()).org.handles.dev as string;
    return { desk, laptop, exchange, dev };
  }

  it('lets the Board move an agent to another enrolled office', async () => {
    const { desk, dev } = await twoOffices();
    const head = (await desk.model()).org.handles['eng-head'] as Actor;
    await desk.ledger.append([
      move(dev, laptopKeys.officeId, head),
      move(dev, testOfficeKeys(3).officeId),
      move(dev, desk.keys.officeId),
      move(dev, laptopKeys.officeId),
    ]);
    const model = await desk.model();
    expect(model.rejected.map((r) => r.reason)).toEqual([
      'Only the Board, the CEO or the Overseer moves agents',
      'The office is not enrolled',
      '@dev already works from that office',
    ]);
    expect(model.org.agents[dev]?.homeOffice).toBe(laptopKeys.officeId);
  });

  it('fences an agent off from every office but its home', async () => {
    const { desk, laptop, exchange, dev } = await twoOffices();
    // The desktop wakes dev, then the Board moves dev to the laptop mid-wake.
    await desk.ledger.append(woke(dev, W1));
    await desk.ledger.append(move(dev, laptopKeys.officeId));
    expect((await desk.model()).wakes.active[dev]).toBeUndefined();
    // What the old wake writes after the move is rejected, and so is a new wake there.
    await desk.ledger.append([slept(dev, W1), woke(dev, W2)]);
    expect((await desk.model()).rejected.map((r) => r.reason)).toEqual([
      '@dev works from another office',
      '@dev works from another office',
    ]);

    // The laptop learns of the move and wakes dev; the desktop accepts that wake.
    await exchange();
    await laptop.ledger.append(woke(dev, W2));
    await exchange();
    const model = await desk.model();
    expect(model.rejected).toHaveLength(2);
    expect(model.wakes.active[dev]).toMatchObject({ wake: W2, office: laptopKeys.officeId });
  });

  it('finds offices by id, prefix or name, and drafts moves', async () => {
    const { desk, dev } = await twoOffices();
    const model = await desk.model();
    expect(officeByRef(model, 'laptop')).toMatchObject({ ok: true, office: { name: 'Laptop' } });
    expect(officeByRef(model, laptopKeys.officeId.slice(0, 12))).toMatchObject({
      office: { id: laptopKeys.officeId },
    });
    expect(officeByRef(model, 'server')).toEqual({
      ok: false,
      reason: `There is no enrolled office "server". The offices are Laptop (${laptopKeys.officeId}), Test Office (${desk.keys.officeId}).`,
    });
    expect(draftMove(model, model.org, '@dev', 'Laptop')).toMatchObject({
      ok: true,
      draft: {
        type: EVENT_TYPES.agentRehomed,
        payload: { agent: dev, office: laptopKeys.officeId },
      },
    });
    expect(draftMove(model, model.org, 'ghost', 'Laptop')).toEqual({
      ok: false,
      reason: 'There is no agent @ghost',
    });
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

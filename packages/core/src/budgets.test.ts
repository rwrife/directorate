import { type Actor, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  budgetHeadroom,
  companyBudgetDraft,
  crossingOf,
  dueCrossings,
  scopeBudget,
} from './budgets.js';
import {
  appendChecked,
  financeTemplateFiles,
  foundTestCompany,
  seedWork,
} from './testing/index.js';

const WAKE = 'wak_01ARYZ6S41TSV4RRFFQ69G5FAV';
const DAY = 86_400_000;

const woke = (actor: Actor, goal: string | null = null): EventDraft => ({
  type: EVENT_TYPES.agentWoke,
  actor,
  payload: { wake: WAKE, trigger: { kind: 'manual', message: null }, ...(goal ? { goal } : {}) },
});

const called = (actor: Actor, tokens: number): EventDraft => ({
  type: EVENT_TYPES.modelCalled,
  actor,
  payload: {
    wake: WAKE,
    model: 'mock/scripted',
    inputTokens: tokens - 10,
    outputTokens: 10,
    latencyMs: 5,
    stopReason: 'end',
  },
});

const slept = (actor: Actor): EventDraft => ({
  type: EVENT_TYPES.agentSlept,
  actor,
  payload: {
    wake: WAKE,
    outcome: 'completed',
    modelCalls: 1,
    inputTokens: 0,
    outputTokens: 0,
    read: [],
    error: null,
  },
});

const cap = (
  scope: string,
  tokens: number | null,
  actor: Actor = 'board',
  levels: { warnAt: number | null; pauseAt: number | null } = { warnAt: null, pauseAt: null },
): EventDraft => ({
  type: EVENT_TYPES.budgetSet,
  actor,
  payload: { scope, tokens, ...levels, approval: null },
});

describe('budgets', () => {
  it("counts each call toward the company, the agent's department, the agent and the wake's goal, by month", async () => {
    const test = await foundTestCompany();
    const { goal } = await seedWork(test);
    const { handles } = (await test.model()).org;
    const dev = handles.dev as Actor;
    const ceo = handles.ceo as Actor;
    await test.ledger.append([woke(dev, goal), called(dev, 1000), called(dev, 500), slept(dev)]);
    await test.ledger.append([woke(ceo), called(ceo, 200), slept(ceo)]);
    test.clock.advance(31 * DAY);
    await test.ledger.append([woke(dev, goal), called(dev, 300), slept(dev)]);

    const { governance, rejected } = await test.model();
    expect(rejected).toEqual([]);
    expect(governance.budget.spent).toEqual({
      company: { '2026-01': 1700, '2026-02': 300 },
      'department:eng': { '2026-01': 1500, '2026-02': 300 },
      [`agent:${dev}`]: { '2026-01': 1500, '2026-02': 300 },
      [`agent:${ceo}`]: { '2026-01': 200 },
      [`goal:${goal}`]: { total: 1800 },
    });
  });

  it('records caps from the Board for scopes that exist, with the levels on the company scope', async () => {
    const test = await foundTestCompany();
    const { goal } = await seedWork(test);
    const dev = (await test.model()).org.handles.dev as Actor;
    const levels = { warnAt: 0.5, pauseAt: 0.9 };
    expect(await appendChecked(test, cap('company', 10_000, 'board', levels))).toBeUndefined();
    expect(await appendChecked(test, cap('department:eng', 3000))).toBeUndefined();
    expect(await appendChecked(test, cap(`goal:${goal}`, 2000))).toBeUndefined();

    expect(await appendChecked(test, cap('department:eng', 1, dev))).toBe(
      'Only the Board or the CFO sets budgets',
    );
    expect(await appendChecked(test, cap('department:sales', 1))).toBe(
      'There is no department "sales"',
    );
    expect(await appendChecked(test, cap('agent:agt_01ARYZ6S41TSV4RRFFQ69G5FAV', 1))).toBe(
      'The agent is not hired',
    );
    expect(await appendChecked(test, cap('department:eng', 1, 'board', levels))).toMatch(
      /warnAt and pauseAt are set with the company scope/,
    );

    await test.ledger.append([woke(dev, goal), called(dev, 1900), slept(dev)]);
    const { budget } = (await test.model()).governance;
    expect(budget).toMatchObject({ warnAt: 0.5, pauseAt: 0.9 });
    const now = test.clock.now();
    expect(scopeBudget(budget, 'company', now)).toMatchObject({ cap: 10_000, spent: 1900 });
    expect(scopeBudget(budget, 'company', now).status).toBe('ok');
    expect(scopeBudget(budget, 'department:eng', now).status).toBe('warning');
    expect(scopeBudget(budget, `goal:${goal}`, now)).toMatchObject({
      period: 'total',
      status: 'paused',
    });
    expect(scopeBudget(budget, `agent:${dev}`, now)).toMatchObject({
      cap: null,
      spent: 1900,
      status: null,
    });
  });

  it("drafts the company's cap from company.yaml when the ledger has none or disagrees", async () => {
    const test = await foundTestCompany();
    const config = test.definition.config;
    const first = companyBudgetDraft((await test.model()).governance.budget, config);
    expect(first?.payload).toEqual({
      scope: 'company',
      tokens: null,
      warnAt: 0.8,
      pauseAt: 1,
      approval: null,
    });
    await test.ledger.append(first as EventDraft);
    expect(companyBudgetDraft((await test.model()).governance.budget, config)).toBeNull();
    const edited = { ...config, budget: { ...config.budget, tokens_per_month: 900 } };
    expect(
      companyBudgetDraft((await test.model()).governance.budget, edited)?.payload,
    ).toMatchObject({ tokens: 900 });
  });

  it('records each threshold once per scope, period and cap, and only from the system', async () => {
    const test = await foundTestCompany();
    const dev = (await test.model()).org.handles.dev as Actor;
    const scope = `agent:${dev}`;
    await appendChecked(test, cap(scope, 1000));
    await test.ledger.append([woke(dev), called(dev, 850), slept(dev)]);
    const budget = async () => (await test.model()).governance.budget;

    const warn = dueCrossings(await budget(), test.clock.now());
    expect(warn.map((d) => [d.actor, d.subject, d.payload])).toEqual([
      ['system', dev, { scope, period: '2026-01', level: 'warn', spent: 850, cap: 1000 }],
    ]);
    expect(budgetHeadroom(await budget(), ['company', scope], test.clock.now())).toBe(150);
    expect(budgetHeadroom(await budget(), [scope], test.clock.now(), () => 100)).toBe(50);
    expect(budgetHeadroom(await budget(), ['company'], test.clock.now())).toBeNull();
    await test.ledger.append(warn);
    // Another office recording the same crossing changes nothing.
    expect(await appendChecked(test, warn[0] as EventDraft)).toBeUndefined();
    expect(Object.keys((await budget()).crossings)).toHaveLength(1);
    expect(dueCrossings(await budget(), test.clock.now())).toEqual([]);
    expect(await appendChecked(test, { ...(warn[0] as EventDraft), actor: 'board' })).toBe(
      'Only the system records budget thresholds',
    );

    await test.ledger.append([woke(dev), called(dev, 200), slept(dev)]);
    expect(dueCrossings(await budget(), test.clock.now()).map((d) => d.payload)).toEqual([
      { scope, period: '2026-01', level: 'pause', spent: 1050, cap: 1000 },
    ]);
    // A higher cap can be crossed again in the same month, and a new month starts afresh.
    await appendChecked(test, cap(scope, 1200));
    expect(dueCrossings(await budget(), test.clock.now()).map((d) => d.payload)).toEqual([
      { scope, period: '2026-01', level: 'warn', spent: 1050, cap: 1200 },
    ]);
    test.clock.advance(31 * DAY);
    expect(dueCrossings(await budget(), test.clock.now())).toEqual([]);
    expect(budgetHeadroom(await budget(), [scope], test.clock.now())).toBe(1200);
  });
});

describe('the CFO and budgets', () => {
  const APPROVAL = 'apr_01ARYZ6S41TSV4RRFFQ69G5FAV';
  const LEVELS = { warnAt: 0.8, pauseAt: 1 };

  async function finance() {
    const test = await foundTestCompany({ files: financeTemplateFiles() });
    const { handles } = (await test.model()).org;
    return { test, cfo: handles.cfo as Actor, dev: handles.dev as Actor };
  }

  const raise = (cfo: Actor, tokens: number): EventDraft => ({
    type: EVENT_TYPES.approvalRequested,
    actor: cfo,
    payload: {
      approval: APPROVAL,
      tool: 'budget.manage',
      arguments: { scope: 'company', tokens },
      class: 'raise',
      summary: 'Cap the company',
      reason: '',
      reviewers: ['board'],
      rule: 'class:raise',
    },
  });

  it("sets other caps, and the company's only by citing the Board's approval of that change", async () => {
    const { test, cfo, dev } = await finance();
    const cited = { ...LEVELS };
    const companyCap = (tokens: number, approval: string | null, actor: Actor = cfo) => ({
      ...cap('company', tokens, actor, cited),
      payload: { scope: 'company', tokens, ...cited, approval },
    });
    expect(await appendChecked(test, cap('department:eng', 5000, cfo))).toBeUndefined();
    expect(await appendChecked(test, cap(`agent:${dev}`, 500, dev))).toBe(
      'Only the Board or the CFO sets budgets',
    );
    expect(await appendChecked(test, companyCap(90_000, null))).toBe(
      "The CFO changes the company's cap only with the Board's approval",
    );
    expect(await appendChecked(test, companyCap(90_000, APPROVAL))).toBe(
      'The approval is not for this change',
    );
    await appendChecked(test, raise(cfo, 90_000));
    expect(await appendChecked(test, companyCap(90_000, APPROVAL))).toBe(
      'The approval was not approved',
    );
    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: APPROVAL, verdict: 'approved', note: '' },
    });
    expect(await appendChecked(test, companyCap(80_000, APPROVAL))).toBe(
      'The approval is not for this change',
    );
    expect(await appendChecked(test, companyCap(90_000, APPROVAL, 'board'))).toBe(
      'The Board sets budgets without an approval',
    );
    expect(
      await appendChecked(test, {
        ...cap('department:eng', 1, cfo),
        payload: {
          scope: 'department:eng',
          tokens: 1,
          warnAt: null,
          pauseAt: null,
          approval: APPROVAL,
        },
      }),
    ).toBe("Only a change to the company's cap cites an approval");
    expect(await appendChecked(test, companyCap(90_000, APPROVAL))).toBeUndefined();
    await appendChecked(test, {
      type: EVENT_TYPES.approvalExecuted,
      actor: cfo,
      payload: { approval: APPROVAL, ok: true, error: null },
    });
    expect(await appendChecked(test, companyCap(90_000, APPROVAL))).toBe(
      'The approval was already executed',
    );
    expect((await test.model()).governance.budget.caps).toMatchObject({
      company: { tokens: 90_000 },
      'department:eng': { tokens: 5000 },
    });
  });

  it('tells the CFO of each crossing once, until a wake shows it', async () => {
    const { test, cfo, dev } = await finance();
    await appendChecked(test, cap(`agent:${dev}`, 1000));
    await test.ledger.append([woke(dev), called(dev, 900), slept(dev)]);
    const [warn] = await test.ledger.append(
      dueCrossings((await test.model()).governance.budget, test.clock.now()),
    );
    // The same crossing from another office leaves no second notice.
    await test.ledger.append({ ...(warn as EventDraft), payload: warn?.payload ?? {} });
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.governance.notices[cfo]).toEqual([
      { entry: warn?.id, item: warn?.id, reason: 'budget_crossed', by: 'system', at: warn?.ts },
    ]);
    expect(crossingOf(model.governance.budget, warn?.id as string)).toEqual({
      scope: `agent:${dev}`,
      period: '2026-01',
      level: 'warn',
      cap: 1000,
    });

    await test.ledger.append([
      woke(cfo),
      {
        ...slept(cfo),
        payload: { ...(slept(cfo).payload as object), governance: [warn?.id as string] },
      },
    ]);
    expect((await test.model()).governance.notices[cfo]).toBeUndefined();
  });
});

import {
  apartShare,
  apartViewOf,
  budgetPeriod,
  resolveWorkRef,
  scopeBudget,
  spentByOffice,
} from '@directorate/core';
import {
  allowanceSettings,
  type BudgetScopeInfo,
  type BudgetSetPayload,
  type BudgetView,
  EVENT_TYPES,
  type SetBudgetRequest,
  type SignedEvent,
} from '@directorate/shared';
import { type CompanyService, findAgent, type HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** Token budgets as the Board sees and sets them (ADR-0027). */

/**
 * The company, every department, and the agents and goals with a cap or spend this period, with
 * what each office spent and this office's share while offices are apart (ADR-0033).
 */
export async function budgetView(company: HostedCompany, now: number): Promise<BudgetView> {
  const forks = await company.ledger.forks();
  const state = company.runner.state;
  const { org, work } = state;
  const budget = state.governance.budget;
  const self = company.presence.self;
  const apartMs = allowanceSettings(company.definition.config).apartMinutes * 60_000;
  const view = apartViewOf(
    {
      away: company.isAway,
      forked: (office) => forks.has(office),
      lastHeard: (office) => company.presence.lastHeard(office, now),
    },
    self,
    now,
    apartMs,
  );
  const officeName = (id: string) => state.offices[id]?.name ?? id;
  const info = (scope: string, name: string): BudgetScopeInfo => {
    const row = scopeBudget(budget, scope, now);
    const share = apartShare(state, self, scope, now, view);
    return {
      ...row,
      name,
      byOffice: Object.entries(spentByOffice(budget, scope, row.period))
        .map(([office, spent]) => ({ office, name: officeName(office), spent }))
        .sort((a, b) => b.spent - a.spent || (a.office < b.office ? -1 : 1)),
      apart: share && {
        from: share.apart.map(officeName),
        group: share.group.map(officeName),
        share: share.allowance,
        spent: share.spent,
        left: Math.max(0, share.allowance - share.spent),
      },
    };
  };
  const interesting = (row: BudgetScopeInfo) => row.cap !== null || row.spent > 0;
  const departments = Object.values(org.departments)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((d) => info(`department:${d.id}`, `#${d.id}`));
  const agents = Object.values(org.agents)
    .sort((a, b) => (a.handle < b.handle ? -1 : 1))
    .map((a) => info(`agent:${a.id}`, `@${a.handle}`))
    .filter(interesting);
  const goals = Object.values(work.goals)
    .map((g) => info(`goal:${g.id}`, g.title))
    .filter(interesting);
  return {
    period: budgetPeriod(now),
    warnAt: budget.warnAt,
    pauseAt: budget.pauseAt,
    scopes: [
      info('company', state.company?.name ?? company.definition.config.name),
      ...departments,
      ...agents,
      ...goals,
    ],
  };
}

/**
 * The budget scope a Board reference names: `company`, a department (`#engineering`,
 * `department:engineering`), an agent (`@handle`, a handle or an id) or a goal (an id or prefix).
 */
export function resolveBudgetScope(company: HostedCompany, ref: string): string {
  const { org, work } = company.runner.state;
  if (ref === 'company') return 'company';
  const department = ref.startsWith('#')
    ? ref.slice(1)
    : ref.startsWith('department:')
      ? ref.slice('department:'.length)
      : null;
  if (department !== null) {
    if (!org.departments[department]) {
      throw new ApiError('not_found', `No department "${department}" in ${company.slug}`);
    }
    return `department:${department}`;
  }
  if (ref.startsWith('gol_') || ref.startsWith('goal:')) {
    const found = resolveWorkRef(work, 'goal', ref.replace(/^goal:/, ''));
    if (!found.ok) throw new ApiError(found.ambiguous ? 'bad_request' : 'not_found', found.reason);
    return `goal:${found.id}`;
  }
  return `agent:${findAgent(company, ref.replace(/^agent:/, '')).id}`;
}

/**
 * The Board sets or removes a cap. The company's cap, with the warning and pause levels that apply
 * to every cap, is also written to `company.yaml`.
 */
export async function setBudget(
  companies: CompanyService,
  slug: string,
  request: SetBudgetRequest,
): Promise<{ budget: BudgetView; events: SignedEvent[] }> {
  const company = companies.require(slug);
  await company.runner.idle();
  const scope = resolveBudgetScope(company, request.scope);
  const budget = company.runner.state.governance.budget;
  const isCompany = scope === 'company';
  if (!isCompany && (request.warnAt !== undefined || request.pauseAt !== undefined)) {
    throw new ApiError('bad_request', "Warning and pause levels are set on the company's budget");
  }
  const warnAt = isCompany ? (request.warnAt ?? budget.warnAt) : null;
  const pauseAt = isCompany ? (request.pauseAt ?? budget.pauseAt) : null;
  if (warnAt !== null && pauseAt !== null && warnAt >= pauseAt) {
    throw new ApiError('bad_request', 'The warning level must be below the pause level');
  }
  const cap = budget.caps[scope]?.tokens ?? null;
  const levelsKept = !isCompany || (warnAt === budget.warnAt && pauseAt === budget.pauseAt);
  const recorded = budget.caps[scope] !== undefined || !isCompany;
  if (recorded && cap === request.tokens && levelsKept) {
    return { budget: await budgetView(company, companies.clock.now()), events: [] };
  }
  const payload: BudgetSetPayload = {
    scope,
    tokens: request.tokens,
    warnAt,
    pauseAt,
    approval: null,
  };
  const events = await company.ledger.append({
    type: EVENT_TYPES.budgetSet,
    actor: 'board',
    subject: isCompany ? company.id : scope.slice(scope.indexOf(':') + 1),
    payload,
  });
  await company.runner.idle();
  const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
  if (rejected) {
    throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
  }
  if (isCompany) {
    await companies.writeConfig(
      company,
      {
        budget: {
          tokens_per_month: request.tokens,
          warn_at: warnAt as number,
          pause_at: pauseAt as number,
        },
      },
      request.tokens === null
        ? "Remove the company's token cap"
        : `Cap the company at ${request.tokens} tokens a month`,
      events[0]?.id,
    );
  }
  return { budget: await budgetView(company, companies.clock.now()), events };
}

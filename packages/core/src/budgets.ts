import {
  type BudgetLevel,
  type BudgetSetPayload,
  type BudgetStatus,
  budgetSetPayloadSchema,
  budgetThresholdCrossedPayloadSchema,
  CFO_ROLE,
  type CompanyDefaults,
  DEFAULT_PAUSE_AT,
  DEFAULT_WARN_AT,
  EVENT_TYPES,
  type EventDraft,
  modelCalledPayloadSchema,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import type { ApprovalRecord } from './approvals.js';
import type { OfficeRecord } from './company.js';
import { decodeHlc } from './hlc.js';
import type { OrgState } from './org.js';
import type { OfficeObservation } from './overseer.js';
import type { WakeState } from './wakes.js';
import { resolveWorkRef, type WorkState } from './work.js';

/**
 * Token budgets (ADR-0027): a cap per scope, and what each scope has spent per period. Spend is
 * attributed through the wake: every model call counts toward the company, the agent, the agent's
 * department and the goal the wake works on.
 */

export interface BudgetCap {
  /** Tokens per period, or null for no cap. */
  readonly tokens: number | null;
  /** The `budget.set` entry. */
  readonly setBy: string;
  readonly setAt: number;
}

export interface BudgetState {
  readonly caps: Readonly<Record<string, BudgetCap>>;
  /** The share of every cap at which spend warns, from the company's cap. */
  readonly warnAt: number;
  /** The share of every cap at which work pauses, from the company's cap. */
  readonly pauseAt: number;
  /** Tokens spent per scope and period: a UTC month (`2027-01`), or `total` for a goal. */
  readonly spent: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Tokens each office's entries spent per scope and period, by scope, period and office (ADR-0033). */
  readonly spentBy: Readonly<
    Record<string, Readonly<Record<string, Readonly<Record<string, number>>>>>
  >;
  /** The `budget.threshold_crossed` entry for each scope, period, level and cap, by `crossingKey`. */
  readonly crossings: Readonly<Record<string, string>>;
}

export const emptyBudget = (): BudgetState => ({
  caps: {},
  warnAt: DEFAULT_WARN_AT,
  pauseAt: DEFAULT_PAUSE_AT,
  spent: {},
  spentBy: {},
  crossings: {},
});

/**
 * Identifies a crossing. The cap is part of it, so a scope whose cap is raised can cross the same
 * level again in the same period.
 */
export function crossingKey(
  scope: string,
  period: string,
  level: BudgetLevel,
  cap: number,
): string {
  return `${scope}|${period}|${level}|${cap}`;
}

/** A goal's budget covers its whole life. */
export const GOAL_PERIOD = 'total';

/** The calendar month in UTC that a time falls in, as `YYYY-MM`. */
export function budgetPeriod(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/** The period that a scope's spend at a time counts toward. */
export function periodOf(scope: string, ms: number): string {
  return scope.startsWith('goal:') ? GOAL_PERIOD : budgetPeriod(ms);
}

/** The scopes a wake's spend counts toward: the company, the agent's department, the agent and the goal. */
export function scopesOf(org: OrgState, agent: string, goal: string | null): string[] {
  const department = org.agents[agent]?.department ?? null;
  return [
    'company',
    ...(department ? [`department:${department}`] : []),
    `agent:${agent}`,
    ...(goal ? [`goal:${goal}`] : []),
  ];
}

/**
 * The CFO, who manages budgets (ADR-0027): the active director whose role is `cfo`, or null if
 * there is none.
 */
export function cfoOf(org: OrgState): string | null {
  const cfo = Object.values(org.agents)
    .filter((a) => a.tier === 1 && a.role === CFO_ROLE && a.status === 'active')
    .sort((a, b) => (a.handle < b.handle ? -1 : 1))[0];
  return cfo?.id ?? null;
}

export interface BudgetContext {
  readonly org: OrgState;
  readonly work: WorkState;
  /** The wakes after this entry: a model call's wake is still active. */
  readonly wakes: WakeState;
}

export type BudgetResult = BudgetState | { readonly reject: string };

export function applyBudgetEvent(
  state: BudgetState,
  context: BudgetContext,
  event: SignedEvent,
  approvals: Readonly<Record<string, ApprovalRecord>> = {},
): BudgetResult {
  if (event.type === EVENT_TYPES.modelCalled) {
    // The wakes projection has already checked that the call belongs to the agent's wake.
    const parsed = parsePayload(modelCalledPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const tokens = parsed.value.inputTokens + parsed.value.outputTokens;
    if (tokens === 0) return state;
    const at = decodeHlc(event.hlc).wall;
    const goal = context.wakes.active[event.actor]?.goal ?? null;
    let spent = state.spent;
    let spentBy = state.spentBy;
    for (const scope of scopesOf(context.org, event.actor, goal)) {
      const period = periodOf(scope, at);
      const before = spent[scope] ?? {};
      spent = { ...spent, [scope]: { ...before, [period]: (before[period] ?? 0) + tokens } };
      // An agent's wakes run at its home office, so the office that wrote the call spent it.
      const scopeBy = spentBy[scope] ?? {};
      const periodBy = scopeBy[period] ?? {};
      spentBy = {
        ...spentBy,
        [scope]: {
          ...scopeBy,
          [period]: { ...periodBy, [event.office]: (periodBy[event.office] ?? 0) + tokens },
        },
      };
    }
    return { ...state, spent, spentBy };
  }

  if (event.type === EVENT_TYPES.budgetSet) {
    const parsed = parsePayload(budgetSetPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const payload: BudgetSetPayload = parsed.value;
    const refused = budgetSetRefusal(context.org, approvals, event.actor, payload);
    if (refused) return { reject: refused };
    const missing = missingScope(context, payload.scope);
    if (missing) return { reject: missing };
    return {
      ...state,
      caps: {
        ...state.caps,
        [payload.scope]: { tokens: payload.tokens, setBy: event.id, setAt: event.ts },
      },
      ...(payload.warnAt !== null && payload.pauseAt !== null
        ? { warnAt: payload.warnAt, pauseAt: payload.pauseAt }
        : {}),
    };
  }

  if (event.type === EVENT_TYPES.budgetThresholdCrossed) {
    const parsed = parsePayload(budgetThresholdCrossedPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    if (event.actor !== 'system') return { reject: 'Only the system records budget thresholds' };
    const { scope, period, level, cap } = parsed.value;
    const key = crossingKey(scope, period, level, cap);
    // Two offices can see the same crossing; the first one recorded counts.
    if (state.crossings[key]) return state;
    return { ...state, crossings: { ...state.crossings, [key]: event.id } };
  }

  return state;
}

/**
 * Who may set a cap: the Board any, the CFO a department's, an agent's or a goal's. The CFO changes
 * the company's only by running an approved `budget.manage` call that raises it, which it cites.
 */
function budgetSetRefusal(
  org: OrgState,
  approvals: Readonly<Record<string, ApprovalRecord>>,
  actor: string,
  payload: BudgetSetPayload,
): string | null {
  if (actor === 'board') {
    return payload.approval === null ? null : 'The Board sets budgets without an approval';
  }
  if (actor !== cfoOf(org)) return 'Only the Board or the CFO sets budgets';
  if (payload.scope !== 'company') {
    return payload.approval === null
      ? null
      : "Only a change to the company's cap cites an approval";
  }
  if (payload.approval === null)
    return "The CFO changes the company's cap only with the Board's approval";
  const approval = approvals[payload.approval];
  if (
    !approval ||
    approval.requester !== actor ||
    approval.tool !== 'budget.manage' ||
    approval.class !== 'raise' ||
    approval.arguments?.tokens !== payload.tokens
  ) {
    return 'The approval is not for this change';
  }
  if (approval.status !== 'approved') return 'The approval was not approved';
  if (approval.executed) return 'The approval was already executed';
  return null;
}

function missingScope(context: BudgetContext, scope: string): string | null {
  const [kind, id = ''] = scope.split(':') as [string, string?];
  if (kind === 'department' && !context.org.departments[id]) {
    return `There is no department "${id}"`;
  }
  if (kind === 'agent' && !context.org.agents[id]) return 'The agent is not hired';
  if (kind === 'goal' && !context.work.goals[id]) return 'There is no such goal';
  return null;
}

/** A recorded crossing, from its `budget.threshold_crossed` entry; null if there is none. */
export function crossingOf(
  state: BudgetState,
  entry: string,
): { scope: string; period: string; level: BudgetLevel; cap: number } | null {
  for (const [key, id] of Object.entries(state.crossings)) {
    if (id !== entry) continue;
    const [scope, period, level, cap] = key.split('|') as [string, string, BudgetLevel, string];
    return { scope, period, level, cap: Number(cap) };
  }
  return null;
}

export type BudgetScopeResult =
  { readonly ok: true; readonly scope: string } | { readonly ok: false; readonly reason: string };

/**
 * The budget scope a reference names: `company`, a department (`#engineering`,
 * `department:engineering`), an agent (`@handle`, a handle or an agent id) or a goal (an id, a
 * prefix of one, or `goal:<id>`).
 */
export function resolveBudgetScope(org: OrgState, work: WorkState, ref: string): BudgetScopeResult {
  if (ref === 'company') return { ok: true, scope: 'company' };
  const department = ref.startsWith('#')
    ? ref.slice(1)
    : ref.startsWith('department:')
      ? ref.slice('department:'.length)
      : null;
  if (department !== null) {
    return org.departments[department]
      ? { ok: true, scope: `department:${department}` }
      : { ok: false, reason: `There is no department #${department}` };
  }
  if (ref.startsWith('gol_') || ref.startsWith('goal:')) {
    const found = resolveWorkRef(work, 'goal', ref.replace(/^goal:/, ''));
    return found.ok ? { ok: true, scope: `goal:${found.id}` } : { ok: false, reason: found.reason };
  }
  const name = ref.replace(/^(?:agent:|@)/, '');
  const agent = org.agents[name] ?? org.agents[org.handles[name] ?? ''];
  return agent
    ? { ok: true, scope: `agent:${agent.id}` }
    : {
        ok: false,
        reason: `"${ref}" is not a budget scope: use company, #department, @handle or a goal id`,
      };
}

/** How a scope reads to people: the company, `#department`, `@handle` or the goal's title. */
export function budgetScopeName(org: OrgState, work: WorkState, scope: string): string {
  if (scope === 'company') return 'the company';
  const id = scope.slice(scope.indexOf(':') + 1);
  if (scope.startsWith('department:')) return `#${id}`;
  if (scope.startsWith('agent:')) return `@${org.agents[id]?.handle ?? id}`;
  const goal = work.goals[id];
  return goal ? `goal ${id} "${goal.title}"` : `goal ${id}`;
}

/** Tokens a scope spent in a period. */
export function spentIn(state: BudgetState, scope: string, period: string): number {
  return state.spent[scope]?.[period] ?? 0;
}

/** Where spend stands against a cap: null with no cap. */
export function budgetStatus(
  state: BudgetState,
  spent: number,
  cap: number | null,
): BudgetStatus | null {
  if (cap === null) return null;
  if (spent >= cap * state.pauseAt) return 'paused';
  if (spent >= cap * state.warnAt) return 'warning';
  return 'ok';
}

export interface ScopeBudget {
  readonly scope: string;
  readonly period: string;
  readonly cap: number | null;
  readonly spent: number;
  readonly status: BudgetStatus | null;
}

/** A scope's cap, its spend in the period that `now` falls in, and its status. */
export function scopeBudget(state: BudgetState, scope: string, now: number): ScopeBudget {
  const period = periodOf(scope, now);
  const cap = state.caps[scope]?.tokens ?? null;
  const spent = spentIn(state, scope, period);
  return { scope, period, cap, spent, status: budgetStatus(state, spent, cap) };
}

/**
 * The Board's `budget.set` for the company's cap in `company.yaml`, if the ledger has none yet or
 * the file now says otherwise (ADR-0027); null if they agree.
 */
export function companyBudgetDraft(
  state: BudgetState,
  config: CompanyDefaults,
  causationId: string | null = null,
): EventDraft | null {
  const { tokens_per_month: tokens, warn_at: warnAt, pause_at: pauseAt } = config.budget;
  const cap = state.caps.company;
  if (cap && cap.tokens === tokens && state.warnAt === warnAt && state.pauseAt === pauseAt) {
    return null;
  }
  return {
    type: EVENT_TYPES.budgetSet,
    actor: 'board',
    subject: null,
    payload: { scope: 'company', tokens, warnAt, pauseAt, approval: null },
    causationId,
  };
}

/**
 * Tokens left before the first of these scopes to run out reaches its pause point, in the period
 * `now` falls in, less what `reserved` says running and queued wakes may still spend. Null if none
 * of them has a cap.
 */
export function budgetHeadroom(
  state: BudgetState,
  scopes: readonly string[],
  now: number,
  reserved: (scope: string) => number = () => 0,
): number | null {
  let least: number | null = null;
  for (const scope of scopes) {
    const cap = state.caps[scope]?.tokens ?? null;
    if (cap === null) continue;
    const spent = spentIn(state, scope, periodOf(scope, now));
    const left = Math.floor(cap * state.pauseAt) - spent - reserved(scope);
    if (least === null || left < least) least = left;
  }
  return least;
}

/** Tokens each office's entries spent in a scope and period (ADR-0033). */
export function spentByOffice(
  state: BudgetState,
  scope: string,
  period: string,
): Readonly<Record<string, number>> {
  return state.spentBy[scope]?.[period] ?? {};
}

/** What spending while apart reads of the company (ADR-0033). */
export interface SpendingModel {
  readonly org: OrgState;
  readonly offices: Readonly<Record<string, OfficeRecord>>;
  readonly governance: { readonly budget: BudgetState };
}

/** What an office believes of the others when it spends (ADR-0033). */
export interface ApartView {
  /** Whether this office is in touch with another. It always is with itself. */
  readonly inTouch: (office: string) => boolean;
  /** Whether an office forked (ADR-0030): its agents spend nothing. */
  readonly forked: (office: string) => boolean;
}

/**
 * Which offices this one is in touch with (ADR-0033): those any office, as far as this one has been
 * told, heard from within `apartMs`.
 */
export function apartViewOf(
  observed: OfficeObservation,
  self: string,
  now: number,
  apartMs: number,
): ApartView {
  return {
    inTouch: (office) => {
      if (office === self) return true;
      const heard = observed.lastHeard(office);
      return heard !== null && now - heard <= apartMs;
    },
    forked: observed.forked,
  };
}

/**
 * The offices that may spend in a scope, each with its weight (ADR-0033): how many active agents
 * homed there spend toward it. Every agent spends toward the company and a goal, a department's
 * agents toward the department, and an agent toward its own scope. Offices that are revoked,
 * retired or forked, and offices with no such agents, are left out.
 */
export function spendingWeights(
  model: SpendingModel,
  scope: string,
  forked: (office: string) => boolean = () => false,
): Map<string, number> {
  const [kind, id = ''] = scope.split(':') as [string, string?];
  const weights = new Map<string, number>();
  for (const agent of Object.values(model.org.agents)) {
    if (agent.status !== 'active') continue;
    if (kind === 'department' && agent.department !== id) continue;
    if (kind === 'agent' && agent.id !== id) continue;
    const office = model.offices[agent.homeOffice];
    if (office?.status !== 'enrolled' || forked(office.id)) continue;
    weights.set(office.id, (weights.get(office.id) ?? 0) + 1);
  }
  return weights;
}

/** What an office and those in touch with it may spend in a scope while others are apart. */
export interface ApartShare {
  readonly scope: string;
  readonly period: string;
  /** The offices that may spend in the scope and are apart from this one, sorted. */
  readonly apart: readonly string[];
  /** This office and those in touch with it, sorted. */
  readonly group: readonly string[];
  /** What the group may spend between them in the period before the pause point. */
  readonly allowance: number;
  /** What the group has spent in the period. */
  readonly spent: number;
}

/**
 * What `office` and the offices in touch with it may spend in a capped scope while offices that
 * may spend in it are apart from them (ADR-0033): their share, by weight, of what the offices
 * outside the group have not spent before the pause point. Null when the scope has no cap, or
 * every office that may spend in it is in touch, when the company-wide check is the whole rule.
 */
export function apartShare(
  model: SpendingModel,
  office: string,
  scope: string,
  now: number,
  view: ApartView,
): ApartShare | null {
  const { budget } = model.governance;
  const cap = budget.caps[scope]?.tokens ?? null;
  if (cap === null) return null;
  const weights = spendingWeights(model, scope, view.forked);
  let total = 0;
  let inGroup = 0;
  const apart: string[] = [];
  for (const [id, weight] of weights) {
    total += weight;
    if (id === office || view.inTouch(id)) inGroup += weight;
    else apart.push(id);
  }
  if (apart.length === 0 || total === 0) return null;
  const period = periodOf(scope, now);
  const group = new Set([office]);
  let spent = 0;
  let outside = 0;
  for (const [id, tokens] of Object.entries(spentByOffice(budget, scope, period))) {
    if (id === office || view.inTouch(id)) {
      spent += tokens;
      group.add(id);
    } else outside += tokens;
  }
  for (const id of weights.keys()) if (!apart.includes(id)) group.add(id);
  const left = Math.floor(cap * budget.pauseAt) - outside;
  return {
    scope,
    period,
    apart: apart.sort(),
    group: [...group].sort(),
    allowance: Math.max(0, Math.floor((inGroup * left) / total)),
    spent,
  };
}

/**
 * Tokens `office` may still spend before the first of these scopes reaches its share while
 * offices are apart (ADR-0033), less what `reserved` says its running wakes may still spend. Null
 * if no office that may spend in them is apart.
 */
export function apartHeadroom(
  model: SpendingModel,
  office: string,
  scopes: readonly string[],
  now: number,
  view: ApartView,
  reserved: (scope: string) => number = () => 0,
): number | null {
  let least: number | null = null;
  for (const scope of scopes) {
    const share = apartShare(model, office, scope, now, view);
    if (!share) continue;
    const left = share.allowance - share.spent - reserved(scope);
    if (least === null || left < least) least = left;
  }
  return least;
}

/**
 * The `budget.threshold_crossed` entries due now: every level a capped scope's spend has reached
 * in the current period that is not recorded yet (ADR-0027).
 */
export function dueCrossings(state: BudgetState, now: number): EventDraft[] {
  const drafts: EventDraft[] = [];
  for (const [scope, { tokens: cap }] of Object.entries(state.caps)) {
    if (cap === null) continue;
    const period = periodOf(scope, now);
    const spent = spentIn(state, scope, period);
    const levels: readonly [BudgetLevel, number][] = [
      ['warn', state.warnAt],
      ['pause', state.pauseAt],
    ];
    for (const [level, share] of levels) {
      if (spent < cap * share || state.crossings[crossingKey(scope, period, level, cap)]) continue;
      drafts.push({
        type: EVENT_TYPES.budgetThresholdCrossed,
        actor: 'system',
        subject: scope === 'company' ? null : scope.slice(scope.indexOf(':') + 1),
        payload: { scope, period, level, spent, cap },
      });
    }
  }
  return drafts;
}

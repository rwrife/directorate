import {
  type BudgetSetPayload,
  type BudgetStatus,
  budgetSetPayloadSchema,
  type CompanyDefaults,
  DEFAULT_PAUSE_AT,
  DEFAULT_WARN_AT,
  EVENT_TYPES,
  type EventDraft,
  modelCalledPayloadSchema,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import { decodeHlc } from './hlc.js';
import type { OrgState } from './org.js';
import type { WakeState } from './wakes.js';
import type { WorkState } from './work.js';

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
}

export const emptyBudget = (): BudgetState => ({
  caps: {},
  warnAt: DEFAULT_WARN_AT,
  pauseAt: DEFAULT_PAUSE_AT,
  spent: {},
});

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
    for (const scope of scopesOf(context.org, event.actor, goal)) {
      const period = periodOf(scope, at);
      const before = spent[scope] ?? {};
      spent = { ...spent, [scope]: { ...before, [period]: (before[period] ?? 0) + tokens } };
    }
    return { ...state, spent };
  }

  if (event.type === EVENT_TYPES.budgetSet) {
    const parsed = parsePayload(budgetSetPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const payload: BudgetSetPayload = parsed.value;
    if (event.actor !== 'board') return { reject: 'Only the Board sets budgets in this version' };
    if (payload.approval !== null) return { reject: 'There is no such approval' };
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

  return state;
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

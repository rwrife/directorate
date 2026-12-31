import {
  type BudgetLevel,
  type BudgetSetPayload,
  type BudgetStatus,
  budgetSetPayloadSchema,
  budgetThresholdCrossedPayloadSchema,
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
  /** The `budget.threshold_crossed` entry for each scope, period, level and cap, by `crossingKey`. */
  readonly crossings: Readonly<Record<string, string>>;
}

export const emptyBudget = (): BudgetState => ({
  caps: {},
  warnAt: DEFAULT_WARN_AT,
  pauseAt: DEFAULT_PAUSE_AT,
  spent: {},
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

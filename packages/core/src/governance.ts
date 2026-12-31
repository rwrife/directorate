import { EVENT_TYPES, type SignedEvent } from '@directorate/shared';
import {
  type ApprovalState,
  addGovernanceNotice,
  applyApprovalEvent,
  emptyApprovals,
} from './approvals.js';
import {
  applyBudgetEvent,
  type BudgetContext,
  type BudgetState,
  cfoOf,
  emptyBudget,
} from './budgets.js';

/** Governance (ADR-0027): budgets and approvals so far; security rules join them. */

export interface GovernanceState extends ApprovalState {
  readonly budget: BudgetState;
}

export const emptyGovernance = (): GovernanceState => ({
  budget: emptyBudget(),
  ...emptyApprovals(),
});

export type GovernanceContext = BudgetContext;

export type GovernanceResult = GovernanceState | { readonly reject: string };

export function applyGovernanceEvent(
  state: GovernanceState,
  context: GovernanceContext,
  event: SignedEvent,
): GovernanceResult {
  const budget = applyBudgetEvent(state.budget, context, event, state.approvals);
  if ('reject' in budget) return budget;
  let next = budget === state.budget ? state : { ...state, budget };
  // A crossing recorded for the first time tells the CFO.
  const cfo = cfoOf(context.org);
  if (event.type === EVENT_TYPES.budgetThresholdCrossed && next !== state && cfo) {
    next = addGovernanceNotice(next, context.org, event, cfo, event.id, 'budget_crossed');
  }
  const agent = context.org.agents[(event.payload as { agent?: string }).agent ?? ''];
  // An agent hired at runtime is onboarded on its first wake; founding members are not.
  if (event.type === EVENT_TYPES.agentHired && agent?.hiredBy === event.id && agent.definition) {
    next = addGovernanceNotice(next, context.org, event, agent.id, event.id, 'onboarding');
  }
  // An offboarded agent will not wake to see its notices.
  if (event.type === EVENT_TYPES.agentOffboarded && agent && next.notices[agent.id]) {
    const { [agent.id]: _dropped, ...notices } = next.notices;
    next = { ...next, notices };
  }
  return applyApprovalEvent(next, context.org, event);
}

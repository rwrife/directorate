import type { SignedEvent } from '@directorate/shared';
import { type ApprovalState, applyApprovalEvent, emptyApprovals } from './approvals.js';
import { applyBudgetEvent, type BudgetContext, type BudgetState, emptyBudget } from './budgets.js';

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
  const budget = applyBudgetEvent(state.budget, context, event);
  if ('reject' in budget) return budget;
  const next = budget === state.budget ? state : { ...state, budget };
  return applyApprovalEvent(next, context.org, event);
}

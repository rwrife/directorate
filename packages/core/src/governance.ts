import type { SignedEvent } from '@directorate/shared';
import { applyBudgetEvent, type BudgetContext, type BudgetState, emptyBudget } from './budgets.js';

/** Governance (ADR-0027): budgets so far; approvals and security rules join it. */

export interface GovernanceState {
  readonly budget: BudgetState;
}

export const emptyGovernance = (): GovernanceState => ({ budget: emptyBudget() });

export type GovernanceContext = BudgetContext;

export type GovernanceResult = GovernanceState | { readonly reject: string };

export function applyGovernanceEvent(
  state: GovernanceState,
  context: GovernanceContext,
  event: SignedEvent,
): GovernanceResult {
  const budget = applyBudgetEvent(state.budget, context, event);
  if ('reject' in budget) return budget;
  return budget === state.budget ? state : { ...state, budget };
}

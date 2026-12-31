import {
  type ActionClass,
  type Actor,
  APPROVAL_PENDING_MAX,
  type ApprovalStatus,
  type ApprovalVerdict,
  approvalDecidedPayloadSchema,
  approvalExecutedPayloadSchema,
  approvalRequestedPayloadSchema,
  EVENT_TYPES,
  type JsonValue,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import type { OrgState } from './org.js';

/**
 * Approvals (ADR-0027): an agent asks, its reviewers decide in order (the Board may decide at any
 * step, finally), and an approved action is executed by the office the agent works from. The
 * projection checks who may decide and that each step happens once; whether an action needed
 * approval is the requesting office's decision, recorded as the request itself.
 */

export type GovernanceNoticeReason =
  'approval_review' | 'approval_decided' | 'budget_crossed' | 'onboarding' | 'office_away';

/**
 * Something an agent must see: a request to review, the outcome of its own request, (for the CFO)
 * a budget threshold crossed, (for a new hire) its onboarding, or (for the CEO) an office reported
 * away (ADR-0031).
 */
export interface GovernanceNotice {
  readonly entry: string;
  /**
   * The approval it concerns, or the `budget.threshold_crossed`, `agent.hired` or `office.away`
   * entry.
   */
  readonly item: string;
  readonly reason: GovernanceNoticeReason;
  readonly by: Actor;
  readonly at: number;
}

export interface ApprovalDecision {
  readonly entry: string;
  readonly by: Actor;
  readonly verdict: ApprovalVerdict;
  readonly note: string;
  readonly at: number;
}

export interface ApprovalRecord {
  readonly id: string;
  /** The `approval.requested` entry. */
  readonly entry: string;
  readonly requester: string;
  /** The tool call to run once approved; null for a decision. */
  readonly tool: string | null;
  readonly arguments: Readonly<Record<string, JsonValue>> | null;
  readonly class: ActionClass | null;
  readonly summary: string;
  readonly reason: string;
  /** Agent ids, then `board`, in the order they decide. */
  readonly reviewers: readonly string[];
  readonly rule: string;
  readonly status: ApprovalStatus;
  readonly decisions: readonly ApprovalDecision[];
  readonly executed: {
    readonly entry: string;
    readonly ok: boolean;
    readonly error: string | null;
    readonly at: number;
  } | null;
  readonly requestedAt: number;
  readonly decidedAt: number | null;
}

export interface ApprovalState {
  readonly approvals: Readonly<Record<string, ApprovalRecord>>;
  /** Governance notices per agent, oldest first, until a wake shows them. */
  readonly notices: Readonly<Record<string, readonly GovernanceNotice[]>>;
}

export const emptyApprovals = (): ApprovalState => ({ approvals: {}, notices: {} });

/** Who decides a pending approval next, or null once it is decided. */
export function nextReviewer(approval: ApprovalRecord): string | null {
  return approval.status === 'pending'
    ? (approval.reviewers[approval.decisions.length] ?? null)
    : null;
}

/** An agent's pending approvals, oldest first. */
export function pendingApprovalsOf(state: ApprovalState, agent: string): ApprovalRecord[] {
  return Object.values(state.approvals)
    .filter((a) => a.requester === agent && a.status === 'pending')
    .sort((a, b) => a.requestedAt - b.requestedAt);
}

export function applyApprovalEvent<S extends ApprovalState>(
  state: S,
  org: OrgState,
  event: SignedEvent,
): S | { reject: string } {
  switch (event.type) {
    case EVENT_TYPES.approvalRequested: {
      const parsed = parsePayload(approvalRequestedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      const p = parsed.value;
      if (!isActive(org, event.actor)) return { reject: 'Only an active agent asks for approvals' };
      if (state.approvals[p.approval]) return { reject: 'The approval already exists' };
      for (const reviewer of p.reviewers) {
        if (reviewer === 'board') continue;
        if (reviewer === event.actor) return { reject: 'An agent cannot review its own request' };
        if (!isActive(org, reviewer)) return { reject: 'A reviewer is not an active agent' };
      }
      if (pendingApprovalsOf(state, event.actor).length >= APPROVAL_PENDING_MAX) {
        return { reject: `An agent may have at most ${APPROVAL_PENDING_MAX} pending approvals` };
      }
      const approval: ApprovalRecord = {
        id: p.approval,
        entry: event.id,
        requester: event.actor,
        tool: p.tool,
        arguments: p.arguments as Record<string, JsonValue> | null,
        class: p.class,
        summary: p.summary,
        reason: p.reason,
        reviewers: p.reviewers,
        rule: p.rule,
        status: 'pending',
        decisions: [],
        executed: null,
        requestedAt: event.ts,
        decidedAt: null,
      };
      const next = withApproval(state, approval);
      const first = p.reviewers[0] as string;
      return first === 'board'
        ? next
        : addGovernanceNotice(next, org, event, first, p.approval, 'approval_review');
    }

    case EVENT_TYPES.approvalDecided: {
      const parsed = parsePayload(approvalDecidedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      const { approval: id, verdict, note } = parsed.value;
      const approval = state.approvals[id];
      if (!approval) return { reject: 'There is no such approval' };
      if (approval.status !== 'pending') return { reject: 'The approval was already decided' };
      if (event.actor !== 'board' && event.actor !== nextReviewer(approval)) {
        return { reject: 'It is not your turn to decide this approval' };
      }
      const decisions = [
        ...approval.decisions,
        { entry: event.id, by: event.actor, verdict, note, at: event.ts },
      ];
      const final =
        verdict === 'denied' ||
        event.actor === 'board' ||
        decisions.length >= approval.reviewers.length;
      const status: ApprovalStatus = !final ? 'pending' : verdict;
      const decided: ApprovalRecord = {
        ...approval,
        status,
        decisions,
        decidedAt: final ? event.ts : null,
      };
      let next = forget(withApproval(state, decided), id, 'approval_review');
      if (!final) {
        const reviewer = decided.reviewers[decisions.length] as string;
        if (reviewer !== 'board')
          next = addGovernanceNotice(next, org, event, reviewer, id, 'approval_review');
        return next;
      }
      // An approved action tells its requester once it has run.
      if (status === 'denied' || approval.tool === null) {
        next = addGovernanceNotice(next, org, event, approval.requester, id, 'approval_decided');
      }
      return next;
    }

    case EVENT_TYPES.approvalExecuted: {
      const parsed = parsePayload(approvalExecutedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      const { approval: id, ok, error } = parsed.value;
      const approval = state.approvals[id];
      if (!approval) return { reject: 'There is no such approval' };
      if (event.actor !== approval.requester) {
        return { reject: 'Only the agent that asked executes an approval' };
      }
      if (approval.status !== 'approved' || approval.tool === null) {
        return { reject: 'Only an approved action is executed' };
      }
      if (approval.executed) return { reject: 'The approval was already executed' };
      const executed: ApprovalRecord = {
        ...approval,
        executed: { entry: event.id, ok, error, at: event.ts },
      };
      return addGovernanceNotice(
        withApproval(state, executed),
        org,
        event,
        approval.requester,
        id,
        'approval_decided',
      );
    }

    case EVENT_TYPES.agentSlept: {
      const seen = (event.payload as { governance?: readonly string[] }).governance ?? [];
      const notices = state.notices[event.actor];
      if (seen.length === 0 || !notices) return state;
      const shown = new Set(seen);
      const left = notices.filter((n) => !shown.has(n.item));
      return left.length === notices.length ? state : withNotices(state, event.actor, left);
    }

    default:
      return state;
  }
}

function isActive(org: OrgState, actor: string): boolean {
  return org.agents[actor]?.status === 'active';
}

function withApproval<S extends ApprovalState>(state: S, approval: ApprovalRecord): S {
  return { ...state, approvals: { ...state.approvals, [approval.id]: approval } };
}

function withNotices<S extends ApprovalState>(
  state: S,
  agent: string,
  list: readonly GovernanceNotice[],
): S {
  const { [agent]: _old, ...others } = state.notices;
  return { ...state, notices: list.length > 0 ? { ...others, [agent]: list } : others };
}

export function addGovernanceNotice<S extends ApprovalState>(
  state: S,
  org: OrgState,
  event: SignedEvent,
  agent: string,
  item: string,
  reason: GovernanceNoticeReason,
): S {
  const record = org.agents[agent];
  if (!record || record.status === 'archived') return state;
  const notices = state.notices[agent] ?? [];
  if (notices.some((n) => n.item === item && n.reason === reason)) return state;
  const notice: GovernanceNotice = { entry: event.id, item, reason, by: event.actor, at: event.ts };
  return withNotices(state, agent, [...notices, notice]);
}

/** Drops notices about an approval for one reason, from whoever has them. */
function forget<S extends ApprovalState>(
  state: S,
  item: string,
  reason: GovernanceNoticeReason,
): S {
  let next = state;
  for (const [agent, list] of Object.entries(state.notices)) {
    const left = list.filter((n) => n.item !== item || n.reason !== reason);
    if (left.length !== list.length) next = withNotices(next, agent, left);
  }
  return next;
}

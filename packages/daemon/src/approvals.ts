import { type ApprovalRecord, nextReviewer } from '@directorate/core';
import {
  type ActorRef,
  type ApprovalDetail,
  type ApprovalSummary,
  type DecideApprovalRequest,
  EVENT_TYPES,
  type SignedEvent,
} from '@directorate/shared';
import type { HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** The Board's queue of approvals (ADR-0027). The Board sees every approval and may decide any. */

const STATUSES = ['pending', 'approved', 'denied', 'all'] as const;

/**
 * Approvals, oldest first: pending ones unless `status` is `approved`, `denied` or `all`, and only
 * those waiting for the Board with `board`.
 */
export function listApprovals(
  company: HostedCompany,
  filter: { status?: string | undefined; board?: boolean } = {},
): ApprovalSummary[] {
  const status = filter.status ?? 'pending';
  if (!(STATUSES as readonly string[]).includes(status)) {
    throw new ApiError('bad_request', `"status" must be one of: ${STATUSES.join(', ')}`);
  }
  return Object.values(company.runner.state.governance.approvals)
    .filter((a) => status === 'all' || a.status === status)
    .filter((a) => !filter.board || nextReviewer(a) === 'board')
    .sort((a, b) => a.requestedAt - b.requestedAt || (a.id < b.id ? -1 : 1))
    .map((a) => approvalSummary(company, a));
}

/** Pending approvals whose next reviewer is the Board. */
export function approvalsWaiting(company: HostedCompany): number {
  return Object.values(company.runner.state.governance.approvals).filter(
    (a) => nextReviewer(a) === 'board',
  ).length;
}

export function approvalDetail(company: HostedCompany, ref: string): ApprovalDetail {
  const approval = findApproval(company, ref);
  return {
    ...approvalSummary(company, approval),
    reason: approval.reason,
    arguments: approval.arguments ? { ...approval.arguments } : null,
    reviewers: approval.reviewers.map((r) => actorRef(company, r)),
    decisions: approval.decisions.map((d) => ({
      by: actorRef(company, d.by),
      verdict: d.verdict,
      note: d.note,
      at: iso(d.at),
    })),
    executed: approval.executed
      ? { ok: approval.executed.ok, error: approval.executed.error, at: iso(approval.executed.at) }
      : null,
  };
}

/**
 * The Board approves or denies a pending approval, at any step; its decision is final. An approved
 * action is then run by the office its requester works from, and the requester is woken.
 */
export async function decideApproval(
  company: HostedCompany,
  ref: string,
  request: DecideApprovalRequest,
): Promise<{ approval: ApprovalDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const approval = findApproval(company, ref);
  if (approval.status !== 'pending') {
    throw new ApiError('conflict', `The approval was already ${approval.status}`);
  }
  const events = await company.ledger.append({
    type: EVENT_TYPES.approvalDecided,
    actor: 'board',
    subject: approval.id,
    correlationId: approval.entry,
    causationId: approval.entry,
    payload: { approval: approval.id, verdict: request.verdict, note: request.note ?? '' },
  });
  await company.runner.idle();
  const id = events[0]?.id;
  const rejected = company.runner.state.rejected.find((r) => r.id === id);
  if (rejected) {
    throw new ApiError('conflict', `The decision was recorded but rejected: ${rejected.reason}`);
  }
  return { approval: approvalDetail(company, approval.id), events };
}

/** Finds an approval by id or a unique prefix of its id, with or without `apr_`. */
export function findApproval(company: HostedCompany, ref: string): ApprovalRecord {
  const approvals = company.runner.state.governance.approvals;
  const prefix = ref.startsWith('apr_') ? ref : `apr_${ref}`;
  const exact = approvals[prefix];
  if (exact) return exact;
  const matches =
    prefix.length >= 8 ? Object.keys(approvals).filter((id) => id.startsWith(prefix)) : [];
  if (matches.length > 1) {
    throw new ApiError(
      'bad_request',
      `"${ref}" matches ${matches.length} approvals; give more of the id`,
    );
  }
  const found = matches[0] ? approvals[matches[0]] : undefined;
  if (!found) throw new ApiError('not_found', `No approval "${ref}" in ${company.slug}`);
  return found;
}

function approvalSummary(company: HostedCompany, a: ApprovalRecord): ApprovalSummary {
  const next = nextReviewer(a);
  return {
    id: a.id,
    status: a.status,
    requester: actorRef(company, a.requester),
    tool: a.tool,
    class: a.class,
    summary: a.summary,
    rule: a.rule,
    waitingOn: next ? actorRef(company, next) : null,
    requestedAt: iso(a.requestedAt),
    decidedAt: a.decidedAt === null ? null : iso(a.decidedAt),
  };
}

function actorRef(company: HostedCompany, actor: string): ActorRef {
  const handle = company.runner.state.org.agents[actor]?.handle;
  return { id: actor, name: handle ? `@${handle}` : actor };
}

const iso = (ts: number): string => new Date(ts).toISOString();

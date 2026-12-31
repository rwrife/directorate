import {
  buildOrgIndex,
  type Clock,
  type CompanyDefinition,
  type CompanyModel,
  KnowledgeSearch,
  type Ledger,
  MemoryTextIndex,
  NOTHING_OBSERVED,
  type OfficeObservation,
} from '@directorate/core';
import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  type SignedEvent,
  systemIdSource,
} from '@directorate/shared';
import { toolNamed } from './tools.js';

/**
 * Runs approved actions (ADR-0027). The Board approves an action, not a permission: once a
 * request with a tool call is approved, the office its requester works from plans the call again
 * against the company as it is now, as the agent, and appends its entries together with
 * `approval.executed`, caused by the decision. If the call can no longer run, it records why.
 * Each approval runs once: the projection rejects a second `approval.executed`.
 */

export interface ApprovalRunOptions {
  readonly ledger: Ledger;
  readonly state: () => Promise<CompanyModel>;
  readonly definition: CompanyDefinition;
  readonly office: string;
  readonly clock: Clock;
  readonly ids?: IdSource;
  readonly search?: KnowledgeSearch;
  /** What this office observes of the others (ADR-0031). */
  readonly offices?: () => Promise<OfficeObservation>;
}

const ERROR_MAX = 500;

/** Approved actions not yet run whose requester works from this office. */
export function approvalsToRun(model: CompanyModel, office: string): string[] {
  return Object.values(model.governance.approvals)
    .filter(
      (a) =>
        a.status === 'approved' &&
        a.tool !== null &&
        a.executed === null &&
        model.org.agents[a.requester]?.homeOffice === office,
    )
    .sort((a, b) => (a.decidedAt ?? 0) - (b.decidedAt ?? 0))
    .map((a) => a.id);
}

/** Runs one approved action, if it is still due here, and returns the entries written. */
export async function runApproval(options: ApprovalRunOptions, id: string): Promise<SignedEvent[]> {
  const model = await options.state();
  const approval = model.governance.approvals[id];
  if (!approval || !approvalsToRun(model, options.office).includes(id)) return [];
  const decision = approval.decisions.at(-1);
  const base = {
    actor: approval.requester as Actor,
    subject: approval.requester,
    causationId: decision?.entry ?? approval.entry,
    correlationId: approval.entry,
  };
  const outcome = (error: string | null): EventDraft => ({
    ...base,
    type: EVENT_TYPES.approvalExecuted,
    subject: approval.id,
    payload: {
      approval: approval.id,
      ok: error === null,
      error:
        error === null || error.length <= ERROR_MAX ? error : `${error.slice(0, ERROR_MAX - 1)}…`,
    },
  });
  const agent = buildOrgIndex(options.definition, model.org).agents.find(
    (a) => a.id === approval.requester,
  );
  if (!agent) return options.ledger.append(outcome('The agent is not hired'));
  if (agent.status !== 'active') {
    return options.ledger.append(outcome(`@${agent.handle} is ${agent.status}`));
  }
  const tool = approval.tool ? toolNamed(approval.tool) : undefined;
  if (!tool || !agent.tools.includes(approval.tool as string)) {
    return options.ledger.append(outcome(`@${agent.handle} can no longer use ${approval.tool}`));
  }
  const search =
    options.search ??
    new KnowledgeSearch(new MemoryTextIndex(), { now: () => options.clock.now() });
  try {
    const query = tool.searches?.(approval.arguments);
    if (query) await search.prepare(query);
    const offices = (await options.offices?.()) ?? NOTHING_OBSERVED;
    const plan = tool.plan(approval.arguments, {
      model,
      definition: options.definition,
      agent,
      office: options.office,
      now: options.clock.now(),
      ids: options.ids ?? {
        now: () => options.clock.now(),
        randomBytes: systemIdSource.randomBytes,
      },
      hops: 1,
      causationId: base.causationId,
      correlationId: base.correlationId,
      search,
      question: null,
      approval: approval.id,
      offices,
    });
    if ('error' in plan) return options.ledger.append(outcome(plan.error));
    return options.ledger.append([...plan.drafts.map((d) => ({ ...base, ...d })), outcome(null)]);
  } finally {
    if (!options.search) search.close();
  }
}

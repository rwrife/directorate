import { EVENT_TYPES, type EventDraft, type OffboardRequest } from '@directorate/shared';
import type { AgentRecord, OrgState } from './org.js';

/**
 * The Board pauses, resumes and offboards agents (ADR-0027). These resolve who is meant and draft
 * the entry; the org and work projections decide whether it applies (see `modelDenial`).
 */

export type LifecycleDraft =
  | { readonly ok: true; readonly agent: AgentRecord; readonly draft: EventDraft }
  | { readonly ok: false; readonly reason: string };

/** An agent by id, or by handle with or without `@`. Offboarded agents are found by id only. */
export function agentByRef(org: OrgState, ref: string): AgentRecord | undefined {
  const key = ref.startsWith('@') ? ref.slice(1) : ref;
  return org.agents[key] ?? org.agents[org.handles[key] ?? ''];
}

const named = (ref: string) => (ref.startsWith('@') || ref.startsWith('agt_') ? ref : `@${ref}`);

export function draftStatusChange(
  org: OrgState,
  ref: string,
  status: 'paused' | 'active',
  reason: string,
): LifecycleDraft {
  const agent = agentByRef(org, ref);
  if (!agent) return { ok: false, reason: `There is no agent ${named(ref)}` };
  return {
    ok: true,
    agent,
    draft: {
      type: status === 'paused' ? EVENT_TYPES.agentPaused : EVENT_TYPES.agentResumed,
      actor: 'board',
      subject: agent.id,
      payload: { agent: agent.id, reason },
    },
  };
}

/** The successor defaults to the agent's manager. */
export function draftOffboarding(
  org: OrgState,
  ref: string,
  request: OffboardRequest,
): LifecycleDraft {
  const agent = agentByRef(org, ref);
  if (!agent) return { ok: false, reason: `There is no agent ${named(ref)}` };
  const successorRef = request.successor ?? (agent.reportsTo === 'board' ? null : agent.reportsTo);
  if (successorRef === null) {
    return { ok: false, reason: `@${agent.handle} reports to the Board: name a successor` };
  }
  const successor = agentByRef(org, successorRef);
  if (!successor) return { ok: false, reason: `There is no agent ${named(successorRef)}` };
  return {
    ok: true,
    agent,
    draft: {
      type: EVENT_TYPES.agentOffboarded,
      actor: 'board',
      subject: agent.id,
      payload: { agent: agent.id, handoff: request.handoff, successor: successor.id },
    },
  };
}

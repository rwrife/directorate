import { EVENT_TYPES, type EventDraft, type OffboardRequest } from '@directorate/shared';
import type { CompanyState, OfficeRecord } from './company.js';
import type { AgentRecord, OrgState } from './org.js';

/**
 * The Board pauses, resumes, moves and offboards agents (ADR-0027, ADR-0029). These resolve who is
 * meant and draft the entry; the org and work projections decide whether it applies (see
 * `modelDenial`).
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

/** An enrolled office by id, a unique prefix of one (8 characters or more), or its name. */
export function officeByRef(
  company: CompanyState,
  ref: string,
):
  | { readonly ok: true; readonly office: OfficeRecord }
  | { readonly ok: false; readonly reason: string } {
  const written = ref.trim();
  const enrolled = Object.values(company.offices).filter((o) => o.status === 'enrolled');
  const exact = enrolled.find((o) => o.id === written);
  if (exact) return { ok: true, office: exact };
  const lower = written.toLowerCase();
  const named = enrolled.filter((o) => o.name.toLowerCase() === lower);
  const prefixed =
    written.length >= 8 ? enrolled.filter((o) => o.id.startsWith(written)) : ([] as OfficeRecord[]);
  const matches = named.length > 0 ? named : prefixed;
  const [office, ...more] = matches;
  if (office && more.length === 0) return { ok: true, office };
  if (office)
    return { ok: false, reason: `"${written}" names ${matches.length} offices; use its id` };
  const names = enrolled.map((o) => `${o.name} (${o.id})`).sort();
  return {
    ok: false,
    reason: `There is no enrolled office "${written}". The offices are ${names.join(', ')}.`,
  };
}

export type MoveDraft =
  | {
      readonly ok: true;
      readonly agent: AgentRecord;
      readonly office: OfficeRecord;
      readonly draft: EventDraft;
    }
  | { readonly ok: false; readonly reason: string };

/** Moves an agent to another enrolled office (ADR-0029). */
export function draftMove(
  company: CompanyState,
  org: OrgState,
  ref: string,
  officeRef: string,
): MoveDraft {
  const agent = agentByRef(org, ref);
  if (!agent) return { ok: false, reason: `There is no agent ${named(ref)}` };
  const found = officeByRef(company, officeRef);
  if (!found.ok) return found;
  return {
    ok: true,
    agent,
    office: found.office,
    draft: {
      type: EVENT_TYPES.agentRehomed,
      actor: 'board',
      subject: agent.id,
      payload: { agent: agent.id, office: found.office.id },
    },
  };
}

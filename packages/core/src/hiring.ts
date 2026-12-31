import {
  type Actor,
  type AgentHiredPayload,
  EVENT_TYPES,
  type EventDraft,
  HIRE_SKILLS_MAX,
  type HireDefinition,
  type HireRequest,
  type IdSource,
  newId,
  slugify,
  stringifyYaml,
} from '@directorate/shared';
import { type CompanyDefinition, DIRECTOR_ONLY_TOOLS, modelFor } from './company-definition.js';
import type { CompanyModel } from './company-model.js';
import { type AgentRecord, buildOrgIndex, type OrgState } from './org.js';
import { choosePlacement, eligibility, type PlacementView } from './placement.js';
import { findDepartment, withAgentHint, withDepartmentHint } from './suggest.js';

/**
 * Hiring at runtime (ADR-0027): the Board or a director hires an individual contributor into a
 * department, reporting to its head, with a definition copied from a colleague or written for a new
 * role, and a buddy to show it around.
 */

export interface HireInput {
  readonly model: CompanyModel;
  readonly definition: CompanyDefinition;
  readonly request: HireRequest;
  /** The Board, or the director hiring. */
  readonly actor: Actor;
  /**
   * The hiring office. The new agent works from it if it can host the agent, and otherwise from the
   * office the Overseer's fallback picks (ADR-0031), or from it anyway if no office can.
   */
  readonly homeOffice: string;
  /** What the hiring office observes of the others, for placing the hire. */
  readonly placement?: Omit<PlacementView, 'state'>;
  readonly ids: IdSource;
}

export type HireResult =
  | { readonly ok: true; readonly draft: EventDraft; readonly payload: AgentHiredPayload }
  | { readonly ok: false; readonly reason: string };

/** The `agent.hired` entry for a hire, or why it cannot be made now. */
export function draftHire(input: HireInput): HireResult {
  const { model, definition, request, actor } = input;
  const { org } = model;
  const fail = (reason: string): HireResult => ({ ok: false, reason });
  if (actor !== 'board') {
    const director = org.agents[actor];
    if (director?.status !== 'active' || director.tier !== 1) {
      return fail('Only the Board or a director hires');
    }
  }
  const handle =
    request.handle ??
    freeHandle(org, definition, request.like ?? request.role ?? slugify(request.name));
  if (handle === 'board') return fail('The handle "board" is reserved for the Board');
  if (org.handles[handle]) return fail(`The handle @${handle} is already taken`);
  if (definition.agents.some((a) => a.frontmatter.handle === handle)) {
    return fail(`agents/${handle}.md already exists`);
  }
  const department = org.departments[findDepartment(org, request.department) ?? ''];
  if (!department) {
    const reason = `There is no department #${request.department}`;
    return fail(withDepartmentHint(org, reason, request.department));
  }

  let hire: HireDefinition & { role: string };
  if (request.like !== undefined) {
    const like = buildOrgIndex(definition, org).agents.find((a) => a.handle === request.like);
    if (!like || like.status === 'archived') {
      const colleague = (h: string) => org.agents[org.handles[h] ?? '']?.tier === 3;
      const reason = `There is no colleague @${request.like}`;
      return fail(withAgentHint(org, reason, request.like, colleague, 'colleagues to copy'));
    }
    if (like.tier !== 3) return fail('A hire can copy only an individual contributor');
    const file = definition.agents.find((a) => a.frontmatter.id === like.id);
    const notes = request.persona ? `\n\n${request.persona}` : '';
    hire = {
      role: like.role,
      model: request.model ?? file?.frontmatter.model ?? like.definition?.model ?? null,
      tools: [...like.tools],
      skills: [...new Set([...like.skills, ...(request.skills ?? [])])].slice(0, HIRE_SKILLS_MAX),
      persona: `${like.persona}${notes}`,
    };
  } else {
    hire = {
      role: request.role as string,
      model: request.model ?? null,
      tools: [...new Set(request.tools)],
      skills: [...new Set(request.skills ?? [])],
      persona: request.persona as string,
    };
  }
  const reserved = hire.tools.find((t) => DIRECTOR_ONLY_TOOLS.includes(t));
  if (reserved) return fail(`Only directors may hold ${reserved}`);

  const agent = newId('agt', input.ids);
  const subject = {
    handle,
    model: modelFor(definition.config, { tier: 3, model: hire.model ?? undefined }),
    placement: null,
  };
  const fits = eligibility({ ...input.placement, state: model }, subject);
  const homeOffice = fits.find((fit) => fit.office === input.homeOffice)?.eligible
    ? input.homeOffice
    : (choosePlacement(fits, subject)?.office ?? input.homeOffice);
  const { role, ...rest } = hire;
  const payload = {
    agent,
    handle,
    name: request.name,
    role,
    tier: 3,
    department: department.id,
    reportsTo: department.head,
    homeOffice,
    source: 'hire',
    definition: rest,
    buddy: buddyFor(org, department.id, role),
    reason: request.reason,
  } satisfies AgentHiredPayload;
  return {
    ok: true,
    payload,
    draft: { type: EVENT_TYPES.agentHired, actor, subject: agent, payload },
  };
}

/** `base` as a handle no agent has or had a file for: itself, else with -2, -3 and so on. */
function freeHandle(org: OrgState, definition: CompanyDefinition, base: string): string {
  const taken = (handle: string) =>
    handle === 'board' ||
    org.handles[handle] !== undefined ||
    definition.agents.some((a) => a.frontmatter.handle === handle);
  const stem = (slugify(base) || 'agent').slice(0, 60).replace(/-+$/, '');
  if (!taken(stem)) return stem;
  for (let n = 2; ; n++) if (!taken(`${stem}-${n}`)) return `${stem}-${n}`;
}

/**
 * Who shows a hire around: the earliest-hired active colleague in the department with the same
 * role, else its earliest-hired active member, else its head; null if none is active.
 */
export function buddyFor(org: OrgState, department: string, role: string): string | null {
  const members = Object.values(org.agents)
    .filter((a) => a.department === department && a.status === 'active')
    .sort((a, b) => a.hiredAt - b.hiredAt || (a.handle < b.handle ? -1 : 1));
  const buddy = members.find((a) => a.role === role) ?? members[0];
  if (buddy) return buddy.id;
  const head = org.handles[org.departments[department]?.head ?? ''];
  return head && org.agents[head]?.status === 'active' ? head : null;
}

/** The file of an agent hired at runtime, written from its recorded definition; null otherwise. */
export function renderAgentFile(record: AgentRecord): string | null {
  const definition = record.definition;
  if (!definition) return null;
  const frontmatter = stringifyYaml({
    id: record.id,
    handle: record.handle,
    name: record.name,
    role: record.role,
    tier: record.tier,
    department: record.department,
    reports_to: record.reportsTo,
    ...(definition.model ? { model: definition.model } : {}),
    tools: definition.tools,
    skills: definition.skills,
  });
  return `---\n${frontmatter}---\n${definition.persona}\n`;
}

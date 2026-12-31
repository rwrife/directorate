import {
  type Actor,
  type AgentHiredPayload,
  type AgentPlacement,
  type AgentRehomedPayload,
  type AgentStatus,
  agentHiredPayloadSchema,
  agentOffboardedPayloadSchema,
  agentRehomedPayloadSchema,
  agentStatusPayloadSchema,
  departmentConfigLoadedPayloadSchema,
  EVENT_TYPES,
  type EventDraft,
  type HireDefinition,
  type HireSource,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import { belowFloor, type CompanyState } from './company.js';
import { type CompanyDefinition, modelFor } from './company-definition.js';
import { ceoOf } from './work.js';

/**
 * The org as recorded in the ledger (ADR-0023): departments and the identity and lifecycle of
 * every agent. Definitions (persona, model, tools) stay in the company repo's files; an agent hired
 * at runtime also carries its definition in the ledger, from which its file is written (ADR-0027).
 */

export interface DepartmentRecord {
  readonly id: string;
  readonly name: string;
  readonly head: string;
  readonly sponsor: string;
  /** The entry that last loaded this department's config. */
  readonly loadedBy: string;
}

export interface AgentRecord {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly role: string;
  readonly tier: 1 | 2 | 3;
  readonly department: string | null;
  readonly reportsTo: string;
  readonly homeOffice: string;
  readonly status: AgentStatus;
  readonly source: HireSource;
  /** The `agent.hired` entry. */
  readonly hiredBy: string;
  /** Who hired the agent: the Board, or a director. */
  readonly hirer: Actor;
  readonly hiredAt: number;
  /** A runtime hire's definition; null for template agents. */
  readonly definition: HireDefinition | null;
  /** The colleague who shows a runtime hire around. */
  readonly buddy: string | null;
  readonly reason: string;
  /** The Board's last pause, resumption or offboarding; null if there was none. */
  readonly statusChange: AgentStatusChange | null;
}

export interface AgentStatusChange {
  readonly entry: string;
  readonly status: AgentStatus;
  /** The reason given, or for an offboarding, the handoff note. */
  readonly note: string;
  /** Who took over an offboarded agent's work. */
  readonly successor: string | null;
  readonly at: number;
}

export interface OrgState {
  readonly departments: Readonly<Record<string, DepartmentRecord>>;
  readonly agents: Readonly<Record<string, AgentRecord>>;
  /** Handle to agent id, for agents that are not archived. */
  readonly handles: Readonly<Record<string, string>>;
}

export const emptyOrg = (): OrgState => ({ departments: {}, agents: {}, handles: {} });

/** Result of applying an event: the new org, or why the event was rejected. */
export type OrgResult = OrgState | { readonly reject: string };

/**
 * Applies one event to the org. `company` is the company state after the same event, so
 * membership rules (enrolled offices) have already been checked.
 */
export function applyOrgEvent(org: OrgState, company: CompanyState, event: SignedEvent): OrgResult {
  switch (event.type) {
    case EVENT_TYPES.departmentConfigLoaded: {
      const parsed = parsePayload(departmentConfigLoadedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      if (event.actor !== 'board' && event.actor !== 'system') {
        return { reject: 'Only the Board or the system can load department config' };
      }
      const { department, name, head, sponsor } = parsed.value;
      return {
        ...org,
        departments: {
          ...org.departments,
          [department]: { id: department, name, head, sponsor, loadedBy: event.id },
        },
      };
    }

    case EVENT_TYPES.agentHired: {
      const parsed = parsePayload(agentHiredPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      const payload: AgentHiredPayload = parsed.value;
      if (event.actor !== 'board') {
        const refused = directorHireRefusal(org, event.actor, payload);
        if (refused) return { reject: refused };
      }
      if (org.agents[payload.agent]) return { reject: 'The agent is already hired' };
      if (org.handles[payload.handle]) {
        return { reject: `The handle @${payload.handle} is already taken` };
      }
      if (payload.department !== null && !org.departments[payload.department]) {
        return { reject: `There is no department "${payload.department}"` };
      }
      if (payload.tier === 1 && payload.department !== null) {
        return { reject: 'Directors do not belong to a department' };
      }
      if (company.offices[payload.homeOffice]?.status !== 'enrolled') {
        return { reject: 'The home office is not enrolled' };
      }
      const buddy = payload.buddy ?? null;
      if (buddy !== null && org.agents[buddy]?.status !== 'active') {
        return { reject: 'The buddy is not an active agent' };
      }
      const record: AgentRecord = {
        id: payload.agent,
        handle: payload.handle,
        name: payload.name,
        role: payload.role,
        tier: payload.tier,
        department: payload.department,
        reportsTo: payload.reportsTo,
        homeOffice: payload.homeOffice,
        status: 'active',
        source: payload.source,
        hiredBy: event.id,
        hirer: event.actor,
        hiredAt: event.ts,
        definition: payload.definition ?? null,
        buddy,
        reason: payload.reason ?? '',
        statusChange: null,
      };
      return {
        ...org,
        agents: { ...org.agents, [record.id]: record },
        handles: { ...org.handles, [record.handle]: record.id },
      };
    }

    case EVENT_TYPES.agentPaused:
    case EVENT_TYPES.agentResumed: {
      const parsed = parsePayload(agentStatusPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      if (event.actor !== 'board') return { reject: 'Only the Board pauses and resumes agents' };
      const record = org.agents[parsed.value.agent];
      if (!record) return { reject: 'There is no such agent' };
      const status: AgentStatus = event.type === EVENT_TYPES.agentPaused ? 'paused' : 'active';
      if (record.status === 'archived') return { reject: `@${record.handle} was offboarded` };
      if (record.status === status) {
        return {
          reject:
            status === 'paused'
              ? `@${record.handle} is already paused`
              : `@${record.handle} is not paused`,
        };
      }
      const statusChange = {
        entry: event.id,
        status,
        note: parsed.value.reason,
        successor: null,
        at: event.ts,
      };
      return {
        ...org,
        agents: { ...org.agents, [record.id]: { ...record, status, statusChange } },
      };
    }

    case EVENT_TYPES.agentOffboarded: {
      const parsed = parsePayload(agentOffboardedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      if (event.actor !== 'board') return { reject: 'Only the Board offboards agents' };
      const { agent, handoff, successor } = parsed.value;
      const refused = offboardingRefusal(org, agent, successor);
      if (refused) return { reject: refused };
      const record = org.agents[agent] as AgentRecord;
      const { [record.handle]: _freed, ...handles } = org.handles;
      const archived: AgentRecord = {
        ...record,
        status: 'archived',
        statusChange: {
          entry: event.id,
          status: 'archived',
          note: handoff,
          successor,
          at: event.ts,
        },
      };
      return { ...org, agents: { ...org.agents, [agent]: archived }, handles };
    }

    case EVENT_TYPES.agentRehomed: {
      const parsed = parsePayload(agentRehomedPayloadSchema, event.payload);
      if (!parsed.ok) return { reject: parsed.reason };
      const refused = moveRefusal(org, company, event.actor, parsed.value);
      if (refused) return { reject: refused };
      const { agent, office } = parsed.value;
      const record = org.agents[agent] as AgentRecord;
      return {
        ...org,
        agents: { ...org.agents, [agent]: { ...record, homeOffice: office } },
      };
    }

    default:
      return org;
  }
}

/**
 * Why a move is refused, or null (ADR-0031). The Board moves agents as it likes. The CEO and the
 * Overseer name the office they move an agent from, and move it only to an enrolled office at the
 * protocol floor; the Overseer moves it only from an office it reported away, or one that was
 * revoked or retired. A move whose `from` is no longer the agent's office is stale, so of two moves
 * made apart the first in fold order counts. Only the ledger is checked: never presence,
 * eligibility, pins or approvals.
 */
function moveRefusal(
  org: OrgState,
  company: CompanyState,
  actor: Actor,
  move: AgentRehomedPayload,
): string | null {
  const board = actor === 'board';
  const overseer = actor === 'overseer';
  if (!board && !overseer && actor !== ceoOf(org)) {
    return 'Only the Board, the CEO or the Overseer moves agents';
  }
  const record = org.agents[move.agent];
  if (!record) return 'There is no such agent';
  if (record.status === 'archived') return `@${record.handle} was offboarded`;
  if (move.from === undefined && !board) {
    return 'Name the office the agent works from';
  }
  if (move.from !== undefined && record.homeOffice !== move.from) {
    return `@${record.handle} no longer works from ${company.offices[move.from]?.name ?? move.from}`;
  }
  const target = company.offices[move.office];
  if (target?.status !== 'enrolled') return 'The office is not enrolled';
  if (record.homeOffice === move.office) return `@${record.handle} already works from that office`;
  if (board) return null;
  if (belowFloor(company, move.office)) return `${target.name} is below the protocol floor`;
  if (!overseer) return null;
  const home = company.offices[record.homeOffice];
  if (home && home.status !== 'enrolled') return null;
  const away = move.away;
  if (away === undefined || !home?.awayReports.some((report) => report.entry === away)) {
    return `The Overseer moves @${record.handle} only once ${home?.name ?? record.homeOffice} is reported away, revoked or retired`;
  }
  return null;
}

/**
 * Why the Board may not offboard `agent` with this successor, or null (ADR-0027). The successor is
 * the agent's manager or an active colleague in its department (another director, for a
 * director). Department heads, sponsors and managers wait until they can be replaced at runtime.
 */
export function offboardingRefusal(org: OrgState, agent: string, successor: string): string | null {
  const record = org.agents[agent];
  if (!record) return 'There is no such agent';
  if (record.status === 'archived') return `@${record.handle} was already offboarded`;
  const departments = Object.values(org.departments).sort((a, b) => (a.id < b.id ? -1 : 1));
  const headed = departments.find((d) => d.head === record.handle);
  if (headed) return `@${record.handle} heads #${headed.id}, so it cannot be offboarded yet`;
  const sponsored = departments.find((d) => d.sponsor === record.handle);
  if (sponsored) {
    return `@${record.handle} sponsors #${sponsored.id}, so it cannot be offboarded yet`;
  }
  const reports = Object.values(org.agents)
    .filter((a) => a.reportsTo === record.handle && a.status !== 'archived')
    .map((a) => `@${a.handle}`)
    .sort();
  if (reports.length > 0) {
    return `@${record.handle} manages ${reports.join(', ')}, so it cannot be offboarded yet`;
  }
  const next = org.agents[successor];
  if (successor === agent) return 'An agent cannot succeed itself';
  if (next?.status !== 'active') return 'The successor must be an active agent';
  const manager = record.reportsTo === 'board' ? undefined : org.handles[record.reportsTo];
  const colleague =
    record.department === null ? next.tier === 1 : next.department === record.department;
  if (successor !== manager && !colleague) {
    const team =
      record.department === null ? 'another director' : `a colleague in #${record.department}`;
    return `The successor must be @${record.handle}'s manager or ${team}`;
  }
  return null;
}

/**
 * A director hires only individual contributors, with their definition, into an existing
 * department and reporting to its head (ADR-0027).
 */
function directorHireRefusal(
  org: OrgState,
  actor: string,
  payload: AgentHiredPayload,
): string | null {
  const director = org.agents[actor];
  if (director?.status !== 'active' || director.tier !== 1) {
    return 'Only the Board or a director hires';
  }
  if (payload.tier !== 3) return 'A director hires only individual contributors';
  if (payload.source !== 'hire' || !payload.definition) {
    return "A director hires with the agent's definition";
  }
  const department = payload.department === null ? undefined : org.departments[payload.department];
  if (!department) return 'An individual contributor belongs to a department';
  if (payload.reportsTo !== department.head) {
    return `A hire in #${department.id} reports to its head, @${department.head}`;
  }
  return null;
}

/**
 * The events that record a new company's org: every department, then every agent, homed at the
 * founding office (ADR-0023). Agents without an id in their file are left out.
 */
export function orgSeedDrafts(
  definition: CompanyDefinition,
  options: { homeOffice: string; causationId?: string | null },
): EventDraft[] {
  const causation = { causationId: options.causationId ?? null };
  const departments = [...definition.departments]
    .sort((a, b) => (a.config.id < b.config.id ? -1 : 1))
    .map(
      ({ config }): EventDraft => ({
        type: EVENT_TYPES.departmentConfigLoaded,
        actor: 'board',
        subject: config.id,
        payload: {
          department: config.id,
          name: config.name,
          head: config.head,
          sponsor: config.sponsor,
        },
        ...causation,
      }),
    );
  const agents = [...definition.agents]
    .filter((agent) => agent.frontmatter.id !== undefined)
    .sort(
      (a, b) =>
        a.frontmatter.tier - b.frontmatter.tier ||
        (a.frontmatter.handle < b.frontmatter.handle ? -1 : 1),
    )
    .map(({ frontmatter: a }): EventDraft => {
      const payload = {
        agent: a.id as string,
        handle: a.handle,
        name: a.name,
        role: a.role,
        tier: a.tier,
        department: a.department,
        reportsTo: a.reports_to,
        homeOffice: options.homeOffice,
        source: 'template',
      } satisfies AgentHiredPayload;
      return {
        type: EVENT_TYPES.agentHired,
        actor: 'board',
        subject: payload.agent,
        payload,
        ...causation,
      };
    });
  return [...departments, ...agents];
}

export interface OrgIndexEntry extends AgentRecord {
  readonly model: string;
  /** Where it may work, from its file (ADR-0031); null without a `placement` block. */
  readonly placement: AgentPlacement | null;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  /** Path of the definition in the company repo, or null if the file is missing. */
  readonly definitionPath: string | null;
  readonly persona: string;
}

export interface OrgProblem {
  readonly kind: 'not_hired' | 'missing_definition' | 'mismatch';
  readonly handle: string;
  readonly message: string;
}

export interface OrgIndex {
  readonly agents: readonly OrgIndexEntry[];
  readonly problems: readonly OrgProblem[];
}

/**
 * Joins the ledger's org with the agent files (ADR-0023). Identity comes from the ledger; persona,
 * model and tools from the file. Disagreements are reported, not resolved.
 */
export function buildOrgIndex(definition: CompanyDefinition, org: OrgState): OrgIndex {
  const files = new Map(
    definition.agents
      .filter((agent) => agent.frontmatter.id !== undefined)
      .map((agent) => [agent.frontmatter.id as string, agent]),
  );
  const problems: OrgProblem[] = [];
  const agents: OrgIndexEntry[] = [];
  for (const record of Object.values(org.agents)) {
    const file = files.get(record.id);
    files.delete(record.id);
    const recorded = record.definition;
    // An offboarded agent's file is moved to agents/archived/.
    if (!file && !recorded && record.status !== 'archived') {
      problems.push({
        kind: 'missing_definition',
        handle: record.handle,
        message: `@${record.handle} is hired but has no file in agents/`,
      });
    } else if (file) {
      const f = file.frontmatter;
      const differences = [
        f.handle !== record.handle && 'handle',
        f.role !== record.role && 'role',
        f.tier !== record.tier && 'tier',
        f.department !== record.department && 'department',
        f.reports_to !== record.reportsTo && 'reports_to',
      ].filter((d): d is string => typeof d === 'string');
      if (differences.length > 0) {
        problems.push({
          kind: 'mismatch',
          handle: record.handle,
          message: `${file.path} disagrees with the ledger on ${differences.join(', ')}; the ledger wins`,
        });
      }
    }
    // The file wins; a runtime hire whose file is not written yet uses its recorded definition.
    agents.push({
      ...record,
      model: file
        ? modelFor(definition.config, file.frontmatter)
        : modelFor(definition.config, { tier: record.tier, model: recorded?.model ?? undefined }),
      placement: file?.frontmatter.placement ?? null,
      tools: file?.frontmatter.tools ?? recorded?.tools ?? [],
      skills: file?.frontmatter.skills ?? recorded?.skills ?? [],
      definitionPath: file?.path ?? null,
      persona: file?.persona ?? recorded?.persona ?? '',
    });
  }
  for (const file of files.values()) {
    problems.push({
      kind: 'not_hired',
      handle: file.frontmatter.handle,
      message: `${file.path} describes an agent that was never hired`,
    });
  }
  for (const file of definition.agents.filter((agent) => agent.frontmatter.id === undefined)) {
    problems.push({
      kind: 'not_hired',
      handle: file.frontmatter.handle,
      message: `${file.path} has no id, so it cannot be hired`,
    });
  }
  agents.sort((a, b) => a.tier - b.tier || (a.handle < b.handle ? -1 : 1));
  return { agents, problems };
}

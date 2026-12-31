import {
  type AgentRecord,
  agentByRef,
  buildOrgIndex,
  type CompanyModel,
  ceoOf,
  eligibility,
  type GovernanceNotice,
  NOTHING_OBSERVED,
  type OfficeAwayReport,
  type OfficeRecord,
  type OverseerReport,
  officeByRef,
  type StrandedAgent,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  EVENT_TYPES,
  MOVE_REASON_MAX,
  type PlaceRequest,
  parsePayload,
  placeRequestSchema,
} from '@directorate/shared';
import { argumentsError, type Tool, type ToolRun } from './tool-types.js';

/**
 * Placement (ADR-0031): the CEO decides where agents work, among the offices that can host them,
 * and is woken when an office goes away, with what the Overseer's fallback will do otherwise.
 */

export const ORG_PLACE: ToolSpec = {
  name: 'org.place',
  description:
    "Move an agent to another of the company's offices, which it then works from: when its office went away or cannot host it, or when another office suits its work better. Only an office that can host the agent will do. Agents pinned to an office are the Board's to move. Unless the company is balanced or autonomous, the Board approves moves: the call becomes a request, and the move happens once they approve.",
  parameters: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'The agent to move, e.g. "@cto".', maxLength: 65 },
      office: {
        type: 'string',
        description: 'The office to move it to: its name, e.g. "Desk", or its id.',
        maxLength: 200,
      },
      from: {
        type: 'string',
        description:
          'Optional: the office it works from now, as you saw it. The move is refused if it has moved since.',
        maxLength: 200,
      },
      reason: {
        type: 'string',
        description: 'Why it should work from there.',
        maxLength: MOVE_REASON_MAX,
      },
    },
    required: ['agent', 'office', 'reason'],
    additionalProperties: false,
  },
};

export const orgPlace: Tool = {
  spec: ORG_PLACE,
  plan(raw, run) {
    const args = parsePayload(placeRequestSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const move = checkMove(args.value, run);
    if ('error' in move) return move;
    const { agent, to } = move;
    const from = officeName(run.model, agent.homeOffice);
    return {
      drafts: [
        {
          type: EVENT_TYPES.agentRehomed,
          actor: run.agent.id as Actor,
          subject: agent.id,
          payload: {
            agent: agent.id,
            office: to.id,
            from: agent.homeOffice,
            reason: args.value.reason,
          },
          causationId: run.causationId,
          correlationId: run.correlationId,
        },
      ],
      reply: () => ({
        moved: `@${agent.handle}`,
        from,
        to: to.name,
        note: `@${agent.handle} works from ${to.name} from now on.`,
      }),
    };
  },
  // An approval records the office the agent worked from, so an approved move that comes too late
  // is refused rather than undoing someone else's.
  approvalArguments(raw, run) {
    const args = parsePayload(placeRequestSchema, raw);
    const agent = args.ok ? agentByRef(run.model.org, args.value.agent) : undefined;
    if (!args.ok || !agent) return null;
    const { office, reason } = args.value;
    return { agent: `@${agent.handle}`, office, from: args.value.from ?? agent.homeOffice, reason };
  },
  actionClass: () => 'plan',
  summarize(raw, run) {
    const args = parsePayload(placeRequestSchema, raw);
    if (!args.ok) return 'Move an agent to another office';
    const agent = agentByRef(run.model.org, args.value.agent);
    const to = officeByRef(run.model, args.value.office);
    const where = to.ok ? to.office.name : args.value.office;
    if (!agent) return `Move @${args.value.agent} to ${where}`;
    return `Move @${agent.handle} from ${officeName(run.model, agent.homeOffice)} to ${where}`;
  },
};

export const PLACEMENT_TOOLS: readonly Tool[] = [orgPlace];

/** The agent and the office it moves to, or why it cannot move there now. */
function checkMove(
  request: PlaceRequest,
  run: ToolRun,
): { readonly agent: AgentRecord; readonly to: OfficeRecord } | { readonly error: string } {
  const { model } = run;
  if (ceoOf(model.org) !== run.agent.id) return { error: 'Only the CEO places agents' };
  const agent = agentByRef(model.org, request.agent);
  if (!agent || agent.status === 'archived')
    return { error: `There is no agent @${request.agent}` };
  const home = model.offices[agent.homeOffice];
  if (request.from !== undefined && !isOffice(home, agent.homeOffice, request.from)) {
    return {
      error: `@${agent.handle} works from ${officeName(model, agent.homeOffice)} now, not ${request.from}: it was moved since. Look again before moving it.`,
    };
  }
  const entry = buildOrgIndex(run.definition, model.org).agents.find((a) => a.id === agent.id);
  if (!entry) return { error: `There is no agent @${request.agent}` };
  const pin = entry.placement?.pin;
  if (pin !== undefined) {
    return { error: `@${agent.handle} is pinned to ${pin}; only the Board moves it` };
  }
  const target = officeByRef(model, request.office);
  if (!target.ok) return { error: target.reason };
  const to = target.office;
  if (to.id === agent.homeOffice)
    return { error: `@${agent.handle} already works from ${to.name}` };
  const observed = run.offices ?? NOTHING_OBSERVED;
  const fits = eligibility({ state: model, away: observed.away, forked: observed.forked }, entry);
  const fit = fits.find((f) => f.office === to.id);
  if (!fit?.eligible) {
    const others = fits
      .filter((f) => f.eligible && f.office !== agent.homeOffice)
      .map((f) => f.name);
    const instead =
      others.length > 0
        ? `It can work from ${listed(others)}.`
        : 'No other office can host it now; tell the Board.';
    return {
      error: `${to.name} cannot host @${agent.handle}: ${(fit?.reasons ?? []).join('; ')}. ${instead}`,
    };
  }
  return { agent, to };
}

/** Whether `ref` names the office: its id, a prefix of it, or its name. */
function isOffice(office: OfficeRecord | undefined, id: string, ref: string): boolean {
  const written = ref.trim();
  return (
    written === id ||
    (written.length >= 8 && id.startsWith(written)) ||
    (office !== undefined && office.name.toLowerCase() === written.toLowerCase())
  );
}

/** Agents a wake lists, at most. */
const STRANDED_SHOWN = 10;

/**
 * What the CEO is told about agents that cannot work where they are (ADR-0031): why, the offices
 * that can host each, and what the Overseer's fallback will do and when. Null when every agent can
 * work where it is.
 */
export function placementSection(
  model: CompanyModel,
  report: OverseerReport,
  tools: readonly string[],
  now: number,
): string | null {
  if (report.stranded.length === 0) return null;
  const acting = report.acting
    ? `the Overseer acts at ${officeName(model, report.acting)}`
    : 'no office can act for the Overseer now';
  const lines = [`Agents that cannot work where they are (${acting}):`];
  for (const agent of report.stranded.slice(0, STRANDED_SHOWN)) {
    lines.push(`- ${strandedLine(model, report, agent, now)}`);
  }
  const more = report.stranded.length - STRANDED_SHOWN;
  if (more > 0) lines.push(`- …and ${more} more.`);
  if (report.isolated) {
    lines.push(
      'This office hears from no other office, so it cannot tell whether they went away or it did: the Overseer moves no agent away from an office that is away until it hears from one again.',
    );
  }
  lines.push(
    tools.includes('org.place')
      ? 'Move an agent with org.place to an office that can host it, saying why, or leave it to the Overseer. If an agent cannot be placed, tell the Board with message.send.'
      : 'You cannot move agents yourself; tell the Board with message.send what you recommend.',
  );
  return lines.join('\n');
}

function strandedLine(
  model: CompanyModel,
  report: OverseerReport,
  agent: StrandedAgent,
  now: number,
): string {
  const home = officeName(model, agent.office);
  const why = {
    away: 'which is away',
    below_floor: 'which is below the protocol floor',
    revoked: 'which was revoked',
    retired: 'which was retired',
    ineligible: `which cannot host it: ${agent.reasons.join('; ')}`,
  }[agent.reason];
  const eligible = agent.eligible.map((office) => officeName(model, office));
  const where =
    eligible.length > 0 ? `It can work from ${listed(eligible)}.` : 'No office can host it now.';
  const choice = agent.choice ? officeName(model, agent.choice.office) : null;
  let fallback: string;
  if (agent.pinned) fallback = 'It is pinned, so only the Board moves it.';
  else if (!choice) fallback = 'It stays there until an office can host it or the Board moves it.';
  else if (agent.reason === 'ineligible') {
    fallback = 'The Overseer leaves it there, since its office is present.';
  } else if (agent.movesAt !== null && agent.movesAt <= now) {
    fallback = `The Overseer is moving it to ${choice} now.`;
  } else if (agent.movesAt !== null) {
    fallback = `Unless it is moved first, the Overseer moves it to ${choice} at ${stamp(agent.movesAt)} (${inTime(agent.movesAt - now)}).`;
  } else if (agent.reason === 'away' && report.isolated) {
    fallback = 'The Overseer will not move it while this office hears from no other.';
  } else if (!agent.report) {
    fallback = `Once the Overseer reports ${home}, it moves it to ${choice} unless it is moved first.`;
  } else fallback = 'The Overseer will not move it.';
  return `@${agent.handle} works from ${home}, ${why}. ${where} ${fallback}`;
}

/**
 * What woke the CEO for an office reported away (ADR-0031): the office, when it was last heard
 * from, and the agents that cannot work where they are.
 */
export function placementTrigger(
  model: CompanyModel,
  agent: { readonly tools: readonly string[] },
  notice: GovernanceNotice,
  report: OverseerReport | null,
  now: number,
): string {
  const found = awayReport(model, notice.item);
  if (!found) {
    return `You were woken about an office reported away (${notice.item}), which was not found.`;
  }
  const { office, away } = found;
  const floor = model.company?.floor ?? null;
  const first =
    away.reason === 'away'
      ? `You were woken because the Overseer reported ${office.name} away: ${away.lastHeard === null ? 'no office has heard from it' : `no office has heard from it since ${stamp(away.lastHeard)}`}.`
      : `You were woken because the Overseer reported ${office.name} below the protocol floor: it speaks ${office.protocol === null ? 'no protocol it has said' : `protocol ${office.protocol}`} and the company's floor is ${floor ?? 'unset'}, so its entries do not count until it upgrades.`;
  const section = report ? placementSection(model, report, agent.tools, now) : null;
  if (section) return `${first}\n\n${section}`;
  return `${first}\n\nEvery agent can work where it is now: ${office.name} may be back, or its agents were moved. Nothing needs doing.`;
}

function awayReport(
  model: CompanyModel,
  entry: string,
): { readonly office: OfficeRecord; readonly away: OfficeAwayReport } | null {
  for (const office of Object.values(model.offices)) {
    const away = office.awayReports.find((r) => r.entry === entry);
    if (away) return { office, away };
  }
  return null;
}

function officeName(model: CompanyModel, office: string): string {
  return model.offices[office]?.name ?? office;
}

function stamp(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16)}Z`;
}

function inTime(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes >= 120) return `in ${Math.round(minutes / 60)} hours`;
  return minutes === 1 ? 'in 1 minute' : `in ${minutes} minutes`;
}

function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

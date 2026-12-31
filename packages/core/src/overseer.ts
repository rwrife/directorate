import {
  EVENT_TYPES,
  type EventDraft,
  type OfficeAwayReason,
  placementSettings,
} from '@directorate/shared';
import {
  belowFloor,
  type CompanyState,
  type OfficeAwayReport,
  type OfficeRecord,
} from './company.js';
import type { CompanyDefinition } from './company-definition.js';
import { buildOrgIndex, type OrgState } from './org.js';
import {
  choosePlacement,
  eligibility,
  type OfficeFit,
  type Placement,
  type PlacementSubject,
} from './placement.js';

/**
 * The Overseer (ADR-0031): the deterministic, model-free part of placement that runs at every
 * office. It finds agents that cannot work where they are, reports offices that went away, and
 * when nobody else moves their agents, moves them itself. It reads the ledger's state and what
 * this office observes of presence, so offices that know the same decide alike, and every entry it
 * writes carries the evidence the projection checks.
 */

/** Why an agent cannot work where it is. */
export type StrandedReason = OfficeAwayReason | 'revoked' | 'retired' | 'ineligible';

export interface OverseerInput {
  readonly state: CompanyState & { readonly org: OrgState };
  /** An agent as placement sees it; null for one whose definition is missing, which is left alone. */
  readonly subject: (agent: string) => PlacementSubject | null;
  /** This office. */
  readonly self: string;
  readonly now: number;
  /** When any office last heard from an office, as this one knows; null if none has. */
  readonly lastHeard: (office: string) => number | null;
  /** Whether this office believes an office is away. It never is to itself. */
  readonly away: (office: string) => boolean;
  /** Whether an office forked (ADR-0030). */
  readonly forked?: (office: string) => boolean;
  /** How long after an office is reported the fallback moves its agents. */
  readonly fallbackMs: number;
}

/** What an office observes of the others, beyond its ledger (ADR-0031). */
export interface OfficeObservation {
  /** Whether this office believes an office is away. It never is to itself. */
  readonly away: (office: string) => boolean;
  /** Whether an office forked (ADR-0030). */
  readonly forked: (office: string) => boolean;
  /** When any office last heard from an office, as this one knows; null if none has. */
  readonly lastHeard: (office: string) => number | null;
}

/** What an office that observes nothing sees: every office present, none forked. */
export const NOTHING_OBSERVED: OfficeObservation = {
  away: () => false,
  forked: () => false,
  lastHeard: () => null,
};

/**
 * The Overseer's input for a company, from its agent files, its `placement` settings and what this
 * office observes.
 */
export function overseerInputOf(
  state: CompanyState & { readonly org: OrgState },
  definition: CompanyDefinition,
  self: string,
  observed: OfficeObservation,
  now: number,
): OverseerInput {
  const subjects = new Map(buildOrgIndex(definition, state.org).agents.map((e) => [e.id, e]));
  return {
    state,
    subject: (agent) => subjects.get(agent) ?? null,
    self,
    now,
    lastHeard: observed.lastHeard,
    away: observed.away,
    forked: observed.forked,
    fallbackMs: placementSettings(definition.config).fallbackMinutes * 60_000,
  };
}

/** An agent that cannot work where it is. */
export interface StrandedAgent {
  readonly agent: string;
  readonly handle: string;
  /** The office it works from. */
  readonly office: string;
  readonly reason: StrandedReason;
  /** Why its office cannot host it, when the office is present. */
  readonly reasons: readonly string[];
  /** The `office.away` that covers this absence, once there is one. */
  readonly report: OfficeAwayReport | null;
  /** The offices that can host it, by id. */
  readonly eligible: readonly string[];
  /** Whether it is pinned to an office, so the fallback leaves it where it is. */
  readonly pinned: boolean;
  /** Where the fallback would move it; null if pinned or no office can host it. */
  readonly choice: Placement | null;
  /**
   * When the fallback moves it, or null if it will not: its office is present, it is pinned, no
   * office can host it, its office is not reported yet, or this office hears from no other.
   */
  readonly movesAt: number | null;
}

export interface OverseerReport {
  /** The office that writes the Overseer's entries, as this one sees it; null if none can. */
  readonly acting: string | null;
  /**
   * Whether this office hears from no other office that can write, so it cannot tell whether they
   * went away or it did. Its fallback then moves no agent away from an office that is away.
   */
  readonly isolated: boolean;
  /** By agent id. */
  readonly stranded: readonly StrandedAgent[];
}

export interface OverseerReview {
  readonly report: OverseerReport;
  /** What this office should write now. */
  readonly drafts: readonly EventDraft[];
}

/**
 * Keeps, between reviews, when this office first saw each piece of the Overseer's work due, so it
 * writes what the acting office leaves undone for `fallbackMs`.
 */
export class Overseer {
  readonly #noticed = new Map<string, number>();

  review(input: OverseerInput): OverseerReview {
    const report = overseerReport(input);
    const work = dueWork(input, report);
    const due = new Set(work.map((item) => item.key));
    for (const key of [...this.#noticed.keys()]) if (!due.has(key)) this.#noticed.delete(key);
    const writes = canWrite(input, input.self);
    const acting = report.acting === input.self;
    const drafts: EventDraft[] = [];
    for (const item of work) {
      const noticed = this.#noticed.get(item.key) ?? input.now;
      this.#noticed.set(item.key, noticed);
      if (writes && (acting || input.now - noticed >= input.fallbackMs)) drafts.push(item.draft);
    }
    return { report, drafts };
  }
}

/** What the Overseer sees: the acting office and every stranded agent. */
export function overseerReport(input: OverseerInput): OverseerReport {
  const { state, self } = input;
  const writers = Object.values(state.offices)
    .filter(
      (office) => canWrite(input, office.id) && (office.id === self || !input.away(office.id)),
    )
    .map((office) => office.id)
    .sort();
  const isolated = !writers.some((office) => office !== self);
  const view = {
    state,
    away: input.away,
    ...(input.forked ? { forked: input.forked } : {}),
  };
  // Agents the fallback will move count towards their new office as the next one is placed.
  const planned = new Map<string, number>();
  const stranded: StrandedAgent[] = [];
  const agents = Object.values(state.org.agents)
    .filter((agent) => agent.status !== 'archived')
    .sort((a, b) => compare(a.id, b.id));
  for (const record of agents) {
    const subject = input.subject(record.id);
    const home = state.offices[record.homeOffice];
    if (!subject || !home) continue;
    const fits: OfficeFit[] = eligibility(view, subject).map((fit) => ({
      ...fit,
      agents: fit.agents + (planned.get(fit.office) ?? 0),
    }));
    const at = fits.find((fit) => fit.office === home.id);
    const reason = strandedReason(input, home, at);
    if (!reason) continue;
    const pinned = subject.placement?.pin !== undefined;
    const choice = pinned ? null : choosePlacement(fits, subject);
    const report =
      reason === 'away' || reason === 'below_floor' ? covering(input, home, reason) : null;
    let movesAt: number | null = null;
    if (choice && (reason === 'revoked' || reason === 'retired')) movesAt = input.now;
    if (choice && report && !(reason === 'away' && isolated))
      movesAt = report.at + input.fallbackMs;
    if (choice && movesAt !== null) {
      planned.set(choice.office, (planned.get(choice.office) ?? 0) + 1);
    }
    stranded.push({
      agent: record.id,
      handle: record.handle,
      office: home.id,
      reason,
      reasons: reason === 'ineligible' ? (at?.reasons ?? []) : [],
      report,
      eligible: fits.filter((fit) => fit.eligible).map((fit) => fit.office),
      pinned,
      choice,
      movesAt,
    });
  }
  return { acting: writers[0] ?? null, isolated, stranded };
}

/** Whether an office's entries count: enrolled, not forked, and at the protocol floor. */
function canWrite(input: OverseerInput, office: string): boolean {
  return (
    input.state.offices[office]?.status === 'enrolled' &&
    !input.forked?.(office) &&
    !belowFloor(input.state, office)
  );
}

function strandedReason(
  input: OverseerInput,
  home: OfficeRecord,
  at: OfficeFit | undefined,
): StrandedReason | null {
  if (home.status === 'revoked' || home.status === 'retired') return home.status;
  if (belowFloor(input.state, home.id)) return 'below_floor';
  if (home.id !== input.self && input.away(home.id)) return 'away';
  if (at && !at.eligible) return 'ineligible';
  return null;
}

/**
 * The report that covers an office's absence: its latest, if it gives the same reason and, for an
 * office that is away, nobody has heard from the office since.
 */
function covering(
  input: OverseerInput,
  home: OfficeRecord,
  reason: OfficeAwayReason,
): OfficeAwayReport | null {
  const latest = home.awayReports.at(-1);
  if (!latest || latest.reason !== reason) return null;
  if (reason === 'away' && (latest.lastHeard ?? -1) < (input.lastHeard(home.id) ?? -1)) return null;
  return latest;
}

interface DueWork {
  /** Identifies the work across reviews. */
  readonly key: string;
  readonly draft: EventDraft;
}

function dueWork(input: OverseerInput, report: OverseerReport): DueWork[] {
  const { state, now } = input;
  const work: DueWork[] = [];
  const reported = new Set<string>();
  for (const agent of report.stranded) {
    const home = state.offices[agent.office] as OfficeRecord;
    if (
      (agent.reason === 'away' || agent.reason === 'below_floor') &&
      !agent.report &&
      !reported.has(home.id)
    ) {
      reported.add(home.id);
      work.push({
        key: `report:${home.id}:${agent.reason}`,
        draft: {
          type: EVENT_TYPES.officeAway,
          actor: 'overseer',
          subject: home.id,
          payload: { office: home.id, lastHeard: input.lastHeard(home.id), reason: agent.reason },
        },
      });
    }
    if (!agent.choice || agent.movesAt === null || agent.movesAt > now) continue;
    work.push({
      key: `move:${agent.agent}:${home.id}`,
      draft: {
        type: EVENT_TYPES.agentRehomed,
        actor: 'overseer',
        subject: agent.agent,
        payload: {
          agent: agent.agent,
          office: agent.choice.office,
          from: home.id,
          reason: `${strandedText(home.name, agent.reason)}; ${agent.choice.reason}`,
          ...(agent.report ? { away: agent.report.entry } : {}),
        },
      },
    });
  }
  return work;
}

/** Why an agent cannot work at its office, as a clause: "Laptop is away". */
export function strandedText(office: string, reason: StrandedReason): string {
  switch (reason) {
    case 'away':
      return `${office} is away`;
    case 'below_floor':
      return `${office} is below the protocol floor`;
    case 'revoked':
      return `${office} was revoked`;
    case 'retired':
      return `${office} was retired`;
    case 'ineligible':
      return `${office} cannot host it`;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

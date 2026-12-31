import type { AgentPlacement, OfficeCapabilities } from '@directorate/shared';
import type { CompanyState, OfficeRecord } from './company.js';
import type { OrgState } from './org.js';

/**
 * Where an agent may work (ADR-0031): which offices can host it and why the others cannot, and the
 * office the Overseer's fallback picks among them. It is pure, so offices that hold the same state
 * and observe the same presence decide alike.
 */

/** What placement reads: the ledger's state, and what this office observes. */
export interface PlacementView {
  readonly state: CompanyState & { readonly org: OrgState };
  /** Whether this office believes an office is away. */
  readonly away?: (office: string) => boolean;
  /** Whether an office forked (ADR-0030). */
  readonly forked?: (office: string) => boolean;
}

/** The agent to place. */
export interface PlacementSubject {
  /** Its id once hired, so that it does not count towards the agents of an office. */
  readonly id?: string;
  readonly handle: string;
  /** Its model, as `<provider>/<model>`. */
  readonly model: string;
  readonly placement: AgentPlacement | null;
}

/** One office, and whether it can host the agent. */
export interface OfficeFit {
  readonly office: string;
  readonly name: string;
  readonly eligible: boolean;
  /** Why it cannot host the agent; empty when it can. */
  readonly reasons: readonly string[];
  /** How many of the labels the agent prefers it has. */
  readonly preferred: number;
  /** How many other agents work from it. */
  readonly agents: number;
}

export interface Placement {
  readonly office: string;
  /** Why this office, as the move records it. */
  readonly reason: string;
}

/** Every enrolled office, by name, and whether it can host the agent. */
export function eligibility(view: PlacementView, agent: PlacementSubject): OfficeFit[] {
  const { state } = view;
  const offices = Object.values(state.offices)
    .filter((office) => office.status === 'enrolled')
    .sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  const pin = agent.placement?.pin;
  const pinned = pin === undefined ? undefined : (findOffice(offices, pin) ?? null);
  const floor = state.company?.floor ?? null;
  const provider = agent.model.slice(0, agent.model.indexOf('/'));
  const load = agentsByOffice(state.org, agent.id);
  return offices.map((office) => {
    const { name } = office;
    const reasons: string[] = [];
    if (pinned === null) {
      reasons.push(
        `@${agent.handle} is pinned to ${pin}, which is not one of the company's offices`,
      );
    } else if (pinned && pinned.id !== office.id) {
      reasons.push(`@${agent.handle} is pinned to ${pinned.name}`);
    }
    if (view.forked?.(office.id)) reasons.push(`${name} forked`);
    if (floor !== null && (office.protocol === null || office.protocol < floor)) {
      reasons.push(
        office.protocol === null
          ? `${name} has not said which protocol it speaks`
          : `${name} speaks protocol ${office.protocol}, below the floor of ${floor}`,
      );
    }
    if (view.away?.(office.id)) reasons.push(`${name} is away`);
    const capabilities = office.capabilities;
    if (!capabilities) reasons.push(`${name} has not said what it can do`);
    else reasons.push(...unmet(name, capabilities, provider, agent.placement?.requires));
    return {
      office: office.id,
      name,
      eligible: reasons.length === 0,
      reasons,
      preferred: preferred(capabilities, agent.placement?.prefers?.labels),
      agents: load.get(office.id) ?? 0,
    };
  });
}

/**
 * The Overseer's choice among the offices that can host an agent (ADR-0031): the one with the most
 * labels it prefers, then the fewest other agents, then the lowest id. Null if none can.
 */
export function choosePlacement(
  fits: readonly OfficeFit[],
  agent: PlacementSubject,
): Placement | null {
  const best = fits
    .filter((fit) => fit.eligible)
    .sort(
      (a, b) => b.preferred - a.preferred || a.agents - b.agents || compare(a.office, b.office),
    )[0];
  if (!best) return null;
  const wanted = Object.keys(agent.placement?.prefers?.labels ?? {}).length;
  const labels = wanted > 0 ? ` and has ${best.preferred} of the ${wanted} labels it prefers` : '';
  const others = best.agents === 1 ? '1 other agent works' : `${best.agents} other agents work`;
  return {
    office: best.office,
    reason: `${best.name} can host @${agent.handle}${labels}; ${others} there`,
  };
}

/** Why an office's capabilities do not meet an agent's model and requirements. */
function unmet(
  name: string,
  capabilities: OfficeCapabilities,
  provider: string,
  requires: NonNullable<AgentPlacement['requires']> | undefined,
): string[] {
  const reasons: string[] = [];
  if (!capabilities.providers.includes(provider))
    reasons.push(`${name} does not serve ${provider}`);
  if (requires?.os && capabilities.os !== requires.os) {
    reasons.push(`${name} runs ${capabilities.os}, not ${requires.os}`);
  }
  if (requires?.arch && capabilities.arch !== requires.arch) {
    reasons.push(`${name} is ${capabilities.arch}, not ${requires.arch}`);
  }
  const missing = (requires?.tools ?? []).filter((tool) => !capabilities.tools.includes(tool));
  if (missing.length > 0) reasons.push(`${name} does not have ${listed(missing)}`);
  for (const [key, value] of Object.entries(requires?.labels ?? {})) {
    if (capabilities.labels[key] !== value)
      reasons.push(`${name} is not labelled ${key}: ${value}`);
  }
  return reasons;
}

function preferred(
  capabilities: OfficeCapabilities | null,
  labels: Readonly<Record<string, string>> | undefined,
): number {
  if (!capabilities) return 0;
  return Object.entries(labels ?? {}).filter(([key, value]) => capabilities.labels[key] === value)
    .length;
}

/** The agents that work from each office, not counting `except`. */
function agentsByOffice(org: OrgState, except: string | undefined): Map<string, number> {
  const load = new Map<string, number>();
  for (const agent of Object.values(org.agents)) {
    if (agent.status === 'archived' || agent.id === except) continue;
    load.set(agent.homeOffice, (load.get(agent.homeOffice) ?? 0) + 1);
  }
  return load;
}

function findOffice(offices: readonly OfficeRecord[], ref: string): OfficeRecord | undefined {
  const name = ref.toLowerCase();
  return (
    offices.find((office) => office.id === ref) ??
    offices.find((office) => office.name.toLowerCase() === name)
  );
}

function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

/** Orders by code point, the same everywhere, unlike a locale's order. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

import type { ActionClass, Autonomy } from '@directorate/shared';
import type { CompanyDefinition } from './company-definition.js';
import type { CompanyModel } from './company-model.js';

/**
 * The policy engine (ADR-0027): whether an agent may make a tool call by itself, needs an approval
 * first, or may not make it at all. It is a pure function of the call's action class, the agent's
 * effective autonomy and (once the CISO writes them) security rules. The office about to act
 * evaluates it and records the outcome; projections never re-evaluate it, since it depends on files.
 */

/** Which action classes need the Board's approval at each autonomy level (ADR-0013, ADR-0027). */
export const BOARD_APPROVES: Readonly<Record<ActionClass, readonly Autonomy[]>> = {
  routine: [],
  plan: ['supervised'],
  budget: ['supervised'],
  hire: ['supervised', 'balanced'],
  policy: ['supervised', 'balanced', 'autonomous'],
  raise: ['supervised', 'balanced', 'autonomous'],
  standards: ['supervised', 'balanced'],
  external: ['supervised', 'balanced'],
  destructive: ['supervised', 'balanced'],
};

export type PolicyDecision =
  | { readonly effect: 'allow' }
  | { readonly effect: 'deny'; readonly reason: string }
  | {
      readonly effect: 'approval';
      /** Agent ids, then `board`, in the order they decide. */
      readonly reviewers: readonly string[];
      /** What requires it, recorded with the request. */
      readonly rule: string;
    };

export interface PolicyInput {
  readonly model: CompanyModel;
  readonly definition: CompanyDefinition;
  readonly agent: string;
  readonly tool: string;
  readonly actionClass: ActionClass;
}

/**
 * The autonomy an agent works under: its file's `autonomy_override`, else its department's, else
 * the company's.
 */
export function effectiveAutonomy(
  definition: CompanyDefinition,
  model: CompanyModel,
  agent: string,
): Autonomy {
  const own = definition.agents.find((a) => a.frontmatter.id === agent)?.frontmatter;
  if (own?.autonomy_override) return own.autonomy_override;
  const department = model.org.agents[agent]?.department;
  const config = definition.departments.find((d) => d.config.id === department)?.config;
  if (config?.autonomy_override) return config.autonomy_override;
  return model.company?.autonomy ?? definition.config.autonomy;
}

export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const { actionClass } = input;
  const levels = BOARD_APPROVES[actionClass];
  if (levels.length === 0) return { effect: 'allow' };
  if (levels.length === 3) {
    // Money and security posture stay with the Board whatever the dial says.
    return { effect: 'approval', reviewers: ['board'], rule: `class:${actionClass}` };
  }
  const autonomy = effectiveAutonomy(input.definition, input.model, input.agent);
  return levels.includes(autonomy)
    ? { effect: 'approval', reviewers: ['board'], rule: `autonomy:${autonomy}` }
    : { effect: 'allow' };
}

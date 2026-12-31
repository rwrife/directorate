import {
  type ActionClass,
  type Actor,
  type Autonomy,
  CISO_ROLE,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  newId,
  type PolicyEffect,
  type PolicyRuleRequest,
  parsePayload,
  policyRuleAddedPayloadSchema,
  policyRuleRemovedPayloadSchema,
  type SignedEvent,
} from '@directorate/shared';
import type { ApprovalRecord } from './approvals.js';
import type { CompanyDefinition } from './company-definition.js';
import type { CompanyModel } from './company-model.js';
import type { OrgState } from './org.js';

/**
 * The policy engine (ADR-0027): whether an agent may make a tool call by itself, needs an approval
 * first, or may not make it at all. It is a pure function of the call's action class, the agent's
 * effective autonomy and the security rules the CISO and the Board write. The office about to act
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
  /** Why the call needs the CISO's review whatever the rules say (a risky tool grant), if it does. */
  readonly review?: string | null;
}

/** A security rule in force (ADR-0027). */
export interface PolicyRuleRecord {
  readonly id: string;
  /** The `policy.rule_added` entry. */
  readonly entry: string;
  readonly effect: PolicyEffect;
  readonly tools: readonly string[];
  readonly department: string | null;
  readonly agent: string | null;
  readonly reason: string;
  readonly addedBy: Actor;
  readonly addedAt: number;
}

export type PolicyRules = Readonly<Record<string, PolicyRuleRecord>>;

/** The company's CISO: its active director with the `ciso` role, the first by handle. */
export function cisoOf(org: OrgState): string | null {
  const ciso = Object.values(org.agents)
    .filter((a) => a.tier === 1 && a.role === CISO_ROLE && a.status === 'active')
    .sort((a, b) => (a.handle < b.handle ? -1 : 1))[0];
  return ciso?.id ?? null;
}

/**
 * Applies `policy.rule_added` and `policy.rule_removed`. The Board and the CISO add rules; the
 * Board removes them, and the CISO only by citing the Board's approval of that removal, since
 * loosening security posture is the Board's at every autonomy level.
 */
export function applyPolicyRuleEvent(
  rules: PolicyRules,
  org: OrgState,
  approvals: Readonly<Record<string, ApprovalRecord>>,
  event: SignedEvent,
): { readonly rules: PolicyRules } | { readonly reject: string } {
  if (event.type === EVENT_TYPES.policyRuleAdded) {
    const parsed = parsePayload(policyRuleAddedPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const p = parsed.value;
    if (event.actor !== 'board' && event.actor !== cisoOf(org)) {
      return { reject: 'Only the Board or the CISO writes security rules' };
    }
    if (rules[p.rule]) return { reject: 'The rule already exists' };
    if (p.department !== null && !org.departments[p.department]) {
      return { reject: `There is no department #${p.department}` };
    }
    if (p.agent !== null && (!org.agents[p.agent] || org.agents[p.agent]?.status === 'archived')) {
      return { reject: 'There is no such agent' };
    }
    const rule: PolicyRuleRecord = {
      id: p.rule,
      entry: event.id,
      effect: p.effect,
      tools: p.tools,
      department: p.department,
      agent: p.agent,
      reason: p.reason,
      addedBy: event.actor,
      addedAt: event.ts,
    };
    return { rules: { ...rules, [rule.id]: rule } };
  }
  if (event.type === EVENT_TYPES.policyRuleRemoved) {
    const parsed = parsePayload(policyRuleRemovedPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const p = parsed.value;
    if (!rules[p.rule]) return { reject: `There is no security rule ${p.rule}` };
    const refused = removalRefusal(org, approvals, event.actor, p.rule, p.approval);
    if (refused) return { reject: refused };
    const { [p.rule]: _removed, ...rest } = rules;
    return { rules: rest };
  }
  return { rules };
}

function removalRefusal(
  org: OrgState,
  approvals: Readonly<Record<string, ApprovalRecord>>,
  actor: string,
  rule: string,
  cited: string | null,
): string | null {
  if (actor === 'board') {
    return cited === null ? null : 'The Board removes rules without an approval';
  }
  if (actor !== cisoOf(org)) return 'Only the Board or the CISO removes security rules';
  if (cited === null) return "The CISO removes a rule only with the Board's approval";
  const approval = approvals[cited];
  if (
    !approval ||
    approval.requester !== actor ||
    approval.tool !== 'policy.manage' ||
    approval.class !== 'policy' ||
    approval.arguments?.action !== 'remove' ||
    approval.arguments?.rule !== rule
  ) {
    return 'The approval is not for this change';
  }
  if (approval.status !== 'approved') return 'The approval was not approved';
  if (approval.executed) return 'The approval was already executed';
  return null;
}

/** The rules that match a call by this agent to this tool. */
export function rulesFor(
  rules: PolicyRules,
  org: OrgState,
  agent: string,
  tool: string,
): PolicyRuleRecord[] {
  const department = org.agents[agent]?.department ?? null;
  return Object.values(rules)
    .filter(
      (r) =>
        r.tools.includes(tool) &&
        (r.department === null || r.department === department) &&
        (r.agent === null || r.agent === agent),
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** A rule in one line, such as "anyone in #eng needs the CISO's review to use wiki.write". */
export function describePolicyRule(org: OrgState, rule: PolicyRuleRecord): string {
  const handle = rule.agent ? org.agents[rule.agent]?.handle : undefined;
  const who = rule.agent
    ? `@${handle ?? rule.agent}`
    : rule.department
      ? `anyone in #${rule.department}`
      : 'anyone';
  const effect =
    rule.effect === 'deny'
      ? 'may not use'
      : rule.effect === 'review'
        ? "needs the CISO's review to use"
        : "needs the Board's approval to use";
  return `${who} ${effect} ${rule.tools.join(', ')}`;
}

export type PolicyDraft =
  | { readonly ok: true; readonly rule: string; readonly draft: EventDraft }
  | { readonly ok: false; readonly reason: string };

/** Drafts a new rule, resolving its department and agent; the projection checks the rest. */
export function draftPolicyRule(
  org: OrgState,
  request: PolicyRuleRequest,
  actor: Actor,
  ids: IdSource,
): PolicyDraft {
  if (request.department !== undefined && request.agent !== undefined) {
    return { ok: false, reason: 'A rule names a department or an agent, not both' };
  }
  if (request.department !== undefined && !org.departments[request.department]) {
    return { ok: false, reason: `There is no department #${request.department}` };
  }
  let agent: string | null = null;
  if (request.agent !== undefined) {
    const key = request.agent.startsWith('@') ? request.agent.slice(1) : request.agent;
    agent =
      org.agents[key] && org.agents[key]?.status !== 'archived' ? key : (org.handles[key] ?? null);
    if (agent === null) return { ok: false, reason: `There is no agent @${key}` };
  }
  const rule = newId('pol', ids);
  return {
    ok: true,
    rule,
    draft: {
      type: EVENT_TYPES.policyRuleAdded,
      actor,
      subject: rule,
      payload: {
        rule,
        effect: request.effect,
        tools: [...request.tools],
        department: request.department ?? null,
        agent,
        reason: request.reason,
      },
    },
  };
}

/** Drafts the removal of a rule; the projection checks who may remove it. */
export function draftPolicyRuleRemoval(
  rules: PolicyRules,
  rule: string,
  reason: string,
  actor: Actor,
  approval: string | null = null,
): PolicyDraft {
  if (!rules[rule]) return { ok: false, reason: `There is no security rule ${rule}` };
  return {
    ok: true,
    rule,
    draft: {
      type: EVENT_TYPES.policyRuleRemoved,
      actor,
      subject: rule,
      payload: { rule, reason, approval },
    },
  };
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

/**
 * Decides a call: a matching `deny` rule refuses it; otherwise it needs the CISO's review if a
 * `review` rule matches or the caller says so, and the Board's approval if its class needs it at
 * the agent's autonomy or an `approval` rule matches. The CISO's review falls to the Board when
 * there is no active CISO, or the CISO is the one asking.
 */
export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const { actionClass, model, agent } = input;
  const rules = rulesFor(model.governance.rules, model.org, agent, input.tool);
  const deny = rules.find((r) => r.effect === 'deny');
  if (deny) return { effect: 'deny', reason: `${deny.reason} (security rule ${deny.id})` };
  const levels = BOARD_APPROVES[actionClass];
  const reasons: string[] = [];
  if (levels.length === 3) {
    // Money and security posture stay with the Board whatever the dial says.
    reasons.push(`class:${actionClass}`);
  } else if (levels.length > 0) {
    const autonomy = effectiveAutonomy(input.definition, model, agent);
    if (levels.includes(autonomy)) reasons.push(`autonomy:${autonomy}`);
  }
  let board = reasons.length > 0;
  const gating = rules.filter((r) => r.effect !== 'deny');
  reasons.push(...gating.map((r) => `rule:${r.id}`));
  if (input.review) reasons.push(input.review);
  board ||= gating.some((r) => r.effect === 'approval');
  const review = gating.some((r) => r.effect === 'review') || Boolean(input.review);
  if (!board && !review) return { effect: 'allow' };
  const reviewers: string[] = [];
  if (review) {
    const ciso = cisoOf(model.org);
    if (ciso && ciso !== agent) reviewers.push(ciso);
    else board = true;
  }
  if (board) reviewers.push('board');
  const rule = reasons.join(' ');
  return {
    effect: 'approval',
    reviewers,
    rule: rule.length > 100 ? `${rule.slice(0, 99)}…` : rule,
  };
}

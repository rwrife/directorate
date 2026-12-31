import {
  describePolicyRule,
  draftPolicyRule,
  draftPolicyRuleRemoval,
  modelDenial,
  type PolicyDraft,
  type PolicyRuleRecord,
} from '@directorate/core';
import type {
  ActorRef,
  PolicyRuleInfo,
  PolicyRuleRequest,
  RemovePolicyRuleRequest,
  SignedEvent,
} from '@directorate/shared';
import { systemIdSource } from '@directorate/shared';
import { type CompanyService, type HostedCompany, refusal } from './companies.js';
import { ApiError } from './errors.js';

/** Security rules as the Board sees and writes them (ADR-0027). */

export function policyRuleInfo(company: HostedCompany, rule: PolicyRuleRecord): PolicyRuleInfo {
  const { org } = company.runner.state;
  const ref = (actor: string): ActorRef => {
    const handle = org.agents[actor]?.handle;
    return { id: actor, name: handle ? `@${handle}` : actor };
  };
  return {
    id: rule.id,
    effect: rule.effect,
    tools: [...rule.tools],
    department: rule.department,
    agent: rule.agent ? ref(rule.agent) : null,
    reason: rule.reason,
    description: describePolicyRule(org, rule),
    addedBy: ref(rule.addedBy),
    addedAt: new Date(rule.addedAt).toISOString(),
  };
}

/** The rules in force, in the order they were added. */
export function listPolicyRules(company: HostedCompany): PolicyRuleInfo[] {
  return Object.values(company.runner.state.governance.rules)
    .sort((a, b) => a.addedAt - b.addedAt)
    .map((rule) => policyRuleInfo(company, rule));
}

/** The Board adds a rule. It takes effect for the next call any agent makes. */
export async function addPolicyRule(
  companies: CompanyService,
  slug: string,
  request: PolicyRuleRequest,
): Promise<{ rule: PolicyRuleInfo; events: SignedEvent[] }> {
  const company = companies.require(slug);
  await company.runner.idle();
  const drafted = draftPolicyRule(company.runner.state.org, request, 'board', systemIdSource);
  const events = await record(companies, company, drafted);
  const rule = company.runner.state.governance.rules[drafted.ok ? drafted.rule : ''];
  if (!rule) throw new ApiError('conflict', 'The rule was not recorded');
  return { rule: policyRuleInfo(company, rule), events };
}

/** The Board removes a rule; the response describes the rule it removed. */
export async function removePolicyRule(
  companies: CompanyService,
  slug: string,
  id: string,
  request: RemovePolicyRuleRequest,
): Promise<{ rule: PolicyRuleInfo; events: SignedEvent[] }> {
  const company = companies.require(slug);
  await company.runner.idle();
  const rules = company.runner.state.governance.rules;
  const matches = Object.keys(rules).filter((r) => r.startsWith(id));
  if (matches.length > 1) throw new ApiError('bad_request', `"${id}" matches more than one rule`);
  const found = rules[matches[0] ?? id];
  if (!found) throw new ApiError('not_found', `No security rule "${id}" in ${slug}`);
  const removed = policyRuleInfo(company, found);
  const drafted = draftPolicyRuleRemoval(rules, found.id, request.reason, 'board');
  const events = await record(companies, company, drafted);
  return { rule: removed, events };
}

async function record(
  companies: CompanyService,
  company: HostedCompany,
  drafted: PolicyDraft,
): Promise<SignedEvent[]> {
  if (!drafted.ok) throw refusal(drafted.reason);
  const denied = modelDenial(company.runner.state, drafted.draft, {
    office: companies.officeId,
    ts: companies.clock.now(),
  });
  if (denied) throw refusal(denied);
  const events = await company.ledger.append(drafted.draft);
  await company.runner.idle();
  const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
  if (rejected) {
    throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
  }
  return events;
}

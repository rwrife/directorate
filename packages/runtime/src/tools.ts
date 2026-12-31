import type { ToolSpec } from '@directorate/core';
import { CONFLICT_TOOLS } from './conflict-tools.js';
import { CURATION_TOOLS } from './curation-tools.js';
import { GOVERNANCE_TOOLS } from './governance-tools.js';
import { HIRING_TOOLS } from './hiring-tools.js';
import { KNOWLEDGE_TOOLS } from './knowledge-tools.js';
import { messageSend } from './message-tool.js';
import { PLACEMENT_TOOLS } from './placement-tools.js';
import { QUESTION_TOOLS } from './question-tools.js';
import type { Tool } from './tool-types.js';
import { WORK_TOOLS } from './work-tools.js';

export { CONFLICT_ESCALATE, CONFLICT_RESOLVE } from './conflict-tools.js';
export { KNOWLEDGE_REJECT, WIKI_REVIEW } from './curation-tools.js';
export {
  APPROVAL_REQUEST,
  APPROVAL_REVIEW,
  BUDGET_MANAGE,
  POLICY_MANAGE,
} from './governance-tools.js';
export { ORG_PROPOSE_HIRE } from './hiring-tools.js';
export { KNOWLEDGE_SEARCH, WIKI_READ, WIKI_WRITE } from './knowledge-tools.js';
export { MESSAGE_SEND } from './message-tool.js';
export { ORG_PLACE } from './placement-tools.js';
export { KNOWLEDGE_ANSWER, KNOWLEDGE_ASK } from './question-tools.js';
export {
  GOAL_PLAN,
  REVIEW_REQUEST,
  REVIEW_SUBMIT,
  TASK_ASSIGN,
  TASK_UPDATE,
  WORK_AUDIT,
} from './work-tools.js';

/**
 * Tools the runtime implements. An agent is offered the tools that are both in its allowlist and
 * implemented here (ADR-0023).
 */
export const IMPLEMENTED_TOOLS: readonly Tool[] = [
  messageSend,
  ...WORK_TOOLS,
  ...KNOWLEDGE_TOOLS,
  ...QUESTION_TOOLS,
  ...CURATION_TOOLS,
  ...GOVERNANCE_TOOLS,
  ...HIRING_TOOLS,
  ...PLACEMENT_TOOLS,
  ...CONFLICT_TOOLS,
];

const byName = new Map(IMPLEMENTED_TOOLS.map((tool) => [tool.spec.name, tool]));

/** An implemented tool by name. */
export function toolNamed(name: string): Tool | undefined {
  return byName.get(name);
}

/**
 * Of the tools a call would grant, those the CISO reviews (ADR-0027): any whose calls are not all
 * `routine`, and any this version does not implement, since nobody can say yet what they will do.
 */
export function riskyGrants(tools: readonly string[]): string[] {
  return tools.filter((name) => byName.get(name)?.actionClass !== undefined || !byName.has(name));
}

/** The tools offered to an agent, in its allowlist's order. */
export function offeredTools(allowlist: readonly string[]): ToolSpec[] {
  return allowlist.flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool.spec] : [];
  });
}

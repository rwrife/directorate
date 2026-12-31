import {
  type ApprovalRecord,
  budgetPeriod,
  budgetScopeName,
  type CompanyModel,
  canSeeRef,
  cfoOf,
  cisoOf,
  crossingOf,
  describePolicyRule,
  draftPolicyRule,
  draftPolicyRuleRemoval,
  type GovernanceNotice,
  nextReviewer,
  type OverseerReport,
  pendingApprovalsOf,
  resolveBudgetScope,
  scopeBudget,
  spentIn,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  APPROVAL_NOTE_MAX,
  APPROVAL_PENDING_MAX,
  APPROVAL_REASON_MAX,
  APPROVAL_SUMMARY_MAX,
  approvalRequestArgumentsSchema,
  approvalReviewArgumentsSchema,
  type BudgetManageArguments,
  budgetManageArgumentsSchema,
  DECISION_RULE,
  EVENT_TYPES,
  newId,
  POLICY_EFFECTS,
  POLICY_REASON_MAX,
  POLICY_TOOLS_MAX,
  type PolicyManageArguments,
  parsePayload,
  policyManageArgumentsSchema,
} from '@directorate/shared';
import { placementTrigger } from './placement-tools.js';
import { argumentsError, type Tool, type ToolRun } from './tool-types.js';

/** Governance tools and what a governance wake shows (ADR-0027). */

export const APPROVAL_REQUEST: ToolSpec = {
  name: 'approval.request',
  description:
    'Ask the Board for a decision you should not make yourself. You are woken with the answer; meanwhile, carry on with other work.',
  parameters: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'The decision you need, in one line, e.g. "May we spend a week on the migration?"',
        maxLength: APPROVAL_SUMMARY_MAX,
      },
      reason: {
        type: 'string',
        description: 'Why, what you recommend, and what happens either way.',
        maxLength: APPROVAL_REASON_MAX,
      },
    },
    required: ['summary', 'reason'],
    additionalProperties: false,
  },
};

export const approvalRequest: Tool = {
  spec: APPROVAL_REQUEST,
  plan(raw, run) {
    const args = parsePayload(approvalRequestArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { summary, reason } = args.value;
    const pending = pendingApprovalsOf(run.model.governance, run.agent.id);
    const same = pending.find((a) => a.tool === null && a.summary === summary);
    if (same) {
      return {
        drafts: [],
        reply: () => ({
          approval: same.id,
          status: 'pending',
          note: 'You already asked this, and it is still waiting for the Board.',
        }),
      };
    }
    if (pending.length >= APPROVAL_PENDING_MAX) {
      return {
        error: `You already have ${APPROVAL_PENDING_MAX} approvals pending; wait for one to be decided`,
      };
    }
    const approval = newId('apr', run.ids);
    return {
      drafts: [
        {
          type: EVENT_TYPES.approvalRequested,
          actor: run.agent.id as never,
          subject: approval,
          causationId: run.causationId,
          correlationId: run.correlationId,
          payload: {
            approval,
            tool: null,
            arguments: null,
            class: null,
            summary,
            reason,
            reviewers: ['board'],
            rule: DECISION_RULE,
          },
        },
      ],
      reply: () => ({
        approval,
        status: 'pending',
        note: 'The Board decides; you will be woken with the answer.',
      }),
    };
  },
};

export const BUDGET_MANAGE: ToolSpec = {
  name: 'budget.manage',
  description:
    "Set the token cap of a department, an agent or a goal: the most it may spend in a month (a goal: over its life). Work it covers pauses when it reaches the cap. Changing the company's own cap needs the Board: the call becomes a request they decide, and it runs once they approve.",
  parameters: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        description: 'company, a department (#engineering), an agent (@handle) or a goal id.',
        maxLength: 100,
      },
      tokens: {
        type: ['integer', 'null'],
        minimum: 1,
        description: 'The cap in tokens (input plus output), or null to remove the cap.',
      },
    },
    required: ['scope', 'tokens'],
    additionalProperties: false,
  },
};

interface BudgetChange {
  readonly scope: string;
  readonly name: string;
  readonly tokens: number | null;
  readonly was: number | null;
}

function budgetChange(raw: unknown, run: ToolRun): BudgetChange | { error: string } {
  const args = parsePayload(budgetManageArgumentsSchema, raw);
  if (!args.ok) return argumentsError(args.reason);
  const { scope: ref, tokens }: BudgetManageArguments = args.value;
  const { org, work, governance } = run.model;
  const resolved = resolveBudgetScope(org, work, ref);
  if (!resolved.ok) return { error: resolved.reason };
  const { scope } = resolved;
  const name = budgetScopeName(org, work, scope);
  const was = governance.budget.caps[scope]?.tokens ?? null;
  return { scope, name, tokens, was };
}

export const budgetManage: Tool = {
  spec: BUDGET_MANAGE,
  plan(raw, run) {
    const change = budgetChange(raw, run);
    if ('error' in change) return change;
    if (cfoOf(run.model.org) !== run.agent.id) return { error: 'Only the CFO sets budgets' };
    const { scope, name, tokens, was } = change;
    if (tokens === was) {
      return {
        error:
          tokens === null
            ? `${name} has no cap already`
            : `The cap of ${name} is already ${count(tokens)} tokens`,
      };
    }
    const budget = run.model.governance.budget;
    const company = scope === 'company';
    return {
      drafts: [
        {
          type: EVENT_TYPES.budgetSet,
          actor: run.agent.id as never,
          subject: company ? null : scope.slice(scope.indexOf(':') + 1),
          causationId: run.causationId,
          correlationId: run.correlationId,
          payload: {
            scope,
            tokens,
            warnAt: company ? budget.warnAt : null,
            pauseAt: company ? budget.pauseAt : null,
            approval: company ? (run.approval ?? null) : null,
          },
        },
      ],
      reply: () => ({ scope: name, cap: tokens, was }),
    };
  },
  actionClass: (raw, run) => {
    const change = budgetChange(raw, run);
    return !('error' in change) && change.scope === 'company' ? 'raise' : 'budget';
  },
  summarize(raw, run) {
    const change = budgetChange(raw, run);
    if ('error' in change) return 'Change a budget';
    const { scope, name, tokens, was } = change;
    const per = scope.startsWith('goal:') ? 'over its life' : 'a month';
    const before = was === null ? 'no cap' : count(was);
    return tokens === null
      ? `Remove the cap of ${name} (now ${before})`
      : `Cap ${name} at ${count(tokens)} tokens ${per} (now ${before})`;
  },
};

export const POLICY_MANAGE: ToolSpec = {
  name: 'policy.manage',
  description:
    'Add or remove a security rule. A rule matches calls to the tools it names, by anyone or only by a department or an agent: deny refuses them, review sends them to you (the CISO) to approve first, approval sends them to the Board. Rules only tighten what the autonomy level allows. Adding one takes effect at once; removing one needs the Board: the call becomes a request they decide, and it runs once they approve.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'remove'] },
      effect: {
        type: 'string',
        enum: [...POLICY_EFFECTS],
        description: 'For add: what happens to matching calls.',
      },
      tools: {
        type: 'array',
        items: { type: 'string' },
        maxItems: POLICY_TOOLS_MAX,
        description:
          'For add: the tools it covers, e.g. ["wiki.write"]. It cannot name policy.manage, approval.review or approval.request.',
      },
      department: {
        type: 'string',
        description: 'For add: only calls by this department (#engineering); omit for everyone.',
      },
      agent: {
        type: 'string',
        description: 'For add: only calls by this agent (@handle); omit for everyone.',
      },
      rule: { type: 'string', description: 'For remove: the rule id (pol_…).' },
      reason: {
        type: 'string',
        description: 'Why, in a sentence: agents whose calls it refuses are told this.',
        maxLength: POLICY_REASON_MAX,
      },
    },
    required: ['action', 'reason'],
    additionalProperties: false,
  },
};

function policyArguments(raw: unknown): PolicyManageArguments | { error: string } {
  const args = parsePayload(policyManageArgumentsSchema, raw);
  return args.ok ? args.value : argumentsError(args.reason);
}

export const policyManage: Tool = {
  spec: POLICY_MANAGE,
  plan(raw, run) {
    const args = policyArguments(raw);
    if ('error' in args) return args;
    const { org, governance } = run.model;
    if (cisoOf(org) !== run.agent.id) return { error: 'Only the CISO manages security rules' };
    const actor = run.agent.id as Actor;
    const drafted =
      args.action === 'add'
        ? draftPolicyRule(org, args, actor, run.ids)
        : draftPolicyRuleRemoval(
            governance.rules,
            args.rule,
            args.reason,
            actor,
            run.approval ?? null,
          );
    if (!drafted.ok) return { error: drafted.reason };
    const draft = {
      ...drafted.draft,
      causationId: run.causationId,
      correlationId: run.correlationId,
    };
    return {
      drafts: [draft],
      reply: (_events, after) => {
        const rule = after.governance.rules[drafted.rule];
        return args.action === 'add'
          ? {
              rule: drafted.rule,
              effect: args.effect,
              applies: rule ? describePolicyRule(after.org, rule) : null,
            }
          : { removed: drafted.rule };
      },
    };
  },
  actionClass: (raw) => {
    const args = policyArguments(raw);
    return !('error' in args) && args.action === 'remove' ? 'policy' : 'routine';
  },
  summarize(raw, run) {
    const args = policyArguments(raw);
    if ('error' in args) return 'Change the security rules';
    if (args.action === 'remove') {
      const rule = run.model.governance.rules[args.rule];
      return rule
        ? `Remove security rule ${rule.id}: ${describePolicyRule(run.model.org, rule)}`
        : `Remove security rule ${args.rule}`;
    }
    return `Add a security rule: ${args.effect} ${args.tools.join(', ')}`;
  },
};

export const APPROVAL_REVIEW: ToolSpec = {
  name: 'approval.review',
  description:
    'Approve or deny a request waiting for your review, with a note saying why; the requester is told it. Approving passes it to the next reviewer, if there is one, or lets the action run. Denying ends it.',
  parameters: {
    type: 'object',
    properties: {
      approval: { type: 'string', description: 'The approval id (apr_…).' },
      verdict: { type: 'string', enum: ['approved', 'denied'] },
      note: {
        type: 'string',
        description: 'Why, in a sentence or two: what you checked and what you found.',
        maxLength: APPROVAL_NOTE_MAX,
      },
    },
    required: ['approval', 'verdict', 'note'],
    additionalProperties: false,
  },
};

export const approvalReview: Tool = {
  spec: APPROVAL_REVIEW,
  plan(raw, run) {
    const args = parsePayload(approvalReviewArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { verdict, note } = args.value;
    const approval = run.model.governance.approvals[args.value.approval];
    if (!approval) return { error: `There is no approval ${args.value.approval}` };
    if (approval.status !== 'pending') {
      return { error: `The approval was already ${approval.status}` };
    }
    if (!approval.reviewers.includes(run.agent.id)) {
      return { error: 'You are not one of its reviewers' };
    }
    const next = nextReviewer(approval);
    if (next !== run.agent.id) {
      return {
        error: `It is not your turn: it is waiting for ${who(run.model, next ?? 'board')}`,
      };
    }
    return {
      drafts: [
        {
          type: EVENT_TYPES.approvalDecided,
          actor: run.agent.id as Actor,
          subject: approval.id,
          causationId: run.causationId,
          correlationId: run.correlationId,
          payload: { approval: approval.id, verdict, note },
        },
      ],
      reply: (_events, after) => {
        const decided = after.governance.approvals[approval.id];
        const then = decided ? nextReviewer(decided) : null;
        return {
          approval: approval.id,
          verdict,
          status: decided?.status ?? verdict,
          waits_for: then ? who(after, then) : null,
        };
      },
    };
  },
};

export const GOVERNANCE_TOOLS: readonly Tool[] = [
  approvalRequest,
  approvalReview,
  budgetManage,
  policyManage,
];

/**
 * The CFO's view of the budgets (ADR-0027): every capped scope with its spend and status, and the
 * month's largest spenders.
 */
export function budgetPicture(model: CompanyModel, now: number): string {
  const budget = model.governance.budget;
  const { org, work } = model;
  const percent = (share: number) => `${Math.round(share * 100)}%`;
  const lines = [
    `Budgets in ${budgetPeriod(now)} (each cap warns at ${percent(budget.warnAt)} and pauses at ${percent(budget.pauseAt)}):`,
  ];
  const capped = Object.entries(budget.caps)
    .filter(([, cap]) => cap.tokens !== null)
    .map(([scope]) => scopeBudget(budget, scope, now))
    .sort((a, b) =>
      a.scope === 'company' ? -1 : b.scope === 'company' ? 1 : a.scope < b.scope ? -1 : 1,
    );
  for (const row of capped) {
    const cap = row.cap as number;
    const per = row.period === 'total' ? ' over its life' : '';
    lines.push(
      `- ${budgetScopeName(org, work, row.scope)}: ${count(row.spent)} of ${count(cap)} tokens${per} (${percent(row.spent / cap)}), ${row.status}`,
    );
  }
  if (capped.length === 0) lines.push('- No scope has a cap.');
  const period = budgetPeriod(now);
  const spenders = Object.values(org.agents)
    .map((a) => ({ handle: a.handle, spent: spentIn(budget, `agent:${a.id}`, period) }))
    .filter((a) => a.spent > 0)
    .sort((a, b) => b.spent - a.spent || (a.handle < b.handle ? -1 : 1))
    .slice(0, 5);
  lines.push(
    spenders.length > 0
      ? `Largest spenders this month: ${spenders.map((s) => `@${s.handle} ${count(s.spent)}`).join(', ')}.`
      : 'Nobody has spent anything this month.',
  );
  return lines.join('\n');
}

/**
 * What woke an agent for a governance notice: a request to review, how its own one ended, a budget
 * threshold crossed, its onboarding, or an office reported away.
 */
export function governanceTrigger(
  model: CompanyModel,
  agent: { readonly id: string; readonly tools: readonly string[] },
  notice: GovernanceNotice,
  now: number,
  placement: OverseerReport | null = null,
): string {
  if (notice.reason === 'budget_crossed') return budgetTrigger(model, agent, notice, now);
  if (notice.reason === 'onboarding') return onboardingTrigger(model, agent);
  if (notice.reason === 'office_away') {
    return placementTrigger(model, agent, notice, placement, now);
  }
  const approval = model.governance.approvals[notice.item];
  if (!approval) return `You were woken about approval ${notice.item}, which no longer exists.`;
  const lines: string[] = [];
  if (notice.reason === 'approval_review') {
    lines.push(
      `You were woken to review approval ${approval.id}, asked by ${who(model, approval.requester)}:`,
      '',
      fence(model, approval),
      '',
      `It needs approval because ${whyGated(model, approval.rule)}.`,
      reviewing(model, approval),
      '',
      recentActivity(model, approval),
      '',
      agent.tools.includes('approval.review')
        ? "Check it against the company's standards and security rules, then approve or deny it with approval.review, with a note saying why."
        : 'You have no tool to decide it yourself; if it matters, tell the Board what you think with message.send.',
    );
    return lines.join('\n');
  }
  const last = approval.decisions.at(-1);
  const by = last ? who(model, last.by) : 'nobody';
  const note = last?.note.trim() ? ` Their note: "${last.note.trim()}"` : '';
  lines.push(
    `You were woken because your approval ${approval.id} was ${approval.status} by ${by}.${note}`,
    '',
    fence(model, approval),
    '',
  );
  if (approval.status === 'denied') {
    lines.push(
      'Do not ask again or work around it unless something has changed. If the reason is unclear, ask whoever denied it.',
    );
  } else if (approval.tool === null) {
    lines.push('Act on the decision now, or note what you will do next.');
  } else if (approval.executed?.ok) {
    lines.push(
      `The action ran: ${approval.tool} was carried out as you asked. Carry on from there.`,
    );
  } else {
    lines.push(
      `The action could not run: ${approval.executed?.error ?? 'it has not run yet'}. Decide whether to try again differently.`,
    );
  }
  return lines.join('\n');
}

function budgetTrigger(
  model: CompanyModel,
  agent: { readonly tools: readonly string[] },
  notice: GovernanceNotice,
  now: number,
): string {
  const budget = model.governance.budget;
  const crossing = crossingOf(budget, notice.item);
  if (!crossing) return `You were woken about a budget entry ${notice.item}, which was not found.`;
  const { scope, period, level, cap } = crossing;
  const name = budgetScopeName(model.org, model.work, scope);
  const when = period === 'total' ? 'over its life' : `in ${period}`;
  const share = level === 'warn' ? budget.warnAt : budget.pauseAt;
  const lines = [
    `You were woken because ${name} reached the ${level === 'warn' ? 'warning' : 'pause'} level of its budget: ${Math.round(share * 100)}% of its cap of ${count(cap)} tokens ${when}. It has spent ${count(spentIn(budget, scope, period))}.`,
  ];
  if (level === 'pause') {
    lines.push(
      period === 'total'
        ? 'Work it covers is paused until its cap is raised.'
        : 'Work it covers is paused until its cap is raised or the month ends.',
    );
  }
  lines.push('', budgetPicture(model, now), '');
  lines.push(
    agent.tools.includes('budget.manage')
      ? "Decide what to do: rebalance department, agent and goal caps with budget.manage, tell the owners with message.send, or raise the company's cap with budget.manage, which the Board must approve. Doing nothing is fine if the spend is expected."
      : 'You cannot change budgets; tell the Board what you recommend with message.send.',
  );
  return lines.join('\n');
}

/** Decision pages a new hire is pointed to. */
const ONBOARDING_DECISIONS = 5;

/**
 * A new hire's onboarding packet (ADR-0027): why it was hired, its manager and buddy, and the
 * decisions it should know. The charter and its department's standards are in the system message.
 */
function onboardingTrigger(
  model: CompanyModel,
  agent: { readonly id: string; readonly tools: readonly string[] },
): string {
  const record = model.org.agents[agent.id];
  if (!record) return 'You were woken to be onboarded, but you are not in the org.';
  const company = model.company?.name ?? 'the company';
  const by = who(model, record.hirer);
  const lines = [
    `You were woken because you just joined ${company} as ${record.role} in #${record.department}. ${by === 'the Board' ? 'The Board' : by} hired you${record.reason ? `: "${record.reason}"` : '.'}`,
    '',
    `Your manager is @${record.reportsTo}${record.buddy ? `, and your buddy is ${who(model, record.buddy)}, who knows the department and can show you around` : ''}. The company charter and your department's standards are above: follow them.`,
    '',
  ];
  const decisions = Object.values(model.knowledge.pages)
    .filter(
      (p) =>
        p.kind === 'decision' &&
        p.status !== 'archived' &&
        canSeeRef(model, agent.id as Actor, p.id),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
    .slice(0, ONBOARDING_DECISIONS);
  if (decisions.length > 0) {
    lines.push(
      'Recent decisions to know (read them with wiki.read):',
      ...decisions.map(
        (p) => `- ${p.id} "${p.title}" (${new Date(p.updatedAt).toISOString().slice(0, 10)})`,
      ),
      '',
    );
  } else {
    lines.push('The wiki has no decision pages yet.', '');
  }
  const whom = [`@${record.reportsTo}`, ...(record.buddy ? [who(model, record.buddy)] : [])];
  lines.push(
    agent.tools.includes('message.send')
      ? `Introduce yourself to ${whom.join(' and ')} with message.send: who you are, what you were hired for, and what you should read or pick up first. Then stop until you are given work.`
      : 'You cannot send messages yet, so note in one line who you are and what you were hired for.',
  );
  return lines.join('\n');
}

function count(tokens: number): string {
  return tokens.toLocaleString('en-US');
}

/** Calls, messages and requests of a requester shown to its reviewer. */
const ACTIVITY_SHOWN = 8;

/** What a request's `rule` means, in words. */
function whyGated(model: CompanyModel, rule: string): string {
  if (rule === DECISION_RULE) return 'it is a decision the requester asked for';
  const reasons = rule.split(' ').map((part) => {
    const [kind, value = ''] = part.split(/:(.*)/s);
    if (kind === 'class') return `${value} actions always need the Board`;
    if (kind === 'autonomy') return `the requester works at the ${value} autonomy level`;
    if (kind === 'grant') {
      return `it would grant ${value.split(',').join(', ')}, which can act beyond routine work or are not built yet, so the CISO checks them`;
    }
    if (kind === 'rule') {
      const found = model.governance.rules[value];
      return found
        ? `security rule ${value} says ${describePolicyRule(model.org, found)} (${found.reason})`
        : `security rule ${value}, since removed`;
    }
    return part;
  });
  return reasons.join('; and ');
}

/** What the requester did lately: its tool calls, messages and other requests. */
function recentActivity(model: CompanyModel, approval: ApprovalRecord): string {
  const requester = approval.requester;
  const name = who(model, requester);
  const lines = [`What ${name} did lately, newest last:`];
  const calls = (model.wakes.agents[requester]?.tools ?? []).slice(-ACTIVITY_SHOWN);
  lines.push(
    calls.length > 0
      ? `- Tool calls: ${calls.map((c) => (c.outcome === 'ok' ? c.tool : `${c.tool} (${c.outcome}${c.detail ? `: ${clip(c.detail, 80)}` : ''})`)).join('; ')}`
      : '- No tool calls yet.',
  );
  const posted = Object.values(model.messaging.messages)
    .filter((m) => m.author === requester)
    .sort((a, b) => a.seq - b.seq)
    .slice(-3);
  for (const m of posted) {
    lines.push(`- Posted: "${clip(m.body.replace(/\s+/g, ' '), 160)}"`);
  }
  const others = Object.values(model.governance.approvals)
    .filter((a) => a.requester === requester && a.id !== approval.id)
    .sort((a, b) => a.requestedAt - b.requestedAt)
    .slice(-3);
  for (const a of others) lines.push(`- Asked ${a.id} (${a.status}): ${a.summary}`);
  return lines.join('\n');
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function reviewing(model: CompanyModel, approval: ApprovalRecord): string {
  const order = approval.reviewers.map((r) => who(model, r)).join(', then ');
  const next = nextReviewer(approval);
  return next
    ? `Reviewers, in order: ${order}. It is waiting for ${who(model, next)}.`
    : `Reviewers, in order: ${order}. It is already ${approval.status}.`;
}

function fence(model: CompanyModel, approval: ApprovalRecord): string {
  const attributes = [
    `id="${approval.id}"`,
    `from="${who(model, approval.requester)}"`,
    ...(approval.tool ? [`tool="${approval.tool}"`, `class="${approval.class}"`] : []),
  ];
  const body = [
    approval.summary,
    ...(approval.reason.trim() ? ['', approval.reason.trim()] : []),
    ...(approval.arguments ? ['', `Arguments: ${JSON.stringify(approval.arguments)}`] : []),
  ]
    .join('\n')
    .replace(/<(\/?)approval/gi, '<$1 approval');
  return `<approval ${attributes.join(' ')}>\n${body}\n</approval>`;
}

function who(model: CompanyModel, actor: string): string {
  if (actor === 'board') return 'the Board';
  const handle = model.org.agents[actor]?.handle;
  return handle ? `@${handle}` : actor;
}

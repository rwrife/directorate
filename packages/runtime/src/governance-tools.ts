import {
  type ApprovalRecord,
  type CompanyModel,
  type GovernanceNotice,
  nextReviewer,
  pendingApprovalsOf,
  type ToolSpec,
} from '@directorate/core';
import {
  APPROVAL_PENDING_MAX,
  APPROVAL_REASON_MAX,
  APPROVAL_SUMMARY_MAX,
  approvalRequestArgumentsSchema,
  DECISION_RULE,
  EVENT_TYPES,
  newId,
  parsePayload,
} from '@directorate/shared';
import { argumentsError, type Tool } from './tool-types.js';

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

export const GOVERNANCE_TOOLS: readonly Tool[] = [approvalRequest];

/** What woke an agent for a governance notice: a request to review, or how its own one ended. */
export function governanceTrigger(
  model: CompanyModel,
  agent: { readonly id: string; readonly tools: readonly string[] },
  notice: GovernanceNotice,
): string {
  const approval = model.governance.approvals[notice.item];
  if (!approval) return `You were woken about approval ${notice.item}, which no longer exists.`;
  const lines: string[] = [];
  if (notice.reason === 'approval_review') {
    lines.push(
      `You were woken to review approval ${approval.id}, asked by ${who(model, approval.requester)}:`,
      '',
      fence(model, approval),
      '',
      reviewing(model, approval),
      agent.tools.includes('approval.review')
        ? 'Approve or deny it with approval.review, with a note saying why.'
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

import {
  actorName,
  blockedEscalationTarget,
  type OrgState,
  requiredGates,
  resolveTaskGates,
  resolveWorkRef,
  reviewerOf,
  type ToolSpec,
  workBatchDenial,
} from '@directorate/core';
import {
  ACCEPTANCE_GATE,
  type Actor,
  DOD_MAX,
  EVENT_TYPES,
  type EventDraft,
  goalPlanArgumentsSchema,
  newId,
  PLAN_INITIATIVES_MAX,
  parsePayload,
  REVIEW_FINDINGS_MAX,
  reviewRequestArgumentsSchema,
  reviewSubmitArgumentsSchema,
  TASK_RESULT_MAX,
  taskAssignArgumentsSchema,
  taskUpdateArgumentsSchema,
  WORK_KINDS_MAX,
  workAuditArgumentsSchema,
} from '@directorate/shared';
import { argumentsError, type Tool, type ToolPlan, type ToolRun } from './tool-types.js';

/**
 * The work tools (ADR-0025): planning and doing (`goal.plan`, `task.assign`, `task.update`), and
 * reviewing and auditing (`review.request`, `review.submit`, `work.audit`). Each resolves ids and
 * handles, then checks its entries against the work rules before writing them.
 */

const dod = {
  type: 'array',
  description: 'Checkable criteria that say when it is done.',
  items: { type: 'string', maxLength: 500 },
  minItems: 1,
  maxItems: DOD_MAX,
} as const;

export const GOAL_PLAN: ToolSpec = {
  name: 'goal.plan',
  description:
    'Plan a goal you own: create its initiatives, each owned by a department head, with a scope and a definition of done. Each owner is woken to break theirs into tasks.',
  parameters: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: 'The goal id, or at least 8 characters of it.' },
      initiatives: {
        type: 'array',
        minItems: 1,
        maxItems: PLAN_INITIATIVES_MAX,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 200 },
            scope: {
              type: 'string',
              description: 'What it covers, and what it does not.',
              maxLength: 4000,
            },
            dod,
            owner: { type: 'string', description: 'The department head who owns it: "@handle".' },
          },
          required: ['title', 'scope', 'dod', 'owner'],
          additionalProperties: false,
        },
      },
    },
    required: ['goal', 'initiatives'],
    additionalProperties: false,
  },
};

export const TASK_ASSIGN: ToolSpec = {
  name: 'task.assign',
  description:
    'Create a task under an initiative and assign it to a department head or individual contributor, who is woken to do it. Its kinds decide which departments must review it; a task no department reviews is accepted by you.',
  parameters: {
    type: 'object',
    properties: {
      initiative: {
        type: 'string',
        description: 'The initiative id, or at least 8 characters of it.',
      },
      title: { type: 'string', maxLength: 200 },
      description: {
        type: 'string',
        description: 'What to do, with the context needed to do it.',
        maxLength: 8000,
      },
      dod,
      assignee: { type: 'string', description: 'Who does it: "@handle".' },
      kinds: {
        type: 'array',
        description: 'What kinds of work it is, such as "code", "api", "ui", "cli" or "docs".',
        items: { type: 'string' },
        maxItems: WORK_KINDS_MAX,
      },
      gates: {
        type: 'array',
        description:
          'Optional: departments that must also review it, as "#department", on top of those its kinds call for.',
        items: { type: 'string' },
        maxItems: WORK_KINDS_MAX,
      },
      due: { type: 'string', description: 'Optional: when it is due, such as "2026-05-01".' },
    },
    required: ['initiative', 'title', 'description', 'dod', 'assignee'],
    additionalProperties: false,
  },
};

export const TASK_UPDATE: ToolSpec = {
  name: 'task.update',
  description:
    'Record progress on a task assigned to you: start it ("in_progress"), report that you are blocked ("blocked", which escalates it), or add a note. Submit finished work with review.request.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The task id, or at least 8 characters of it.' },
      status: { type: 'string', enum: ['in_progress', 'blocked'] },
      note: {
        type: 'string',
        description: 'Progress so far, or what blocks you and what you need.',
        maxLength: 4000,
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
};

export const goalPlan: Tool = {
  spec: GOAL_PLAN,
  plan(raw, run) {
    const args = parsePayload(goalPlanArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, work } = run.model;
    const goal = resolveWorkRef(work, 'goal', args.value.goal);
    if (!goal.ok) return { error: goal.reason };
    const drafts: EventDraft[] = [];
    for (const initiative of args.value.initiatives) {
      const owner = agentByHandle(org, initiative.owner);
      if (!owner.ok) return { error: owner.reason };
      const id = newId('ini', run.ids);
      drafts.push(
        draft(run, EVENT_TYPES.initiativeCreated, id, {
          initiative: id,
          goal: goal.id,
          title: initiative.title,
          scope: initiative.scope,
          dod: initiative.dod,
          owner: owner.id,
        }),
      );
    }
    return checked(run, drafts, () => ({
      goal: goal.id,
      initiatives: drafts.map((d, i) => ({
        id: d.subject as string,
        title: args.value.initiatives[i]?.title ?? '',
        owner: `@${args.value.initiatives[i]?.owner}`,
      })),
    }));
  },
  actionClass: () => 'plan',
  summarize(raw, run) {
    const args = parsePayload(goalPlanArgumentsSchema, raw);
    if (!args.ok) return 'Plan a goal';
    const goal = resolveWorkRef(run.model.work, 'goal', args.value.goal);
    const title = goal.ok ? run.model.work.goals[goal.id]?.title : undefined;
    const owners = [...new Set(args.value.initiatives.map((i) => `@${i.owner}`))].join(', ');
    const count = args.value.initiatives.length;
    return `Plan ${title ? `"${title}"` : args.value.goal} into ${count} initiative${count === 1 ? '' : 's'} for ${owners}`;
  },
};

export const taskAssign: Tool = {
  spec: TASK_ASSIGN,
  plan(raw, run) {
    const args = parsePayload(taskAssignArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, work } = run.model;
    const initiative = resolveWorkRef(work, 'initiative', args.value.initiative);
    if (!initiative.ok) return { error: initiative.reason };
    const assignee = agentByHandle(org, args.value.assignee);
    if (!assignee.ok) return { error: assignee.reason };
    const kinds = [...new Set(args.value.kinds ?? [])];
    const gates = resolveTaskGates(run.definition, org, kinds, [
      ...new Set(args.value.gates ?? []),
    ]);
    if (!gates.ok) return { error: gates.reason };
    let due: number | null = null;
    if (args.value.due) {
      due = Date.parse(args.value.due);
      if (Number.isNaN(due)) {
        return { error: `"${args.value.due}" is not a date; use a form such as 2026-05-01` };
      }
    }
    const id = newId('tsk', run.ids);
    const drafts = [
      draft(run, EVENT_TYPES.taskCreated, id, {
        task: id,
        initiative: initiative.id,
        title: args.value.title,
        description: args.value.description,
        dod: args.value.dod,
        assignee: assignee.id,
        kinds,
        gates: gates.gates,
        due,
      }),
    ];
    return checked(run, drafts, () => ({
      task: id,
      assignee: `@${args.value.assignee}`,
      gates: gates.gates.length > 0 ? gates.gates : [ACCEPTANCE_GATE],
    }));
  },
};

export const taskUpdate: Tool = {
  spec: TASK_UPDATE,
  plan(raw, run) {
    const args = parsePayload(taskUpdateArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, work } = run.model;
    const found = resolveWorkRef(work, 'task', args.value.task);
    if (!found.ok) return { error: found.reason };
    const task = work.tasks[found.id];
    if (!task) return { error: `There is no task "${args.value.task}"` };
    const status = args.value.status ?? null;
    const drafts = [
      draft(run, EVENT_TYPES.taskUpdated, task.id, {
        task: task.id,
        status,
        note: args.value.note ?? '',
      }),
    ];
    // Becoming blocked escalates the task to whoever can unblock it.
    const escalateTo =
      status === 'blocked' && task.status !== 'blocked' ? blockedEscalationTarget(org, task) : null;
    if (escalateTo) {
      drafts.push({
        ...draft(run, EVENT_TYPES.taskEscalated, task.id, {
          task: task.id,
          to: escalateTo,
          level: 1,
          reason: 'blocked',
        }),
        actor: 'system',
      });
    }
    return checked(run, drafts, () => ({
      task: task.id,
      status: status ?? task.status,
      ...(escalateTo ? { escalated_to: actorName(org, escalateTo) } : {}),
    }));
  },
};

export const REVIEW_REQUEST: ToolSpec = {
  name: 'review.request',
  description:
    'Submit a task assigned to you for review once it meets its definition of done, with a short summary and the result itself, which the reviewers read. Each reviewer is woken; if one requests changes, address every finding and submit again.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The task id, or at least 8 characters of it.' },
      summary: {
        type: 'string',
        description: 'What you did, in a few sentences.',
        maxLength: 2000,
      },
      result: {
        type: 'string',
        description:
          'The deliverable itself, in Markdown: the text, design, plan or code the task asked for.',
        maxLength: TASK_RESULT_MAX,
      },
    },
    required: ['task', 'summary', 'result'],
    additionalProperties: false,
  },
};

export const REVIEW_SUBMIT: ToolSpec = {
  name: 'review.submit',
  description:
    'Record your verdict on a review gate of a task submitted to you: "passed" if the latest submission meets its definition of done and your checks, or "changes_requested" with findings that say what to fix. The task is done once every gate passes.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The task id, or at least 8 characters of it.' },
      gate: {
        type: 'string',
        description:
          'Optional: the gate you review, a department such as "#qa" or "acceptance". Needed only if you review more than one of its gates.',
      },
      verdict: { type: 'string', enum: ['passed', 'changes_requested'] },
      findings: {
        type: 'array',
        description: 'What must change; required when requesting changes.',
        items: { type: 'string', maxLength: 2000 },
        maxItems: REVIEW_FINDINGS_MAX,
      },
    },
    required: ['task', 'verdict'],
    additionalProperties: false,
  },
};

export const WORK_AUDIT: ToolSpec = {
  name: 'work.audit',
  description:
    'Record your audit of an initiative or goal whose work is finished: "passed" if its definition of done is met, which closes it, or "gaps" with notes on what is missing, which sends it back to its owner.',
  parameters: {
    type: 'object',
    properties: {
      item: {
        type: 'string',
        description: 'The initiative or goal id, or at least 8 characters of it.',
      },
      verdict: { type: 'string', enum: ['passed', 'gaps'] },
      notes: { type: 'string', description: 'What you checked and found.', maxLength: 4000 },
    },
    required: ['item', 'verdict', 'notes'],
    additionalProperties: false,
  },
};

export const reviewRequest: Tool = {
  spec: REVIEW_REQUEST,
  plan(raw, run) {
    const args = parsePayload(reviewRequestArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { work } = run.model;
    const found = resolveWorkRef(work, 'task', args.value.task);
    if (!found.ok) return { error: found.reason };
    const task = work.tasks[found.id];
    if (!task) return { error: `There is no task "${args.value.task}"` };
    const round = task.round + 1;
    const drafts = [
      draft(run, EVENT_TYPES.taskSubmitted, task.id, {
        task: task.id,
        round,
        summary: args.value.summary,
        result: args.value.result,
      }),
    ];
    return checked(run, drafts, (_events, after) => {
      const submitted = after.work.tasks[task.id] ?? task;
      return {
        task: task.id,
        round,
        reviewers: requiredGates(submitted).map((gate) => {
          const reviewer = reviewerOf(after.org, after.work, submitted, gate);
          return { gate, reviewer: reviewer ? actorName(after.org, reviewer) : 'the Board' };
        }),
      };
    });
  },
};

export const reviewSubmit: Tool = {
  spec: REVIEW_SUBMIT,
  plan(raw, run) {
    const args = parsePayload(reviewSubmitArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, work } = run.model;
    const found = resolveWorkRef(work, 'task', args.value.task);
    if (!found.ok) return { error: found.reason };
    const task = work.tasks[found.id];
    if (!task) return { error: `There is no task "${args.value.task}"` };
    let gate = args.value.gate;
    if (!gate) {
      if (task.status !== 'in_review') {
        return { error: `The task is ${task.status.replaceAll('_', ' ')}, not in review` };
      }
      const reviewed = new Set(
        task.reviews.filter((r) => r.round === task.round).map((r) => r.gate),
      );
      const mine = requiredGates(task).filter(
        (g) => !reviewed.has(g) && reviewerOf(org, work, task, g) === run.agent.id,
      );
      if (mine.length !== 1) {
        return {
          error:
            mine.length === 0
              ? 'You review none of the open gates of this task'
              : `Name the gate you review: ${mine.join(' or ')}`,
        };
      }
      gate = mine[0] as string;
    }
    const drafts = [
      draft(run, EVENT_TYPES.reviewSubmitted, task.id, {
        task: task.id,
        round: task.round,
        gate,
        verdict: args.value.verdict,
        findings: args.value.findings ?? [],
      }),
    ];
    const reviewedGate = gate;
    return checked(run, drafts, (_events, after) => ({
      task: task.id,
      gate: reviewedGate,
      round: task.round,
      verdict: args.value.verdict,
      status: after.work.tasks[task.id]?.status ?? task.status,
    }));
  },
};

export const workAudit: Tool = {
  spec: WORK_AUDIT,
  plan(raw, run) {
    const args = parsePayload(workAuditArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const kind = args.value.item.startsWith('ini_')
      ? 'initiative'
      : args.value.item.startsWith('gol_')
        ? 'goal'
        : null;
    if (!kind) return { error: 'Audit an initiative (ini_…) or a goal (gol_…)' };
    const found = resolveWorkRef(run.model.work, kind, args.value.item);
    if (!found.ok) return { error: found.reason };
    const drafts = [
      draft(run, EVENT_TYPES.workAudited, found.id, {
        item: found.id,
        verdict: args.value.verdict,
        notes: args.value.notes,
      }),
    ];
    return checked(run, drafts, (_events, after) => ({
      item: found.id,
      verdict: args.value.verdict,
      status:
        (kind === 'goal' ? after.work.goals[found.id] : after.work.initiatives[found.id])?.status ??
        null,
    }));
  },
};

export const WORK_TOOLS: readonly Tool[] = [
  goalPlan,
  taskAssign,
  taskUpdate,
  reviewRequest,
  reviewSubmit,
  workAudit,
];

function draft(
  run: ToolRun,
  type: string,
  subject: string,
  payload: EventDraft['payload'],
): EventDraft {
  return { type, actor: run.agent.id as Actor, subject, payload };
}

/** Refuses the call if its entries would be rejected; otherwise plans to write them. */
function checked(
  run: ToolRun,
  drafts: readonly EventDraft[],
  reply: Extract<ToolPlan, { drafts: unknown }>['reply'],
): ToolPlan {
  const denied = workBatchDenial(run.model.org, run.model.work, drafts, {
    office: run.office,
    ts: run.now,
  });
  if (!denied) return { drafts, reply };
  return denied.startsWith('Invalid payload') ? argumentsError(denied) : { error: denied };
}

function agentByHandle(
  org: OrgState,
  handle: string,
): { ok: true; id: string } | { ok: false; reason: string } {
  const id = org.handles[handle];
  return id && org.agents[id] ? { ok: true, id } : { ok: false, reason: `There is no @${handle}` };
}

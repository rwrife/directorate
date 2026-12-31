import {
  actorName,
  auditorOf,
  type CompanyModel,
  type GoalRecord,
  type InitiativeRecord,
  isOpenGoal,
  isOpenInitiative,
  isOpenTask,
  requiredGates,
  reviewerOf,
  type TaskRecord,
  type WorkNotice,
  type WorkNoticeReason,
} from '@directorate/core';

/**
 * The work part of a wake's context (ADR-0025): the item a work wake is about, in full, with what
 * to do next; then the notices the agent has not seen and short lists of its open work. Work items
 * are written by people and agents, so they are fenced like messages.
 */

/** Each list of open work shows at most this many items. */
export const WORK_LIST_MAX = 20;

const REASONS: Record<WorkNoticeReason, string> = {
  goal_set: 'the Board set a goal for you to deliver',
  goal_audit: 'every initiative of a goal you own is finished, so the goal needs your audit',
  goal_gaps: 'an audit found gaps in a goal you own',
  goal_rejected: 'the Board did not sign off a goal you own',
  initiative_created: 'you were made the owner of an initiative',
  initiative_audit: 'every task of an initiative is finished, so it needs your audit',
  initiative_gaps: 'an audit found gaps in an initiative you own',
  task_assigned: 'you were assigned a task',
  changes_requested: 'a reviewer requested changes to your task',
  review_requested: 'a task was submitted for your review',
  task_stalled: 'nobody has worked on your task for a while',
  task_escalated: 'a task was escalated to you',
  task_handed_over: 'a task was handed over to you',
};

const NEXT: Record<WorkNoticeReason, { readonly text: string; readonly tool: string }> = {
  goal_set: {
    text: 'Plan it: break it into initiatives, each owned by a department head with a definition of done, using goal.plan.',
    tool: 'goal.plan',
  },
  goal_gaps: {
    text: 'Close the gaps: add initiatives with goal.plan, or follow up with their owners.',
    tool: 'goal.plan',
  },
  goal_rejected: {
    text: "Address the Board's note: add initiatives with goal.plan, or follow up with their owners.",
    tool: 'goal.plan',
  },
  goal_audit: {
    text: "Check the initiatives against the goal's definition of done, then record a verdict with work.audit.",
    tool: 'work.audit',
  },
  initiative_created: {
    text: 'Break it into tasks with task.assign, each with a definition of done.',
    tool: 'task.assign',
  },
  initiative_gaps: {
    text: 'Close the gaps with more tasks, using task.assign.',
    tool: 'task.assign',
  },
  initiative_audit: {
    text: "Check the tasks against the initiative's definition of done, then record a verdict with work.audit.",
    tool: 'work.audit',
  },
  task_assigned: {
    text: 'Do it now, in this wake: start it with task.update, do the work, then submit what you produced for review with review.request. Nothing wakes you for it again until someone answers.',
    tool: 'task.update',
  },
  changes_requested: {
    text: 'Address every finding, then submit the next round with review.request.',
    tool: 'review.request',
  },
  review_requested: {
    text: 'Check the latest submission against the definition of done, then record your verdict with review.submit. Requesting changes needs findings.',
    tool: 'review.submit',
  },
  task_stalled: {
    text: 'Record progress or a blocker with task.update, or submit it with review.request.',
    tool: 'task.update',
  },
  task_escalated: {
    text: 'Help unblock it: answer the assignee, or plan follow-up work with task.assign.',
    tool: 'message.send',
  },
  task_handed_over: {
    text: 'Read the handoff note and carry the task on now, in this wake: record where it stands with task.update, then do the work and submit what you produced with review.request.',
    tool: 'task.update',
  },
};

export interface WorkAgent {
  readonly id: string;
  /** The agent's manager: a handle, or `board`. */
  readonly reportsTo: string;
  readonly tools: readonly string[];
}

/** The section that says why a work wake happened, with the item in full. */
export function workTrigger(model: CompanyModel, agent: WorkAgent, notice: WorkNotice): string {
  const { org } = model;
  const lines = [
    `You were woken because there is work for you: ${REASONS[notice.reason]} (${actorName(org, notice.by)} at ${time(notice.at)}).`,
    '',
    card(model, notice.item, notice.reason),
    '',
  ];
  const next = NEXT[notice.reason];
  const manager = agent.reportsTo === 'board' ? 'the Board' : `@${agent.reportsTo}`;
  lines.push(
    agent.tools.includes(next.tool)
      ? `What to do: ${next.text}`
      : `What to do: ${next.text} You do not have ${next.tool}, so tell ${manager} what is needed.`,
  );
  return lines.join('\n');
}

export interface WorkBriefs {
  readonly text: string;
  /** The notice entries listed: the agent has now seen them. */
  readonly shown: readonly string[];
}

/** New notices other than the trigger, and the agent's open work in short lists. */
export function workBriefs(
  model: CompanyModel,
  agent: string,
  trigger: WorkNotice | null,
): WorkBriefs {
  const notices = (model.work.notices[agent] ?? []).filter((n) => n.entry !== trigger?.entry);
  const lines: string[] = [];
  if (notices.length > 0) {
    lines.push(`# New work for you since your last wake (${notices.length}, oldest first)`, '');
    for (const notice of notices) {
      lines.push(
        `- ${REASONS[notice.reason]}: ${label(model, notice.item)} (${actorName(model.org, notice.by)} at ${time(notice.at)})`,
      );
    }
    lines.push('');
  }
  lines.push('# Your open work', '', ...openWork(model, agent));
  return { text: lines.join('\n'), shown: notices.map((n) => n.entry) };
}

function openWork(model: CompanyModel, agent: string): string[] {
  const { work, org } = model;
  const tasks = Object.values(work.tasks);
  const lists: [string, string[]][] = [
    [
      'Tasks assigned to you',
      tasks
        .filter((t) => t.assignee === agent && isOpenTask(t))
        .map((t) => `${label(model, t.id)} (${taskStatus(t)})`),
    ],
    [
      'Reviews waiting for you',
      tasks.flatMap((t) => {
        if (t.status !== 'in_review') return [];
        const reviewed = new Set(t.reviews.filter((r) => r.round === t.round).map((r) => r.gate));
        return requiredGates(t)
          .filter((gate) => !reviewed.has(gate) && reviewerOf(org, work, t, gate) === agent)
          .map((gate) => `${label(model, t.id)}: the ${gate} gate, round ${t.round}`);
      }),
    ],
    [
      'Audits waiting for you',
      [...Object.values(work.goals), ...Object.values(work.initiatives)]
        .filter((i) => i.status === 'auditing' && auditorOf(org, work, i.id) === agent)
        .map((i) => label(model, i.id)),
    ],
    [
      'Initiatives you own',
      Object.values(work.initiatives)
        .filter((i) => i.owner === agent && isOpenInitiative(i))
        .map((i) => `${label(model, i.id)} (${i.status}, ${progress(model, i)})`),
    ],
    [
      'Goals you own',
      Object.values(work.goals)
        .filter((g) => g.owner === agent && isOpenGoal(g))
        .map((g) => `${label(model, g.id)} (${g.status.replaceAll('_', ' ')})`),
    ],
  ];
  const lines: string[] = [];
  for (const [title, items] of lists) {
    if (items.length === 0) continue;
    lines.push(`${title}:`, ...items.slice(0, WORK_LIST_MAX).map((i) => `- ${i}`));
    if (items.length > WORK_LIST_MAX) lines.push(`- and ${items.length - WORK_LIST_MAX} more`);
  }
  return lines.length > 0 ? lines : ['You have no open work.'];
}

/** A goal, initiative or task in full, as untrusted content. */
function card(model: CompanyModel, item: string, reason: WorkNoticeReason): string {
  const { work } = model;
  const goal = work.goals[item];
  const initiative = work.initiatives[item];
  const task = work.tasks[item];
  const [kind, body] = goal
    ? ['goal', goalCard(model, goal)]
    : initiative
      ? ['initiative', initiativeCard(model, initiative)]
      : task
        ? ['task', taskCard(model, task, reason)]
        : ['unknown', 'This item is not in the ledger.'];
  return `<work id="${item}" kind="${kind}">\n${body.replace(/<(\/?)work/gi, '<$1 work')}\n</work>`;
}

function goalCard(model: CompanyModel, goal: GoalRecord): string {
  const lines = [
    `Goal "${goal.title}" (${goal.status.replaceAll('_', ' ')}, priority ${goal.priority})`,
    `Outcome: ${goal.outcome}`,
    ...dod(goal.dod),
    goal.signOffRequired ? 'The Board signs it off once audited.' : '',
  ];
  lines.push(`Initiatives (${goal.initiatives.length}):`);
  for (const id of goal.initiatives) {
    const initiative = model.work.initiatives[id];
    if (!initiative) continue;
    lines.push(
      `- ${label(model, id)}: owner ${actorName(model.org, initiative.owner)}, ${initiative.status}, ${progress(model, initiative)}`,
    );
  }
  if (goal.initiatives.length === 0) lines.push('- none yet');
  lines.push(...latestAudit(model, goal.audits));
  const signOff = goal.signOffs.at(-1);
  if (signOff) {
    lines.push(
      `Latest sign-off (${time(signOff.at)}): ${signOff.approved ? 'approved' : 'not approved'}${signOff.note ? `. ${signOff.note}` : ''}`,
    );
  }
  return lines.filter((l) => l !== '').join('\n');
}

function initiativeCard(model: CompanyModel, initiative: InitiativeRecord): string {
  const lines = [
    `Initiative "${initiative.title}" (${initiative.status})`,
    `Goal: ${label(model, initiative.goal)}. Owner: ${actorName(model.org, initiative.owner)}.`,
    `Scope: ${initiative.scope}`,
    ...dod(initiative.dod),
    `Tasks (${initiative.tasks.length}):`,
  ];
  for (const id of initiative.tasks) {
    const task = model.work.tasks[id];
    if (!task) continue;
    lines.push(
      `- ${label(model, id)}: ${actorName(model.org, task.assignee)}, ${taskStatus(task)}`,
    );
  }
  if (initiative.tasks.length === 0) lines.push('- none yet');
  lines.push(...latestAudit(model, initiative.audits));
  return lines.join('\n');
}

function taskCard(model: CompanyModel, task: TaskRecord, reason: WorkNoticeReason): string {
  const { org, work } = model;
  const gates = requiredGates(task).map((gate) => {
    const reviewer = reviewerOf(org, work, task, gate);
    return `${gate} (${reviewer ? actorName(org, reviewer) : 'the Board'})`;
  });
  const lines = [
    `Task "${task.title}" (${taskStatus(task)})`,
    `Initiative: ${label(model, task.initiative)}. Goal: ${label(model, task.goal)}.`,
    `Assigned to ${actorName(org, task.assignee)} by ${actorName(org, task.createdBy)}.${task.kinds.length > 0 ? ` Kinds: ${task.kinds.join(', ')}.` : ''}${task.due !== null ? ` Due ${time(task.due)}.` : ''}`,
    `Review gates (reviewer): ${gates.join(', ')}`,
    `Description: ${task.description}`,
    ...dod(task.dod),
  ];
  const update = task.updates.at(-1);
  if (update) {
    lines.push(
      `Latest update (${time(update.at)}${update.status ? `, ${update.status.replaceAll('_', ' ')}` : ''}): ${update.note || '(no note)'}`,
    );
  }
  const submission = task.submissions.at(-1);
  if (submission) {
    lines.push(`Submission for round ${submission.round} (${time(submission.at)}):`);
    lines.push(`Summary: ${submission.summary}`);
    if (reason === 'review_requested') lines.push('Result:', submission.result);
  }
  for (const review of task.reviews.filter((r) => r.round === task.round)) {
    const verdict = review.verdict === 'passed' ? 'passed' : 'changes requested';
    lines.push(
      `Review of the ${review.gate} gate, round ${review.round}: ${verdict} by ${actorName(org, review.reviewer)}`,
      ...review.findings.map((f) => `- ${f}`),
    );
  }
  if (reason === 'task_stalled') lines.push(`No activity since ${time(task.lastActivityAt)}.`);
  const handoff = task.handoffs.at(-1);
  if (handoff) {
    lines.push(
      `Handed over from ${actorName(org, handoff.from)} to ${actorName(org, handoff.to)} when the Board offboarded ${actorName(org, handoff.from)} at ${time(handoff.at)}. Handoff note:`,
      handoff.note,
    );
  }
  const escalation = task.escalations.at(-1);
  if (escalation) {
    lines.push(
      `Escalated to ${actorName(org, escalation.to)} (${escalation.reason}, level ${escalation.level}) at ${time(escalation.at)}.`,
    );
  }
  return lines.join('\n');
}

function dod(items: readonly string[]): string[] {
  return ['Definition of done:', ...items.map((d) => `- ${d}`)];
}

function latestAudit(
  model: CompanyModel,
  audits: readonly { by: string; verdict: string; notes: string; at: number }[],
): string[] {
  const audit = audits.at(-1);
  if (!audit) return [];
  return [
    `Latest audit (${time(audit.at)}): ${audit.verdict} by ${actorName(model.org, audit.by)}. ${audit.notes}`,
  ];
}

/** An item's id and title. */
function label(model: CompanyModel, id: string): string {
  const item = model.work.goals[id] ?? model.work.initiatives[id] ?? model.work.tasks[id];
  return item ? `${id} "${item.title}"` : id;
}

function taskStatus(task: TaskRecord): string {
  const status = task.status.replaceAll('_', ' ');
  return task.round > 0 ? `${status}, round ${task.round}` : status;
}

function progress(model: CompanyModel, initiative: InitiativeRecord): string {
  const done = initiative.tasks.filter((t) => model.work.tasks[t]?.status === 'done').length;
  return `${done} of ${initiative.tasks.length} tasks done`;
}

function time(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16)}Z`;
}

import { z } from 'zod';
import { HANDLE_REGEX } from './company-files.js';
import { AGENT_ID_REGEX } from './ids.js';

/**
 * Work in the ledger (ADR-0025): goals, initiatives and tasks, their reviews, audits and sign-off,
 * and the stalls and escalations the system records about them.
 */

export const GOAL_ID_REGEX = /^gol_[0-9A-HJKMNP-TV-Z]{26}$/;
export const INITIATIVE_ID_REGEX = /^ini_[0-9A-HJKMNP-TV-Z]{26}$/;
export const TASK_ID_REGEX = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;

export type WorkItemKind = 'goal' | 'initiative' | 'task';

/** Which kind of work item an id names, or null if it names none. */
export function workItemKind(id: string): WorkItemKind | null {
  if (GOAL_ID_REGEX.test(id)) return 'goal';
  if (INITIATIVE_ID_REGEX.test(id)) return 'initiative';
  if (TASK_ID_REGEX.test(id)) return 'task';
  return null;
}

export const GOAL_STATUSES = [
  'planned',
  'active',
  'auditing',
  'awaiting_sign_off',
  'closed',
  'cancelled',
] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const INITIATIVE_STATUSES = [
  'planned',
  'active',
  'auditing',
  'closed',
  'cancelled',
] as const;
export type InitiativeStatus = (typeof INITIATIVE_STATUSES)[number];

export const TASK_STATUSES = [
  'ready',
  'in_progress',
  'blocked',
  'in_review',
  'done',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const WORK_PRIORITIES = ['low', 'normal', 'high'] as const;
export type WorkPriority = (typeof WORK_PRIORITIES)[number];

export const REVIEW_VERDICTS = ['passed', 'changes_requested'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const AUDIT_VERDICTS = ['passed', 'gaps'] as const;
export type AuditVerdict = (typeof AUDIT_VERDICTS)[number];

export const ESCALATION_REASONS = ['stalled', 'blocked', 'thrash'] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

/** The gate of a task that no department reviews: its creator accepts it. */
export const ACCEPTANCE_GATE = 'acceptance';

export const DOD_MAX = 20;
export const TASK_RESULT_MAX = 20_000;
export const WORK_KINDS_MAX = 16;
export const REVIEW_FINDINGS_MAX = 50;
/** Rounds of requested changes a task may go through before it escalates (ADR-0025). */
export const THRASH_ROUNDS = 3;

const goalId = z.string().regex(GOAL_ID_REGEX, 'Expected a goal id');
const initiativeId = z.string().regex(INITIATIVE_ID_REGEX, 'Expected an initiative id');
const taskId = z.string().regex(TASK_ID_REGEX, 'Expected a task id');
const agentId = z.string().regex(AGENT_ID_REGEX, 'Expected an agent id');
const handle = z
  .string()
  .max(64)
  .regex(HANDLE_REGEX, 'Use lowercase letters, digits and single hyphens');
const title = z.string().trim().min(1).max(200);
const text = (max: number) => z.string().trim().min(1).max(max);
const time = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const unique = <T extends z.ZodType<string>>(item: T, max: number, what: string) =>
  z
    .array(item)
    .max(max)
    .refine((items) => new Set(items).size === items.length, `${what} must be unique`);

/** A definition of done: one to twenty checkable criteria. */
export const definitionOfDoneSchema = z.array(text(500)).min(1).max(DOD_MAX);

export const goalSetPayloadSchema = z.strictObject({
  goal: goalId,
  title,
  outcome: text(4000),
  dod: definitionOfDoneSchema,
  priority: z.enum(WORK_PRIORITIES),
  signOffRequired: z.boolean(),
});
export type GoalSetPayload = z.infer<typeof goalSetPayloadSchema>;

export const initiativeCreatedPayloadSchema = z.strictObject({
  initiative: initiativeId,
  goal: goalId,
  title,
  scope: text(4000),
  dod: definitionOfDoneSchema,
  /** A department head. */
  owner: agentId,
});
export type InitiativeCreatedPayload = z.infer<typeof initiativeCreatedPayloadSchema>;

export const taskCreatedPayloadSchema = z.strictObject({
  task: taskId,
  initiative: initiativeId,
  title,
  description: text(8000),
  dod: definitionOfDoneSchema,
  assignee: agentId,
  /** Work kinds, matched against departments' `review_gate.applies_to`. */
  kinds: unique(handle, WORK_KINDS_MAX, 'Kinds'),
  /** The departments that must pass the task, resolved when it was created. Empty means acceptance. */
  gates: unique(handle, WORK_KINDS_MAX, 'Gates').refine(
    (gates) => !gates.includes(ACCEPTANCE_GATE),
    `"${ACCEPTANCE_GATE}" is not a department`,
  ),
  /** When it is due, in epoch milliseconds. */
  due: time.nullable(),
});
export type TaskCreatedPayload = z.infer<typeof taskCreatedPayloadSchema>;

export const taskUpdatedPayloadSchema = z
  .strictObject({
    task: taskId,
    /** The new status, or null to leave it as it is. */
    status: z.enum(['in_progress', 'blocked']).nullable(),
    note: z.string().trim().max(4000),
  })
  .refine((p) => p.status !== null || p.note !== '', 'An update needs a status or a note');
export type TaskUpdatedPayload = z.infer<typeof taskUpdatedPayloadSchema>;

export const taskSubmittedPayloadSchema = z.strictObject({
  task: taskId,
  /** One more than the task's previous round. */
  round: z.int().min(1).max(1000),
  summary: text(2000),
  /** The deliverable, in Markdown, until workspaces exist. */
  result: text(TASK_RESULT_MAX),
});
export type TaskSubmittedPayload = z.infer<typeof taskSubmittedPayloadSchema>;

export const reviewSubmittedPayloadSchema = z
  .strictObject({
    task: taskId,
    round: z.int().min(1).max(1000),
    /** A department, or `acceptance`. */
    gate: handle,
    verdict: z.enum(REVIEW_VERDICTS),
    findings: z.array(text(2000)).max(REVIEW_FINDINGS_MAX),
  })
  .refine(
    (p) => p.verdict === 'passed' || p.findings.length > 0,
    'Requesting changes needs at least one finding',
  );
export type ReviewSubmittedPayload = z.infer<typeof reviewSubmittedPayloadSchema>;

export const workAuditedPayloadSchema = z.strictObject({
  item: z.union([goalId, initiativeId]),
  verdict: z.enum(AUDIT_VERDICTS),
  notes: text(4000),
});
export type WorkAuditedPayload = z.infer<typeof workAuditedPayloadSchema>;

export const goalSignedOffPayloadSchema = z.strictObject({
  goal: goalId,
  approved: z.boolean(),
  note: z.string().trim().max(2000),
});
export type GoalSignedOffPayload = z.infer<typeof goalSignedOffPayloadSchema>;

export const workCancelledPayloadSchema = z.strictObject({
  item: z.union([goalId, initiativeId, taskId]),
  reason: text(1000),
});
export type WorkCancelledPayload = z.infer<typeof workCancelledPayloadSchema>;

export const taskStalledPayloadSchema = z.strictObject({
  task: taskId,
  /** When the task's latest activity was recorded, in epoch milliseconds. */
  since: time,
  level: z.int().min(1).max(100),
});
export type TaskStalledPayload = z.infer<typeof taskStalledPayloadSchema>;

export const taskEscalatedPayloadSchema = z.strictObject({
  task: taskId,
  to: z.union([z.literal('board'), agentId]),
  level: z.int().min(1).max(100),
  reason: z.enum(ESCALATION_REASONS),
});
export type TaskEscalatedPayload = z.infer<typeof taskEscalatedPayloadSchema>;

/** Initiatives one `goal.plan` call may create. */
export const PLAN_INITIATIVES_MAX = 10;

/** A goal, initiative or task named in a tool call: its id, or a unique prefix of it. */
const itemRef = z
  .string()
  .trim()
  .min(8, 'Give the id, or at least 8 characters of it')
  .max(30, 'Expected an id');
/** An agent named in a tool call: "@handle" or "handle". */
const agentRef = z
  .string()
  .trim()
  .min(1)
  .max(65)
  .transform((ref) => ref.replace(/^@/, '').toLowerCase());

/** Arguments of the `goal.plan` tool. Unknown keys are ignored: models add them. */
export const goalPlanArgumentsSchema = z.object({
  goal: itemRef,
  initiatives: z
    .array(
      z.object({
        title,
        scope: text(4000),
        dod: definitionOfDoneSchema,
        /** A department head. */
        owner: agentRef,
      }),
    )
    .min(1)
    .max(PLAN_INITIATIVES_MAX),
});
export type GoalPlanArguments = z.infer<typeof goalPlanArgumentsSchema>;

/** Arguments of the `task.assign` tool. */
export const taskAssignArgumentsSchema = z.object({
  initiative: itemRef,
  title,
  description: text(8000),
  dod: definitionOfDoneSchema,
  assignee: agentRef,
  kinds: z.array(z.string().trim().toLowerCase()).max(WORK_KINDS_MAX).nullish(),
  /** Departments that must review it on top of those whose gates its kinds match. */
  gates: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .transform((gate) => gate.replace(/^#/, '')),
    )
    .max(WORK_KINDS_MAX)
    .nullish(),
  /** A date or date and time, such as 2026-05-01. */
  due: z.string().trim().max(40).nullish(),
});
export type TaskAssignArguments = z.infer<typeof taskAssignArgumentsSchema>;

/** Arguments of the `task.update` tool. */
export const taskUpdateArgumentsSchema = z
  .object({
    task: itemRef,
    status: z.enum(['in_progress', 'blocked']).nullish(),
    note: z.string().trim().max(4000).nullish(),
  })
  .refine((args) => Boolean(args.status || args.note), 'Give a status, a note or both');
export type TaskUpdateArguments = z.infer<typeof taskUpdateArgumentsSchema>;

/** Arguments of the `review.request` tool: the assignee submits the next round. */
export const reviewRequestArgumentsSchema = z.object({
  task: itemRef,
  summary: text(2000),
  result: text(TASK_RESULT_MAX),
});
export type ReviewRequestArguments = z.infer<typeof reviewRequestArgumentsSchema>;

/** Arguments of the `review.submit` tool: a verdict on one gate of the current round. */
export const reviewSubmitArgumentsSchema = z.object({
  task: itemRef,
  /** The gate reviewed; it can be left out when the reviewer has only one left. */
  gate: z
    .string()
    .trim()
    .toLowerCase()
    .transform((gate) => gate.replace(/^#/, ''))
    .nullish(),
  verdict: z.enum(REVIEW_VERDICTS),
  findings: z.array(text(2000)).max(REVIEW_FINDINGS_MAX).nullish(),
});
export type ReviewSubmitArguments = z.infer<typeof reviewSubmitArgumentsSchema>;

/** Arguments of the `work.audit` tool. */
export const workAuditArgumentsSchema = z.object({
  item: itemRef,
  verdict: z.enum(AUDIT_VERDICTS),
  notes: text(4000),
});
export type WorkAuditArguments = z.infer<typeof workAuditArgumentsSchema>;

import { z } from 'zod';
import { TOOL_NAME_REGEX } from './company-files.js';
import { AGENT_ID_REGEX } from './ids.js';

/** Payloads of governance events: budgets, approvals and security rules (ADR-0027). */

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';

/**
 * A budget scope: `company`, `department:<id>`, `agent:<agent id>` or `goal:<goal id>`. Company,
 * department and agent caps are per calendar month in UTC; a goal's covers its whole life.
 */
export const BUDGET_SCOPE_REGEX = new RegExp(
  `^(?:company|department:[a-z][a-z0-9]*(?:-[a-z0-9]+)*|agent:agt_${ULID}|goal:gol_${ULID})$`,
);
export const BUDGET_SCOPE_KINDS = ['company', 'department', 'agent', 'goal'] as const;
export type BudgetScopeKind = (typeof BUDGET_SCOPE_KINDS)[number];

/** Where spend stands against a cap; null when the scope has none. */
export const BUDGET_STATUSES = ['ok', 'warning', 'paused'] as const;
export type BudgetStatus = (typeof BUDGET_STATUSES)[number];

export const DEFAULT_WARN_AT = 0.8;
export const DEFAULT_PAUSE_AT = 1;

export const APPROVAL_ID_REGEX = new RegExp(`^apr_${ULID}$`);
const approvalId = z.string().regex(APPROVAL_ID_REGEX, 'Expected an approval id');

export const budgetSetPayloadSchema = z
  .strictObject({
    scope: z
      .string()
      .max(100)
      .regex(
        BUDGET_SCOPE_REGEX,
        'Expected company, department:<id>, agent:<agent id> or goal:<goal id>',
      ),
    /** Tokens per period (input plus output), or null for no cap. */
    tokens: z.int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    /** Company scope only: the share of every cap at which spend warns. */
    warnAt: z.number().gt(0).lt(1).nullable(),
    /** Company scope only: the share of every cap at which work pauses. */
    pauseAt: z.number().gt(0).max(1).nullable(),
    /** The approval that let the CFO change the company's cap; null otherwise. */
    approval: approvalId.nullable(),
  })
  .refine((p) => (p.scope === 'company') === (p.warnAt !== null && p.pauseAt !== null), {
    message: 'warnAt and pauseAt are set with the company scope, and only with it',
    path: ['warnAt'],
  })
  .refine((p) => p.warnAt === null || p.pauseAt === null || p.warnAt < p.pauseAt, {
    message: 'warnAt must be below pauseAt',
    path: ['warnAt'],
  });
export type BudgetSetPayload = z.infer<typeof budgetSetPayloadSchema>;

export const BUDGET_LEVELS = ['warn', 'pause'] as const;
export type BudgetLevel = (typeof BUDGET_LEVELS)[number];

/** Recorded by the system the first time a scope's spend reaches a level of its cap in a period. */
export const budgetThresholdCrossedPayloadSchema = z.strictObject({
  scope: z.string().max(100).regex(BUDGET_SCOPE_REGEX, 'Expected a budget scope'),
  /** The calendar month (`2027-01`), or `total` for a goal. */
  period: z.string().regex(/^(?:\d{4}-\d{2}|total)$/, 'Expected YYYY-MM or total'),
  level: z.enum(BUDGET_LEVELS),
  spent: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  cap: z.int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type BudgetThresholdCrossedPayload = z.infer<typeof budgetThresholdCrossedPayloadSchema>;

/**
 * What a tool call does, which decides who must approve it at each autonomy level (ADR-0027).
 * Tools are `routine` unless they say otherwise.
 */
export const ACTION_CLASSES = [
  'routine',
  'plan',
  'budget',
  'hire',
  'policy',
  'raise',
  'standards',
  'external',
  'destructive',
] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export const APPROVAL_STATUSES = ['pending', 'approved', 'denied'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const APPROVAL_VERDICTS = ['approved', 'denied'] as const;
export type ApprovalVerdict = (typeof APPROVAL_VERDICTS)[number];

/** An agent may have at most this many approvals pending at once. */
export const APPROVAL_PENDING_MAX = 5;
export const APPROVAL_SUMMARY_MAX = 200;
export const APPROVAL_REASON_MAX = 2000;
export const APPROVAL_NOTE_MAX = 2000;
/** What `rule` says when an agent asks the Board for a decision that is not a tool call. */
export const DECISION_RULE = 'decision';

const reviewer = z.union([
  z.string().regex(AGENT_ID_REGEX, 'Expected an agent id or board'),
  z.literal('board'),
]);

/**
 * An agent asks for an approval: of a tool call it may not make by itself (the tool, its
 * arguments and their class), or of a decision (all three null). Reviewers decide in order; the
 * Board, if it is one, is last.
 */
export const approvalRequestedPayloadSchema = z
  .strictObject({
    approval: approvalId,
    tool: z.string().max(100).regex(TOOL_NAME_REGEX, 'Invalid tool name').nullable(),
    arguments: z.record(z.string(), z.json()).nullable(),
    class: z.enum(ACTION_CLASSES).nullable(),
    summary: z.string().trim().min(1).max(APPROVAL_SUMMARY_MAX),
    reason: z.string().max(APPROVAL_REASON_MAX),
    reviewers: z
      .array(reviewer)
      .min(1)
      .max(5)
      .refine((list) => new Set(list).size === list.length, 'Reviewers must be unique')
      .refine(
        (list) => !list.slice(0, -1).includes('board'),
        'The Board can only be the last reviewer',
      ),
    /** What required the approval: an autonomy level, a security rule, or `decision`. */
    rule: z.string().min(1).max(100),
  })
  .refine(
    (p) => (p.tool === null) === (p.arguments === null) && (p.tool === null) === (p.class === null),
    'tool, arguments and class are all set for an action, and all null for a decision',
  );
export type ApprovalRequestedPayload = z.infer<typeof approvalRequestedPayloadSchema>;

export const approvalDecidedPayloadSchema = z.strictObject({
  approval: approvalId,
  verdict: z.enum(APPROVAL_VERDICTS),
  note: z.string().max(APPROVAL_NOTE_MAX),
});
export type ApprovalDecidedPayload = z.infer<typeof approvalDecidedPayloadSchema>;

/** The approved action ran, as the agent that asked for it, or could no longer run. */
export const approvalExecutedPayloadSchema = z
  .strictObject({
    approval: approvalId,
    ok: z.boolean(),
    error: z.string().max(500).nullable(),
  })
  .refine((p) => p.ok === (p.error === null), 'An error is given when, and only when, it failed');
export type ApprovalExecutedPayload = z.infer<typeof approvalExecutedPayloadSchema>;

/** Arguments of the `approval.request` tool. Unknown keys are ignored: models add them. */
export const approvalRequestArgumentsSchema = z.object({
  /** The decision asked for, in one line. */
  summary: z.string().trim().min(1).max(APPROVAL_SUMMARY_MAX),
  /** Why, and what happens either way. */
  reason: z.string().trim().max(APPROVAL_REASON_MAX).default(''),
});
export type ApprovalRequestArguments = z.infer<typeof approvalRequestArgumentsSchema>;

/** The role of the agent who manages budgets (ADR-0027). */
export const CFO_ROLE = 'cfo';

/** Arguments of the `budget.manage` tool. Unknown keys are ignored: models add them. */
export const budgetManageArgumentsSchema = z.object({
  /** `company`, a department (`#engineering`), an agent (`@handle`) or a goal id. */
  scope: z.string().trim().min(1).max(100),
  /** Tokens per period, or null to remove the cap. */
  tokens: z.int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
});
export type BudgetManageArguments = z.infer<typeof budgetManageArgumentsSchema>;

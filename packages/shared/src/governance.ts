import { z } from 'zod';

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

const approvalId = z.string().regex(new RegExp(`^apr_${ULID}$`), 'Expected an approval id');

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

import { z } from 'zod';
import { OFFICE_ID_REGEX } from './ids.js';
import { MESH_ADDRESSES_MAX, meshAddressSchema } from './mesh.js';

/**
 * Payloads of company and mesh-membership events (docs/DOMAIN-MODEL.md, docs/MESH.md section 5).
 * Payloads are validated when a projection applies an event, not when the ledger stores it, so an
 * invalid payload is recorded as a rejected entry instead of being lost.
 */

export const EVENT_TYPES = {
  companyCreated: 'company.created',
  autonomyChanged: 'autonomy.changed',
  officeEnrolled: 'office.enrolled',
  officeRevoked: 'office.revoked',
  officeRetired: 'office.retired',
  officeAdvertised: 'office.advertised',
  departmentConfigLoaded: 'department.config_loaded',
  agentHired: 'agent.hired',
  agentPaused: 'agent.paused',
  agentResumed: 'agent.resumed',
  agentOffboarded: 'agent.offboarded',
  agentRehomed: 'agent.rehomed',
  messagePosted: 'message.posted',
  agentWoke: 'agent.woke',
  modelCalled: 'model.called',
  toolCalled: 'tool.called',
  toolDenied: 'tool.denied',
  wakeLimitReached: 'wake.limit_reached',
  agentSlept: 'agent.slept',
  triggerDropped: 'trigger.dropped',
  goalSet: 'goal.set',
  initiativeCreated: 'initiative.created',
  taskCreated: 'task.created',
  taskUpdated: 'task.updated',
  taskSubmitted: 'task.submitted',
  reviewSubmitted: 'review.submitted',
  workAudited: 'work.audited',
  goalSignedOff: 'goal.signed_off',
  workCancelled: 'work.cancelled',
  taskStalled: 'task.stalled',
  taskEscalated: 'task.escalated',
  wikiPageWritten: 'wiki.page_written',
  wikiPageReviewed: 'wiki.page_reviewed',
  wikiPageArchived: 'wiki.page_archived',
  knowledgeCandidateProposed: 'knowledge.candidate_proposed',
  knowledgeRejected: 'knowledge.rejected',
  knowledgeReviewRequested: 'knowledge.review_requested',
  knowledgeMarkedStale: 'knowledge.marked_stale',
  questionAsked: 'question.asked',
  questionAnswered: 'question.answered',
  questionEscalated: 'question.escalated',
  budgetSet: 'budget.set',
  budgetThresholdCrossed: 'budget.threshold_crossed',
  approvalRequested: 'approval.requested',
  approvalDecided: 'approval.decided',
  approvalExecuted: 'approval.executed',
  policyRuleAdded: 'policy.rule_added',
  policyRuleRemoved: 'policy.rule_removed',
  fileWritten: 'file.written',
  fileRemoved: 'file.removed',
} as const;

export const AUTONOMY_LEVELS = ['supervised', 'balanced', 'autonomous'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const officeId = z.string().regex(OFFICE_ID_REGEX, 'Expected an office id');
const publicKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected a base64url Ed25519 public key');
const displayName = z.string().trim().min(1).max(120);

export const officeIdentitySchema = z.strictObject({
  office: officeId,
  publicKey,
  name: displayName,
});
export type OfficeIdentity = z.infer<typeof officeIdentitySchema>;

export const companyCreatedPayloadSchema = z.strictObject({
  name: displayName,
  slug: z.string().max(64).regex(SLUG_REGEX, 'Use lowercase letters, digits and single hyphens'),
  template: z.string().min(1).max(120).nullable(),
  autonomy: z.enum(AUTONOMY_LEVELS),
  /** The office that founds the company is its first member. It must be the event's author. */
  foundingOffice: officeIdentitySchema,
});
export type CompanyCreatedPayload = z.infer<typeof companyCreatedPayloadSchema>;

export const autonomyChangedPayloadSchema = z.strictObject({ autonomy: z.enum(AUTONOMY_LEVELS) });
export type AutonomyChangedPayload = z.infer<typeof autonomyChangedPayloadSchema>;

export const officeEnrolledPayloadSchema = officeIdentitySchema;
export type OfficeEnrolledPayload = z.infer<typeof officeEnrolledPayloadSchema>;

export const officeRemovedPayloadSchema = z.strictObject({
  office: officeId,
  reason: z.string().trim().min(1).max(500),
});
export type OfficeRemovedPayload = z.infer<typeof officeRemovedPayloadSchema>;

/** How to reach an office, which only that office records (ADR-0029). */
export const officeAdvertisedPayloadSchema = z.strictObject({
  office: officeId,
  addresses: z.array(meshAddressSchema).max(MESH_ADDRESSES_MAX),
  /** The mesh protocol version it speaks. */
  protocol: z.number().int().positive(),
});
export type OfficeAdvertisedPayload = z.infer<typeof officeAdvertisedPayloadSchema>;

export type PayloadResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Validates an event payload, describing the first problem found. */
export function parsePayload<T extends z.ZodType>(
  schema: T,
  payload: unknown,
): PayloadResult<z.infer<T>> {
  const result = schema.safeParse(payload);
  if (result.success) return { ok: true, value: result.data };
  const issue = result.error.issues[0];
  const path = issue?.path.map(String).join('.');
  return {
    ok: false,
    reason: `Invalid payload${path ? ` at ${path}` : ''}: ${issue?.message ?? 'unknown'}`,
  };
}

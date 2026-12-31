import { z } from 'zod';
import { type Actor, ED25519_PUBLIC_KEY_REGEX, EVENT_ID_REGEX } from './events.js';
import { OFFICE_ID_REGEX } from './ids.js';
import { MESH_ADDRESSES_MAX, meshAddressSchema } from './mesh.js';
import { officeCapabilitiesSchema } from './placement.js';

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
  officeAway: 'office.away',
  boardEnrolled: 'board.enrolled',
  boardRevoked: 'board.revoked',
  protocolRaised: 'protocol.raised',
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
  conflictResolved: 'conflict.resolved',
  conflictEscalated: 'conflict.escalated',
} as const;

/**
 * Event types only the Board records, whatever actor they name (ADR-0030): trust facts, the
 * protocol floor, the company's settings and files, and its departments. Directorate's own writes of company files
 * record hand edits, so they are the Board's too.
 */
export const BOARD_EVENT_TYPES: ReadonlySet<string> = new Set([
  EVENT_TYPES.companyCreated,
  EVENT_TYPES.autonomyChanged,
  EVENT_TYPES.officeEnrolled,
  EVENT_TYPES.officeRevoked,
  EVENT_TYPES.officeRetired,
  EVENT_TYPES.boardEnrolled,
  EVENT_TYPES.boardRevoked,
  EVENT_TYPES.protocolRaised,
  EVENT_TYPES.departmentConfigLoaded,
  EVENT_TYPES.fileWritten,
  EVENT_TYPES.fileRemoved,
]);

/**
 * Whether an entry is the Board's, so must carry a Board key's signature once the company has
 * Board keys (ADR-0030): every entry whose actor is the Board, and every entry of a type only the
 * Board records.
 */
export function needsBoardSignature(event: { readonly type: string; readonly actor: Actor }) {
  return event.actor === 'board' || BOARD_EVENT_TYPES.has(event.type);
}

export const AUTONOMY_LEVELS = ['supervised', 'balanced', 'autonomous'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const officeId = z.string().regex(OFFICE_ID_REGEX, 'Expected an office id');
const publicKey = z
  .string()
  .regex(ED25519_PUBLIC_KEY_REGEX, 'Expected a base64url Ed25519 public key');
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
  /**
   * The founding office's Board key, the company's first Board device, which signs this entry
   * (ADR-0030). Absent in companies made before Board keys.
   */
  boardKey: publicKey.optional(),
});
export type CompanyCreatedPayload = z.infer<typeof companyCreatedPayloadSchema>;

export const autonomyChangedPayloadSchema = z.strictObject({ autonomy: z.enum(AUTONOMY_LEVELS) });
export type AutonomyChangedPayload = z.infer<typeof autonomyChangedPayloadSchema>;

export const officeEnrolledPayloadSchema = officeIdentitySchema;
export type OfficeEnrolledPayload = z.infer<typeof officeEnrolledPayloadSchema>;

/** How many decisions an adoption can exclude. */
export const BOARD_ADOPTION_EXCLUDED_MAX = 1000;

/** Lets an office's Board key act for the Board (ADR-0030). A Board key belongs to one office. */
export const boardEnrolledPayloadSchema = z.strictObject({
  key: publicKey,
  office: officeId,
  name: displayName,
  /**
   * Present when the office that founded a company made before Board keys adopts them with its
   * own key: the Board decisions in its past that the Board did not make, which do not count.
   */
  adoption: z
    .strictObject({
      excluded: z
        .array(z.string().regex(EVENT_ID_REGEX, 'Expected an entry id'))
        .max(BOARD_ADOPTION_EXCLUDED_MAX),
    })
    .optional(),
});
export type BoardEnrolledPayload = z.infer<typeof boardEnrolledPayloadSchema>;

export const boardRevokedPayloadSchema = z.strictObject({ key: publicKey });
export type BoardRevokedPayload = z.infer<typeof boardRevokedPayloadSchema>;

export const officeRemovedPayloadSchema = z.strictObject({
  office: officeId,
  reason: z.string().trim().min(1).max(500),
});
export type OfficeRemovedPayload = z.infer<typeof officeRemovedPayloadSchema>;

/** Why the Overseer reports an office (ADR-0031). */
export const OFFICE_AWAY_REASONS = ['away', 'below_floor'] as const;
export type OfficeAwayReason = (typeof OFFICE_AWAY_REASONS)[number];

/**
 * The Overseer reports that an office with agents homed there is away, or below the protocol floor
 * and so read-only (ADR-0031). It is the evidence the Overseer's moves of those agents cite.
 */
export const officeAwayPayloadSchema = z.strictObject({
  office: officeId,
  /** When the reporting office last heard from it, in ms since the epoch; null if it never had. */
  lastHeard: z.number().int().min(0).nullable(),
  reason: z.enum(OFFICE_AWAY_REASONS),
});
export type OfficeAwayPayload = z.infer<typeof officeAwayPayloadSchema>;

/** How to reach an office, which only that office records (ADR-0029). */
export const officeAdvertisedPayloadSchema = z.strictObject({
  office: officeId,
  addresses: z.array(meshAddressSchema).max(MESH_ADDRESSES_MAX),
  /** The mesh protocol version it speaks. */
  protocol: z.number().int().positive(),
  /** The public half of its Board key, for the Board to grant (ADR-0030). */
  boardKey: publicKey.optional(),
  /** What it can do, which decides where agents may work (ADR-0031). */
  capabilities: officeCapabilitiesSchema.optional(),
});
export type OfficeAdvertisedPayload = z.infer<typeof officeAdvertisedPayloadSchema>;

/**
 * The lowest protocol the company's offices need (ADR-0030). An entry is void if a floor in its
 * causal past is above the protocol its author last advertised there.
 */
export const protocolRaisedPayloadSchema = z.strictObject({
  floor: z.number().int().positive(),
});
export type ProtocolRaisedPayload = z.infer<typeof protocolRaisedPayloadSchema>;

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

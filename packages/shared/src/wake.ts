import { z } from 'zod';
import { MODEL_REF_REGEX, TOOL_NAME_REGEX } from './company-files.js';
import { EVENT_ID_REGEX } from './events.js';
import { SHA256_HEX_REGEX } from './file-events.js';
import { AGENT_ID_REGEX } from './ids.js';
import { MESSAGE_BODY_MAX } from './messaging.js';

/**
 * The wake: one bounded run of an agent's loop, bracketed by `agent.woke` and `agent.slept`
 * (ADR-0023). Prompts and completions are never written to the ledger, only usage.
 */

export const WAKE_ID_REGEX = /^wak_[0-9A-HJKMNP-TV-Z]{26}$/;

export const WAKE_TRIGGERS = [
  'message',
  'mention',
  'manual',
  'work',
  'knowledge',
  'governance',
  'conflict',
] as const;
export type WakeTriggerKind = (typeof WAKE_TRIGGERS)[number];

export const WAKE_OUTCOMES = ['completed', 'limit', 'failed'] as const;
export type WakeOutcome = (typeof WAKE_OUTCOMES)[number];

export const WAKE_LIMITS = ['model_calls', 'tokens', 'time'] as const;
export type WakeLimit = (typeof WAKE_LIMITS)[number];

export const STOP_REASONS = ['end', 'tool_calls', 'max_tokens', 'refused'] as const;

/** At most this many message ids are recorded as read by one wake. */
export const WAKE_READ_MAX = 1000;

/** An item a knowledge notice can be about. */
const KNOWLEDGE_ITEM_REGEX = /^(?:qst|kcd|pag|gol)_[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * An item a governance notice can be about (ADR-0027): an approval, or the
 * `budget.threshold_crossed` entry of a crossing.
 */
const GOVERNANCE_ITEM_REGEX = /^(?:apr_[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{64})$/;

const wakeId = z.string().regex(WAKE_ID_REGEX, 'Expected a wake id');
const knowledgeItem = z
  .string()
  .regex(KNOWLEDGE_ITEM_REGEX, 'Expected a question, candidate, page or goal id');
const governanceItem = z
  .string()
  .regex(GOVERNANCE_ITEM_REGEX, 'Expected an approval id or a budget crossing entry');
const eventId = z.string().regex(EVENT_ID_REGEX, 'Expected an event id');
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const toolName = z.string().max(100).regex(TOOL_NAME_REGEX, 'Invalid tool name');
const shortText = z.string().max(500);

export const agentWokePayloadSchema = z.strictObject({
  wake: wakeId,
  trigger: z
    .strictObject({
      kind: z.enum(WAKE_TRIGGERS),
      /** The message that woke the agent; null for manual, work and knowledge wakes. */
      message: eventId.nullable(),
      /** The work entry that woke the agent, for a work wake (ADR-0025). */
      entry: eventId.optional(),
      /**
       * The question, candidate, page or goal that woke the agent, for a knowledge wake (ADR-0026),
       * the approval, for a governance wake (ADR-0027), or the conflict, the entry that lost, for a
       * conflict wake (ADR-0032).
       */
      item: z.union([knowledgeItem, governanceItem, eventId]).optional(),
    })
    .refine(
      (t) =>
        t.kind === 'work' ? t.entry !== undefined && t.message === null : t.entry === undefined,
      'A work wake names the entry that woke it, and only a work wake does',
    )
    .refine(
      (t) =>
        t.kind === 'knowledge'
          ? t.item !== undefined && KNOWLEDGE_ITEM_REGEX.test(t.item) && t.message === null
          : t.kind === 'governance'
            ? t.item !== undefined && GOVERNANCE_ITEM_REGEX.test(t.item) && t.message === null
            : t.kind === 'conflict'
              ? t.item !== undefined && EVENT_ID_REGEX.test(t.item) && t.message === null
              : t.item === undefined,
      'A knowledge, governance or conflict wake names the item that woke it, and only those do',
    ),
  /** The goal of the work that woke the agent, so spend can be attributed to it (ADR-0027). */
  goal: z
    .string()
    .regex(/^gol_[0-9A-HJKMNP-TV-Z]{26}$/, 'Expected a goal id')
    .nullable()
    .optional(),
});
export type AgentWokePayload = z.infer<typeof agentWokePayloadSchema>;

export const modelCalledPayloadSchema = z.strictObject({
  wake: wakeId,
  model: z.string().max(200).regex(MODEL_REF_REGEX, 'Expected <provider>/<model>'),
  inputTokens: count,
  outputTokens: count,
  latencyMs: count,
  stopReason: z.enum(STOP_REASONS),
  /** Requests the call took, when the provider retried transient failures (ADR-0028). */
  attempts: z.number().int().min(2).max(100).optional(),
});
export type ModelCalledPayload = z.infer<typeof modelCalledPayloadSchema>;

export const toolCalledPayloadSchema = z.strictObject({
  wake: wakeId,
  tool: toolName,
  ok: z.boolean(),
  /** Why the call failed, when it did. */
  error: shortText.nullable(),
});
export type ToolCalledPayload = z.infer<typeof toolCalledPayloadSchema>;

export const toolDeniedPayloadSchema = z.strictObject({
  wake: wakeId,
  /** The name the model asked for; it may not be a valid tool name. */
  tool: z.string().max(100),
  reason: shortText,
});
export type ToolDeniedPayload = z.infer<typeof toolDeniedPayloadSchema>;

export const wakeLimitReachedPayloadSchema = z.strictObject({
  wake: wakeId,
  limit: z.enum(WAKE_LIMITS),
});
export type WakeLimitReachedPayload = z.infer<typeof wakeLimitReachedPayloadSchema>;

export const agentSleptPayloadSchema = z.strictObject({
  wake: wakeId,
  outcome: z.enum(WAKE_OUTCOMES),
  modelCalls: count,
  inputTokens: count,
  outputTokens: count,
  /** The messages the agent saw, now marked read. */
  read: z
    .array(eventId)
    .max(WAKE_READ_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Read ids must be unique'),
  /** Why the wake failed, when it did. */
  error: shortText.nullable(),
  /** The work notices the agent saw, now cleared (ADR-0025). */
  work: z
    .array(eventId)
    .max(WAKE_READ_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Work ids must be unique')
    .optional(),
  /** The knowledge items (questions, candidates, pages, goals) the wake showed (ADR-0026). */
  knowledge: z
    .array(
      z.string().regex(KNOWLEDGE_ITEM_REGEX, 'Expected a question, candidate, page or goal id'),
    )
    .max(WAKE_READ_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Knowledge ids must be unique')
    .optional(),
  /** The items whose governance notices the wake showed, now cleared (ADR-0027). */
  governance: z
    .array(governanceItem)
    .max(WAKE_READ_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Governance items must be unique')
    .optional(),
  /**
   * The conflicts the wake showed its owner, each with what was present as shown (ADR-0032): the
   * owner is woken again only if it changes.
   */
  conflicts: z
    .array(
      z.strictObject({
        conflict: eventId,
        present: z.string().regex(SHA256_HEX_REGEX, 'Expected a SHA-256 hex digest').nullable(),
      }),
    )
    .max(WAKE_READ_MAX)
    .refine(
      (shown) => new Set(shown.map((s) => s.conflict)).size === shown.length,
      'Conflicts must be unique',
    )
    .optional(),
});
export type AgentSleptPayload = z.infer<typeof agentSleptPayloadSchema>;

export const TRIGGER_DROP_REASONS = ['hop_limit', 'rate_limit'] as const;
export type TriggerDropReason = (typeof TRIGGER_DROP_REASONS)[number];

/**
 * A message, work entry, knowledge item, governance item or conflict that would have woken an
 * agent but did not, written by the system.
 */
export const triggerDroppedPayloadSchema = z.strictObject({
  agent: z.string().regex(AGENT_ID_REGEX, 'Expected an agent id'),
  trigger: z.union([
    z.strictObject({ kind: z.enum(['message', 'mention']), message: eventId }),
    z.strictObject({ kind: z.literal('work'), entry: eventId }),
    z.strictObject({ kind: z.literal('knowledge'), item: knowledgeItem }),
    z.strictObject({ kind: z.literal('governance'), item: governanceItem }),
    z.strictObject({ kind: z.literal('conflict'), item: eventId }),
  ]),
  reason: z.enum(TRIGGER_DROP_REASONS),
});
export type TriggerDroppedPayload = z.infer<typeof triggerDroppedPayloadSchema>;

/** Arguments of the `message.send` tool. Unknown keys are ignored: models add them. */
export const messageSendArgumentsSchema = z.object({
  to: z.string().trim().min(1).max(100),
  body: z.string().max(MESSAGE_BODY_MAX),
  /** The message being answered: its id, or a unique prefix of at least 8 characters. */
  reply_to: z
    .string()
    .regex(/^[0-9a-f]{8,64}$/, 'Expected a message id or a prefix of at least 8 characters')
    .nullish(),
});
export type MessageSendArguments = z.infer<typeof messageSendArgumentsSchema>;

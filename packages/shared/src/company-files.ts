import { type Document, isMap, parseDocument, stringify } from 'yaml';
import { z } from 'zod';
import { AUTONOMY_LEVELS, SLUG_REGEX } from './company.js';
import { AGENT_ID_REGEX } from './ids.js';
import { agentPlacementSchema } from './placement.js';

/**
 * Schemas for the files of a company repo and of a company template (docs/ARCHITECTURE.md
 * section 5, ADR-0006, templates/README.md). Keys are snake_case, as written in the files.
 */

export const HANDLE_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MODEL_REF_REGEX = /^[a-z0-9][a-z0-9-]*\/.+$/;
export const TOOL_NAME_REGEX = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

const handle = z
  .string()
  .max(64)
  .regex(HANDLE_REGEX, 'Use lowercase letters, digits and single hyphens');
const displayName = z.string().trim().min(1).max(120);
const description = z.string().trim().min(1).max(2000);
const modelRef = z.string().regex(MODEL_REF_REGEX, 'Expected <provider>/<model>');
const autonomy = z.enum(AUTONOMY_LEVELS);

export const templateManifestSchema = z.strictObject({
  schema: z.literal(1),
  id: handle,
  name: displayName,
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'Expected a version like 1.2.3'),
  description,
});
export type TemplateManifest = z.infer<typeof templateManifestSchema>;

/** `company.yaml` in a template: everything except the identity chosen at creation. */
export const companyDefaultsSchema = z.strictObject({
  schema: z.literal(1),
  autonomy,
  models: z.strictObject({
    default: modelRef,
    directors: modelRef.optional(),
    heads: modelRef.optional(),
    ics: modelRef.optional(),
  }),
  budget: z
    .strictObject({
      tokens_per_month: z.int().positive().nullable(),
      warn_at: z.number().gt(0).lt(1),
      pause_at: z.number().gt(0).max(1),
    })
    .refine((b) => b.warn_at < b.pause_at, {
      message: 'warn_at must be below pause_at',
      path: ['warn_at'],
    }),
  concurrency: z.strictObject({ max_active_agents: z.int().min(1).max(64) }),
  /** Overrides of the agent runtime's loop guards (ADR-0023). Anything left out uses the default. */
  runtime: z
    .strictObject({
      max_model_calls_per_wake: z.int().min(1).max(64).optional(),
      max_tokens_per_wake: z.int().min(1000).max(10_000_000).optional(),
      max_seconds_per_wake: z.int().min(5).max(3600).optional(),
      context_tokens: z.int().min(2000).max(1_000_000).optional(),
      max_hops: z.int().min(1).max(100).optional(),
      max_wakes_per_hour: z.int().min(1).max(10_000).optional(),
      /** Minutes a ready or in-progress task may go without activity before it stalls (ADR-0025). */
      heartbeat_minutes: z.int().min(1).max(10_080).optional(),
    })
    .optional(),
  /** Knowledge settings (ADR-0026). Anything left out uses the default. */
  knowledge: z
    .strictObject({
      /** Minutes an open question waits for an answer before it is passed on. */
      answer_minutes: z.int().min(1).max(10_080).optional(),
      /** Candidates waiting before the curator is asked to review them, at most 10. */
      review_batch: z.int().min(1).max(10).optional(),
      /** Hours the oldest candidate may wait before the curator is asked anyway. */
      review_hours: z.int().min(1).max(8760).optional(),
      /** Days a published page may go without a review or a new revision before it is stale. */
      stale_days: z.int().min(1).max(3650).optional(),
      /** Days of messages that search covers. */
      message_days: z.int().min(1).max(3650).optional(),
      /** Turns on semantic search with this embedding model, such as `ollama/nomic-embed-text`. */
      embedding_model: modelRef.optional(),
      /** Also embeds restricted pages, department and direct questions, and messages. */
      embed_restricted: z.boolean().optional(),
    })
    .optional(),
  /** Where agents work as offices come and go (ADR-0031). Anything left out uses the default. */
  placement: z
    .strictObject({
      /** Minutes an office may go unheard from before it is away. */
      away_minutes: z.int().min(1).max(10_080).optional(),
      /** Minutes after the Overseer reports an office away before it moves the office's agents. */
      fallback_minutes: z.int().min(1).max(10_080).optional(),
    })
    .optional(),
  /** How offices share budgets while apart (ADR-0033). Anything left out uses the default. */
  allowances: z
    .strictObject({
      /** Minutes an office may go unheard from before the others spend only their share. */
      apart_minutes: z.int().min(1).max(10_080).optional(),
    })
    .optional(),
  /** How conflicts are settled (ADR-0032). Anything left out uses the default. */
  conflicts: z
    .strictObject({
      /** Minutes an owner has to resolve a conflict before it waits for the Board too. */
      escalate_minutes: z.int().min(1).max(525_600).optional(),
    })
    .optional(),
});
export type CompanyDefaults = z.infer<typeof companyDefaultsSchema>;

/** Knowledge settings, after company overrides. */
export interface KnowledgeSettings {
  /** Minutes an open question waits for an answer before it is passed on, and between passes. */
  readonly answerMinutes: number;
  /** Candidates waiting before the curator is asked to review them. */
  readonly reviewBatch: number;
  /** Hours the oldest waiting candidate may wait before the curator is asked anyway. */
  readonly reviewHours: number;
  /** Days a published page may go without a review or a new revision before it is stale. */
  readonly staleDays: number;
  /** Days of messages that search covers. */
  readonly messageDays: number;
  /** The embedding model for semantic search, or null for keyword search alone. */
  readonly embeddingModel: string | null;
  /** Whether semantic search may embed what not everyone may read, and messages. */
  readonly embedRestricted: boolean;
}

export const DEFAULT_KNOWLEDGE_SETTINGS: KnowledgeSettings = {
  answerMinutes: 60,
  reviewBatch: 5,
  reviewHours: 24,
  staleDays: 90,
  messageDays: 90,
  embeddingModel: null,
  embedRestricted: false,
};

export function knowledgeSettings(config: CompanyDefaults): KnowledgeSettings {
  const k = config.knowledge ?? {};
  const d = DEFAULT_KNOWLEDGE_SETTINGS;
  return {
    answerMinutes: k.answer_minutes ?? d.answerMinutes,
    reviewBatch: k.review_batch ?? d.reviewBatch,
    reviewHours: k.review_hours ?? d.reviewHours,
    staleDays: k.stale_days ?? d.staleDays,
    messageDays: k.message_days ?? d.messageDays,
    embeddingModel: k.embedding_model ?? d.embeddingModel,
    embedRestricted: k.embed_restricted ?? d.embedRestricted,
  };
}

/** Placement settings, after company overrides (ADR-0031). */
export interface PlacementSettings {
  /** Minutes an office may go unheard from before it is away. */
  readonly awayMinutes: number;
  /** Minutes after the Overseer reports an office away before it moves the office's agents. */
  readonly fallbackMinutes: number;
}

export const DEFAULT_PLACEMENT_SETTINGS: PlacementSettings = {
  awayMinutes: 60,
  fallbackMinutes: 30,
};

export function placementSettings(config: CompanyDefaults): PlacementSettings {
  return {
    awayMinutes: config.placement?.away_minutes ?? DEFAULT_PLACEMENT_SETTINGS.awayMinutes,
    fallbackMinutes:
      config.placement?.fallback_minutes ?? DEFAULT_PLACEMENT_SETTINGS.fallbackMinutes,
  };
}

/** Allowance settings, after company overrides (ADR-0033). */
export interface AllowanceSettings {
  /** Minutes an office may go unheard from before the others spend only their share. */
  readonly apartMinutes: number;
}

export const DEFAULT_ALLOWANCE_SETTINGS: AllowanceSettings = { apartMinutes: 5 };

export function allowanceSettings(config: CompanyDefaults): AllowanceSettings {
  return {
    apartMinutes: config.allowances?.apart_minutes ?? DEFAULT_ALLOWANCE_SETTINGS.apartMinutes,
  };
}

/** Conflict settings, after company overrides (ADR-0032). */
export interface ConflictSettings {
  /** Minutes an owner has to resolve a conflict before it waits for the Board too. */
  readonly escalateMinutes: number;
}

export const DEFAULT_CONFLICT_SETTINGS: ConflictSettings = { escalateMinutes: 1440 };

export function conflictSettings(config: CompanyDefaults): ConflictSettings {
  return {
    escalateMinutes:
      config.conflicts?.escalate_minutes ?? DEFAULT_CONFLICT_SETTINGS.escalateMinutes,
  };
}

/** The agent runtime's loop guards, after company overrides. */
export interface RuntimeLimits {
  readonly maxModelCallsPerWake: number;
  readonly maxTokensPerWake: number;
  readonly maxSecondsPerWake: number;
  /** Input token budget for the context of each model call. */
  readonly contextTokens: number;
  /** Messages with at least this many hops wake no one. */
  readonly maxHops: number;
  readonly maxWakesPerHour: number;
  readonly maxActiveAgents: number;
  /** Minutes without activity before a task stalls, and between its escalations. */
  readonly heartbeatMinutes: number;
}

export const DEFAULT_RUNTIME_LIMITS: Omit<RuntimeLimits, 'maxActiveAgents'> = {
  maxModelCallsPerWake: 8,
  maxTokensPerWake: 32_000,
  maxSecondsPerWake: 120,
  contextTokens: 12_000,
  maxHops: 6,
  maxWakesPerHour: 30,
  heartbeatMinutes: 60,
};

export function runtimeLimits(config: CompanyDefaults): RuntimeLimits {
  const r = config.runtime ?? {};
  const d = DEFAULT_RUNTIME_LIMITS;
  return {
    maxModelCallsPerWake: r.max_model_calls_per_wake ?? d.maxModelCallsPerWake,
    maxTokensPerWake: r.max_tokens_per_wake ?? d.maxTokensPerWake,
    maxSecondsPerWake: r.max_seconds_per_wake ?? d.maxSecondsPerWake,
    contextTokens: r.context_tokens ?? d.contextTokens,
    maxHops: r.max_hops ?? d.maxHops,
    maxWakesPerHour: r.max_wakes_per_hour ?? d.maxWakesPerHour,
    maxActiveAgents: config.concurrency.max_active_agents,
    heartbeatMinutes: r.heartbeat_minutes ?? d.heartbeatMinutes,
  };
}

/** `company.yaml` in a company repo. */
export const companyConfigSchema = companyDefaultsSchema.extend({
  name: displayName,
  slug: z.string().max(64).regex(SLUG_REGEX, 'Use lowercase letters, digits and single hyphens'),
  template: handle.nullable(),
});
export type CompanyConfig = z.infer<typeof companyConfigSchema>;

export const departmentConfigSchema = z.strictObject({
  schema: z.literal(1),
  id: handle,
  name: displayName,
  description,
  /** Handle of the tier 2 agent who heads the department. */
  head: handle,
  /** Handle of the director the department reports to. */
  sponsor: handle,
  review_gate: z
    .strictObject({
      checks: z.array(z.string().trim().min(1).max(500)).min(1),
      applies_to: z.array(handle).min(1),
    })
    .nullable(),
  autonomy_override: autonomy.optional(),
});
export type DepartmentConfig = z.infer<typeof departmentConfigSchema>;

export const AGENT_TIERS = [1, 2, 3] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];

export const agentFrontmatterSchema = z.strictObject({
  /** Assigned when the company is created or the agent is hired; absent in templates. */
  id: z.string().regex(AGENT_ID_REGEX, 'Expected an agent id').optional(),
  handle,
  name: displayName,
  role: handle,
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  department: handle.nullable(),
  reports_to: z.union([z.literal('board'), handle]),
  model: modelRef.optional(),
  tools: z.array(z.string().regex(TOOL_NAME_REGEX, 'Invalid tool name')).default([]),
  skills: z.array(z.string().trim().min(1)).default([]),
  autonomy_override: autonomy.optional(),
  /** Where the agent may work (ADR-0031). */
  placement: agentPlacementSchema.optional(),
});
export type AgentFrontmatter = z.infer<typeof agentFrontmatterSchema>;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** A validation schema, so packages that do not depend on zod can name one. */
export type Schema<T = unknown> = z.ZodType<T>;

/** Parses one YAML document, reporting the first error with its line. */
export function parseYaml(text: string): ParseResult<unknown> {
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  const error = doc.errors[0];
  if (error)
    return {
      ok: false,
      reason: (error.message.split('\n')[0] ?? 'Invalid YAML').replace(/:$/, ''),
    };
  return { ok: true, value: doc.toJS() };
}

/** Writes a value as a YAML document, keeping the order of its keys. */
export function stringifyYaml(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}

/** Validates data against a schema, naming the first problem's field. */
export function validate<T extends z.ZodType>(schema: T, data: unknown): ParseResult<z.infer<T>> {
  const result = schema.safeParse(data);
  if (result.success) return { ok: true, value: result.data };
  const issue = result.error.issues[0];
  const path = issue?.path.map(String).join('.');
  return { ok: false, reason: `${path ? `${path}: ` : ''}${issue?.message ?? 'Invalid'}` };
}

/** Splits a markdown file into its YAML frontmatter and body. Returns null if it has none. */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  return { frontmatter: match[1] ?? '', body: text.slice(match[0].length) };
}

/**
 * Sets the value at a path of keys in a YAML document, creating the mappings on the way, or deletes
 * it when the value is undefined. Comments and formatting elsewhere are kept.
 */
export function setYamlIn(text: string, path: readonly string[], value: unknown): string {
  const doc: Document = parseDocument(text);
  if (doc.contents !== null && !isMap(doc.contents)) throw new TypeError('Expected a YAML mapping');
  if (value === undefined) {
    if (!doc.hasIn(path)) return text;
    doc.deleteIn(path);
  } else {
    doc.setIn(path, value);
  }
  return doc.toString();
}

/**
 * Adds keys to a YAML mapping at a position, keeping comments and formatting elsewhere. Existing
 * keys with the same names are replaced in place.
 */
export function insertYamlKeys(
  text: string,
  entries: Readonly<Record<string, unknown>>,
  at = 0,
): string {
  const doc: Document = parseDocument(text);
  const map: unknown = doc.contents;
  if (!isMap(map)) throw new TypeError('Expected a YAML mapping');
  let index = Math.max(0, Math.min(at, map.items.length));
  for (const [key, value] of Object.entries(entries)) {
    if (map.has(key)) {
      map.set(key, value);
    } else {
      map.items.splice(index, 0, doc.createPair(key, value));
      index++;
    }
  }
  return doc.toString();
}

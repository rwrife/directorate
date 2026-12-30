import { type Document, isMap, parseDocument } from 'yaml';
import { z } from 'zod';
import { AUTONOMY_LEVELS, SLUG_REGEX } from './company.js';

/**
 * Schemas for the files of a company repo and of a company template (docs/ARCHITECTURE.md
 * section 5, ADR-0006, templates/README.md). Keys are snake_case, as written in the files.
 */

export const HANDLE_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MODEL_REF_REGEX = /^[a-z0-9][a-z0-9-]*\/.+$/;
export const TOOL_NAME_REGEX = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const AGENT_ID_REGEX = /^agt_[0-9A-HJKMNP-TV-Z]{26}$/;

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
});
export type CompanyDefaults = z.infer<typeof companyDefaultsSchema>;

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

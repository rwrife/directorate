import { z } from 'zod';

/**
 * What an office can do, and where an agent may work (ADR-0031). Offices advertise their
 * capabilities in `office.advertised`; an agent file's `placement` block requires, prefers or pins
 * them.
 */

/** The part of a model reference before the slash. */
export const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9-]*$/;

/** The programs an office looks for on its `PATH` and advertises when it finds them. */
export const OFFICE_TOOLS = [
  'git',
  'docker',
  'node',
  'python',
  'go',
  'cargo',
  'dotnet',
  'java',
  'xcodebuild',
  'gh',
] as const;

export const LABEL_KEY_REGEX = /^[a-z0-9][a-z0-9_.-]*$/;
export const LABELS_MAX = 32;

const labelKey = z
  .string()
  .max(64)
  .regex(LABEL_KEY_REGEX, 'Use lowercase letters, digits, dots, hyphens and underscores');
const labelValue = z.string().trim().min(1).max(200);
const fewLabels = (labels: Record<string, string>) => Object.keys(labels).length <= LABELS_MAX;
const tooMany = `At most ${LABELS_MAX} labels`;
const program = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._+-]*$/, 'Expected a program name, such as docker');
/** An operating system or architecture as Node names it, such as linux, darwin, win32 or arm64. */
const platform = z
  .string()
  .max(32)
  .regex(/^[a-z0-9_]+$/, 'Expected a name such as linux, darwin, win32, x64 or arm64');

/** Labels as the ledger holds them. */
export const labelsSchema = z.record(labelKey, labelValue).refine(fewLabels, tooMany);

/** Labels as written in YAML, where `gpu: true` is a boolean: any scalar, kept as text. */
const writtenLabels = z
  .record(
    labelKey,
    z.union([z.string(), z.number(), z.boolean()]).transform(String).pipe(labelValue),
  )
  .refine(fewLabels, tooMany);

/** What an office says it can do, in its `office.advertised` (ADR-0031). */
export const officeCapabilitiesSchema = z.strictObject({
  os: platform,
  arch: platform,
  /** The model providers it serves. */
  providers: z.array(z.string().max(64).regex(PROVIDER_ID_REGEX)).max(64),
  /** Which of `OFFICE_TOOLS` it found on its `PATH`. */
  tools: z.array(program).max(64),
  /** `office.labels` in its `config.yaml`. */
  labels: labelsSchema,
});
export type OfficeCapabilities = z.infer<typeof officeCapabilitiesSchema>;

/** `placement` in an agent file: where it may work, which the Board decides (ADR-0031). */
export const agentPlacementSchema = z.strictObject({
  /** An office must meet all of these to host the agent. */
  requires: z
    .strictObject({
      os: platform.optional(),
      arch: platform.optional(),
      tools: z.array(program).max(32).optional(),
      labels: writtenLabels.optional(),
    })
    .optional(),
  /** Among the offices that can host it, the Overseer favors those with more of these. */
  prefers: z.strictObject({ labels: writtenLabels.optional() }).optional(),
  /** The only office it may work from, by name or id. */
  pin: z.string().trim().min(1).max(120).optional(),
});
export type AgentPlacement = z.infer<typeof agentPlacementSchema>;

/** `office` in `config.yaml`: what this machine says about itself (ADR-0031). */
export const officeConfigSchema = z.strictObject({
  labels: writtenLabels.default({}),
});
export type OfficeConfig = z.infer<typeof officeConfigSchema>;

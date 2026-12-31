import { z } from 'zod';
import { type ParseResult, parseYaml, validate } from './company-files.js';
import { meshConfigSchema } from './mesh.js';
import { officeConfigSchema, PROVIDER_ID_REGEX } from './placement.js';

/**
 * Per-install configuration, `<home>/config.yaml` (ADR-0024). It describes this machine, such as
 * the model providers it can reach, so it never lives in a company repo. API keys are not stored
 * here: a provider names the environment variable that holds its key.
 */

export const INSTALL_CONFIG_FILE = 'config.yaml';

/** Providers every daemon has, whose ids the config cannot reuse. */
export const BUILT_IN_PROVIDERS = ['mock'] as const;

export const PROVIDER_KINDS = ['openai-compatible'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const providerConfigSchema = z.strictObject({
  kind: z.enum(PROVIDER_KINDS),
  base_url: z.url({ protocol: /^https?$/, error: 'Expected an http or https URL' }),
  /** The environment variable holding the API key. Omit for servers that need none. */
  api_key_env: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Expected an environment variable name')
    .optional(),
  /**
   * Spaces this provider's requests out to at most this many a minute, for every company on this
   * machine, to stay under a hosted rate limit (ADR-0028).
   */
  requests_per_minute: z.number().int().min(1).max(100_000).optional(),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const installConfigSchema = z.strictObject({
  schema: z.literal(1),
  providers: z
    .record(z.string(), providerConfigSchema)
    .default({})
    .superRefine((providers, ctx) => {
      for (const id of Object.keys(providers)) {
        if (!PROVIDER_ID_REGEX.test(id)) {
          ctx.addIssue({
            code: 'custom',
            path: [id],
            message: 'Use lowercase letters, digits and hyphens',
          });
        } else if ((BUILT_IN_PROVIDERS as readonly string[]).includes(id)) {
          ctx.addIssue({ code: 'custom', path: [id], message: 'This provider is built in' });
        }
      }
    }),
  /** Offices of the same company reaching each other (ADR-0029). Read when the daemon starts. */
  mesh: meshConfigSchema.optional(),
  /** What this office says about itself to the company's other offices (ADR-0031). */
  office: officeConfigSchema.optional(),
});
export type InstallConfig = z.infer<typeof installConfigSchema>;

export const DEFAULT_INSTALL_CONFIG: InstallConfig = { schema: 1, providers: {} };

/** Parses `config.yaml`. An empty file is the default configuration. */
export function parseInstallConfig(text: string): ParseResult<InstallConfig> {
  if (text.trim() === '') return { ok: true, value: DEFAULT_INSTALL_CONFIG };
  const yaml = parseYaml(text);
  if (!yaml.ok) return yaml;
  return validate(installConfigSchema, yaml.value);
}

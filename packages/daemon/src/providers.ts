import { readFile } from 'node:fs/promises';
import { ModelRouter } from '@directorate/core';
import { createDemoProvider, OpenAICompatibleProvider } from '@directorate/providers';
import {
  DEFAULT_INSTALL_CONFIG,
  type InstallConfig,
  parseInstallConfig,
} from '@directorate/shared';
import type { Logger } from './logger.js';

/** Reads `<home>/config.yaml` (ADR-0024). A missing file is the default configuration. */
export async function loadInstallConfig(path: string): Promise<InstallConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_INSTALL_CONFIG;
    throw error;
  }
  const parsed = parseInstallConfig(text);
  if (!parsed.ok) throw new Error(`${path} is invalid: ${parsed.reason}`);
  return parsed.value;
}

/**
 * Every model this office can use: the built-in `mock` provider, which runs the offline demo for
 * `mock/scripted`, and each configured provider. API keys come from the environment.
 */
export function createModelRouter(
  config: InstallConfig,
  options: { logger: Logger; env?: NodeJS.ProcessEnv },
): ModelRouter {
  const env = options.env ?? process.env;
  const router = new ModelRouter([createDemoProvider()]);
  for (const [id, provider] of Object.entries(config.providers)) {
    let apiKey: string | undefined;
    if (provider.api_key_env) {
      apiKey = env[provider.api_key_env]?.trim() || undefined;
      if (!apiKey) {
        options.logger.warn(
          'A model provider has no API key: its environment variable is not set',
          {
            provider: id,
            env: provider.api_key_env,
          },
        );
      }
    }
    router.register(
      new OpenAICompatibleProvider({
        id,
        baseUrl: provider.base_url,
        apiKey,
        requestsPerMinute: provider.requests_per_minute,
      }),
    );
  }
  return router;
}

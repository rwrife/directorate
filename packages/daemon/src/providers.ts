import { unwatchFile, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { ModelProviderError, ModelRouter } from '@directorate/core';
import { createDemoProvider, OpenAICompatibleProvider } from '@directorate/providers';
import {
  DEFAULT_INSTALL_CONFIG,
  type InstallConfig,
  MODEL_REF_REGEX,
  type ProviderInfo,
  type ProviderTestResult,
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
  const router = new ModelRouter([createDemoProvider()]);
  for (const provider of configuredProviders(config, options)) router.register(provider);
  return router;
}

function configuredProviders(
  config: InstallConfig,
  options: { logger: Logger; env?: NodeJS.ProcessEnv },
): OpenAICompatibleProvider[] {
  const env = options.env ?? process.env;
  return Object.entries(config.providers).map(([id, provider]) => {
    const apiKey = keyOf(provider.api_key_env, env);
    if (provider.api_key_env && !apiKey) {
      options.logger.warn('A model provider has no API key: its environment variable is not set', {
        provider: id,
        env: provider.api_key_env,
      });
    }
    return new OpenAICompatibleProvider({
      id,
      baseUrl: provider.base_url,
      apiKey,
      requestsPerMinute: provider.requests_per_minute,
    });
  });
}

function keyOf(name: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  return name ? env[name]?.trim() || undefined : undefined;
}

/** How long a provider test may take, retries included. */
const TEST_TIMEOUT_MS = 90_000;

/**
 * The daemon's model providers (ADR-0028): the router every company uses, reloaded from
 * `config.yaml` when it changes, so providers can be added and removed without a restart. A file
 * that becomes invalid is reported and the last good providers are kept.
 */
export class ProviderHost {
  readonly router: ModelRouter;
  readonly #path: string;
  readonly #logger: Logger;
  readonly #env: NodeJS.ProcessEnv;
  #config: InstallConfig;
  #problem: string | null = null;
  #reloading: Promise<void> = Promise.resolve();
  #watching = false;
  readonly #listeners: (() => void)[] = [];

  private constructor(
    path: string,
    config: InstallConfig,
    options: { logger: Logger; env?: NodeJS.ProcessEnv },
  ) {
    this.#path = path;
    this.#config = config;
    this.#logger = options.logger;
    this.#env = options.env ?? process.env;
    this.router = createModelRouter(config, { logger: this.#logger, env: this.#env });
  }

  /** Loads `config.yaml`; an invalid file stops the daemon from starting. */
  static async open(
    path: string,
    options: { logger: Logger; env?: NodeJS.ProcessEnv },
  ): Promise<ProviderHost> {
    return new ProviderHost(path, await loadInstallConfig(path), options);
  }

  /** Why the file as it is now could not be loaded, or null. */
  get problem(): string | null {
    return this.#problem;
  }

  /** The configuration last loaded. */
  get config(): InstallConfig {
    return this.#config;
  }

  /** Calls `listener` after each reload that changed the configuration. */
  onReload(listener: () => void): void {
    this.#listeners.push(listener);
  }

  list(): ProviderInfo[] {
    return [
      {
        id: 'mock',
        kind: 'built-in',
        baseUrl: null,
        apiKeyEnv: null,
        keySet: true,
        requestsPerMinute: null,
      },
      ...Object.entries(this.#config.providers).map(([id, provider]) => ({
        id,
        kind: provider.kind,
        baseUrl: provider.base_url,
        apiKeyEnv: provider.api_key_env ?? null,
        keySet: !provider.api_key_env || keyOf(provider.api_key_env, this.#env) !== undefined,
        requestsPerMinute: provider.requests_per_minute ?? null,
      })),
    ];
  }

  /** Reads `config.yaml` again and swaps in its providers, one reload at a time. */
  reload(): Promise<void> {
    this.#reloading = this.#reloading.then(() => this.#reload());
    return this.#reloading;
  }

  async #reload(): Promise<void> {
    let config: InstallConfig;
    try {
      config = await loadInstallConfig(this.#path);
    } catch (error) {
      const problem = (error as Error).message;
      if (problem !== this.#problem) {
        this.#logger.error('Could not reload the model providers; keeping the last good ones', {
          problem,
        });
      }
      this.#problem = problem;
      return;
    }
    this.#problem = null;
    if (JSON.stringify(config) === JSON.stringify(this.#config)) return;
    for (const id of Object.keys(this.#config.providers)) this.router.unregister(id);
    for (const provider of configuredProviders(config, { logger: this.#logger, env: this.#env })) {
      this.router.register(provider);
    }
    this.#config = config;
    this.#logger.info('Model providers reloaded', { providers: this.router.providers });
    for (const listener of this.#listeners) listener();
  }

  /** Reloads whenever `config.yaml` changes, checking every `intervalMs`. */
  watch(intervalMs = 1_000): void {
    if (this.#watching) return;
    this.#watching = true;
    watchFile(this.#path, { interval: intervalMs, persistent: false }, (current, previous) => {
      if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) {
        void this.reload();
      }
    });
  }

  close(): void {
    if (this.#watching) unwatchFile(this.#path);
    this.#watching = false;
  }

  /** Sends one short completion to a provider's model and reports how it went. */
  async test(id: string, model: string): Promise<ProviderTestResult> {
    const ref = `${id}/${model}`;
    const info = this.list().find((p) => p.id === id);
    if (!info) {
      return { ok: false, model: ref, reason: `There is no provider "${id}"` };
    }
    if (!MODEL_REF_REGEX.test(ref)) {
      return { ok: false, model: ref, reason: `"${ref}" is not a model reference` };
    }
    if (!info.keySet) {
      return {
        ok: false,
        model: ref,
        reason: `${info.apiKeyEnv} is not set in the daemon's environment; set it and restart the daemon`,
      };
    }
    try {
      const response = await this.router.complete({
        model: ref,
        messages: [
          { role: 'system', content: 'You are checking that a connection works.' },
          { role: 'user', content: 'Reply with one word: ready.' },
        ],
        metadata: { purpose: 'provider-test' },
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      return {
        ok: true,
        model: ref,
        answer: response.message.content.trim().slice(0, 200),
        latencyMs: Math.round(response.latencyMs),
        attempts: response.attempts ?? 1,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      };
    } catch (error) {
      const reason =
        error instanceof ModelProviderError && error.kind === 'aborted'
          ? `No answer within ${TEST_TIMEOUT_MS / 1000} seconds`
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false, model: ref, reason };
    }
  }
}

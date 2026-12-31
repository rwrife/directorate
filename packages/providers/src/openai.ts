import {
  type ChatMessage,
  type EmbeddingRequest,
  type EmbeddingResponse,
  estimateRequestTokens,
  estimateTokens,
  type ModelProvider,
  ModelProviderError,
  type ModelRequest,
  type ModelResponse,
  parseModelRef,
  type StopReason,
  type ToolCall,
} from '@directorate/core';
import type { JsonValue } from '@directorate/shared';

/**
 * Talks to any server with the OpenAI chat completions API (ADR-0024): OpenAI itself, and local or
 * self-hosted servers such as Ollama, LM Studio, llama.cpp and vLLM. Servers differ, so parsing is
 * tolerant: missing usage is estimated, and a server without tool support simply answers in text.
 * The embeddings API serves semantic search (ADR-0026). Transient failures are retried with backoff,
 * and requests can be paced to a provider's rate limit (ADR-0028).
 */

/** How transient failures (HTTP 408, 409, 429 and 5xx, and network errors) are retried. */
export interface RetryPolicy {
  /** Retries after the first attempt. */
  readonly retries: number;
  /** The first backoff, doubled for each retry and jittered. */
  readonly baseDelayMs: number;
  /** No retry starts later than this after the first attempt. */
  readonly maxTotalMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  retries: 4,
  baseDelayMs: 1_000,
  maxTotalMs: 60_000,
};

/** Time for retries and pacing; a port so tests need not wait. */
export interface ProviderTimers {
  now(): number;
  /** Resolves after `ms`, or rejects as soon as the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realTimers: ProviderTimers = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export interface OpenAICompatibleOptions {
  /** Provider id used in model references, such as `openai` in `openai/gpt-4o-mini`. */
  readonly id: string;
  /** Up to and including the API version, such as `https://api.openai.com/v1`. */
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  /** Spaces requests out to at most this many a minute, across everything using this provider. */
  readonly requestsPerMinute?: number | undefined;
  readonly retry?: Partial<RetryPolicy>;
  /** For tests. */
  readonly fetch?: typeof fetch;
  /** For tests. */
  readonly timers?: ProviderTimers;
}

/** Function names may only use letters, digits, `_` and `-`, up to 64 characters. */
const FUNCTION_NAME_MAX = 64;

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #retry: RetryPolicy;
  readonly #timers: ProviderTimers;
  /** Spacing between requests, when paced. */
  readonly #intervalMs: number;
  /** When the next paced request may start. */
  #nextSlot = Number.NEGATIVE_INFINITY;

  constructor(options: OpenAICompatibleOptions) {
    this.id = options.id;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? fetch;
    this.#retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.#timers = options.timers ?? realTimers;
    const rpm = options.requestsPerMinute;
    this.#intervalMs = rpm && rpm > 0 ? 60_000 / rpm : 0;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const model = this.#model(request);
    const names = functionNames(request);
    const body = {
      model,
      messages: request.messages.map((m) => toWire(m, names.encode)),
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: 'function',
              function: {
                name: names.encode(tool.name),
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }
        : {}),
      ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };

    const { parsed, latencyMs, attempts } = await this.#post('chat/completions', body, request);
    const choice = (parsed as { choices?: unknown[] }).choices?.[0] as WireChoice | undefined;
    const message = choice?.message;
    if (!message || typeof message !== 'object') {
      throw new ModelProviderError('unavailable', 'The server answered without a message');
    }
    const content = contentText(message.content);
    const toolCalls: ToolCall[] = (Array.isArray(message.tool_calls) ? message.tool_calls : [])
      .filter((call) => typeof call?.function?.name === 'string')
      .map((call, i) => ({
        id: typeof call.id === 'string' && call.id ? call.id : `call_${i}`,
        name: names.decode(call.function?.name as string),
        arguments: parseArguments(call.function?.arguments),
      }));
    const usage = (parsed as { usage?: WireUsage }).usage;
    const outputEstimate =
      estimateTokens(content) +
      (toolCalls.length > 0 ? estimateTokens(JSON.stringify(toolCalls)) : 0);
    return {
      model: request.model,
      message: { content, toolCalls },
      stopReason: stopReason(choice?.finish_reason, toolCalls.length > 0),
      usage: {
        inputTokens: count(usage?.prompt_tokens) ?? estimateRequestTokens(request),
        outputTokens: count(usage?.completion_tokens) ?? outputEstimate,
      },
      latencyMs,
      ...(attempts > 1 ? { attempts } : {}),
    };
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    const model = this.#model(request);
    if (request.input.length === 0) {
      return { model: request.model, vectors: [], usage: { inputTokens: 0 }, latencyMs: 0 };
    }
    const { parsed, latencyMs } = await this.#post(
      'embeddings',
      { model, input: request.input },
      request,
    );
    const data = (parsed as { data?: unknown }).data;
    if (!Array.isArray(data) || data.length !== request.input.length) {
      throw new ModelProviderError(
        'unavailable',
        `The server answered with ${Array.isArray(data) ? data.length : 'no'} embeddings for ${request.input.length} texts`,
      );
    }
    const vectors: Float32Array[] = new Array(request.input.length);
    for (const [position, item] of (data as WireEmbedding[]).entries()) {
      const index = typeof item?.index === 'number' ? item.index : position;
      const embedding = item?.embedding;
      if (
        !Array.isArray(embedding) ||
        embedding.length === 0 ||
        !embedding.every((x) => typeof x === 'number' && Number.isFinite(x)) ||
        !(index >= 0 && index < vectors.length) ||
        vectors[index]
      ) {
        throw new ModelProviderError('unavailable', 'The server answered with a bad embedding');
      }
      vectors[index] = Float32Array.from(embedding as number[]);
    }
    const length = vectors[0]?.length;
    if (vectors.some((v) => v.length !== length)) {
      throw new ModelProviderError(
        'unavailable',
        'The server answered with embeddings of different lengths',
      );
    }
    const usage = (parsed as { usage?: WireUsage }).usage;
    return {
      model: request.model,
      vectors,
      usage: {
        inputTokens:
          count(usage?.prompt_tokens) ??
          request.input.reduce((sum, text) => sum + estimateTokens(text), 0),
      },
      latencyMs,
    };
  }

  /** The model name after the provider id, checking the reference names this provider. */
  #model(request: { readonly model: string; readonly signal?: AbortSignal }): string {
    if (request.signal?.aborted) throw new ModelProviderError('aborted', 'The request was aborted');
    const { provider, model } = parseModelRef(request.model);
    if (provider !== this.id) {
      throw new ModelProviderError(
        'unknown_model',
        `Provider "${this.id}" cannot serve "${request.model}"`,
      );
    }
    return model;
  }

  /**
   * Posts JSON to an endpoint under the base URL and parses the JSON answer, pacing each attempt and
   * retrying transient failures.
   */
  async #post(
    path: string,
    body: unknown,
    request: { readonly model: string; readonly signal?: AbortSignal },
  ): Promise<{ parsed: unknown; latencyMs: number; attempts: number }> {
    const first = this.#timers.now();
    for (let attempt = 1; ; attempt++) {
      if (this.#intervalMs > 0) await this.#pace(request.signal);
      const result = await this.#attempt(path, body, request);
      if (result.ok)
        return { parsed: result.parsed, latencyMs: result.latencyMs, attempts: attempt };
      const wait = this.#retryWait(result, attempt, first);
      if (wait === null) {
        if (attempt === 1) throw result.error;
        throw new ModelProviderError(
          result.error.kind,
          `${result.error.message} (after ${attempt} attempts)`,
        );
      }
      await this.#sleep(wait, request.signal);
    }
  }

  /** How long to wait before retrying a failure, or null to give up. */
  #retryWait(failure: Failure, attempt: number, first: number): number | null {
    if (!failure.transient || attempt > this.#retry.retries) return null;
    const backoff = this.#retry.baseDelayMs * 2 ** (attempt - 1);
    const wait = failure.retryAfterMs ?? backoff / 2 + (Math.random() * backoff) / 2;
    if (this.#timers.now() + wait - first > this.#retry.maxTotalMs) return null;
    return wait;
  }

  /** Waits for this provider's next request slot, when paced. */
  async #pace(signal: AbortSignal | undefined): Promise<void> {
    const now = this.#timers.now();
    const slot = Math.max(now, this.#nextSlot);
    this.#nextSlot = slot + this.#intervalMs;
    if (slot > now) await this.#sleep(slot - now, signal);
  }

  async #sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    try {
      await this.#timers.sleep(ms, signal);
    } catch {
      throw new ModelProviderError('aborted', 'The request was aborted');
    }
  }

  /** One request. */
  async #attempt(
    path: string,
    body: unknown,
    request: { readonly model: string; readonly signal?: AbortSignal },
  ): Promise<{ ok: true; parsed: unknown; latencyMs: number } | Failure> {
    if (request.signal?.aborted) throw new ModelProviderError('aborted', 'The request was aborted');
    const endpoint = `${this.#baseUrl}/${path}`;
    const started = performance.now();
    let response: Response;
    try {
      response = await this.#fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(this.#apiKey ? { authorization: `Bearer ${this.#apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      if (request.signal?.aborted)
        throw new ModelProviderError('aborted', 'The request was aborted');
      return transient(
        new ModelProviderError(
          'unavailable',
          `Could not reach ${endpoint}: ${networkReason(error)}`,
        ),
      );
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (request.signal?.aborted)
        throw new ModelProviderError('aborted', 'The request was aborted');
      return transient(
        new ModelProviderError(
          'unavailable',
          `The answer was cut off: ${(error as Error).message}`,
        ),
      );
    }
    const latencyMs = performance.now() - started;
    if (!response.ok) {
      const error = httpError(response.status, text, request.model);
      if (!TRANSIENT_STATUS(response.status)) throw error;
      return transient(error, retryAfter(response.headers));
    }
    try {
      return { ok: true, parsed: JSON.parse(text), latencyMs };
    } catch {
      // A whole answer that is not JSON comes from something other than the API, such as a wrong
      // base URL or a retired service, so asking again would not help.
      const type = response.headers.get('content-type') ?? 'no content type';
      const sample = text.trim().replace(/\s+/g, ' ').slice(0, 100);
      throw new ModelProviderError(
        'unavailable',
        `The server answered with something not JSON (HTTP ${response.status}, ${type})${sample ? `: ${sample}` : ''}; check the provider's base_url`,
        false,
      );
    }
  }
}

/** A failed attempt that may be retried. */
interface Failure {
  readonly ok: false;
  readonly error: ModelProviderError;
  readonly transient: true;
  /** How long the server asked to wait, if it did. */
  readonly retryAfterMs: number | null;
}

function transient(error: ModelProviderError, retryAfterMs: number | null = null): Failure {
  return { ok: false, error, transient: true, retryAfterMs };
}

const TRANSIENT_STATUS = (status: number) =>
  status === 408 || status === 409 || status === 429 || status >= 500;

/** `retry-after-ms`, as OpenAI and Azure send, or `Retry-After` in seconds or as a date. */
export function retryAfter(headers: Headers, now = Date.now()): number | null {
  const ms = Number(headers.get('retry-after-ms') ?? Number.NaN);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = headers.get('retry-after')?.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

interface WireEmbedding {
  index?: unknown;
  embedding?: unknown;
}

interface WireToolCall {
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

interface WireChoice {
  finish_reason?: unknown;
  message?: { content?: unknown; tool_calls?: WireToolCall[] };
}

interface WireUsage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
}

function toWire(message: ChatMessage, encode: (name: string) => string): Record<string, unknown> {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls && message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: encode(call.name), arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
}

/**
 * Maps tool names to function names and back for one request: `message.send` is sent as
 * `message_send`. Names that would collide get a numeric suffix.
 */
export function functionNames(request: Pick<ModelRequest, 'tools' | 'messages'>): {
  encode: (name: string) => string;
  decode: (name: string) => string;
} {
  const encoded = new Map<string, string>();
  const decoded = new Map<string, string>();
  const add = (name: string) => {
    if (encoded.has(name)) return;
    const base = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, FUNCTION_NAME_MAX) || 'tool';
    let candidate = base;
    for (let n = 2; decoded.has(candidate); n++) {
      const suffix = `_${n}`;
      candidate = `${base.slice(0, FUNCTION_NAME_MAX - suffix.length)}${suffix}`;
    }
    encoded.set(name, candidate);
    decoded.set(candidate, name);
  };
  for (const tool of request.tools ?? []) add(tool.name);
  for (const message of request.messages) {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) add(call.name);
  }
  return {
    encode: (name) => {
      add(name);
      return encoded.get(name) as string;
    },
    decode: (name) => decoded.get(name) ?? name,
  };
}

/** Node's fetch says only "fetch failed"; the reason, such as ECONNREFUSED, is in its cause. */
function networkReason(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
  if (typeof cause?.code === 'string') return cause.code;
  if (typeof cause?.message === 'string' && cause.message) return cause.message;
  return error instanceof Error ? error.message : String(error);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  // Some servers answer with content parts.
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '',
      )
      .join('');
  }
  return '';
}

/** Arguments arrive as a JSON string (or, from some servers, as an object). */
function parseArguments(raw: unknown): JsonValue {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'string') return raw as JsonValue;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    // Passed on as is, so the tool reports the bad arguments to the model.
    return raw;
  }
}

function stopReason(finish: unknown, hasToolCalls: boolean): StopReason {
  if (hasToolCalls) return 'tool_calls';
  if (finish === 'length') return 'max_tokens';
  if (finish === 'content_filter') return 'refused';
  return 'end';
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function httpError(status: number, text: string, model: string): ModelProviderError {
  let detail = text.trim().slice(0, 300);
  try {
    const error = (JSON.parse(text) as { error?: { message?: unknown } | string }).error;
    const message = typeof error === 'string' ? error : error?.message;
    if (typeof message === 'string') detail = message.slice(0, 300);
  } catch {
    // Not JSON: keep the raw text.
  }
  const suffix = detail ? `: ${detail}` : '';
  if (status === 401 || status === 403) {
    return new ModelProviderError(
      'invalid_request',
      `The server refused the credentials (HTTP ${status}); check the provider's api_key_env${suffix}`,
    );
  }
  if (status === 404) {
    return new ModelProviderError('unknown_model', `${model} was not found (HTTP 404)${suffix}`);
  }
  if (status === 429)
    return new ModelProviderError('rate_limited', `Rate limited (HTTP 429)${suffix}`);
  if (status === 408 || status === 409 || status >= 500) {
    return new ModelProviderError('unavailable', `The server failed (HTTP ${status})${suffix}`);
  }
  return new ModelProviderError(
    'invalid_request',
    `The server refused the request (HTTP ${status})${suffix}`,
  );
}

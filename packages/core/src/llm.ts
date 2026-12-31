import type { JsonValue } from '@directorate/shared';

/**
 * The LLM provider port (ADR-0010). Adapters in `@directorate/providers` normalize vendor APIs and
 * local runtimes to this shape; agents name a model as `<provider>/<model>`, for example
 * `mock/scripted`, and a `ModelRouter` dispatches to the right adapter.
 */

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments. */
  readonly parameters: { readonly [key: string]: JsonValue };
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonValue;
}

export type ChatMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly ToolCall[];
    }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

export interface ModelRequestMetadata {
  /** The agent making the call, for routing, logs and scripted mocks. */
  readonly agent?: string;
  /** What the call is for, such as `plan` or `review`. */
  readonly purpose?: string;
  readonly correlationId?: string;
}

export interface ModelRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolSpec[];
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly metadata?: ModelRequestMetadata;
  readonly signal?: AbortSignal;
}

export type StopReason = 'end' | 'tool_calls' | 'max_tokens' | 'refused';

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface ModelResponse {
  /** The model that answered, as `<provider>/<model>`. */
  readonly model: string;
  readonly message: { readonly content: string; readonly toolCalls: readonly ToolCall[] };
  readonly stopReason: StopReason;
  readonly usage: TokenUsage;
  /** Of the attempt that answered. */
  readonly latencyMs: number;
  /** Requests it took, when the provider retried transient failures (ADR-0028); 1 if absent. */
  readonly attempts?: number;
}

/** Text to embed as vectors for semantic search (ADR-0026). */
export interface EmbeddingRequest {
  /** As `<provider>/<model>`. */
  readonly model: string;
  readonly input: readonly string[];
  readonly signal?: AbortSignal;
}

export interface EmbeddingResponse {
  /** The model that embedded the text, as `<provider>/<model>`. */
  readonly model: string;
  /** One vector per input, in order, all of the same length. */
  readonly vectors: readonly Float32Array[];
  readonly usage: { readonly inputTokens: number };
  readonly latencyMs: number;
}

export interface ModelProvider {
  /** Provider id: the part of a model reference before the slash. */
  readonly id: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** Embeds text as vectors, for providers that can. */
  embed?(request: EmbeddingRequest): Promise<EmbeddingResponse>;
}

export type ModelProviderErrorKind =
  | 'unknown_model'
  | 'invalid_request'
  | 'unavailable'
  | 'rate_limited'
  | 'aborted'
  | 'script_exhausted';

export class ModelProviderError extends Error {
  constructor(
    readonly kind: ModelProviderErrorKind,
    message: string,
    /** Whether retrying the same request later may succeed. */
    readonly retryable = kind === 'unavailable' || kind === 'rate_limited',
  ) {
    super(message);
    this.name = 'ModelProviderError';
  }
}

const MODEL_REF = /^([a-z0-9][a-z0-9-]*)\/(.+)$/;

/** Splits `<provider>/<model>`. */
export function parseModelRef(ref: string): { provider: string; model: string } {
  const match = MODEL_REF.exec(ref);
  if (!match)
    throw new ModelProviderError(
      'unknown_model',
      `Model "${ref}" is not of the form <provider>/<model>`,
    );
  return { provider: match[1] as string, model: match[2] as string };
}

/** Dispatches each request to the provider named in its model reference. */
export class ModelRouter implements ModelProvider {
  readonly id = 'router';
  readonly #providers = new Map<string, ModelProvider>();

  constructor(providers: Iterable<ModelProvider> = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: ModelProvider): void {
    if (this.#providers.has(provider.id))
      throw new Error(`Provider "${provider.id}" is already registered`);
    this.#providers.set(provider.id, provider);
  }

  /** Removes a provider; requests already sent to it finish. Returns whether it was registered. */
  unregister(id: string): boolean {
    return this.#providers.delete(id);
  }

  get providers(): string[] {
    return [...this.#providers.keys()];
  }

  complete(request: ModelRequest): Promise<ModelResponse> {
    const { provider } = parseModelRef(request.model);
    const target = this.#providers.get(provider);
    if (!target) {
      return Promise.reject(
        new ModelProviderError(
          'unknown_model',
          `No provider "${provider}" for model "${request.model}"`,
        ),
      );
    }
    return target.complete(request);
  }

  embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    const { provider } = parseModelRef(request.model);
    const target = this.#providers.get(provider);
    if (!target) {
      return Promise.reject(
        new ModelProviderError(
          'unknown_model',
          `No provider "${provider}" for model "${request.model}"`,
        ),
      );
    }
    if (!target.embed) {
      return Promise.reject(
        new ModelProviderError('invalid_request', `Provider "${provider}" cannot embed text`),
      );
    }
    return target.embed(request);
  }
}

/**
 * Rough token count (about four characters per token) for budgeting context and for providers
 * that do not report usage. Real adapters report the vendor's count instead.
 */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

/** Estimated input tokens of a request: every message plus the tool specs. */
export function estimateRequestTokens(request: Pick<ModelRequest, 'messages' | 'tools'>): number {
  let total = 0;
  for (const message of request.messages) {
    total += 4 + estimateTokens(message.content);
    if (message.role === 'assistant' && message.toolCalls?.length) {
      total += estimateTokens(JSON.stringify(message.toolCalls));
    }
  }
  if (request.tools?.length) total += estimateTokens(JSON.stringify(request.tools));
  return total;
}

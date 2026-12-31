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
  type TokenUsage,
  type ToolCall,
} from '@directorate/core';
import type { JsonValue } from '@directorate/shared';

/** A scripted answer. A string is plain text with no tool calls. */
export type MockReplySpec =
  | string
  | {
      readonly content?: string;
      readonly toolCalls?: readonly { name: string; arguments?: JsonValue; id?: string }[];
      readonly stopReason?: StopReason;
      readonly usage?: Partial<TokenUsage>;
    };

export interface MockReplyContext {
  /** Zero-based index of this call among all calls to the provider. */
  readonly call: number;
  /** How many times the matching rule has fired before. */
  readonly uses: number;
}

export type MockReply =
  MockReplySpec | ((request: ModelRequest, context: MockReplyContext) => MockReplySpec);

export interface MockMatch {
  readonly agent?: string;
  readonly purpose?: string;
  /** The model name after `mock/`. */
  readonly model?: string;
  /** The last message contains this text, or matches this pattern. */
  readonly lastMessage?: string | RegExp;
  /** The request offers a tool with this name. */
  readonly tool?: string;
}

export interface MockRule {
  /** Omit to match every request. */
  readonly match?: MockMatch | ((request: ModelRequest) => boolean);
  /** One reply, or a sequence used in order, once each. */
  readonly reply: MockReply | readonly MockReply[];
  /** Times the rule may fire. Defaults to the sequence length, or unlimited for a single reply. */
  readonly times?: number;
}

export interface MockProviderOptions {
  /** Provider id used in model references. Default `mock`. */
  readonly id?: string;
  readonly rules?: readonly MockRule[];
  /**
   * When no rule matches: `error` (the default) fails the call so tests notice, `echo` answers with
   * a short acknowledgement of the last message, or give a reply to use.
   */
  readonly fallback?: 'error' | 'echo' | MockReply;
  /** Reported latency. Default 0. */
  readonly latencyMs?: number;
  /**
   * How text is embedded: by default {@link hashEmbedding}, or a function of your own, or `false`
   * for a provider that cannot embed.
   */
  readonly embedding?: false | ((text: string, model: string) => readonly number[]);
}

export interface MockCall {
  readonly request: ModelRequest;
  readonly response: ModelResponse;
  /** Index of the rule that answered, or null for the fallback. */
  readonly rule: number | null;
}

interface RuleState {
  readonly rule: MockRule;
  readonly replies: readonly MockReply[];
  readonly limit: number;
  uses: number;
}

/**
 * Deterministic LLM provider for tests, simulations and offline demos (ADR-0010). Replies come
 * from scripted rules, checked in order; the first rule that matches and is not used up answers.
 * The same script and requests always produce the same responses, including tool call ids.
 */
export class MockProvider implements ModelProvider {
  readonly id: string;
  readonly #fallback: 'error' | 'echo' | MockReply;
  readonly #latencyMs: number;
  readonly #rules: RuleState[] = [];
  readonly #calls: MockCall[] = [];
  readonly #embedding: false | ((text: string, model: string) => readonly number[]);
  readonly #embeddings: EmbeddingRequest[] = [];

  constructor(options: MockProviderOptions = {}) {
    this.id = options.id ?? 'mock';
    this.#fallback = options.fallback ?? 'error';
    this.#latencyMs = options.latencyMs ?? 0;
    this.#embedding = options.embedding ?? ((text) => hashEmbedding(text));
    for (const rule of options.rules ?? []) this.script(rule);
  }

  /** Adds a rule after the existing ones. */
  script(rule: MockRule): this {
    const replies: readonly MockReply[] = isReplyList(rule.reply) ? rule.reply : [rule.reply];
    if (replies.length === 0) throw new RangeError('A rule needs at least one reply');
    const limit =
      rule.times ?? (isReplyList(rule.reply) ? replies.length : Number.POSITIVE_INFINITY);
    if (!(limit >= 1)) throw new RangeError('times must be at least 1');
    this.#rules.push({ rule, replies, limit, uses: 0 });
    return this;
  }

  get calls(): readonly MockCall[] {
    return this.#calls;
  }

  /** Every embedding request served, in order. */
  get embeddings(): readonly EmbeddingRequest[] {
    return this.#embeddings;
  }

  /** Scripted replies not used yet, counting only rules with a finite number of uses. */
  get pending(): number {
    return this.#rules.reduce((n, s) => n + (Number.isFinite(s.limit) ? s.limit - s.uses : 0), 0);
  }

  /** Throws if any rule with a finite number of uses has replies left. */
  assertExhausted(): void {
    const unused = this.#rules
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => Number.isFinite(state.limit) && state.uses < state.limit);
    if (unused.length > 0) {
      const detail = unused.map(
        ({ state, index }) => `rule ${index} (${state.limit - state.uses} left)`,
      );
      throw new Error(`Scripted replies were not used: ${detail.join(', ')}`);
    }
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal?.aborted) throw new ModelProviderError('aborted', 'The request was aborted');
    const { provider, model } = parseModelRef(request.model);
    if (provider !== this.id) {
      throw new ModelProviderError(
        'unknown_model',
        `Provider "${this.id}" cannot serve "${request.model}"`,
      );
    }

    const call = this.#calls.length;
    const index = this.#rules.findIndex((s) => s.uses < s.limit && matches(s.rule, request, model));
    let spec: MockReplySpec;
    if (index >= 0) {
      const state = this.#rules[index] as RuleState;
      const reply = state.replies[state.uses % state.replies.length] as MockReply;
      spec = resolve(reply, request, { call, uses: state.uses });
      state.uses++;
    } else if (this.#fallback === 'error') {
      throw new ModelProviderError(
        'script_exhausted',
        `No scripted reply for ${describe(request)}`,
      );
    } else if (this.#fallback === 'echo') {
      spec = `Mock reply to: ${lastContent(request.messages).slice(0, 200)}`;
    } else {
      spec = resolve(this.#fallback, request, { call, uses: 0 });
    }

    const response = this.#respond(request, spec, call);
    this.#calls.push({ request, response, rule: index >= 0 ? index : null });
    return response;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    if (request.signal?.aborted) throw new ModelProviderError('aborted', 'The request was aborted');
    const { provider, model } = parseModelRef(request.model);
    if (provider !== this.id) {
      throw new ModelProviderError(
        'unknown_model',
        `Provider "${this.id}" cannot serve "${request.model}"`,
      );
    }
    const embed = this.#embedding;
    if (!embed) {
      throw new ModelProviderError('invalid_request', `Provider "${this.id}" cannot embed text`);
    }
    this.#embeddings.push(request);
    return {
      model: request.model,
      vectors: request.input.map((text) => Float32Array.from(embed(text, model))),
      usage: { inputTokens: request.input.reduce((sum, text) => sum + estimateTokens(text), 0) },
      latencyMs: this.#latencyMs,
    };
  }

  #respond(request: ModelRequest, spec: MockReplySpec, call: number): ModelResponse {
    const reply = typeof spec === 'string' ? { content: spec } : spec;
    const offered = new Set((request.tools ?? []).map((t) => t.name));
    const toolCalls: ToolCall[] = (reply.toolCalls ?? []).map((tc, i) => {
      if (!offered.has(tc.name)) {
        throw new ModelProviderError(
          'invalid_request',
          `Scripted tool call "${tc.name}" is not among the tools offered to ${describe(request)}`,
        );
      }
      return { id: tc.id ?? `call_${call}_${i}`, name: tc.name, arguments: tc.arguments ?? {} };
    });

    let content = reply.content ?? '';
    let stopReason: StopReason = reply.stopReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'end');
    const limit = request.maxOutputTokens;
    if (limit !== undefined && estimateTokens(content) > limit) {
      content = content.slice(0, limit * 4);
      stopReason = 'max_tokens';
    }
    const outputTokens =
      estimateTokens(content) +
      (toolCalls.length > 0 ? estimateTokens(JSON.stringify(toolCalls)) : 0);
    return {
      model: request.model,
      message: { content, toolCalls },
      stopReason,
      usage: {
        inputTokens: reply.usage?.inputTokens ?? estimateRequestTokens(request),
        outputTokens: reply.usage?.outputTokens ?? outputTokens,
      },
      latencyMs: this.#latencyMs,
    };
  }
}

/**
 * A deterministic stand-in for a real embedding: the character trigrams of each word, hashed into
 * a fixed number of dimensions. Texts sharing words or word stems point the same way, so it serves
 * tests and the offline demo, though it knows nothing of meaning.
 */
export function hashEmbedding(text: string, dimensions = 64): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    const padded = `^${word}$`;
    for (let i = 0; i + 3 <= padded.length; i++) {
      const hash = fnv1a(padded.slice(i, i + 3));
      vector[hash % dimensions] =
        (vector[hash % dimensions] as number) + (hash & 0x80000000 ? -1 : 1);
    }
  }
  return vector;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function isReplyList(reply: MockRule['reply']): reply is readonly MockReply[] {
  return Array.isArray(reply);
}

function resolve(
  reply: MockReply,
  request: ModelRequest,
  context: MockReplyContext,
): MockReplySpec {
  return typeof reply === 'function' ? reply(request, context) : reply;
}

function matches(rule: MockRule, request: ModelRequest, model: string): boolean {
  const match = rule.match;
  if (!match) return true;
  if (typeof match === 'function') return match(request);
  if (match.agent !== undefined && request.metadata?.agent !== match.agent) return false;
  if (match.purpose !== undefined && request.metadata?.purpose !== match.purpose) return false;
  if (match.model !== undefined && model !== match.model) return false;
  if (match.tool !== undefined && !request.tools?.some((t) => t.name === match.tool)) return false;
  if (match.lastMessage !== undefined) {
    const last = lastContent(request.messages);
    if (
      typeof match.lastMessage === 'string'
        ? !last.includes(match.lastMessage)
        : !match.lastMessage.test(last)
    ) {
      return false;
    }
  }
  return true;
}

function lastContent(messages: readonly ChatMessage[]): string {
  return messages.at(-1)?.content ?? '';
}

function describe(request: ModelRequest): string {
  const who = [request.metadata?.agent, request.metadata?.purpose].filter(Boolean).join(' / ');
  const last = lastContent(request.messages).slice(0, 80);
  return `${request.model}${who ? ` (${who})` : ''} after "${last}"`;
}

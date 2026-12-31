import { describe, expect, it } from 'vitest';
import {
  estimateRequestTokens,
  estimateTokens,
  type ModelProvider,
  ModelProviderError,
  type ModelRequest,
  ModelRouter,
  parseModelRef,
} from './llm.js';

const fake = (id: string): ModelProvider => ({
  id,
  complete: async (request) => ({
    model: request.model,
    message: { content: id, toolCalls: [] },
    stopReason: 'end',
    usage: { inputTokens: 0, outputTokens: 0 },
    latencyMs: 0,
  }),
});

const request = (model: string): ModelRequest => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
});

describe('parseModelRef', () => {
  it('splits provider and model at the first slash', () => {
    expect(parseModelRef('local/llama-3.1/8b')).toEqual({
      provider: 'local',
      model: 'llama-3.1/8b',
    });
  });

  it('rejects references without a provider', () => {
    expect(() => parseModelRef('gpt')).toThrow(ModelProviderError);
    expect(() => parseModelRef('Mock/x')).toThrow('<provider>/<model>');
  });
});

describe('ModelRouter', () => {
  it('dispatches by provider id', async () => {
    const router = new ModelRouter([fake('mock'), fake('local')]);
    expect(router.providers).toEqual(['mock', 'local']);
    expect((await router.complete(request('local/llama'))).message.content).toBe('local');
    expect((await router.complete(request('mock/scripted'))).message.content).toBe('mock');
  });

  it('fails clearly for unknown providers and duplicate registration', async () => {
    const router = new ModelRouter([fake('mock')]);
    await expect(router.complete(request('openai/gpt'))).rejects.toMatchObject({
      kind: 'unknown_model',
      retryable: false,
    });
    expect(() => router.register(fake('mock'))).toThrow('already registered');
  });

  it('dispatches embeddings, failing clearly for providers that cannot embed', async () => {
    const embedder: ModelProvider = {
      ...fake('local'),
      embed: async (request) => ({
        model: request.model,
        vectors: request.input.map((text) => Float32Array.of(text.length)),
        usage: { inputTokens: 1 },
        latencyMs: 0,
      }),
    };
    const router = new ModelRouter([fake('mock'), embedder]);
    const response = await router.embed({ model: 'local/nomic', input: ['ab', 'abc'] });
    expect(response.vectors.map((v) => [...v])).toEqual([[2], [3]]);
    await expect(router.embed({ model: 'mock/x', input: ['a'] })).rejects.toMatchObject({
      kind: 'invalid_request',
      message: 'Provider "mock" cannot embed text',
    });
    await expect(router.embed({ model: 'openai/x', input: ['a'] })).rejects.toMatchObject({
      kind: 'unknown_model',
    });
  });
});

describe('token estimates', () => {
  it('counts about four characters per token', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });

  it('includes per-message overhead, tool calls and tool specs', () => {
    const base = estimateRequestTokens({ messages: [{ role: 'user', content: 'abcd' }] });
    expect(base).toBe(5);
    const withTools = estimateRequestTokens({
      messages: [
        { role: 'user', content: 'abcd' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }],
        },
      ],
      tools: [{ name: 'search', description: 'Search', parameters: { type: 'object' } }],
    });
    expect(withTools).toBeGreaterThan(base + 4);
  });

  it('marks transient provider errors as retryable', () => {
    expect(new ModelProviderError('rate_limited', 'slow down').retryable).toBe(true);
    expect(new ModelProviderError('invalid_request', 'bad').retryable).toBe(false);
  });
});

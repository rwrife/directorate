import { cosineSimilarity, type ModelRequest, type ToolSpec } from '@directorate/core';
import { describeModelProviderContract } from '@directorate/core/testing';
import { describe, expect, it } from 'vitest';
import { hashEmbedding, MockProvider } from './mock.js';

const ask = (content: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  model: 'mock/scripted',
  messages: [
    { role: 'system', content: 'You are the CTO.' },
    { role: 'user', content },
  ],
  ...extra,
});

const searchTool: ToolSpec = {
  name: 'wiki_search',
  description: 'Search the company wiki',
  parameters: { type: 'object', properties: { query: { type: 'string' } } },
};

describeModelProviderContract('mock', () => new MockProvider({ fallback: 'echo' }), ask('hello'));

describe('MockProvider', () => {
  it('answers from the first matching rule and records every call', async () => {
    const mock = new MockProvider({
      rules: [
        { match: { agent: 'agt_cto', lastMessage: /architecture/i }, reply: 'Use an event log.' },
        { match: { agent: 'agt_cto' }, reply: 'Noted.' },
      ],
    });
    const meta = { metadata: { agent: 'agt_cto' } };
    expect((await mock.complete(ask('What architecture?', meta))).message.content).toBe(
      'Use an event log.',
    );
    expect((await mock.complete(ask('Status?', meta))).message.content).toBe('Noted.');
    expect(mock.calls.map((c) => c.rule)).toEqual([0, 1]);
    expect(mock.calls[0]?.response.stopReason).toBe('end');
  });

  it('plays sequences in order, then moves on to later rules', async () => {
    const mock = new MockProvider({
      rules: [{ reply: ['first', 'second'] }, { reply: 'after' }],
    });
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await mock.complete(ask('next'))).message.content);
    expect(answers).toEqual(['first', 'second', 'after', 'after']);
    expect(mock.pending).toBe(0);
    mock.assertExhausted();
  });

  it('reports unused scripted replies', async () => {
    const mock = new MockProvider({ rules: [{ reply: ['a', 'b'] }, { reply: 'c', times: 2 }] });
    await mock.complete(ask('x'));
    expect(mock.pending).toBe(3);
    expect(() => mock.assertExhausted()).toThrow('rule 0 (1 left), rule 1 (2 left)');
  });

  it('returns tool calls with deterministic ids, only for offered tools', async () => {
    const mock = new MockProvider({
      rules: [
        {
          match: { tool: 'wiki_search' },
          reply: {
            content: 'Let me check.',
            toolCalls: [{ name: 'wiki_search', arguments: { query: 'ADR' } }],
          },
        },
        { reply: { toolCalls: [{ name: 'shell' }] } },
      ],
    });
    const response = await mock.complete(ask('Find the ADR', { tools: [searchTool] }));
    expect(response.message.toolCalls).toEqual([
      { id: 'call_0_0', name: 'wiki_search', arguments: { query: 'ADR' } },
    ]);
    expect(response.stopReason).toBe('tool_calls');
    await expect(mock.complete(ask('Run it'))).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it('computes replies from the request', async () => {
    const mock = new MockProvider({
      rules: [
        {
          reply: (request, { call, uses }) =>
            `${call}/${uses}: ${request.messages.length} messages`,
        },
      ],
    });
    await mock.complete(ask('a'));
    expect((await mock.complete(ask('b'))).message.content).toBe('1/1: 2 messages');
  });

  it('matches on purpose and model', async () => {
    const mock = new MockProvider({
      rules: [
        { match: { purpose: 'review', model: 'large' }, reply: 'approved' },
        { match: (request) => request.temperature === 0, reply: 'cold' },
      ],
    });
    const review = ask('PR', { model: 'mock/large', metadata: { purpose: 'review' } });
    expect((await mock.complete(review)).message.content).toBe('approved');
    expect((await mock.complete(ask('x', { temperature: 0 }))).message.content).toBe('cold');
    await expect(
      mock.complete(ask('PR', { metadata: { purpose: 'review' } })),
    ).rejects.toMatchObject({
      kind: 'script_exhausted',
    });
  });

  it('fails loudly without a matching rule unless given a fallback', async () => {
    await expect(
      new MockProvider().complete(ask('anything', { metadata: { agent: 'agt_ceo' } })),
    ).rejects.toThrow('No scripted reply for mock/scripted (agt_ceo) after "anything"');
    const echo = new MockProvider({ fallback: 'echo' });
    expect((await echo.complete(ask('ship it'))).message.content).toBe('Mock reply to: ship it');
    const fixed = new MockProvider({ fallback: 'OK' });
    expect((await fixed.complete(ask('x'))).message.content).toBe('OK');
    expect(fixed.calls[0]?.rule).toBeNull();
  });

  it('truncates to the output token limit', async () => {
    const mock = new MockProvider({ rules: [{ reply: 'x'.repeat(100) }] });
    const response = await mock.complete(ask('long', { maxOutputTokens: 5 }));
    expect(response.message.content).toHaveLength(20);
    expect(response.stopReason).toBe('max_tokens');
    expect(response.usage.outputTokens).toBe(5);
  });

  it('reports estimated usage unless the script overrides it', async () => {
    const mock = new MockProvider({
      latencyMs: 25,
      rules: [{ reply: ['abcdefgh', { content: 'x', usage: { inputTokens: 1000 } }] }],
    });
    const first = await mock.complete(ask('abcd'));
    expect(first.usage).toEqual({ inputTokens: 4 + 4 + 4 + 1, outputTokens: 2 });
    expect(first.latencyMs).toBe(25);
    expect((await mock.complete(ask('abcd'))).usage).toEqual({
      inputTokens: 1000,
      outputTokens: 1,
    });
  });

  it('only serves its own provider id', async () => {
    await expect(
      new MockProvider({ fallback: 'echo' }).complete(ask('x', { model: 'other/x' })),
    ).rejects.toMatchObject({ kind: 'unknown_model' });
    const named = new MockProvider({ id: 'fake', fallback: 'echo' });
    expect((await named.complete(ask('x', { model: 'fake/model' }))).model).toBe('fake/model');
  });

  it('validates its script', () => {
    expect(() => new MockProvider({ rules: [{ reply: [] }] })).toThrow('at least one reply');
    expect(() => new MockProvider({ rules: [{ reply: 'x', times: 0 }] })).toThrow('times');
  });
});

describe('mock embeddings', () => {
  const similarity = (a: string, b: string) =>
    cosineSimilarity(Float32Array.from(hashEmbedding(a)), Float32Array.from(hashEmbedding(b)));

  it('are deterministic and point related texts the same way', async () => {
    expect(hashEmbedding('Deploy checklist')).toEqual(hashEmbedding('deploy  CHECKLIST'));
    expect(hashEmbedding('anything')).toHaveLength(64);
    expect(similarity('deployment checklist', 'deploying the checklist')).toBeGreaterThan(
      similarity('deployment checklist', 'button colour tokens'),
    );

    const provider = new MockProvider();
    const response = await provider.embed({ model: 'mock/hash', input: ['a b', 'c'] });
    expect(response.vectors.map((v) => [...v])).toEqual([hashEmbedding('a b'), hashEmbedding('c')]);
    expect(provider.embeddings).toEqual([{ model: 'mock/hash', input: ['a b', 'c'] }]);
  });

  it('can be replaced or turned off', async () => {
    const custom = new MockProvider({ embedding: (text, model) => [text.length, model.length] });
    const response = await custom.embed({ model: 'mock/abc', input: ['hello'] });
    expect([...(response.vectors[0] ?? [])]).toEqual([5, 3]);

    await expect(
      new MockProvider({ embedding: false }).embed({ model: 'mock/x', input: ['a'] }),
    ).rejects.toMatchObject({
      kind: 'invalid_request',
      message: 'Provider "mock" cannot embed text',
    });
  });
});

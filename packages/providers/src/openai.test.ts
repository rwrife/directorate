import { ModelProviderError, type ModelRequest } from '@directorate/core';
import { describeModelProviderContract } from '@directorate/core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  functionNames,
  type OpenAICompatibleOptions,
  OpenAICompatibleProvider,
  retryAfter,
} from './openai.js';
import {
  chatCompletion,
  type FakeChatServer,
  functionCall,
  instantTimers,
  startFakeChatServer,
} from './testing/index.js';

let server: FakeChatServer;

beforeAll(async () => {
  server = await startFakeChatServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.requests.length = 0;
});

const provider = (apiKey?: string, options: Partial<OpenAICompatibleOptions> = {}) =>
  new OpenAICompatibleProvider({ id: 'local', baseUrl: `${server.url}/`, apiKey, ...options });

const noRetries = { retry: { retries: 0 } };

const sendTool = {
  name: 'message.send',
  description: 'Send a message.',
  parameters: { type: 'object', properties: { to: { type: 'string' } } },
};

const request: ModelRequest = {
  model: 'local/tiny-model',
  messages: [
    { role: 'system', content: 'You are @dev.' },
    { role: 'user', content: 'The Board woke you.' },
  ],
};

describeModelProviderContract('openai-compatible', () => provider(), request);

describe('OpenAI-compatible embeddings', () => {
  it('posts the texts and returns their vectors in input order', async () => {
    server.reply({
      body: {
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [0.5, -0.25] },
        ],
        usage: { prompt_tokens: 12 },
      },
    });
    const response = await provider('sk-test').embed({
      model: 'local/nomic-embed-text',
      input: ['deploys', 'design tokens'],
    });
    expect(response.vectors.map((v) => [...v])).toEqual([
      [0.5, -0.25],
      [0, 1],
    ]);
    expect(response).toMatchObject({ model: 'local/nomic-embed-text', usage: { inputTokens: 12 } });
    const [sent] = server.requests;
    expect(sent).toMatchObject({
      method: 'POST',
      path: '/v1/embeddings',
      body: { model: 'nomic-embed-text', input: ['deploys', 'design tokens'] },
    });
    expect(sent?.headers.authorization).toBe('Bearer sk-test');
  });

  it('sends nothing for no texts', async () => {
    const response = await provider().embed({ model: 'local/m', input: [] });
    expect(response.vectors).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ['too few embeddings', { data: [{ embedding: [1] }] }, 'with 1 embeddings for 2 texts'],
    ['no data', { error: null }, 'with no embeddings for 2 texts'],
    ['a bad number', { data: [{ embedding: [1] }, { embedding: ['x'] }] }, 'a bad embedding'],
    [
      'a repeated index',
      {
        data: [
          { index: 0, embedding: [1] },
          { index: 0, embedding: [2] },
        ],
      },
      'a bad embedding',
    ],
    [
      'different lengths',
      { data: [{ embedding: [1] }, { embedding: [1, 2] }] },
      'embeddings of different lengths',
    ],
  ])('fails on %s', async (_, body, message) => {
    server.reply({ body });
    await expect(provider().embed({ model: 'local/m', input: ['a', 'b'] })).rejects.toMatchObject({
      kind: 'unavailable',
      message: expect.stringContaining(message),
    });
  });

  it('maps HTTP errors as for chat', async () => {
    server.reply({ status: 404, body: { error: { message: 'model "m" not found' } } });
    await expect(provider().embed({ model: 'local/m', input: ['a'] })).rejects.toMatchObject({
      kind: 'unknown_model',
      message: 'local/m was not found (HTTP 404): model "m" not found',
    });
    await expect(provider().embed({ model: 'other/m', input: ['a'] })).rejects.toMatchObject({
      kind: 'unknown_model',
    });
  });
});

describe('the OpenAI-compatible provider', () => {
  it('sends the conversation and tools, and maps tool calls back', async () => {
    server.reply({
      body: chatCompletion(
        { content: null, tool_calls: [functionCall('message_send', { to: 'board' }, 'call_9')] },
        { usage: { prompt_tokens: 321, completion_tokens: 21 } },
      ),
    });
    const response = await provider('sk-test').complete({
      ...request,
      messages: [
        ...request.messages,
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'message.send', arguments: { to: '#eng' } }],
        },
        { role: 'tool', toolCallId: 'call_1', content: '{"ok":true}' },
      ],
      tools: [sendTool],
      maxOutputTokens: 500,
      temperature: 0.2,
    });

    expect(response).toMatchObject({
      model: 'local/tiny-model',
      message: {
        content: '',
        toolCalls: [{ id: 'call_9', name: 'message.send', arguments: { to: 'board' } }],
      },
      stopReason: 'tool_calls',
      usage: { inputTokens: 321, outputTokens: 21 },
    });
    const [sent] = server.requests;
    expect(sent).toMatchObject({ method: 'POST', path: '/v1/chat/completions' });
    expect(sent?.headers.authorization).toBe('Bearer sk-test');
    expect(sent?.body).toEqual({
      model: 'tiny-model',
      messages: [
        { role: 'system', content: 'You are @dev.' },
        { role: 'user', content: 'The Board woke you.' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'message_send', arguments: '{"to":"#eng"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'message_send',
            description: 'Send a message.',
            parameters: sendTool.parameters,
          },
        },
      ],
      max_tokens: 500,
      temperature: 0.2,
    });
  });

  it('tolerates servers that differ from OpenAI', async () => {
    server.reply(
      // No usage, content parts, object arguments and a missing call id.
      {
        body: chatCompletion(
          {
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'there' },
            ] as never,
            tool_calls: [{ function: { name: 'message_send', arguments: { to: 'board' } } }],
          },
          { usage: null },
        ),
      },
      { body: chatCompletion({ content: 'Half an answ' }, { finish_reason: 'length' }) },
      {
        body: chatCompletion({
          tool_calls: [{ id: 'c', function: { name: 'message_send', arguments: '{bad' } }],
        }),
      },
    );
    const first = await provider().complete({ ...request, tools: [sendTool] });
    expect(first.message).toEqual({
      content: 'Hello there',
      toolCalls: [{ id: 'call_0', name: 'message.send', arguments: { to: 'board' } }],
    });
    expect(first.usage.inputTokens).toBeGreaterThan(0);
    expect(first.usage.outputTokens).toBeGreaterThan(0);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();

    expect((await provider().complete(request)).stopReason).toBe('max_tokens');
    const third = await provider().complete({ ...request, tools: [sendTool] });
    // Invalid JSON is passed on, so the tool can tell the model what was wrong.
    expect(third.message.toolCalls[0]?.arguments).toBe('{bad');
    // A request without tools sends none.
    expect(server.requests[1]?.body).not.toHaveProperty('tools');
  });

  it('turns failures into provider errors', async () => {
    const failure = async (status: number, body: unknown) => {
      server.reply({ status, body });
      return provider(undefined, noRetries)
        .complete(request)
        .then(
          () => null,
          (error: unknown) => error,
        );
    };
    expect(await failure(401, { error: { message: 'Incorrect API key' } })).toMatchObject({
      kind: 'invalid_request',
      message: expect.stringMatching(/refused the credentials.*api_key_env: Incorrect API key$/),
    });
    expect(await failure(404, { error: 'model "tiny-model" not found' })).toMatchObject({
      kind: 'unknown_model',
    });
    expect(await failure(429, 'slow down')).toMatchObject({
      kind: 'rate_limited',
      retryable: true,
      message: 'Rate limited (HTTP 429): slow down',
    });
    expect(await failure(503, '')).toMatchObject({ kind: 'unavailable', retryable: true });
    expect(await failure(400, { error: { message: 'bad' } })).toMatchObject({
      kind: 'invalid_request',
      retryable: false,
    });
    expect(await failure(200, '  OK\r\n')).toMatchObject({
      kind: 'unavailable',
      retryable: false,
      message:
        "The server answered with something not JSON (HTTP 200, application/json): OK; check the provider's base_url",
    });
    expect(await failure(200, { choices: [] })).toMatchObject({
      message: 'The server answered without a message',
    });

    const closed = await startFakeChatServer();
    await closed.close();
    const unreachable = new OpenAICompatibleProvider({
      id: 'local',
      baseUrl: closed.url,
      ...noRetries,
    });
    await expect(unreachable.complete(request)).rejects.toMatchObject({
      kind: 'unavailable',
      message: `Could not reach ${closed.url}/chat/completions: ECONNREFUSED`,
    });
    await expect(provider().complete({ ...request, model: 'other/x' })).rejects.toBeInstanceOf(
      ModelProviderError,
    );
  });

  it('stops waiting when the request is aborted', async () => {
    const controller = new AbortController();
    const hanging = new OpenAICompatibleProvider({
      id: 'local',
      baseUrl: server.url,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    });
    const pending = hanging.complete({ ...request, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('retries and pacing', () => {
  const ok = { body: chatCompletion({ content: 'Fine.' }) };

  it('retries transient failures with backoff, waiting as long as the server asks', async () => {
    server.reply(
      { status: 503, body: 'busy' },
      { status: 429, headers: { 'retry-after': '3' }, body: 'slow down' },
      { status: 409, body: 'conflict' },
      { status: 502, headers: { 'retry-after-ms': '250' }, body: '' },
      ok,
    );
    const timers = instantTimers();
    const response = await provider(undefined, { timers }).complete(request);
    expect(response).toMatchObject({ message: { content: 'Fine.' }, attempts: 5 });
    expect(server.requests).toHaveLength(5);
    const [first, second, third, fourth] = timers.waits;
    expect(first).toBeGreaterThanOrEqual(500);
    expect(first).toBeLessThanOrEqual(1_000);
    expect(second).toBe(3_000);
    expect(third).toBeGreaterThanOrEqual(2_000);
    expect(third).toBeLessThanOrEqual(4_000);
    expect(fourth).toBe(250);

    server.reply(ok);
    expect(await provider(undefined, { timers }).complete(request)).not.toHaveProperty('attempts');
  });

  it('gives up after the last retry, or at once when waiting would take too long', async () => {
    const timers = instantTimers();
    server.reply(...Array.from({ length: 5 }, () => ({ status: 500, body: 'down' })));
    await expect(provider(undefined, { timers }).complete(request)).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
      message: 'The server failed (HTTP 500): down (after 5 attempts)',
    });
    expect(timers.waits).toHaveLength(4);

    server.requests.length = 0;
    server.reply({ status: 429, headers: { 'retry-after': '3600' }, body: 'daily limit' });
    await expect(provider(undefined, { timers }).complete(request)).rejects.toMatchObject({
      kind: 'rate_limited',
      message: 'Rate limited (HTTP 429): daily limit',
    });
    expect(server.requests).toHaveLength(1);
  });

  it('never retries requests that cannot succeed', async () => {
    const timers = instantTimers();
    for (const status of [400, 401, 404]) {
      server.reply({ status, body: 'no' });
      await expect(provider(undefined, { timers }).complete(request)).rejects.toBeInstanceOf(
        ModelProviderError,
      );
    }
    expect(server.requests).toHaveLength(3);
    expect(timers.waits).toEqual([]);
  });

  it('retries network errors, and stops when the request is aborted', async () => {
    const timers = instantTimers();
    let calls = 0;
    const flaky = provider(undefined, {
      timers,
      fetch: (url, init) =>
        ++calls === 1 ? Promise.reject(new TypeError('fetch failed')) : fetch(url, init),
    });
    expect((await flaky.complete(request)).attempts).toBe(2);

    const controller = new AbortController();
    const aborting = provider(undefined, {
      timers: {
        now: timers.now,
        sleep: () => {
          controller.abort();
          return Promise.reject(new Error('aborted'));
        },
      },
    });
    server.reply({ status: 503, body: 'busy' });
    await expect(
      aborting.complete({ ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ kind: 'aborted' });
  });

  it('spaces requests out to the rate it is given, across concurrent callers', async () => {
    const timers = instantTimers();
    const paced = provider(undefined, { timers, requestsPerMinute: 60 });
    await Promise.all([paced.complete(request), paced.complete(request), paced.complete(request)]);
    expect(server.requests).toHaveLength(3);
    expect(timers.waits).toEqual([1_000, 1_000]);
  });

  it('reads Retry-After in seconds, as a date or in milliseconds', () => {
    const now = Date.parse('2026-12-30T12:00:00Z');
    const after = (headers: Record<string, string>) => retryAfter(new Headers(headers), now);
    expect(after({ 'retry-after': '2' })).toBe(2_000);
    expect(after({ 'retry-after': 'Wed, 30 Dec 2026 12:00:05 GMT' })).toBe(5_000);
    expect(after({ 'retry-after-ms': '40', 'retry-after': '2' })).toBe(40);
    expect(after({ 'retry-after': 'soon' })).toBeNull();
    expect(after({})).toBeNull();
  });
});

describe('function names', () => {
  it('replaces characters OpenAI does not allow and keeps names distinct', () => {
    const names = functionNames({
      tools: [
        { ...sendTool, name: 'message.send' },
        { ...sendTool, name: 'message_send' },
        { ...sendTool, name: 'org.propose_hire' },
      ],
      messages: [],
    });
    expect(names.encode('message.send')).toBe('message_send');
    expect(names.encode('message_send')).toBe('message_send_2');
    expect(names.encode('org.propose_hire')).toBe('org_propose_hire');
    expect(names.decode('message_send_2')).toBe('message_send');
    expect(names.decode('message_send')).toBe('message.send');
    expect(names.decode('made.up')).toBe('made.up');
    expect(names.encode('x'.repeat(80))).toHaveLength(64);
  });
});

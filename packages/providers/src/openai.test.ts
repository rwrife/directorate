import { ModelProviderError, type ModelRequest } from '@directorate/core';
import { describeModelProviderContract } from '@directorate/core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { functionNames, OpenAICompatibleProvider } from './openai.js';
import {
  chatCompletion,
  type FakeChatServer,
  functionCall,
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

const provider = (apiKey?: string) =>
  new OpenAICompatibleProvider({ id: 'local', baseUrl: `${server.url}/`, apiKey });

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
      return provider()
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
    expect(await failure(200, 'not json')).toMatchObject({ kind: 'unavailable' });
    expect(await failure(200, { choices: [] })).toMatchObject({
      message: 'The server answered without a message',
    });

    const closed = await startFakeChatServer();
    await closed.close();
    const unreachable = new OpenAICompatibleProvider({ id: 'local', baseUrl: closed.url });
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

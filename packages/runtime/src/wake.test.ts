import {
  type ModelProvider,
  ModelProviderError,
  type ModelRequest,
  type ModelResponse,
} from '@directorate/core';
import {
  boardPost,
  foundTestCompany,
  miniTemplateFiles,
  seededIds,
  seedWork,
  type TestCompany,
  withTools,
} from '@directorate/core/testing';
import { MockProvider, type MockRule } from '@directorate/providers';
import { type Actor, DEFAULT_RUNTIME_LIMITS, EVENT_TYPES } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { runWake, type WakeOptions, type WakeTrigger } from './wake.js';

async function setup(rules: MockRule[] = []) {
  const test = await foundTestCompany({ files: withTools(miniTemplateFiles(), ['message.send']) });
  const { handles } = (await test.model()).org;
  const ids = {
    ceo: handles.ceo as Actor,
    dev: handles.dev as Actor,
    head: handles['eng-head'] as Actor,
  };
  const provider = new MockProvider({ rules });
  return { test, ids, provider };
}

function wake(
  test: TestCompany,
  provider: ModelProvider,
  agent: string,
  trigger: WakeTrigger,
  overrides: Partial<WakeOptions> = {},
) {
  return runWake({
    ledger: test.ledger,
    state: test.model,
    definition: test.definition,
    office: test.keys.officeId,
    provider,
    clock: test.clock,
    limits: DEFAULT_RUNTIME_LIMITS,
    agent,
    trigger,
    ids: seededIds(7),
    ...overrides,
  });
}

/** A provider that answers with whatever the test returns, tool calls included. */
function fakeProvider(
  answer: (request: ModelRequest, call: number) => Partial<ModelResponse['message']>,
) {
  let call = 0;
  return {
    id: 'mock',
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      this.requests.push(request);
      const message = answer(request, call++);
      const toolCalls = message.toolCalls ?? [];
      return {
        model: request.model,
        message: { content: message.content ?? '', toolCalls },
        stopReason: toolCalls.length > 0 ? 'tool_calls' : 'end',
        usage: { inputTokens: 100, outputTokens: 10 },
        latencyMs: 3,
      };
    },
  };
}

describe('a wake', () => {
  it('answers a direct message in the same conversation and records only usage', async () => {
    const { test, ids, provider } = await setup([
      {
        match: { agent: 'dev' },
        reply: [
          {
            toolCalls: [
              {
                name: 'message.send',
                arguments: { to: 'board', body: 'On it: shipping @eng-head the fix today.' },
              },
            ],
          },
          'Replied to the Board.',
        ],
      },
    ]);
    const dm = await boardPost(test, '@dev', 'Can you fix the login bug?');
    const triggerId = dm.id;

    const result = await wake(test, provider, ids.dev, { kind: 'message', message: triggerId });
    provider.assertExhausted();
    expect(result).toMatchObject({
      status: 'slept',
      outcome: 'completed',
      modelCalls: 2,
      error: null,
      limit: null,
    });
    if (result.status !== 'slept') return;
    expect(result.wake).toMatch(/^wak_/);
    expect(result.read).toEqual([triggerId]);
    expect(result.events.map((e) => e.type)).toEqual([
      EVENT_TYPES.agentWoke,
      EVENT_TYPES.modelCalled,
      EVENT_TYPES.messagePosted,
      EVENT_TYPES.toolCalled,
      EVENT_TYPES.modelCalled,
      EVENT_TYPES.agentSlept,
    ]);
    const [woke, , message] = result.events;
    expect(woke).toMatchObject({
      actor: ids.dev,
      subject: ids.dev,
      causationId: triggerId,
      correlationId: triggerId,
    });
    expect(result.events.slice(1).every((e) => e.correlationId === triggerId)).toBe(true);
    expect(result.events.slice(1).every((e) => e.causationId === woke?.id)).toBe(true);
    expect(result.posted).toEqual([message?.id]);

    const model = await test.model();
    expect(model.rejected).toEqual([]);
    const reply = model.messaging.messages[message?.id as string];
    expect(reply).toMatchObject({
      channel: dm.channel,
      author: ids.dev,
      hops: 1,
      mentions: [ids.head],
      body: 'On it: shipping @eng-head the fix today.',
    });
    expect(model.wakes.active[ids.dev]).toBeUndefined();
    expect(model.wakes.agents[ids.dev]).toMatchObject({
      wakes: 1,
      modelCalls: 2,
      lastOutcome: 'completed',
    });

    // The first request: who the agent is, what woke it, and the tool it may use.
    const first = provider.calls[0]?.request;
    expect(first?.metadata).toMatchObject({
      agent: 'dev',
      purpose: 'wake',
      correlationId: triggerId,
    });
    expect(first?.tools?.map((t) => t.name)).toEqual(['message.send']);
    expect(first?.messages[0]?.content).toContain(
      'You are Dev (@dev), an individual contributor at Mini Co.',
    );
    expect(first?.messages[1]?.content).toContain('board sent you a direct message');
    expect(first?.messages[1]?.content).toContain('Can you fix the login bug?');
    // The second request carries the tool result.
    expect(provider.calls[1]?.request.messages.at(-1)).toMatchObject({
      role: 'tool',
      toolCallId: 'call_0_0',
    });

    // Prompts are not in the ledger.
    const ledger = JSON.stringify(result.events);
    expect(ledger).not.toContain('You are Dev');
    expect(ledger).not.toContain('Replied to the Board.');
  });

  it('wakes manually, replies to a message by its short id, and reads the inbox', async () => {
    const { test, ids } = await setup();
    const question = await boardPost(test, '#eng', 'Who owns the build?');
    const provider = fakeProvider((request, call) => {
      if (call > 0) return { content: 'Done.' };
      const short = /id="([0-9a-f]{12})"/.exec(request.messages[1]?.content ?? '')?.[1];
      return {
        toolCalls: [
          {
            id: 't1',
            name: 'message.send',
            arguments: { to: '#eng', body: 'I do.', reply_to: short ?? '' },
          },
        ],
      };
    });
    const result = await wake(test, provider, ids.dev, { kind: 'manual', message: null });
    expect(provider.requests[0]?.messages[1]?.content).toContain('The Board woke you');
    if (result.status !== 'slept') throw new Error('skipped');
    expect(result.read).toEqual([question.id]);
    const model = await test.model();
    expect(model.messaging.messages[result.posted[0] as string]).toMatchObject({
      replyTo: question.id,
      hops: 1,
      channel: 'dept:eng',
    });
  });

  it('reports refused and denied tool calls to the model and keeps going', async () => {
    const { test, ids } = await setup();
    const provider = fakeProvider((_request, call) =>
      call === 0
        ? {
            toolCalls: [
              { id: 'a', name: 'message.send', arguments: { to: '@ghost', body: 'Hi' } },
              { id: 'b', name: 'shell.run', arguments: { command: 'rm -rf /' } },
              { id: 'c', name: 'message.send', arguments: { body: 'no recipient' } },
            ],
          }
        : { content: 'Gave up.' },
    );
    const result = await wake(test, provider, ids.dev, { kind: 'manual', message: null });
    if (result.status !== 'slept') throw new Error('skipped');
    expect(result.outcome).toBe('completed');
    const tools = result.events.filter((e) => e.type.startsWith('tool.'));
    expect(tools.map((e) => [e.type, e.payload])).toEqual([
      [
        EVENT_TYPES.toolCalled,
        {
          wake: result.wake,
          tool: 'message.send',
          ok: false,
          error: 'There is no agent @ghost. The agents are @ceo, @dev, @eng-head.',
        },
      ],
      [
        EVENT_TYPES.toolDenied,
        { wake: result.wake, tool: 'shell.run', reason: 'Not among your tools' },
      ],
      [
        EVENT_TYPES.toolCalled,
        expect.objectContaining({
          ok: false,
          error: expect.stringMatching(/^Invalid arguments: .*\bto\b/),
        }),
      ],
    ]);
    const results = provider.requests[1]?.messages
      .filter((m) => m.role === 'tool')
      .map((m) => m.content);
    expect(results).toEqual([
      'Error: There is no agent @ghost. The agents are @ceo, @dev, @eng-head.',
      'Error: shell.run is not one of your tools.',
      expect.stringContaining('Error: Invalid arguments'),
    ]);
    expect((await test.model()).rejected).toEqual([]);
  });

  it('stops at the model call limit', async () => {
    const { test, ids } = await setup();
    const provider = fakeProvider(() => ({
      toolCalls: [{ id: 'x', name: 'message.send', arguments: { to: 'board', body: 'Again' } }],
    }));
    const limits = { ...DEFAULT_RUNTIME_LIMITS, maxModelCallsPerWake: 3 };
    const result = await wake(
      test,
      provider,
      ids.dev,
      { kind: 'manual', message: null },
      { limits },
    );
    expect(result).toMatchObject({ outcome: 'limit', limit: 'model_calls', modelCalls: 3 });
    if (result.status !== 'slept') return;
    expect(result.posted).toHaveLength(3);
    expect(result.events.at(-2)).toMatchObject({
      type: EVENT_TYPES.wakeLimitReached,
      payload: { wake: result.wake, limit: 'model_calls' },
    });
  });

  it('stops at the token and time limits', async () => {
    const { test, ids } = await setup();
    const tokens = await wake(
      test,
      fakeProvider(() => ({ content: 'x' })),
      ids.dev,
      { kind: 'manual', message: null },
      { limits: { ...DEFAULT_RUNTIME_LIMITS, maxTokensPerWake: 50 } },
    );
    expect(tokens).toMatchObject({ outcome: 'limit', limit: 'tokens', modelCalls: 0 });

    const slow = fakeProvider(() => {
      test.clock.advance(121_000);
      return {
        toolCalls: [{ id: 'x', name: 'message.send', arguments: { to: 'board', body: 'Slow' } }],
      };
    });
    const time = await wake(
      test,
      slow,
      ids.dev,
      { kind: 'manual', message: null },
      { ids: seededIds(8) },
    );
    expect(time).toMatchObject({ outcome: 'limit', limit: 'time', modelCalls: 1 });
  });

  it('fails without marking anything read when the provider fails or the wake is interrupted', async () => {
    const { test, ids } = await setup();
    const dm = await boardPost(test, '@dev', 'Ping');
    const broken = await wake(test, new MockProvider(), ids.dev, {
      kind: 'message',
      message: dm.id,
    });
    // A script that has run out cannot do better later.
    expect(broken).toMatchObject({ outcome: 'failed', read: [], modelCalls: 0, retryable: false });
    if (broken.status !== 'slept') return;
    expect(broken.error).toContain('No scripted reply');

    const limited: ModelProvider = {
      id: 'mock',
      complete: () =>
        Promise.reject(new ModelProviderError('rate_limited', 'Rate limited (HTTP 429)')),
    };
    const rateLimited = await wake(
      test,
      limited,
      ids.dev,
      { kind: 'message', message: dm.id },
      { ids: seededIds(8) },
    );
    expect(rateLimited).toMatchObject({
      outcome: 'failed',
      error: 'Rate limited (HTTP 429)',
      retryable: true,
    });

    const controller = new AbortController();
    const hanging: ModelProvider = {
      id: 'mock',
      complete: (request) =>
        new Promise((_, reject) => {
          request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          controller.abort();
        }),
    };
    const interrupted = await wake(
      test,
      hanging,
      ids.dev,
      { kind: 'message', message: dm.id },
      { signal: controller.signal, ids: seededIds(9) },
    );
    expect(interrupted).toMatchObject({ outcome: 'failed', error: 'interrupted', retryable: true });
    const model = await test.model();
    expect(model.messaging.read[ids.dev]).toBeUndefined();
    expect(model.wakes.agents[ids.dev]).toMatchObject({ wakes: 3, lastOutcome: 'failed' });
  });

  it('records how many attempts a model call took when the provider retried', async () => {
    const { test, ids } = await setup();
    const retried = fakeProvider(() => ({ content: 'Done.' }));
    const provider: ModelProvider = {
      id: 'mock',
      complete: async (request) => ({ ...(await retried.complete(request)), attempts: 3 }),
    };
    const result = await wake(test, provider, ids.dev, { kind: 'manual', message: null });
    expect(result).toMatchObject({ outcome: 'completed', retryable: false });
    if (result.status !== 'slept') return;
    const called = result.events.find((e) => e.type === EVENT_TYPES.modelCalled);
    expect(called?.payload).toMatchObject({ attempts: 3 });
    expect((await test.model()).rejected).toEqual([]);
  });

  it('skips agents it cannot wake, writing nothing', async () => {
    const { test, ids, provider } = await setup();
    const before = await test.store.count();
    const manual = { kind: 'manual', message: null } as const;
    expect(await wake(test, provider, 'agt_01ARYZ6S41TSV4RRFFQ69G5FAV', manual)).toEqual({
      status: 'skipped',
      reason: 'The agent is not hired',
    });
    expect(
      await wake(test, provider, ids.dev, manual, { office: 'ofc_01ARYZ6S41TSV4RRFFQ69G5FAV' }),
    ).toEqual({ status: 'skipped', reason: '@dev works from another office' });
    expect(
      await wake(test, provider, ids.dev, { kind: 'message', message: 'f'.repeat(64) }),
    ).toEqual({
      status: 'skipped',
      reason: 'The triggering message is unknown',
    });
    const definition = {
      ...test.definition,
      agents: test.definition.agents.filter((a) => a.frontmatter.handle !== 'dev'),
    };
    expect(await wake(test, provider, ids.dev, manual, { definition })).toEqual({
      status: 'skipped',
      reason: '@dev has no file in agents/',
    });
    expect(await test.store.count()).toBe(before);
  });

  it('wakes for work, threads it with the item and clears the notices it showed', async () => {
    const { test, ids } = await setup();
    const { goal, initiative } = await seedWork(test);
    const before = (await test.model()).work.notices[ids.head] ?? [];
    expect(before.map((n) => n.reason)).toEqual(['initiative_created']);
    const created = (await test.model()).work.initiatives[initiative]?.entry;
    const provider = fakeProvider(() => ({ content: 'Planned.' }));

    // A notice already seen hands over to the oldest one still pending.
    const result = await wake(test, provider, ids.head, {
      kind: 'work',
      message: null,
      entry: 'f'.repeat(64),
    });
    if (result.status !== 'slept') throw new Error(result.reason);
    expect(provider.requests[0]?.messages[1]?.content).toContain(
      'You were woken because there is work for you: you were made the owner of an initiative',
    );
    expect(provider.requests[0]?.metadata?.correlationId).toBe(created);
    const [woke, , slept] = result.events;
    expect(woke).toMatchObject({
      causationId: before[0]?.entry,
      correlationId: created,
      payload: { trigger: { kind: 'work', message: null, entry: before[0]?.entry }, goal },
    });
    expect(slept?.payload).toMatchObject({ work: [before[0]?.entry] });
    expect(result.work).toEqual([before[0]?.entry]);
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.work.notices[ids.head]).toBeUndefined();
    expect(model.wakes.agents[ids.head]?.lastOutcome).toBe('completed');
    // Its spend counts toward the goal it worked on.
    expect(model.governance.budget.spent[`goal:${goal}`]?.total).toBeGreaterThan(0);

    // Nothing left to see: the next work wake is skipped.
    expect(
      await wake(test, provider, ids.head, { kind: 'work', message: null, entry: 'f'.repeat(64) }),
    ).toEqual({ status: 'skipped', reason: 'The work was already seen' });

    // A failed wake clears nothing.
    const failed = await wake(test, new MockProvider(), ids.dev, { kind: 'manual', message: null });
    expect(failed).toMatchObject({ outcome: 'failed', work: [] });
    expect((await test.model()).work.notices[ids.dev]).toHaveLength(1);
  });
});

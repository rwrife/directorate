import {
  contentHash,
  MemoryEventStore,
  type ModelProvider,
  ModelProviderError,
  type ModelProviderErrorKind,
  type ModelRequest,
  type ModelResponse,
  type OfficeObservation,
  openCompany,
  type ToolCall,
  VirtualClock,
} from '@directorate/core';
import {
  appendChecked,
  boardPost,
  financeTemplateFiles,
  foundTestCompany,
  miniTemplateFiles,
  securityTemplateFiles,
  seededIds,
  seedWork,
  type TestCompany,
  testOfficeKeys,
  withTools,
} from '@directorate/core/testing';
import { createDemoProvider } from '@directorate/providers';
import {
  type Actor,
  DEFAULT_RUNTIME_LIMITS,
  EVENT_TYPES,
  type EventDraft,
  type JsonValue,
  MESH_PROTOCOL,
  newId,
  type RuntimeLimits,
} from '@directorate/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from './scheduler.js';

interface Answer {
  readonly content?: string;
  readonly toolCalls?: readonly ToolCall[];
}

/** What an agent (by handle) says when it wakes; after a tool result it always says "Done." */
type Script = (agent: string, request: ModelRequest) => Answer | null;

const send = (to: string, body: string): Answer => ({
  toolCalls: [{ id: 'call_1', name: 'message.send', arguments: { to, body } }],
});

class TestProvider implements ModelProvider {
  readonly id = 'mock';
  readonly requests: ModelRequest[] = [];
  readonly #script: Script;
  #held: { promise: Promise<void>; release: () => void } | null = null;

  constructor(script: Script) {
    this.#script = script;
  }

  /** Makes calls wait until `release()`, or until their wake is aborted. */
  hold(): void {
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#held = { promise, release };
  }

  release(): void {
    this.#held?.release();
    this.#held = null;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.#held) await abortable(this.#held.promise, request.signal);
    const answer =
      request.messages.at(-1)?.role === 'tool'
        ? null
        : this.#script(request.metadata?.agent ?? '', request);
    const toolCalls = answer?.toolCalls ?? [];
    return {
      model: request.model,
      message: { content: answer?.content ?? 'Done.', toolCalls },
      stopReason: toolCalls.length > 0 ? 'tool_calls' : 'end',
      usage: { inputTokens: 100, outputTokens: 10 },
      latencyMs: 1,
    };
  }
}

function abortable(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

const running: Scheduler[] = [];
const errors: unknown[] = [];

afterEach(async () => {
  for (const scheduler of running.splice(0)) await scheduler.stop();
  expect(errors.splice(0)).toEqual([]);
});

async function setup(
  options: {
    script?: Script;
    provider?: ModelProvider;
    limits?: Partial<RuntimeLimits>;
    automatic?: boolean;
    tools?: string[];
    /** Settings for company.yaml's knowledge block. */
    knowledge?: Record<string, number>;
    /** Template files; the mini template if absent. */
    files?: Map<string, string>;
    failedWakeRetry?: { firstMs: number; maxMs: number };
    onRetry?: (agent: string, delayMs: number) => void;
    halted?: () => string | null;
    /** What the office observes, or a function that observes it afresh each time it is asked. */
    offices?: OfficeObservation | (() => OfficeObservation);
  } = {},
) {
  const files = withTools(options.files ?? miniTemplateFiles(), options.tools ?? ['message.send']);
  if (options.knowledge) {
    const settings = Object.entries(options.knowledge).map(
      ([key, value]) => `  ${key}: ${value}\n`,
    );
    files.set('company.yaml', `${files.get('company.yaml')}knowledge:\n${settings.join('')}`);
  }
  const test = await foundTestCompany({ files });
  const { handles } = (await test.model()).org;
  const ids = {
    ceo: handles.ceo as string,
    head: handles['eng-head'] as string,
    dev: handles.dev as string,
    cfo: handles.cfo as string,
  };
  const provider = new TestProvider(options.script ?? (() => null));
  const limits: RuntimeLimits = {
    ...DEFAULT_RUNTIME_LIMITS,
    maxActiveAgents: 2,
    ...options.limits,
  };
  const scheduler = new Scheduler({
    ledger: test.ledger,
    state: test.model,
    definition: () => test.definition,
    limits: () => limits,
    office: test.keys.officeId,
    provider: options.provider ?? provider,
    clock: test.clock,
    ids: seededIds(7),
    onError: (error) => errors.push(error),
    ...(options.automatic === false ? { automatic: false } : {}),
    ...(options.failedWakeRetry ? { failedWakeRetry: options.failedWakeRetry } : {}),
    ...(options.onRetry ? { onRetry: options.onRetry } : {}),
    ...(options.halted ? { halted: options.halted } : {}),
    ...(options.offices
      ? {
          offices: async () =>
            typeof options.offices === 'function'
              ? options.offices()
              : (options.offices as OfficeObservation),
        }
      : {}),
  });
  running.push(scheduler);
  return { test, ids, provider, scheduler };
}

async function entries(test: TestCompany, type: string) {
  return (await test.store.readOrdered(null, 10_000)).filter((e) => e.type === type);
}

async function wokeFor(test: TestCompany, agent: string) {
  return (await entries(test, EVENT_TYPES.agentWoke))
    .filter((e) => e.actor === agent)
    .map(
      (e) =>
        (e.payload as { trigger: { kind: string; message: string | null; entry?: string } })
          .trigger,
    );
}

describe('the scheduler', () => {
  it('wakes the other member of a direct message, who answers', async () => {
    const { test, ids, provider, scheduler } = await setup({
      script: (agent) => (agent === 'dev' ? send('board', 'On it.') : null),
    });
    await scheduler.start();
    const dm = await boardPost(test, '@dev', 'Can you fix the login bug?');
    await scheduler.idle();

    const model = await test.model();
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'message', message: dm.id }]);
    expect(model.wakes.agents[ids.dev]).toMatchObject({ wakes: 1, lastOutcome: 'completed' });
    expect(model.wakes.active).toEqual({});
    expect(model.messaging.read[ids.dev]?.[dm.id]).toBe(true);
    const reply = Object.values(model.messaging.messages).find((m) => m.author === ids.dev);
    expect(reply).toMatchObject({ channel: dm.channel, body: 'On it.', hops: 1 });
    expect(provider.requests).toHaveLength(2);
    expect(scheduler.status()).toEqual({ running: [], queued: [], retrying: [] });
  });

  it('wakes nobody and records nothing while the office may not write', async () => {
    const reason = 'This company needs Directorate protocol 3; upgrade this office';
    const { test, ids, provider, scheduler } = await setup({ halted: () => reason });
    await scheduler.start();
    await boardPost(test, '@dev', 'Can you fix the login bug?');
    await scheduler.idle();
    const written = await test.store.count();

    expect(await scheduler.wake(ids.dev)).toEqual({ status: 'skipped', reason });
    expect(await scheduler.checkWork()).toEqual([]);
    expect(await wokeFor(test, ids.dev)).toEqual([]);
    expect(await test.store.count()).toBe(written);
    expect(provider.requests).toHaveLength(0);
  });

  it('wakes the agents a message mentions, but not its author', async () => {
    const { test, ids, scheduler } = await setup({
      script: (agent) => (agent === 'eng-head' ? send('#eng', 'Thanks @dev, I will look.') : null),
    });
    await scheduler.start();
    const question = await boardPost(test, '#eng', '@eng-head who owns the build?');
    await scheduler.idle();

    expect(await wokeFor(test, ids.head)).toEqual([{ kind: 'mention', message: question.id }]);
    // The head's answer mentions @dev, who wakes for it; the head does not wake for its own post.
    const answer = Object.values((await test.model()).messaging.messages).find(
      (m) => m.author === ids.head,
    );
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'mention', message: answer?.id }]);
    expect(await wokeFor(test, ids.ceo)).toEqual([]);
  });

  it('stops a conversation between agents at the hop limit and records why', async () => {
    const { test, ids, scheduler } = await setup({
      limits: { maxHops: 3 },
      script: (agent) =>
        agent === 'dev'
          ? send('@eng-head', 'ping')
          : agent === 'eng-head'
            ? send('@dev', 'pong')
            : null,
    });
    await scheduler.start();
    await boardPost(test, '@dev', 'Talk to your lead.');
    await scheduler.idle();

    const model = await test.model();
    expect(model.wakes.agents[ids.dev]?.wakes).toBe(2);
    expect(model.wakes.agents[ids.head]?.wakes).toBe(1);
    const last = Object.values(model.messaging.messages).find((m) => m.hops === 3);
    expect(last).toMatchObject({ author: ids.dev, body: 'ping' });
    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => [e.actor, e.payload])).toEqual([
      [
        'system',
        { agent: ids.head, trigger: { kind: 'message', message: last?.id }, reason: 'hop_limit' },
      ],
    ]);
    expect(dropped[0]?.causationId).toBe(last?.id);
  });

  it('coalesces triggers that arrive during a wake into one more wake', async () => {
    const { test, ids, provider, scheduler } = await setup();
    await scheduler.start();
    provider.hold();
    const first = await boardPost(test, '@dev', 'one');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await boardPost(test, '@dev', 'two');
    const third = await boardPost(test, '@dev', 'three');
    expect(scheduler.status()).toEqual({ running: [ids.dev], queued: [], retrying: [] });
    provider.release();
    await scheduler.idle();

    expect(await wokeFor(test, ids.dev)).toEqual([
      { kind: 'message', message: first.id },
      { kind: 'message', message: third.id },
    ]);
    const read = (await test.model()).messaging.read[ids.dev] ?? {};
    expect(Object.keys(read)).toHaveLength(3);
  });

  it('runs at most max_active_agents wakes at once', async () => {
    const { test, ids, provider, scheduler } = await setup({ limits: { maxActiveAgents: 1 } });
    await scheduler.start();
    provider.hold();
    await boardPost(test, '@dev', 'one');
    await boardPost(test, '@eng-head', 'two');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    expect(scheduler.status()).toEqual({ running: [ids.dev], queued: [ids.head], retrying: [] });
    provider.release();
    await scheduler.idle();

    const { agents } = (await test.model()).wakes;
    expect([agents[ids.dev]?.wakes, agents[ids.head]?.wakes]).toEqual([1, 1]);
  });

  it('drops automatic wakes over the hourly rate limit, but not manual ones', async () => {
    const { test, ids, scheduler } = await setup({ limits: { maxWakesPerHour: 1 } });
    await scheduler.start();
    await boardPost(test, '@dev', 'one');
    await scheduler.idle();
    const second = await boardPost(test, '@dev', 'two');
    await scheduler.idle();

    expect((await test.model()).wakes.agents[ids.dev]?.wakes).toBe(1);
    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => e.payload)).toEqual([
      { agent: ids.dev, trigger: { kind: 'message', message: second.id }, reason: 'rate_limit' },
    ]);

    const result = await scheduler.wake(ids.dev);
    expect(result).toMatchObject({ status: 'slept', outcome: 'completed', read: [second.id] });
    expect((await test.model()).wakes.agents[ids.dev]?.wakes).toBe(2);
  });

  it('runs a manual wake after the wake already running', async () => {
    const { test, ids, provider, scheduler } = await setup();
    await scheduler.start();
    provider.hold();
    await boardPost(test, '@dev', 'one');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    const manual = scheduler.wake(ids.dev);
    expect(scheduler.status()).toEqual({ running: [ids.dev], queued: [ids.dev], retrying: [] });
    provider.release();

    expect(await manual).toMatchObject({ status: 'slept', outcome: 'completed' });
    expect((await wokeFor(test, ids.dev)).map((t) => t.kind)).toEqual(['message', 'manual']);
  });

  it('closes wakes a stopped office left open, then answers what is unread', async () => {
    const { test, ids, scheduler } = await setup();
    const wake = newId('wak', seededIds(9));
    await test.ledger.append({
      type: EVENT_TYPES.agentWoke,
      actor: ids.dev as Actor,
      subject: ids.dev,
      payload: { wake, trigger: { kind: 'manual', message: null } },
    });
    const dm = await boardPost(test, '@dev', 'Are you there?');
    await scheduler.start();
    await scheduler.idle();

    const slept = await entries(test, EVENT_TYPES.agentSlept);
    expect(slept[0]?.payload).toMatchObject({
      wake,
      outcome: 'failed',
      error: 'interrupted',
      read: [],
    });
    expect(await wokeFor(test, ids.dev)).toEqual([
      { kind: 'manual', message: null },
      { kind: 'message', message: dm.id },
    ]);
    expect((await test.model()).wakes.agents[ids.dev]?.lastOutcome).toBe('completed');
  });

  it('interrupts running wakes when it stops', async () => {
    const { test, ids, provider, scheduler } = await setup();
    await scheduler.start();
    provider.hold();
    await boardPost(test, '@dev', 'one');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await scheduler.stop();

    const model = await test.model();
    expect(model.wakes.active).toEqual({});
    expect(model.wakes.agents[ids.dev]?.lastOutcome).toBe('failed');
    expect(await scheduler.wake(ids.dev)).toEqual({
      status: 'skipped',
      reason: 'The daemon is stopping',
    });
  });

  it('wakes no one by itself when automatic wakes are off', async () => {
    const { test, ids, scheduler } = await setup({ automatic: false });
    await scheduler.start();
    const dm = await boardPost(test, '@dev', 'one');
    await scheduler.idle();
    expect((await test.model()).wakes.agents[ids.dev]).toBeUndefined();

    expect(await scheduler.wake(ids.dev)).toMatchObject({ status: 'slept', read: [dm.id] });
  });

  it('lets the offline demo model answer direct messages and mentions without looping', async () => {
    const { test, ids, scheduler } = await setup({ provider: createDemoProvider() });
    await scheduler.start();
    const dm = await boardPost(test, '@dev', 'Hello?');
    const question = await boardPost(test, '#eng', '@eng-head status?');
    await scheduler.idle();

    const messages = Object.values((await test.model()).messaging.messages);
    expect(messages).toHaveLength(4);
    expect(messages.map((m) => [m.author, m.channel, m.replyTo])).toEqual(
      expect.arrayContaining([
        ['board', dm.channel, null],
        ['board', question.channel, null],
        [ids.dev, dm.channel, null],
        [ids.head, question.channel, question.id],
      ]),
    );
    expect(messages.every((m) => m.mentions.length === 0 || m.author === 'board')).toBe(true);
  });

  it('wakes each agent for the work that needs it', async () => {
    const { test, ids, provider, scheduler } = await setup();
    await scheduler.start();
    const { goal, initiative, task } = await seedWork(test);
    await scheduler.idle();

    const { work } = await test.model();
    const entry = (id: string) =>
      work.goals[id]?.entry ?? work.initiatives[id]?.entry ?? work.tasks[id]?.entry;
    expect(await wokeFor(test, ids.ceo)).toEqual([
      { kind: 'work', message: null, entry: entry(goal) },
    ]);
    expect(await wokeFor(test, ids.head)).toEqual([
      { kind: 'work', message: null, entry: entry(initiative) },
    ]);
    expect(await wokeFor(test, ids.dev)).toEqual([
      { kind: 'work', message: null, entry: entry(task) },
    ]);
    expect(work.notices).toEqual({});
    expect(provider.requests.map((r) => r.messages[1]?.content.split(':')[0])).toEqual(
      Array(3).fill('You were woken because there is work for you'),
    );
  });

  it('wakes agents for work left from before a restart, after their messages', async () => {
    const { test, ids, scheduler } = await setup();
    await seedWork(test);
    const dm = await boardPost(test, '@dev', 'Any questions about the task?');
    await scheduler.start();
    await scheduler.idle();

    expect((await wokeFor(test, ids.head)).map((t) => t.kind)).toEqual(['work']);
    // The message woke dev, and that wake showed its task too.
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'message', message: dm.id }]);
    expect((await test.model()).work.notices).toEqual({});
  });

  it('drops work wakes over the hourly rate limit', async () => {
    const { test, ids, scheduler } = await setup({ limits: { maxWakesPerHour: 1 } });
    await scheduler.start();
    await boardPost(test, '@dev', 'Morning.');
    await scheduler.idle();
    const { task } = await seedWork(test);
    await scheduler.idle();

    const model = await test.model();
    const entry = model.work.tasks[task]?.entry;
    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => [e.causationId, e.payload])).toEqual([
      [entry, { agent: ids.dev, trigger: { kind: 'work', entry }, reason: 'rate_limit' }],
    ]);
    // The notice waits for dev's next wake.
    expect(model.work.notices[ids.dev]?.map((n) => n.reason)).toEqual(['task_assigned']);
    expect(await scheduler.wake(ids.dev)).toMatchObject({ status: 'slept', work: [entry] });
  });

  it('wakes whoever a question reaches, then its asker with the answer', async () => {
    const { test, ids, scheduler } = await setup({
      provider: createDemoProvider(),
      tools: ['message.send', 'knowledge.answer'],
    });
    await scheduler.start();
    const question = await askQuestion(test, ids.dev, ids.head);
    await scheduler.idle();

    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.knowledge.questions[question]?.answer).toMatchObject({ by: ids.head });
    expect(model.knowledge.questions[question]?.answer?.body).toContain('placeholder');
    const trigger = { kind: 'knowledge', message: null, item: question };
    expect(await wokeFor(test, ids.head)).toEqual([trigger]);
    expect(await wokeFor(test, ids.dev)).toEqual([trigger]);
    expect(model.knowledge.notices).toEqual({});
    // The demo model notes the answer without writing anything more.
    expect(Object.keys(model.messaging.messages)).toEqual([]);
  });

  it('drops question wakes over the hourly rate limit', async () => {
    const { test, ids, scheduler } = await setup({ limits: { maxWakesPerHour: 1 } });
    await scheduler.start();
    await boardPost(test, '@eng-head', 'Morning.');
    await scheduler.idle();
    const question = await askQuestion(test, ids.dev, ids.head);
    await scheduler.idle();

    const model = await test.model();
    const entry = model.knowledge.questions[question]?.entry;
    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => [e.causationId, e.payload])).toEqual([
      [
        entry,
        { agent: ids.head, trigger: { kind: 'knowledge', item: question }, reason: 'rate_limit' },
      ],
    ]);
    // The notice waits for the next wake, which shows the question.
    expect(model.knowledge.notices[ids.head]?.map((n) => n.reason)).toEqual(['question_asked']);
    expect(await scheduler.wake(ids.head)).toMatchObject({
      status: 'slept',
      knowledge: [question],
    });
  });

  it('passes on questions nobody answers in time, waking whoever gets them', async () => {
    const { test, ids, provider, scheduler } = await setup({
      knowledge: { answer_minutes: 30 },
      tools: ['message.send', 'knowledge.answer'],
    });
    await scheduler.start();
    const question = await askQuestion(test, ids.dev, ids.head);
    // The head wakes but does not answer.
    await scheduler.idle();
    test.clock.advance(29 * 60_000);
    expect(await scheduler.checkWork()).toEqual([]);

    test.clock.advance(60_000);
    // The head was asked already, so it goes to the curator: the CEO, as there is no CKO.
    expect((await scheduler.checkWork()).map((e) => e.payload)).toEqual([
      { question, to: ids.ceo, level: 1 },
    ]);
    await scheduler.idle();
    expect(await wokeFor(test, ids.ceo)).toEqual([
      { kind: 'knowledge', message: null, item: question },
    ]);
    expect(provider.requests.at(-1)?.messages[1]?.content).toMatch(
      /^You were woken because nobody answered a question @dev asked, so it was passed on to you/,
    );

    test.clock.advance(30 * 60_000);
    expect((await scheduler.checkWork()).map((e) => e.payload)).toEqual([
      { question, to: 'board', level: 2 },
    ]);
    test.clock.advance(300 * 60_000);
    expect(await scheduler.checkWork()).toEqual([]);
    expect((await test.model()).rejected).toEqual([]);
  });

  it('asks the curator to review candidates and marks stale pages when due, waking it', async () => {
    const { test, ids, provider, scheduler } = await setup({
      knowledge: { review_batch: 2, stale_days: 30 },
      tools: ['message.send', 'wiki.read', 'wiki.write', 'knowledge.reject', 'wiki.review'],
    });
    await scheduler.start();
    const write = async (draft: EventDraft) => {
      const rejected = await appendChecked(test, draft);
      if (rejected) throw new Error(`${draft.type} was rejected: ${rejected}`);
    };
    const page = newId('pag', seededIds(51));
    await write({
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      payload: {
        page,
        base: null,
        path: 'wiki/faq/release-days.md',
        title: 'Release days',
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Fridays.',
        sources: [],
        resolves: [],
      },
    });
    const candidates: string[] = [];
    for (const seed of [52, 53]) {
      test.clock.advance(1000);
      const candidate = newId('kcd', seededIds(seed));
      candidates.push(candidate);
      await write({
        type: EVENT_TYPES.knowledgeCandidateProposed,
        actor: ids.dev as Actor,
        payload: {
          candidate,
          page: null,
          base: null,
          title: 'Release timing',
          kind: 'faq',
          department: null,
          acl: null,
          body: 'Fridays at noon.',
          sources: [],
        },
      });
    }
    await scheduler.idle();
    expect(await wokeFor(test, ids.ceo)).toEqual([]);

    // Two candidates make a batch for the curator: the CEO, as there is no CKO.
    const [requested] = await scheduler.checkWork();
    expect(requested).toMatchObject({
      type: EVENT_TYPES.knowledgeReviewRequested,
      payload: { curator: ids.ceo, candidates },
    });
    await scheduler.idle();
    expect(await wokeFor(test, ids.ceo)).toEqual([
      { kind: 'knowledge', message: null, item: candidates[0] },
    ]);
    expect(provider.requests.at(-1)?.messages[1]?.content).toMatch(
      /^You were woken as the curator: 2 candidates to review \(/,
    );

    test.clock.advance(30 * 86_400_000);
    const [marked] = await scheduler.checkWork();
    expect(marked).toMatchObject({
      type: EVENT_TYPES.knowledgeMarkedStale,
      payload: { curator: ids.ceo, pages: [{ page }] },
    });
    await scheduler.idle();
    expect((await wokeFor(test, ids.ceo)).at(-1)).toEqual({
      kind: 'knowledge',
      message: null,
      item: page,
    });
    // The candidates were shown already; only the stale page is new.
    expect(provider.requests.at(-1)?.messages[1]?.content).toMatch(
      /^You were woken as the curator: 1 stale page \(/,
    );
    expect(await scheduler.checkWork()).toEqual([]);
    expect((await test.model()).rejected).toEqual([]);
  });

  it('carries a goal from the Board to closed as each agent does its work', async () => {
    const call = (name: string, args: Record<string, JsonValue>): Answer => ({
      toolCalls: [{ id: 'call_1', name, arguments: args }],
    });
    const dod = ['It is done'];
    const { test, ids, provider, scheduler } = await setup({
      tools: [
        'message.send',
        'goal.plan',
        'task.assign',
        'task.update',
        'review.request',
        'review.submit',
        'work.audit',
      ],
      script: (agent, request) => {
        const content = request.messages[1]?.content ?? '';
        const item = /<work id="([a-z]{3}_[0-9A-Z]+)"/.exec(content)?.[1] ?? '';
        const woken = (reason: string) => content.includes(`there is work for you: ${reason}`);
        if (agent === 'ceo' && woken('the Board set a goal')) {
          const plan = { title: 'Sign-up', scope: 'Sign-up.', dod, owner: '@eng-head' };
          return call('goal.plan', { goal: item, initiatives: [plan] });
        }
        if (agent === 'ceo' && (woken('every task') || woken('every initiative'))) {
          return call('work.audit', { item, verdict: 'passed', notes: 'Checked.' });
        }
        if (agent === 'eng-head' && woken('you were made the owner')) {
          return call('task.assign', {
            initiative: item,
            title: 'Build it',
            description: 'Build sign-up.',
            dod,
            assignee: '@dev',
          });
        }
        if (agent === 'eng-head' && woken('a task was submitted for your review')) {
          return call('review.submit', { task: item, verdict: 'passed' });
        }
        if (agent === 'dev' && woken('you were assigned a task')) {
          return call('review.request', { task: item, summary: 'Built.', result: 'It works.' });
        }
        return null;
      },
    });
    await scheduler.start();
    await seedGoal(test);
    await scheduler.idle();

    const model = await test.model();
    expect(model.rejected).toEqual([]);
    const [goal] = Object.values(model.work.goals);
    const [initiative] = Object.values(model.work.initiatives);
    const [task] = Object.values(model.work.tasks);
    expect(goal?.status).toBe('closed');
    expect(initiative).toMatchObject({ status: 'closed', createdBy: ids.ceo, owner: ids.head });
    expect(task).toMatchObject({ status: 'done', createdBy: ids.head, assignee: ids.dev });
    // The CEO planned, audited the initiative, then audited the goal its audit had finished;
    // then, as the curator, it was woken to write the closed goal up.
    const kinds = async (agent: string) => (await wokeFor(test, agent)).map((t) => t.kind);
    expect(await kinds(ids.ceo)).toEqual(['work', 'work', 'work', 'knowledge']);
    const curation = provider.requests.at(-1)?.messages[1]?.content ?? '';
    expect(curation).toMatch(/^You were woken as the curator: 1 closed goal to write up \(/);
    expect(curation).toContain(`<goal id="${goal?.id}"`);
    expect(curation).toContain(`Work: ${initiative?.id}, ${task?.id}`);
    expect(curation).toContain('You do not have wiki.write; leave what needs it for the Board.');
    expect(model.knowledge.curation).toEqual([]);
    expect(await kinds(ids.head)).toEqual(['work', 'work']);
    expect(await kinds(ids.dev)).toEqual(['work']);
    expect(model.work.notices).toEqual({});
  });

  it('records stalls each heartbeat and thrash after a review, waking who must act', async () => {
    const { test, ids, scheduler } = await setup({ limits: { heartbeatMinutes: 30 } });
    await scheduler.start();
    const { task } = await seedWork(test);
    await scheduler.idle();
    expect(await scheduler.checkWork()).toEqual([]);

    test.clock.advance(30 * 60_000);
    const [stalled] = await scheduler.checkWork();
    expect(stalled).toMatchObject({ type: EVENT_TYPES.taskStalled, actor: 'system' });
    await scheduler.idle();
    expect((await wokeFor(test, ids.dev)).map((t) => t.entry)).toEqual([
      (await test.model()).work.tasks[task]?.entry,
      stalled?.id,
    ]);

    // Four rounds of requested changes: the fourth escalates to the sponsor at once.
    for (const round of [1, 2, 3, 4]) {
      await test.ledger.append([
        {
          type: EVENT_TYPES.taskSubmitted,
          actor: ids.dev as Actor,
          payload: { task, round, summary: 'Done.', result: 'It works.' },
        },
        {
          type: EVENT_TYPES.reviewSubmitted,
          actor: ids.head as Actor,
          payload: {
            task,
            round,
            gate: 'acceptance',
            verdict: 'changes_requested',
            findings: ['Not yet.'],
          },
        },
      ]);
      await scheduler.idle();
    }
    const escalations = await entries(test, EVENT_TYPES.taskEscalated);
    expect(escalations.map((e) => e.payload)).toEqual([
      { task, to: ids.ceo, level: 1, reason: 'thrash' },
    ]);
    expect((await wokeFor(test, ids.ceo)).map((t) => t.entry)).toContain(escalations[0]?.id);
  });
});

/** An agent asks another a question directly; returns its id. */
async function askQuestion(test: TestCompany, asker: string, to: string): Promise<string> {
  const question = newId('qst', seededIds(31));
  const rejected = await appendChecked(test, {
    type: EVENT_TYPES.questionAsked,
    actor: asker as Actor,
    subject: question,
    payload: {
      question,
      body: 'Is the build green?',
      to: { kind: 'agent', agent: to },
      routedTo: [to],
      kbHits: [],
      depth: 1,
      inReplyTo: null,
    },
  });
  if (rejected) throw new Error(rejected);
  return question;
}

async function seedGoal(test: TestCompany): Promise<void> {
  await test.ledger.append({
    type: EVENT_TYPES.goalSet,
    actor: 'board',
    payload: {
      goal: newId('gol', seededIds(21)),
      title: 'Ship the beta',
      outcome: 'Customers can sign up.',
      dod: ['Sign-up works'],
      priority: 'normal',
      signOffRequired: false,
    },
  });
}

describe('the scheduler and failing providers', () => {
  /** Fails with each kind given, in order, then answers as the script says. */
  function failing(kinds: ModelProviderErrorKind[], script: Script): ModelProvider {
    const inner = new TestProvider(script);
    return {
      id: 'mock',
      complete: (request) => {
        const kind = kinds.shift();
        return kind
          ? Promise.reject(new ModelProviderError(kind, `The provider failed: ${kind}`))
          : inner.complete(request);
      },
    };
  }

  it('wakes an agent again after a growing backoff until its provider answers', async () => {
    const kinds: ModelProviderErrorKind[] = ['rate_limited', 'unavailable', 'unavailable'];
    const delays: number[] = [];
    const { test, ids, scheduler } = await setup({
      provider: failing(kinds, (agent) => (agent === 'dev' ? send('board', 'On it.') : null)),
      failedWakeRetry: { firstMs: 10, maxMs: 25 },
      onRetry: (_, delayMs) => delays.push(delayMs),
    });
    await scheduler.start();
    const dm = await boardPost(test, '@dev', 'Can you fix the login bug?');
    await vi.waitFor(() => expect(scheduler.status().retrying).toEqual([ids.dev]), {
      interval: 1,
    });
    await vi.waitFor(async () =>
      expect((await test.model()).wakes.agents[ids.dev]?.lastOutcome).toBe('completed'),
    );
    await scheduler.idle();
    expect(scheduler.status().retrying).toEqual([]);

    expect(delays).toEqual([10, 20, 25]);
    expect(await wokeFor(test, ids.dev)).toEqual(
      Array.from({ length: 4 }, () => ({ kind: 'message', message: dm.id })),
    );
    const model = await test.model();
    expect(model.messaging.read[ids.dev]?.[dm.id]).toBe(true);
    expect(Object.values(model.messaging.messages).map((m) => m.body)).toContain('On it.');

    // A wake that succeeds resets the backoff.
    kinds.push('unavailable');
    await boardPost(test, '@dev', 'And the logout bug?');
    await vi.waitFor(async () => expect(await wokeFor(test, ids.dev)).toHaveLength(6));
    expect(delays).toEqual([10, 20, 25, 10]);
  });

  it('leaves failures retrying cannot fix for the next trigger', async () => {
    const delays: number[] = [];
    const { test, ids, scheduler } = await setup({
      provider: failing(['unknown_model'], () => null),
      failedWakeRetry: { firstMs: 1, maxMs: 1 },
      onRetry: (_, delayMs) => delays.push(delayMs),
    });
    await scheduler.start();
    await boardPost(test, '@dev', 'one');
    await scheduler.idle();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await scheduler.idle();
    expect(delays).toEqual([]);
    expect((await test.model()).wakes.agents[ids.dev]).toMatchObject({
      wakes: 1,
      lastOutcome: 'failed',
    });

    // The next message wakes it, and it sees both.
    const second = await boardPost(test, '@dev', 'two');
    await scheduler.idle();
    const model = await test.model();
    expect(model.wakes.agents[ids.dev]).toMatchObject({ wakes: 2, lastOutcome: 'completed' });
    expect(model.messaging.read[ids.dev]?.[second.id]).toBe(true);
    expect(Object.keys(model.messaging.read[ids.dev] ?? {})).toHaveLength(2);
  });
});

describe('the scheduler and budgets', () => {
  const budgetCap = (scope: string, tokens: number): EventDraft => ({
    type: EVENT_TYPES.budgetSet,
    actor: 'board',
    payload: { scope, tokens, warnAt: null, pauseAt: null, approval: null },
  });

  it('holds a paused agent with its triggers unread until the Board raises the cap', async () => {
    const { test, ids, scheduler } = await setup({
      script: (agent) => (agent === 'ceo' ? send('@eng-head', 'Can you look at the build?') : null),
    });
    await scheduler.start();
    const scope = `agent:${ids.head}`;
    expect(await appendChecked(test, budgetCap(scope, 100))).toBeUndefined();
    // Wakes the Board starts run anyway: this one spends 110 tokens, past the cap.
    await scheduler.wake(ids.head);
    await scheduler.wake(ids.ceo);
    await scheduler.idle();

    const model = await test.model();
    const ask = Object.values(model.messaging.messages).find((m) => m.author === ids.ceo);
    expect(await wokeFor(test, ids.head)).toEqual([{ kind: 'manual', message: null }]);
    expect(model.messaging.read[ids.head]?.[ask?.id as string]).toBeUndefined();
    expect(await entries(test, EVENT_TYPES.triggerDropped)).toEqual([]);
    const crossed = await entries(test, EVENT_TYPES.budgetThresholdCrossed);
    expect(crossed.map((e) => e.payload)).toEqual([
      { scope, period: '2026-01', level: 'warn', spent: 110, cap: 100 },
      { scope, period: '2026-01', level: 'pause', spent: 110, cap: 100 },
    ]);

    // Less than context_tokens of headroom is too little to wake for.
    expect(await appendChecked(test, budgetCap(scope, 12_000))).toBeUndefined();
    await scheduler.idle();
    expect(await wokeFor(test, ids.head)).toHaveLength(1);
    expect(await appendChecked(test, budgetCap(scope, 100_000))).toBeUndefined();
    await scheduler.idle();
    expect(await wokeFor(test, ids.head)).toEqual([
      { kind: 'manual', message: null },
      { kind: 'message', message: ask?.id },
    ]);
  });

  it('wakes a paused agent for messages from the Board', async () => {
    const { test, ids, scheduler } = await setup();
    await scheduler.start();
    await appendChecked(test, budgetCap('company', 10));
    const dm = await boardPost(test, '@dev', 'Is the build green?');
    await scheduler.idle();
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'message', message: dm.id }]);
  });

  it("clips a wake's token limit to the headroom its budgets leave", async () => {
    const { test, ids, scheduler } = await setup({
      limits: { contextTokens: 50 },
      script: (agent) => (agent === 'ceo' ? send('@dev', 'Please fix the build.') : null),
    });
    await scheduler.start();
    await appendChecked(test, budgetCap('department:eng', 60));
    await scheduler.wake(ids.ceo);
    await scheduler.idle();

    const slept = (await entries(test, EVENT_TYPES.agentSlept)).filter((e) => e.actor === ids.dev);
    expect(slept.map((e) => e.payload)).toMatchObject([{ outcome: 'limit', modelCalls: 0 }]);
    const limits = await entries(test, EVENT_TYPES.wakeLimitReached);
    expect(limits.filter((e) => e.actor === ids.dev).map((e) => e.payload)).toMatchObject([
      { limit: 'tokens' },
    ]);
  });

  it('reserves running wakes against their scopes, so a wake the rest cannot afford waits', async () => {
    const { test, ids, scheduler } = await setup({
      limits: { maxTokensPerWake: 20_000 },
      script: (agent) =>
        agent === 'ceo' ? send('#eng', '@eng-head @dev the build is red.') : null,
    });
    await scheduler.start();
    await appendChecked(test, budgetCap('department:eng', 30_000));
    await scheduler.wake(ids.ceo);
    await scheduler.idle();

    const wakes = (await test.store.readOrdered(null, 10_000))
      .filter((e) => e.type === EVENT_TYPES.agentWoke || e.type === EVENT_TYPES.agentSlept)
      .filter((e) => e.actor === ids.head || e.actor === ids.dev)
      .map((e) => [e.type, e.actor]);
    expect(wakes.map(([type]) => type)).toEqual([
      EVENT_TYPES.agentWoke,
      EVENT_TYPES.agentSlept,
      EVENT_TYPES.agentWoke,
      EVENT_TYPES.agentSlept,
    ]);
    expect(new Set(wakes.map(([, actor]) => actor))).toEqual(new Set([ids.head, ids.dev]));
  });

  it('spends only its share while an office that may spend is apart, and goes on once it is back', async () => {
    let heard: number | null = null;
    const offices = (): OfficeObservation => {
      const at = heard;
      return { away: () => false, forked: () => false, lastHeard: () => at };
    };
    const { test, ids, scheduler } = await setup({
      offices,
      limits: { contextTokens: 100 },
      script: (agent) => (agent === 'ceo' ? send('@dev', 'Please fix the build.') : null),
    });
    const desk = test.keys.officeId;
    const laptop = testOfficeKeys(2);
    await appendChecked(test, {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    await appendChecked(test, {
      type: EVENT_TYPES.agentRehomed,
      actor: 'board',
      subject: ids.head,
      payload: { agent: ids.head, office: laptop.officeId },
    });
    const opened = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: test.clock,
      company: test.company,
      bootstrap: [{ office: desk, publicKey: test.keys.publicKey }],
    });
    await opened.ledger.ingest(await test.store.readOrdered(null, 10_000));
    await scheduler.start();
    // The desk hosts two of the three agents. Apart from the laptop it may spend two thirds of
    // 400; the CEO's wake spends 220 of that, leaving too little for dev to wake, though the
    // company has 180 left.
    expect(
      await appendChecked(test, {
        ...budgetCap('company', 400),
        payload: { scope: 'company', tokens: 400, warnAt: 0.8, pauseAt: 1, approval: null },
      }),
    ).toBeUndefined();
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    expect(await wokeFor(test, ids.dev)).toEqual([]);
    await scheduler.checkWork();
    expect(await wokeFor(test, ids.dev)).toEqual([]);

    // Once the desk hears from the laptop and takes its entries, dev wakes, with the 180 left:
    // too few for its context, so it sleeps having spent nothing.
    heard = test.clock.now();
    await test.ledger.ingest(
      await opened.ledger.append({
        type: EVENT_TYPES.officeAdvertised,
        actor: 'system',
        subject: laptop.officeId,
        payload: { office: laptop.officeId, addresses: [], protocol: MESH_PROTOCOL },
      }),
    );
    await scheduler.idle();
    expect(await wokeFor(test, ids.dev)).toMatchObject([{ kind: 'message' }]);
    const slept = (await entries(test, EVENT_TYPES.agentSlept)).filter((e) => e.actor === ids.dev);
    expect(slept.map((e) => e.payload)).toMatchObject([{ outcome: 'limit', modelCalls: 0 }]);
  });
});

describe('the scheduler and approvals', () => {
  it('lets an agent ask the Board for a decision, and wakes it with the answer', async () => {
    const ask = {
      toolCalls: [
        {
          id: 'call_1',
          name: 'approval.request',
          arguments: {
            summary: 'May we spend a week on the migration?',
            reason: 'Builds are slow.',
          },
        },
      ],
    };
    const { test, ids, provider, scheduler } = await setup({
      tools: ['message.send', 'approval.request'],
      script: (agent, request) =>
        agent === 'dev' && request.messages[1]?.content.startsWith('The Board woke you')
          ? ask
          : null,
    });
    await scheduler.start();
    await scheduler.wake(ids.dev);
    // Asking the same again returns the pending request.
    await scheduler.wake(ids.dev);
    await scheduler.idle();

    let model = await test.model();
    const [approval, ...others] = Object.values(model.governance.approvals);
    expect(others).toEqual([]);
    expect(approval).toMatchObject({
      requester: ids.dev,
      tool: null,
      summary: 'May we spend a week on the migration?',
      reason: 'Builds are slow.',
      reviewers: ['board'],
      rule: 'decision',
      status: 'pending',
    });
    const results = provider.requests
      .map((r) => r.messages.at(-1))
      .filter((m) => m?.role === 'tool')
      .map((m) => JSON.parse(m?.content ?? '{}'));
    expect(results).toMatchObject([
      { ok: true, approval: approval?.id, status: 'pending' },
      { ok: true, approval: approval?.id, status: 'pending' },
    ]);

    const decision: EventDraft = {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: approval?.id as string, verdict: 'approved', note: 'Go ahead.' },
    };
    expect(await appendChecked(test, decision)).toBeUndefined();
    await scheduler.idle();

    expect((await wokeFor(test, ids.dev)).at(-1)).toEqual({
      kind: 'governance',
      message: null,
      item: approval?.id,
    });
    const context = provider.requests.at(-1)?.messages[1]?.content ?? '';
    expect(context).toMatch(
      new RegExp(
        `^You were woken because your approval ${approval?.id} was approved by the Board\\. Their note: "Go ahead\\."`,
      ),
    );
    expect(context).toContain('Act on the decision now');
    model = await test.model();
    expect(model.governance.notices[ids.dev]).toBeUndefined();
    const slept = (await entries(test, EVENT_TYPES.agentSlept)).at(-1);
    expect(slept?.payload).toMatchObject({ governance: [approval?.id] });
  });
});

describe('the scheduler and gated actions', () => {
  const GOAL = /gol_[0-9A-HJKMNP-TV-Z]{26}/;
  const planArgs = (goal: string) => ({
    goal,
    initiatives: [
      { title: 'Build sign-up', scope: 'The sign-up form.', dod: ['It works'], owner: 'eng-head' },
    ],
  });
  const supervised: EventDraft = {
    type: EVENT_TYPES.autonomyChanged,
    actor: 'board',
    payload: { autonomy: 'supervised' },
  };

  it('turns a gated call into an approval, and runs it as the agent once the Board approves', async () => {
    let plans = 0;
    const { test, ids, provider, scheduler } = await setup({
      tools: ['message.send', 'goal.plan'],
      script: (agent, request) => {
        const goal = GOAL.exec(request.messages[1]?.content ?? '')?.[0];
        if (agent !== 'ceo' || !goal || plans >= 2) return null;
        plans++;
        return {
          content: 'Sign-up comes first.',
          toolCalls: [{ id: 'call_1', name: 'goal.plan', arguments: planArgs(goal) }],
        };
      },
    });
    await test.ledger.append(supervised);
    await scheduler.start();
    await seedGoal(test);
    await scheduler.idle();
    // Asked again in a later wake, the same call returns the pending request.
    await scheduler.wake(ids.ceo);
    await scheduler.idle();

    let model = await test.model();
    expect(Object.keys(model.work.initiatives)).toEqual([]);
    const [approval, ...others] = Object.values(model.governance.approvals);
    expect(others).toEqual([]);
    expect(approval).toMatchObject({
      requester: ids.ceo,
      tool: 'goal.plan',
      class: 'plan',
      summary: 'Plan "Ship the beta" into 1 initiative for @eng-head',
      reason: 'Sign-up comes first.',
      reviewers: ['board'],
      rule: 'autonomy:supervised',
      status: 'pending',
    });
    const told = provider.requests
      .map((r) => r.messages.at(-1))
      .filter((m) => m?.role === 'tool')
      .map((m) => JSON.parse(m?.content ?? '{}'));
    expect(told).toMatchObject([
      { ok: false, pending: true, approval: approval?.id, waits_for: 'the Board' },
      { ok: false, pending: true, approval: approval?.id },
    ]);

    const decision: EventDraft = {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: approval?.id as string, verdict: 'approved', note: '' },
    };
    await appendChecked(test, decision);
    await scheduler.idle();

    model = await test.model();
    const [initiative] = Object.values(model.work.initiatives);
    expect(initiative).toMatchObject({ title: 'Build sign-up', owner: ids.head });
    expect(model.governance.approvals[approval?.id as string]?.executed).toMatchObject({
      ok: true,
      error: null,
    });
    const created = (await entries(test, EVENT_TYPES.initiativeCreated))[0];
    const executed = (await entries(test, EVENT_TYPES.approvalExecuted))[0];
    const decided = (await entries(test, EVENT_TYPES.approvalDecided))[0];
    expect(created?.actor).toBe(ids.ceo);
    expect([created?.causationId, executed?.causationId]).toEqual([decided?.id, decided?.id]);
    expect(await wokeFor(test, ids.head)).toEqual([
      { kind: 'work', message: null, entry: created?.id },
    ]);
    expect((await wokeFor(test, ids.ceo)).at(-1)).toEqual({
      kind: 'governance',
      message: null,
      item: approval?.id,
    });
    const ceo = provider.requests.filter((r) => r.metadata?.agent === 'ceo').at(-1);
    expect(ceo?.messages[1]?.content).toContain(
      'The action ran: goal.plan was carried out as you asked.',
    );
  });

  it('runs approvals left from before a start, and records those that can no longer run', async () => {
    const { test, ids, scheduler } = await setup({
      automatic: false,
      tools: ['message.send', 'goal.plan'],
    });
    await seedGoal(test);
    const goal = Object.keys((await test.model()).work.goals)[0] as string;
    let seed = 50;
    const approve = async (args: ReturnType<typeof planArgs>) => {
      const approval = newId('apr', seededIds(seed++));
      await appendChecked(test, {
        type: EVENT_TYPES.approvalRequested,
        actor: ids.ceo as Actor,
        payload: {
          approval,
          tool: 'goal.plan',
          arguments: args,
          class: 'plan',
          summary: 'Plan the goal',
          reason: '',
          reviewers: ['board'],
          rule: 'autonomy:supervised',
        },
      });
      await appendChecked(test, {
        type: EVENT_TYPES.approvalDecided,
        actor: 'board',
        payload: { approval, verdict: 'approved', note: '' },
      });
      return approval;
    };
    const good = await approve(planArgs(goal));
    const stale = await approve(planArgs('gol_01ARYZ6S41TSV4RRFFQ69G5FAV'));
    await scheduler.start();
    await scheduler.idle();

    const model = await test.model();
    expect(Object.values(model.work.initiatives)).toHaveLength(1);
    expect(model.governance.approvals[good]?.executed).toMatchObject({ ok: true });
    expect(model.governance.approvals[stale]?.executed).toMatchObject({
      ok: false,
      error: expect.stringMatching(/gol_01ARYZ6S41TSV4RRFFQ69G5FAV/),
    });
    expect(model.governance.notices[ids.ceo]?.map((n) => n.item)).toEqual([good, stale]);
  });
});

describe('the scheduler and the CFO', () => {
  it("sets caps itself, and changes the company's once the Board approves", async () => {
    const calls = [
      { scope: '#eng', tokens: 50_000 },
      { scope: 'company', tokens: 2_000_000 },
    ];
    const { test, ids, provider, scheduler } = await setup({
      files: financeTemplateFiles(),
      script: (agent, request) => {
        const args = agent === 'cfo' && request.messages.length === 2 ? calls.shift() : undefined;
        return args
          ? {
              content: 'Rebalancing.',
              toolCalls: [{ id: 'call_1', name: 'budget.manage', arguments: args }],
            }
          : null;
      },
    });
    await scheduler.start();
    await scheduler.wake(ids.cfo);
    await scheduler.idle();
    expect((await test.model()).governance.budget.caps['department:eng']).toMatchObject({
      tokens: 50_000,
    });

    await scheduler.wake(ids.cfo);
    await scheduler.idle();
    let model = await test.model();
    const [approval] = Object.values(model.governance.approvals);
    expect(approval).toMatchObject({
      tool: 'budget.manage',
      class: 'raise',
      rule: 'class:raise',
      summary: 'Cap the company at 2,000,000 tokens a month (now no cap)',
      status: 'pending',
    });
    expect(model.governance.budget.caps.company?.tokens ?? null).toBeNull();

    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: approval?.id as string, verdict: 'approved', note: 'Fine.' },
    });
    await scheduler.idle();
    model = await test.model();
    expect(model.governance.budget).toMatchObject({
      caps: { company: { tokens: 2_000_000 } },
      warnAt: 0.8,
      pauseAt: 1,
    });
    const set = (await entries(test, EVENT_TYPES.budgetSet)).at(-1);
    expect(set).toMatchObject({ actor: ids.cfo, payload: { approval: approval?.id } });
    expect(model.governance.approvals[approval?.id as string]?.executed?.ok).toBe(true);
    const cfo = provider.requests.filter((r) => r.metadata?.agent === 'cfo').at(-1);
    expect(cfo?.messages[1]?.content).toContain('The action ran: budget.manage');
  });

  it('wakes the CFO when a cap is crossed, with the budget picture', async () => {
    const { test, ids, provider, scheduler } = await setup({ files: financeTemplateFiles() });
    await appendChecked(test, {
      type: EVENT_TYPES.budgetSet,
      actor: 'board',
      payload: {
        scope: `agent:${ids.dev}`,
        tokens: 120,
        warnAt: null,
        pauseAt: null,
        approval: null,
      },
    });
    await scheduler.start();
    await scheduler.wake(ids.dev);
    await scheduler.idle();

    const [crossing] = await entries(test, EVENT_TYPES.budgetThresholdCrossed);
    expect(crossing?.payload).toMatchObject({ level: 'warn', spent: 110, cap: 120 });
    expect(await wokeFor(test, ids.cfo)).toEqual([
      { kind: 'governance', message: null, item: crossing?.id },
    ]);
    const cfo = provider.requests.find((r) => r.metadata?.agent === 'cfo');
    const trigger = cfo?.messages[1]?.content ?? '';
    expect(trigger).toContain(
      'You were woken because @dev reached the warning level of its budget: 80% of its cap of 120 tokens in 2026-01. It has spent 110.',
    );
    expect(trigger).toContain('- @dev: 110 of 120 tokens (92%), warning');
    expect(trigger).toContain('Largest spenders this month: @dev 110.');
    expect(cfo?.messages[0]?.content).toContain('You manage budgets');
    expect((await test.model()).governance.notices[ids.cfo]).toBeUndefined();
  });
});

describe('the scheduler and hiring', () => {
  it('hires once the Board approves, or at once when the company is autonomous', async () => {
    const hires = [
      { handle: 'dev-2', name: 'Dev Two', department: '#eng', reason: 'More work.', like: '@dev' },
      {
        handle: 'dev-3',
        name: 'Dev Three',
        department: '#eng',
        reason: 'Even more.',
        like: '@dev',
      },
    ];
    const { test, ids, provider, scheduler } = await setup({
      script: (agent, request) => {
        const manual = request.messages[1]?.content.startsWith('The Board woke you');
        const args =
          agent === 'ceo' && request.messages.length === 2 && manual ? hires.shift() : undefined;
        return args
          ? {
              content: 'We need hands.',
              toolCalls: [{ id: 'call_1', name: 'org.propose_hire', arguments: args }],
            }
          : null;
      },
    });
    await scheduler.start();
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    let model = await test.model();
    expect(model.org.handles['dev-2']).toBeUndefined();
    const [approval] = Object.values(model.governance.approvals);
    expect(approval).toMatchObject({
      tool: 'org.propose_hire',
      class: 'hire',
      rule: 'autonomy:balanced',
      summary: 'Hire @dev-2 (Dev Two) into #eng, like @dev',
      reason: 'We need hands.',
    });

    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: approval?.id as string, verdict: 'approved', note: '' },
    });
    await scheduler.idle();
    model = await test.model();
    const hired = model.org.agents[model.org.handles['dev-2'] as string];
    expect(hired).toMatchObject({ hirer: ids.ceo, reportsTo: 'eng-head', buddy: ids.dev });
    expect(model.governance.approvals[approval?.id as string]?.executed?.ok).toBe(true);
    // The new agent wakes to be onboarded, and the wake clears its notice.
    const onboarding = provider.requests.find((r) => r.metadata?.agent === 'dev-2');
    const trigger = onboarding?.messages[1]?.content ?? '';
    expect(trigger).toContain('You were woken because you just joined Mini Co as dev in #eng.');
    expect(trigger).toContain('@ceo hired you: "More work."');
    expect(trigger).toContain('Your manager is @eng-head, and your buddy is @dev');
    expect(model.governance.notices[hired?.id as string] ?? []).toEqual([]);

    await test.ledger.append({
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'autonomous' },
    });
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    model = await test.model();
    expect(model.org.handles['dev-3']).toBeDefined();
    expect(Object.keys(model.governance.approvals)).toHaveLength(1);
    const told = provider.requests
      .filter((r) => r.metadata?.agent === 'ceo')
      .at(-1)
      ?.messages.at(-1);
    expect(JSON.parse(told?.content ?? '{}')).toMatchObject({
      hired: '@dev-3',
      reports_to: '@eng-head',
      buddy: '@dev',
    });
  });
});

describe('the scheduler, pausing and offboarding', () => {
  it('wakes no paused agent, and wakes it once resumed for what reached it', async () => {
    const { test, ids, scheduler } = await setup();
    await scheduler.start();
    const status = (type: string) =>
      appendChecked(test, { type, actor: 'board', payload: { agent: ids.dev, reason: '' } });
    expect(await status(EVENT_TYPES.agentPaused)).toBeUndefined();
    const dm = await boardPost(test, '@dev', 'Are you there?');
    await scheduler.idle();
    expect(await wokeFor(test, ids.dev)).toEqual([]);
    expect(await scheduler.wake(ids.dev)).toMatchObject({ status: 'skipped' });

    expect(await status(EVENT_TYPES.agentResumed)).toBeUndefined();
    await scheduler.idle();
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'message', message: dm.id }]);
  });

  it("wakes the successor with an offboarded agent's task and the handoff note", async () => {
    const { test, ids, provider, scheduler } = await setup();
    const { task } = await seedWork(test);
    await scheduler.start();
    await scheduler.idle();
    const before = provider.requests.length;
    await appendChecked(test, {
      type: EVENT_TYPES.agentOffboarded,
      actor: 'board',
      payload: { agent: ids.dev, handoff: 'Half done; see the notes.', successor: ids.head },
    });
    await scheduler.idle();
    const woke = provider.requests.slice(before);
    expect(woke.map((r) => r.metadata?.agent)).toEqual(['eng-head']);
    const trigger = woke[0]?.messages[1]?.content ?? '';
    expect(trigger).toMatch(
      /^You were woken because there is work for you: a task was handed over to you \(the Board at /,
    );
    expect(trigger).toContain(`<work id="${task}" kind="task">`);
    expect(trigger).toContain('Assigned to @eng-head by @eng-head.');
    expect(trigger).toMatch(
      /Handed over from @dev to @eng-head when the Board offboarded @dev at \S+\. Handoff note:\nHalf done; see the notes\./,
    );
    expect((await test.model()).work.notices[ids.head] ?? []).toEqual([]);
  });
});

describe('the scheduler and conflicts', () => {
  const STANDARDS = 'departments/eng/standards.md';
  const V1 = '# Standards\nTest.\n';
  const OURS = '# Standards\nOurs.\n';
  const write = (path: string, content: string, base: string | null): EventDraft => ({
    type: EVENT_TYPES.fileWritten,
    actor: 'board',
    payload: { path, content, base, resolves: [] },
  });

  /** Two changes to the eng standards made apart, the second lost to the first. */
  async function conflicted(test: TestCompany): Promise<string> {
    expect(await appendChecked(test, write(STANDARDS, V1, null))).toBeUndefined();
    expect(await appendChecked(test, write(STANDARDS, OURS, contentHash(V1)))).toBeUndefined();
    const [lost] = await test.ledger.append(
      write(STANDARDS, '# Standards\nTheirs.\n', contentHash(V1)),
    );
    expect((await test.model()).files.conflicts.map((c) => c.change)).toEqual([lost?.id]);
    return lost?.id ?? '';
  }

  it('wakes the owner of a conflict once, and whoever it falls to next', async () => {
    const { test, ids, provider, scheduler } = await setup();
    await scheduler.start();
    const lost = await conflicted(test);
    await scheduler.idle();
    const conflict = { kind: 'conflict', message: null, item: lost };
    expect(await wokeFor(test, ids.head)).toEqual([conflict]);
    expect(provider.requests.at(-1)?.messages[1]?.content).toContain(
      'You cannot resolve conflicts without conflict.resolve',
    );

    // Shown it once, the head is not woken for it again by other changes.
    expect(
      await appendChecked(test, write('charter.md', '# Charter\nMore.\n', null)),
    ).toBeUndefined();
    await scheduler.idle();
    expect(await wokeFor(test, ids.head)).toEqual([conflict]);

    // With the head paused, it falls to the CEO.
    expect(
      await appendChecked(test, {
        type: EVENT_TYPES.agentPaused,
        actor: 'board',
        payload: { agent: ids.head, reason: '' },
      }),
    ).toBeUndefined();
    await scheduler.idle();
    expect(await wokeFor(test, ids.ceo)).toEqual([conflict]);
    expect(await wokeFor(test, ids.dev)).toEqual([]);
  });

  it('wakes owners for the conflicts found while it was stopped', async () => {
    const { test, ids, scheduler } = await setup();
    const lost = await conflicted(test);
    await scheduler.start();
    await scheduler.idle();
    expect(await wokeFor(test, ids.head)).toEqual([
      { kind: 'conflict', message: null, item: lost },
    ]);
  });

  it('drops conflict wakes over the hourly rate limit, and shows the conflict in the next wake', async () => {
    const { test, ids, scheduler } = await setup({ limits: { maxWakesPerHour: 1 } });
    await scheduler.start();
    await boardPost(test, '@eng-head', 'Morning.');
    await scheduler.idle();
    const lost = await conflicted(test);
    await scheduler.idle();

    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => [e.causationId, e.payload])).toEqual([
      [lost, { agent: ids.head, trigger: { kind: 'conflict', item: lost }, reason: 'rate_limit' }],
    ]);
    expect(await scheduler.wake(ids.head)).toMatchObject({
      status: 'slept',
      conflicts: [{ conflict: lost, present: contentHash(OURS) }],
    });
  });

  it('drops a conflict wake due once another wake ends, over the hourly rate limit', async () => {
    const { test, ids, provider, scheduler } = await setup({ limits: { maxWakesPerHour: 1 } });
    await scheduler.start();
    provider.hold();
    await boardPost(test, '@eng-head', 'Morning.');
    // The conflict arrives after the head's wake has shown what it shows.
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    const lost = await conflicted(test);
    provider.release();
    await scheduler.idle();
    const dropped = await entries(test, EVENT_TYPES.triggerDropped);
    expect(dropped.map((e) => e.payload)).toEqual([
      { agent: ids.head, trigger: { kind: 'conflict', item: lost }, reason: 'rate_limit' },
    ]);
  });
});

describe('the scheduler and home offices', () => {
  it('lets go of an agent that moves away, interrupting its wake, and wakes it once it moves back', async () => {
    const { test, ids, provider, scheduler } = await setup();
    const laptop = testOfficeKeys(2);
    await appendChecked(test, {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    const move = (office: string) =>
      appendChecked(test, {
        type: EVENT_TYPES.agentRehomed,
        actor: 'board',
        subject: ids.dev,
        payload: { agent: ids.dev, office },
      });
    await scheduler.start();
    provider.hold();
    await boardPost(test, '@dev', 'one');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));

    expect(await move(laptop.officeId)).toBeUndefined();
    await scheduler.idle();
    provider.release();
    // The wake was interrupted, and what it wrote after the move is fenced off; it is not retried.
    const model = await test.model();
    expect(model.wakes.active).toEqual({});
    expect(model.rejected.map((r) => [r.type, r.reason])).toEqual([
      [EVENT_TYPES.agentSlept, '@dev works from another office'],
    ]);
    expect(scheduler.status()).toEqual({ running: [], queued: [], retrying: [] });
    expect(await scheduler.wake(ids.dev)).toEqual({
      status: 'skipped',
      reason: '@dev works from another office',
    });
    const two = await boardPost(test, '@dev', 'two');
    await scheduler.idle();
    expect(provider.requests).toHaveLength(1);

    // Back home, it is woken for what it has not read.
    expect(await move(test.keys.officeId)).toBeUndefined();
    await scheduler.idle();
    expect((await wokeFor(test, ids.dev)).at(-1)).toEqual({ kind: 'message', message: two.id });
    expect((await test.model()).wakes.agents[ids.dev]?.lastOutcome).toBe('completed');
  });

  it('follows a home that changes with no move of its own, as when a late entry rewinds one', async () => {
    const { test, ids, provider, scheduler } = await setup();
    const desk = test.keys.officeId;
    const laptop = testOfficeKeys(2);
    const advertise = (office: string, protocol: number): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: office,
      payload: { office, addresses: [], protocol },
    });
    await appendChecked(test, {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    await appendChecked(test, advertise(desk, MESH_PROTOCOL));
    // The laptop's clock is behind the desk's.
    const opened = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: new VirtualClock(test.clock.now() - 60_000),
      company: test.company,
      bootstrap: [{ office: desk, publicKey: test.keys.publicKey }],
    });
    const fromDesk = async () => opened.ledger.ingest(await test.store.readOrdered(null, 10_000));
    await fromDesk();
    await test.ledger.ingest(await opened.ledger.append(advertise(laptop.officeId, MESH_PROTOCOL)));
    await appendChecked(test, {
      type: EVENT_TYPES.protocolRaised,
      actor: 'board',
      payload: { floor: MESH_PROTOCOL },
    });
    await scheduler.start();
    await scheduler.idle();

    // The laptop goes back to an older protocol, before the desk hears of it, and the CEO moves dev
    // there.
    await fromDesk();
    const older = await opened.ledger.append(advertise(laptop.officeId, MESH_PROTOCOL - 1));
    test.clock.advance(1000);
    expect(
      await appendChecked(test, {
        type: EVENT_TYPES.agentRehomed,
        actor: ids.ceo as Actor,
        subject: ids.dev,
        payload: { agent: ids.dev, office: laptop.officeId, from: desk },
      }),
    ).toBeUndefined();
    await scheduler.idle();
    const away = await boardPost(test, '@dev', 'Are you there?');
    await scheduler.idle();
    expect(provider.requests).toHaveLength(0);

    // The older advertisement sorts before the move, which no longer counts: dev is home again.
    await test.ledger.ingest(older);
    await scheduler.idle();
    const model = await test.model();
    expect(model.rejected.map((r) => r.reason)).toEqual(['Laptop is below the protocol floor']);
    expect(model.org.agents[ids.dev]?.homeOffice).toBe(desk);
    expect(await wokeFor(test, ids.dev)).toEqual([{ kind: 'message', message: away.id }]);
  });

  it('wakes the CEO for an office reported away, and moves agents by what this office observes', async () => {
    const away = new Set<string>();
    const offices: OfficeObservation = {
      away: (office) => away.has(office),
      forked: () => false,
      lastHeard: () => null,
    };
    const files = miniTemplateFiles();
    const ceo = (files.get('agents/ceo.md') as string).replace('tools: [', 'tools: [org.place, ');
    files.set('agents/ceo.md', ceo);
    const { test, ids, provider, scheduler } = await setup({
      files,
      offices,
      script: (agent, request) =>
        agent === 'ceo' &&
        request.messages[1]?.content.startsWith('You were woken because the Overseer')
          ? {
              toolCalls: [
                {
                  id: 'call_1',
                  name: 'org.place',
                  arguments: { agent: '@dev', office: 'Server', reason: 'The laptop is away.' },
                },
              ],
            }
          : null,
    });
    const desk = test.keys.officeId;
    const [laptop, server] = [testOfficeKeys(2), testOfficeKeys(3)];
    const advertise = (office: string): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: office,
      payload: {
        office,
        addresses: [],
        protocol: MESH_PROTOCOL,
        capabilities: { os: 'linux', arch: 'x64', providers: ['mock'], tools: [], labels: {} },
      },
    });
    for (const [keys, name] of [
      [laptop, 'Laptop'],
      [server, 'Server'],
    ] as const) {
      await appendChecked(test, {
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        subject: keys.officeId,
        payload: { office: keys.officeId, publicKey: keys.publicKey, name },
      });
    }
    await appendChecked(test, advertise(desk));
    const opened = await openCompany({
      keys: server,
      store: new MemoryEventStore(),
      clock: test.clock,
      company: test.company,
      bootstrap: [{ office: desk, publicKey: test.keys.publicKey }],
    });
    await opened.ledger.ingest(await test.store.readOrdered(null, 10_000));
    await test.ledger.ingest(await opened.ledger.append(advertise(server.officeId)));
    await appendChecked(test, {
      type: EVENT_TYPES.agentRehomed,
      actor: 'board',
      subject: ids.dev,
      payload: { agent: ids.dev, office: laptop.officeId },
    });
    await appendChecked(test, supervisedDraft);
    await scheduler.start();
    await scheduler.idle();

    away.add(laptop.officeId);
    const [report] = await test.ledger.append({
      type: EVENT_TYPES.officeAway,
      actor: 'overseer',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, lastHeard: null, reason: 'away' },
    });
    await scheduler.idle();
    expect(await wokeFor(test, ids.ceo)).toEqual([
      { kind: 'governance', message: null, item: report?.id },
    ]);
    // The wake saw the laptop away, as this office observes it.
    expect(provider.requests[0]?.messages[1]?.content).toContain(
      '- @dev works from Laptop, which is away. It can work from Server or Test Office.',
    );
    const [approval] = Object.values((await test.model()).governance.approvals);
    expect(approval).toMatchObject({ tool: 'org.place', status: 'pending', class: 'plan' });
    const id = approval?.id ?? '';

    // The server goes away before the Board approves: the approved move is refused where it runs.
    away.add(server.officeId);
    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      subject: id,
      payload: { approval: id, verdict: 'approved', note: '' },
    });
    await scheduler.idle();
    const model = await test.model();
    expect(model.governance.approvals[id]?.executed).toMatchObject({
      ok: false,
      error: 'Server cannot host @dev: Server is away. It can work from Test Office.',
    });
    expect(model.org.agents[ids.dev]?.homeOffice).toBe(laptop.officeId);
  });
});

const supervisedDraft: EventDraft = {
  type: EVENT_TYPES.autonomyChanged,
  actor: 'board',
  payload: { autonomy: 'supervised' },
};

describe('the scheduler and security rules', () => {
  const policy = (args: Record<string, JsonValue>): Answer => ({
    content: 'Tightening up.',
    toolCalls: [{ id: 'call_1', name: 'policy.manage', arguments: args }],
  });

  it('refuses or gates calls by the rules the CISO writes, and removes one once the Board approves', async () => {
    const queue: Record<string, Answer[]> = {};
    const { test, ids, provider, scheduler } = await setup({
      files: securityTemplateFiles(),
      automatic: false,
      script: (agent) => queue[agent]?.shift() ?? null,
    });
    const ciso = (await test.model()).org.handles.ciso as string;
    const wake = async (handle: string, answer: Answer) => {
      queue[handle] = [answer];
      await scheduler.wake((await test.model()).org.handles[handle] as string);
      await scheduler.idle();
      const last = provider.requests.filter((r) => r.metadata?.agent === handle).at(-1);
      return last?.messages.at(-1)?.content ?? '';
    };
    await scheduler.start();

    const added = await wake(
      'ciso',
      policy({
        action: 'add',
        effect: 'deny',
        tools: ['message.send'],
        agent: '@dev',
        reason: 'Quiet period.',
      }),
    );
    const [deny] = Object.values((await test.model()).governance.rules);
    expect(deny).toMatchObject({ addedBy: ciso, agent: ids.dev, effect: 'deny' });
    expect(JSON.parse(added)).toEqual({
      ok: true,
      rule: deny?.id,
      effect: 'deny',
      applies: '@dev may not use message.send',
    });

    expect(await wake('dev', send('#eng', 'Hello.'))).toBe(
      `Error: Quiet period. (security rule ${deny?.id})`,
    );
    const system = (handle: string) =>
      provider.requests.filter((r) => r.metadata?.agent === handle).at(-1)?.messages[0]?.content;
    expect(system('dev')).not.toContain('# Security rules in force');
    expect((await entries(test, EVENT_TYPES.toolDenied)).map((e) => e.payload)).toMatchObject([
      { tool: 'message.send', reason: `Quiet period. (security rule ${deny?.id})` },
    ]);

    await wake(
      'ciso',
      policy({
        action: 'add',
        effect: 'review',
        tools: ['message.send'],
        agent: 'eng-head',
        reason: 'Check posts.',
      }),
    );
    const review = Object.values((await test.model()).governance.rules).find(
      (r) => r.effect === 'review',
    );
    await wake('ciso', { content: 'Nothing else.' });
    expect(system('ciso')).toContain(
      `# Security rules in force\n\n- ${deny?.id}: @dev may not use message.send. Quiet period.\n- ${review?.id}: @eng-head needs the CISO's review to use message.send. Check posts.`,
    );
    expect(JSON.parse(await wake('eng-head', send('#eng', 'Standup at ten.')))).toMatchObject({
      pending: true,
      waits_for: '@ciso',
    });
    let model = await test.model();
    const [gated] = Object.values(model.governance.approvals);
    expect(gated).toMatchObject({
      requester: ids.head,
      tool: 'message.send',
      reviewers: [ciso],
      rule: `rule:${review?.id}`,
    });
    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: ciso as Actor,
      payload: { approval: gated?.id as string, verdict: 'approved', note: 'Fine.' },
    });
    await scheduler.idle();
    model = await test.model();
    expect(model.governance.approvals[gated?.id as string]?.executed?.ok).toBe(true);
    expect(Object.values(model.messaging.messages).map((m) => m.body)).toContain('Standup at ten.');

    expect(
      JSON.parse(
        await wake('ciso', policy({ action: 'remove', rule: deny?.id as string, reason: 'Over.' })),
      ),
    ).toMatchObject({ pending: true, waits_for: 'the Board' });
    model = await test.model();
    const removal = Object.values(model.governance.approvals).find((a) => a.id !== gated?.id);
    expect(removal).toMatchObject({
      tool: 'policy.manage',
      class: 'policy',
      rule: 'class:policy',
      reviewers: ['board'],
      summary: `Remove security rule ${deny?.id}: @dev may not use message.send`,
    });
    expect(model.governance.rules[deny?.id as string]).toBeDefined();
    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: removal?.id as string, verdict: 'approved', note: '' },
    });
    await scheduler.idle();
    model = await test.model();
    expect(Object.keys(model.governance.rules)).toEqual([review?.id]);
    expect((await entries(test, EVENT_TYPES.policyRuleRemoved))[0]).toMatchObject({
      actor: ciso,
      payload: { rule: deny?.id, reason: 'Over.', approval: removal?.id },
    });
  });
});

describe('the scheduler and security review', () => {
  const hire = (handle: string, tools: string[]): Answer => ({
    content: 'We need someone to run releases.',
    toolCalls: [
      {
        id: 'call_1',
        name: 'org.propose_hire',
        arguments: {
          handle,
          name: 'Release Engineer',
          department: '#eng',
          reason: 'Releases take a day.',
          role: 'release-engineer',
          tools,
          persona: 'You run releases.',
        },
      },
    ],
  });

  it('has the CISO review hires that grant risky or unbuilt tools, with what the requester did', async () => {
    const queue: Record<string, Answer[]> = {};
    const { test, ids, provider, scheduler } = await setup({
      files: securityTemplateFiles(),
      script: (agent, request) => {
        const queued = queue[agent]?.shift();
        if (queued) return queued;
        const trigger = request.messages[1]?.content ?? '';
        if (agent !== 'ciso' || !trigger.startsWith('You were woken to review approval')) {
          return null;
        }
        const approval = /apr_[0-9A-HJKMNP-TV-Z]{26}/.exec(trigger)?.[0] as string;
        const deny = trigger.includes('@ops-2');
        return {
          content: 'Reviewing.',
          toolCalls: [
            {
              id: 'call_1',
              name: 'approval.review',
              arguments: {
                approval,
                verdict: deny ? 'deny' : 'approve',
                note: deny ? 'No shell for this role.' : 'The shell is sandboxed.',
              },
            },
          ],
        };
      },
    });
    const ciso = (await test.model()).org.handles.ciso as string;
    const last = (handle: string) =>
      provider.requests.filter((r) => r.metadata?.agent === handle).at(-1);
    await scheduler.start();

    // A hire with only routine tools needs the Board alone, as before.
    queue.ceo = [send('#eng', 'Hiring soon.'), hire('ops-0', ['message.send'])];
    await scheduler.wake(ids.ceo);
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    let model = await test.model();
    const [plain] = Object.values(model.governance.approvals);
    expect(plain).toMatchObject({ reviewers: ['board'], rule: 'autonomy:balanced' });

    queue.ceo = [hire('ops-1', ['message.send', 'shell.run', 'goal.plan'])];
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    model = await test.model();
    const gated = Object.values(model.governance.approvals).find((a) => a.id !== plain?.id);
    expect(gated).toMatchObject({
      reviewers: [ciso, 'board'],
      rule: 'autonomy:balanced grant:shell.run,goal.plan',
      status: 'pending',
      decisions: [{ by: ciso, verdict: 'approved', note: 'The shell is sandboxed.' }],
    });
    const review = last('ciso')?.messages[1]?.content ?? '';
    expect(review).toContain(
      'It needs approval because the requester works at the balanced autonomy level; and it would grant shell.run, goal.plan, which can act beyond routine work or are not built yet, so the CISO checks them.',
    );
    expect(review).toContain(
      `What @ceo did lately, newest last:\n- Tool calls: message.send\n- Posted: "Hiring soon."\n- Asked ${plain?.id} (pending): Hire @ops-0`,
    );
    expect(JSON.parse(last('ciso')?.messages.at(-1)?.content ?? '{}')).toEqual({
      ok: true,
      approval: gated?.id,
      verdict: 'approved',
      status: 'pending',
      waits_for: 'the Board',
    });

    // Its turn is over; the Board decides next.
    queue.ciso = [
      {
        toolCalls: [
          {
            id: 'call_1',
            name: 'approval.review',
            arguments: {
              approval: gated?.id as string,
              verdict: 'denied',
              note: 'Changed my mind.',
            },
          },
        ],
      },
    ];
    await scheduler.wake(ciso);
    await scheduler.idle();
    expect(last('ciso')?.messages.at(-1)?.content).toBe(
      'Error: It is not your turn: it is waiting for the Board',
    );
    await appendChecked(test, {
      type: EVENT_TYPES.approvalDecided,
      actor: 'board',
      payload: { approval: gated?.id as string, verdict: 'approved', note: '' },
    });
    await scheduler.idle();
    model = await test.model();
    expect(model.org.agents[model.org.handles['ops-1'] as string]?.status).toBe('active');

    // At autonomous the CISO alone reviews, and a denial ends it.
    await test.ledger.append({
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'autonomous' },
    });
    queue.ceo = [hire('ops-2', ['shell.run'])];
    await scheduler.wake(ids.ceo);
    await scheduler.idle();
    model = await test.model();
    const denied = Object.values(model.governance.approvals).find((a) =>
      a.summary.includes('@ops-2'),
    );
    expect(denied).toMatchObject({ reviewers: [ciso], rule: 'grant:shell.run', status: 'denied' });
    expect(model.org.handles['ops-2']).toBeUndefined();
    expect(last('ceo')?.messages[1]?.content).toContain(
      `your approval ${denied?.id} was denied by @ciso. Their note: "No shell for this role."`,
    );
  });
});

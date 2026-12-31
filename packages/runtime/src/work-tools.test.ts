import type { ModelRequest, ModelResponse, ToolCall } from '@directorate/core';
import {
  appendChecked,
  foundTestCompany,
  gatedTemplateFiles,
  seededIds,
  type TestCompany,
  withTools,
} from '@directorate/core/testing';
import {
  type Actor,
  DEFAULT_RUNTIME_LIMITS,
  EVENT_TYPES,
  type EventDraft,
  newId,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { runWake, type WakeTrigger } from './wake.js';

const TOOLS = ['message.send', 'goal.plan', 'task.assign', 'task.update'];
/** Each wake draws its ids from its own seed, so they never collide. */
let seed = 100;

async function setup() {
  const test = await foundTestCompany({ files: withTools(gatedTemplateFiles(), TOOLS) });
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as Actor,
    cto: handles.cto as Actor,
    head: handles['eng-head'] as Actor,
    dev: handles.dev as Actor,
    qa: handles['qa-head'] as Actor,
  };
  return { test, agents };
}

async function write(test: TestCompany, draft: EventDraft): Promise<void> {
  const rejected = await appendChecked(test, draft);
  if (rejected) throw new Error(`${draft.type} was rejected: ${rejected}`);
}

async function setGoal(test: TestCompany): Promise<string> {
  const goal = newId('gol', seededIds(11));
  await write(test, {
    type: EVENT_TYPES.goalSet,
    actor: 'board',
    payload: {
      goal,
      title: 'Ship the beta',
      outcome: 'Customers can sign up.',
      dod: ['Sign-up works'],
      priority: 'normal',
      signOffRequired: false,
    },
  });
  return goal;
}

/** Wakes an agent that makes these tool calls in its first model call, then stops. */
async function wakeWith(
  test: TestCompany,
  agent: string,
  calls: Omit<ToolCall, 'id'>[],
  trigger: WakeTrigger = { kind: 'manual', message: null },
) {
  const requests: ModelRequest[] = [];
  const result = await runWake({
    ledger: test.ledger,
    state: test.model,
    definition: test.definition,
    office: test.keys.officeId,
    clock: test.clock,
    limits: DEFAULT_RUNTIME_LIMITS,
    agent,
    trigger,
    ids: seededIds(seed++),
    provider: {
      id: 'mock',
      async complete(request): Promise<ModelResponse> {
        requests.push(request);
        const toolCalls =
          requests.length === 1 ? calls.map((call, i) => ({ id: `call_${i}`, ...call })) : [];
        return {
          model: request.model,
          message: { content: 'Done.', toolCalls },
          stopReason: toolCalls.length > 0 ? 'tool_calls' : 'end',
          usage: { inputTokens: 100, outputTokens: 10 },
          latencyMs: 1,
        };
      },
    },
  });
  if (result.status !== 'slept') throw new Error(result.reason);
  // What each tool call told the model, parsed when it succeeded.
  const replies = (requests[1]?.messages ?? [])
    .filter((m) => m.role === 'tool')
    .map((m) => (m.content.startsWith('Error: ') ? m.content : JSON.parse(m.content)));
  const called = result.events
    .filter((e) => e.type === EVENT_TYPES.toolCalled)
    .map((e) => e.payload as { tool: string; ok: boolean; error: string | null });
  return { result, requests, replies, called };
}

const initiative = (owner: string, title = 'Sign-up flow') => ({
  title,
  scope: 'The sign-up page and API.',
  dod: ['Page and API exist'],
  owner,
});

describe('work tools', () => {
  it('goal.plan creates initiatives under a goal, each owner woken to plan theirs', async () => {
    const { test, agents } = await setup();
    const goal = await setGoal(test);
    const { replies, called, result } = await wakeWith(test, agents.ceo, [
      { name: 'goal.plan', arguments: { goal, initiatives: [initiative('@dev')] } },
      {
        name: 'goal.plan',
        arguments: {
          goal: goal.slice(0, 14),
          initiatives: [initiative('@eng-head'), initiative('qa-head', 'Test plan')],
        },
      },
      { name: 'goal.plan', arguments: { goal: 'gol_ZZZZZZZZ', initiatives: [] } },
    ]);

    expect(replies[0]).toBe('Error: The owner must be an active department head');
    expect(replies[2]).toMatch(/^Error: Invalid arguments: /);
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    const planned = model.work.goals[goal];
    expect(planned?.status).toBe('active');
    expect(planned?.initiatives).toHaveLength(2);
    const [first, second] = planned?.initiatives ?? [];
    expect(replies[1]).toEqual({
      ok: true,
      goal,
      initiatives: [
        { id: first, title: 'Sign-up flow', owner: '@eng-head' },
        { id: second, title: 'Test plan', owner: '@qa-head' },
      ],
    });
    expect(model.work.initiatives[second as string]).toMatchObject({
      owner: agents.qa,
      createdBy: agents.ceo,
      goal,
    });
    expect(model.work.notices[agents.head]?.map((n) => n.reason)).toEqual(['initiative_created']);
    expect(called).toEqual([
      {
        wake: result.wake,
        tool: 'goal.plan',
        ok: false,
        error: 'The owner must be an active department head',
      },
      { wake: result.wake, tool: 'goal.plan', ok: true, error: null },
      expect.objectContaining({ tool: 'goal.plan', ok: false }),
    ]);
    // The goal.set notice was shown, so it is cleared.
    expect(model.work.notices[agents.ceo]).toBeUndefined();
  });

  it('task.assign resolves review gates from kinds and named departments', async () => {
    const { test, agents } = await setup();
    const goal = await setGoal(test);
    await wakeWith(test, agents.ceo, [
      { name: 'goal.plan', arguments: { goal, initiatives: [initiative('@eng-head')] } },
    ]);
    const plan = (await test.model()).work.goals[goal]?.initiatives[0] as string;
    const task = {
      initiative: plan.slice(0, 12),
      title: 'Build the sign-up API',
      description: 'POST /signup creates an account.',
      dod: ['Returns 201'],
      assignee: '@dev',
    };
    const { replies } = await wakeWith(test, agents.head, [
      { name: 'task.assign', arguments: { ...task, kinds: ['Code', 'code'], due: '2026-05-01' } },
      { name: 'task.assign', arguments: { ...task, title: 'Write the docs', gates: ['#eng'] } },
      { name: 'task.assign', arguments: { ...task, gates: ['#ops'] } },
      { name: 'task.assign', arguments: { ...task, due: 'soon' } },
      { name: 'task.assign', arguments: { ...task, assignee: '@cto' } },
    ]);

    const { work } = await test.model();
    const [api, docs] = work.initiatives[plan]?.tasks ?? [];
    expect(replies.slice(0, 2)).toEqual([
      { ok: true, task: api, assignee: '@dev', gates: ['qa'] },
      { ok: true, task: docs, assignee: '@dev', gates: ['eng'] },
    ]);
    expect(work.tasks[api as string]).toMatchObject({
      kinds: ['code'],
      gates: ['qa'],
      due: Date.parse('2026-05-01'),
      createdBy: agents.head,
      status: 'ready',
    });
    expect(replies.slice(2)).toEqual([
      'Error: There is no department "ops"',
      'Error: "soon" is not a date; use a form such as 2026-05-01',
      'Error: The assignee must be an active department head or individual contributor',
    ]);
    expect(work.notices[agents.dev]?.map((n) => n.item)).toEqual([api, docs]);

    // A task no department reviews is accepted by its creator.
    const { replies: plain } = await wakeWith(test, agents.ceo, [
      { name: 'task.assign', arguments: { ...task, title: 'Pick a name' } },
    ]);
    expect(plain[0]).toMatchObject({ ok: true, gates: ['acceptance'] });
  });

  it('task.update starts work, and escalates a blocker to the creator once', async () => {
    const { test, agents } = await setup();
    const goal = await setGoal(test);
    await wakeWith(test, agents.ceo, [
      { name: 'goal.plan', arguments: { goal, initiatives: [initiative('@eng-head')] } },
    ]);
    const plan = (await test.model()).work.goals[goal]?.initiatives[0] as string;
    await wakeWith(test, agents.head, [
      {
        name: 'task.assign',
        arguments: {
          initiative: plan,
          title: 'Build the sign-up API',
          description: 'POST /signup.',
          dod: ['Returns 201'],
          assignee: '@dev',
        },
      },
    ]);
    const task = (await test.model()).work.initiatives[plan]?.tasks[0] as string;

    const { replies, result } = await wakeWith(test, agents.dev, [
      { name: 'task.update', arguments: { task, status: 'in_progress', note: 'Starting.' } },
      { name: 'task.update', arguments: { task, status: 'blocked', note: 'Which database?' } },
      { name: 'task.update', arguments: { task, status: 'blocked', note: 'Still waiting.' } },
      { name: 'task.update', arguments: { task } },
    ]);
    expect(replies).toEqual([
      { ok: true, task, status: 'in_progress' },
      { ok: true, task, status: 'blocked', escalated_to: '@eng-head' },
      { ok: true, task, status: 'blocked' },
      'Error: Invalid arguments: Give a status, a note or both',
    ]);
    const escalated = result.events.filter((e) => e.type === EVENT_TYPES.taskEscalated);
    expect(escalated.map((e) => [e.actor, e.payload])).toEqual([
      ['system', { task, to: agents.head, level: 1, reason: 'blocked' }],
    ]);
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.work.tasks[task]).toMatchObject({ status: 'blocked' });
    expect(model.work.tasks[task]?.updates.map((u) => u.note)).toEqual([
      'Starting.',
      'Which database?',
      'Still waiting.',
    ]);
    expect(model.work.notices[agents.head]?.map((n) => n.reason)).toEqual(['task_escalated']);

    // Only the assignee works on a task.
    const { replies: other } = await wakeWith(test, agents.qa, [
      { name: 'task.update', arguments: { task: task.slice(0, 12), note: 'Hi.' } },
    ]);
    expect(other).toEqual(['Error: Only the assignee, @dev, works on the task']);
  });
});

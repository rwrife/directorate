import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type GoalSetPayload,
  type InitiativeCreatedPayload,
  newId,
  type TaskCreatedPayload,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { appendChecked, foundTestCompany, gatedTemplateFiles, seededIds } from './testing/index.js';
import {
  auditorOf,
  blockedEscalationTarget,
  missedHeartbeats,
  resolveTaskGates,
  resolveWorkRef,
  reviewerOf,
  type TaskRecord,
  workDenial,
} from './work.js';

type AgentId = `agt_${string}`;

/**
 * The gated template: @ceo, @cto (sponsors eng and qa), eng led by @eng-head with @dev, and qa led
 * by @qa-head, whose gate applies to `code`.
 */
async function company() {
  const test = await foundTestCompany({ files: gatedTemplateFiles() });
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as AgentId,
    cto: handles.cto as AgentId,
    head: handles['eng-head'] as AgentId,
    dev: handles.dev as AgentId,
    qa: handles['qa-head'] as AgentId,
  };
  const ids = seededIds(7);
  const write = (actor: Actor, type: string, payload: Record<string, unknown>) =>
    appendChecked(test, { type, actor, payload } as EventDraft);
  const ok = async (actor: Actor, type: string, payload: Record<string, unknown>) => {
    const rejected = await write(actor, type, payload);
    if (rejected) throw new Error(`${type} was rejected: ${rejected}`);
  };

  const goal = async (fields: Partial<GoalSetPayload> = {}) => {
    const id = newId('gol', ids);
    await ok('board', EVENT_TYPES.goalSet, {
      goal: id,
      title: 'Ship the beta',
      outcome: 'Customers can sign up.',
      dod: ['Sign-up works'],
      priority: 'normal',
      signOffRequired: false,
      ...fields,
    });
    return id;
  };
  const initiative = async (goalId: string, fields: Partial<InitiativeCreatedPayload> = {}) => {
    const id = newId('ini', ids);
    await ok(agents.ceo, EVENT_TYPES.initiativeCreated, {
      initiative: id,
      goal: goalId,
      title: 'Sign-up flow',
      scope: 'The sign-up page and API.',
      dod: ['Page and API exist'],
      owner: agents.head,
      ...fields,
    });
    return id;
  };
  const taskPayload = (initiativeId: string, fields: Partial<TaskCreatedPayload> = {}) => ({
    task: newId('tsk', ids),
    initiative: initiativeId,
    title: 'Build the sign-up API',
    description: 'POST /signup.',
    dod: ['Returns 201'],
    assignee: agents.dev,
    kinds: ['code'],
    gates: ['qa'],
    due: null,
    ...fields,
  });
  const task = async (
    initiativeId: string,
    fields: Partial<TaskCreatedPayload> = {},
    by: Actor = agents.head,
  ) => {
    const payload = taskPayload(initiativeId, fields);
    await ok(by, EVENT_TYPES.taskCreated, payload);
    return payload.task;
  };
  const submit = (taskId: string, round: number, actor: Actor = agents.dev) =>
    write(actor, EVENT_TYPES.taskSubmitted, {
      task: taskId,
      round,
      summary: 'Done.',
      result: 'The API returns 201.',
    });
  const review = (
    actor: Actor,
    taskId: string,
    round: number,
    gate: string,
    verdict: 'passed' | 'changes_requested' = 'passed',
  ) =>
    write(actor, EVENT_TYPES.reviewSubmitted, {
      task: taskId,
      round,
      gate,
      verdict,
      findings: verdict === 'passed' ? [] : ['Add a test for duplicates.'],
    });
  const work = async () => (await test.model()).work;
  return { test, agents, write, ok, goal, initiative, taskPayload, task, submit, review, work };
}

describe('the work lifecycle', () => {
  it('takes a goal from the Board through a reviewed task, audits and sign-off', async () => {
    const c = await company();
    const { agents } = c;
    const goal = await c.goal({ signOffRequired: true });
    expect((await c.work()).goals[goal]).toMatchObject({ status: 'planned', owner: agents.ceo });

    const initiative = await c.initiative(goal);
    expect((await c.work()).goals[goal]).toMatchObject({
      status: 'active',
      initiatives: [initiative],
    });
    expect((await c.work()).initiatives[initiative]?.status).toBe('planned');

    const task = await c.task(initiative);
    expect((await c.work()).initiatives[initiative]?.status).toBe('active');
    expect((await c.work()).tasks[task]).toMatchObject({
      status: 'ready',
      goal,
      round: 0,
      createdBy: agents.head,
    });

    await c.ok(agents.dev, EVENT_TYPES.taskUpdated, {
      task,
      status: 'in_progress',
      note: 'Starting.',
    });
    expect((await c.work()).tasks[task]?.status).toBe('in_progress');

    expect(await c.submit(task, 1)).toBeUndefined();
    expect((await c.work()).tasks[task]).toMatchObject({ status: 'in_review', round: 1 });
    expect(await c.review(agents.qa, task, 1, 'qa', 'changes_requested')).toBeUndefined();
    expect((await c.work()).tasks[task]).toMatchObject({
      status: 'in_progress',
      changesRequested: 1,
    });

    expect(await c.submit(task, 2)).toBeUndefined();
    expect(await c.review(agents.qa, task, 2, 'qa')).toBeUndefined();
    expect((await c.work()).tasks[task]?.status).toBe('done');
    expect((await c.work()).initiatives[initiative]?.status).toBe('auditing');

    const model = await c.test.model();
    expect(auditorOf(model.org, model.work, initiative)).toBe(agents.cto);
    expect(auditorOf(model.org, model.work, goal)).toBe(agents.ceo);
    await c.ok(agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'Meets its definition of done.',
    });
    expect((await c.work()).initiatives[initiative]?.status).toBe('closed');
    expect((await c.work()).goals[goal]?.status).toBe('auditing');

    await c.ok(agents.ceo, EVENT_TYPES.workAudited, {
      item: goal,
      verdict: 'passed',
      notes: 'Done.',
    });
    expect((await c.work()).goals[goal]?.status).toBe('awaiting_sign_off');
    await c.ok('board', EVENT_TYPES.goalSignedOff, { goal, approved: true, note: '' });

    const { work, rejected } = await c.test.model();
    expect(rejected).toEqual([]);
    expect(work.goals[goal]?.status).toBe('closed');
    expect(work.tasks[task]?.submissions.map((s) => s.round)).toEqual([1, 2]);
    expect(work.tasks[task]?.reviews.map((r) => [r.round, r.verdict])).toEqual([
      [1, 'changes_requested'],
      [2, 'passed'],
    ]);
  });

  it('sends work back when an audit finds gaps or the Board rejects a goal', async () => {
    const c = await company();
    const goal = await c.goal({ signOffRequired: true });
    const initiative = await c.initiative(goal);
    const task = await c.task(initiative, { gates: [] });
    await c.submit(task, 1);
    await c.review(c.agents.head, task, 1, 'acceptance');
    await c.ok(c.agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'gaps',
      notes: 'Missing docs.',
    });
    expect((await c.work()).initiatives[initiative]?.status).toBe('active');

    const docs = await c.task(initiative, { gates: [] });
    await c.submit(docs, 1);
    await c.review(c.agents.head, docs, 1, 'acceptance');
    await c.ok(c.agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'OK.',
    });
    await c.ok(c.agents.ceo, EVENT_TYPES.workAudited, {
      item: goal,
      verdict: 'passed',
      notes: 'OK',
    });
    await c.ok('board', EVENT_TYPES.goalSignedOff, { goal, approved: false, note: 'Not yet.' });
    const work = await c.work();
    expect(work.goals[goal]?.status).toBe('active');
    expect(work.goals[goal]?.signOffs).toMatchObject([{ approved: false, note: 'Not yet.' }]);
    expect(work.initiatives[initiative]?.audits.map((a) => a.verdict)).toEqual(['gaps', 'passed']);
  });
});

describe('who may do what', () => {
  it('lets only the Board set goals and the CEO or Board create initiatives for heads', async () => {
    const c = await company();
    const payload = {
      goal: newId('gol', seededIds(99)),
      title: 'T',
      outcome: 'O',
      dod: ['D'],
      priority: 'high',
      signOffRequired: false,
    };
    expect(await c.write(c.agents.ceo, EVENT_TYPES.goalSet, payload)).toBe(
      'Only the Board sets goals',
    );
    const goal = await c.goal();
    const ids = seededIds(100);
    const initiative = (owner: string) => ({
      initiative: newId('ini', ids),
      goal,
      title: 'I',
      scope: 'S',
      dod: ['D'],
      owner,
    });
    expect(
      await c.write(c.agents.cto, EVENT_TYPES.initiativeCreated, initiative(c.agents.head)),
    ).toBe('Only the CEO or the Board creates initiatives');
    expect(
      await c.write(c.agents.ceo, EVENT_TYPES.initiativeCreated, initiative(c.agents.dev)),
    ).toBe('The owner must be an active department head');
    expect(
      await c.write('board', EVENT_TYPES.initiativeCreated, {
        ...initiative(c.agents.qa),
        goal: 'gol_01ARYZ6S41TSV4RRFFQ69G5FAV',
      }),
    ).toBe('There is no goal gol_01ARYZ6S41TSV4RRFFQ69G5FAV');
    expect(
      await c.write('board', EVENT_TYPES.initiativeCreated, initiative(c.agents.qa)),
    ).toBeUndefined();
  });

  it('checks who creates tasks and who they are assigned to', async () => {
    const c = await company();
    const initiative = await c.initiative(await c.goal());
    const create = (actor: Actor, fields: Partial<TaskCreatedPayload> = {}) =>
      c.write(actor, EVENT_TYPES.taskCreated, c.taskPayload(initiative, fields));
    expect(await create(c.agents.dev)).toMatch(/^Only the initiative's owner/);
    expect(await create(c.agents.qa)).toMatch(/^Only the initiative's owner/);
    expect(await create(c.agents.head, { assignee: c.agents.cto })).toBe(
      'The assignee must be an active department head or individual contributor',
    );
    expect(await create(c.agents.head, { gates: ['qa', 'legal'] })).toBe(
      'There is no department "legal"',
    );
    expect(await create(c.agents.head, { gates: ['acceptance'] })).toMatch(/is not a department/);
    // The owner, the sponsor of the owner's department, the CEO and the Board may.
    for (const actor of [c.agents.head, c.agents.cto, c.agents.ceo, 'board'] as const) {
      expect(await create(actor)).toBeUndefined();
    }
  });

  it('lets only the assignee update and submit, one round at a time', async () => {
    const c = await company();
    const task = await c.task(await c.initiative(await c.goal()));
    expect(
      await c.write(c.agents.head, EVENT_TYPES.taskUpdated, { task, status: null, note: 'Hi' }),
    ).toBe('Only the assignee, @dev, works on the task');
    expect(
      await c.write(c.agents.dev, EVENT_TYPES.taskUpdated, { task, status: null, note: '' }),
    ).toMatch(/needs a status or a note/);
    expect(await c.submit(task, 2)).toBe('Expected round 1');
    expect(await c.submit(task, 1)).toBeUndefined();
    expect(await c.submit(task, 2)).toBe('The task is in_review');
    expect(
      await c.write(c.agents.dev, EVENT_TYPES.taskUpdated, {
        task,
        status: 'in_progress',
        note: '',
      }),
    ).toBe('The task is in_review');
  });

  it('cancels with the right authority and cascades to open children', async () => {
    const c = await company();
    const goal = await c.goal();
    const initiative = await c.initiative(goal);
    const done = await c.task(initiative, { gates: [] });
    const open = await c.task(initiative);
    await c.submit(done, 1);
    await c.review(c.agents.head, done, 1, 'acceptance');

    const cancel = (actor: Actor, item: string) =>
      c.write(actor, EVENT_TYPES.workCancelled, { item, reason: 'No longer needed.' });
    expect(await cancel(c.agents.dev, open)).toBe(
      "Only the initiative's owner, the CEO or the Board cancels its tasks",
    );
    expect(await cancel(c.agents.ceo, goal)).toBe('Only the Board cancels goals');
    expect(await cancel(c.agents.head, initiative)).toBe(
      'Only the CEO or the Board cancels initiatives',
    );
    // Cancelling the last open task finishes the initiative, which has one done task.
    expect(await cancel(c.agents.head, open)).toBeUndefined();
    expect((await c.work()).initiatives[initiative]?.status).toBe('auditing');
    expect(await cancel(c.agents.head, done)).toBe('The task is done');

    const other = await c.initiative(goal);
    const child = await c.task(other);
    expect(await cancel('board', goal)).toBeUndefined();
    const work = await c.work();
    expect(work.goals[goal]?.status).toBe('cancelled');
    expect(work.initiatives[other]?.status).toBe('cancelled');
    expect(work.initiatives[initiative]?.status).toBe('cancelled');
    expect(work.tasks[child]).toMatchObject({
      status: 'cancelled',
      cancellation: { item: goal, by: 'board' },
    });
    expect(work.tasks[done]?.status).toBe('done');
  });
});

describe('review gates', () => {
  it('chooses reviewers: the head, else the sponsor; acceptance by the creator', async () => {
    const c = await company();
    const initiative = await c.initiative(await c.goal());
    const gated = await c.task(initiative);
    const byHead = await c.task(initiative, { gates: [] });
    const selfAssigned = await c.task(initiative, { gates: [], assignee: c.agents.head });
    const byBoard = await c.task(initiative, { gates: [] }, 'board');
    const qaOwnWork = await c.task(initiative, { assignee: c.agents.qa });
    const { org, work } = await c.test.model();
    const reviewer = (task: string, gate: string) =>
      reviewerOf(org, work, work.tasks[task] as never, gate);
    expect(reviewer(gated, 'qa')).toBe(c.agents.qa);
    expect(reviewer(byHead, 'acceptance')).toBe(c.agents.head);
    expect(reviewer(selfAssigned, 'acceptance')).toBe(c.agents.cto);
    expect(reviewer(byBoard, 'acceptance')).toBe(c.agents.head);
    expect(reviewer(qaOwnWork, 'qa')).toBe(c.agents.cto);
  });

  it('accepts reviews only from the reviewer or the Board, for the current round', async () => {
    const c = await company();
    const task = await c.task(await c.initiative(await c.goal()));
    expect(await c.review(c.agents.qa, task, 1, 'qa')).toBe('The task has not been submitted');
    await c.submit(task, 1);
    expect(await c.review(c.agents.head, task, 1, 'qa')).toBe(
      '@qa-head reviews the qa gate of this task',
    );
    expect(await c.review(c.agents.qa, task, 1, 'acceptance')).toBe(
      '"acceptance" is not a gate of this task',
    );
    expect(await c.review(c.agents.qa, task, 2, 'qa')).toBe(
      'The task has not been submitted for that round',
    );
    expect(
      await c.write(c.agents.qa, EVENT_TYPES.reviewSubmitted, {
        task,
        round: 1,
        gate: 'qa',
        verdict: 'changes_requested',
        findings: [],
      }),
    ).toMatch(/needs at least one finding/);
    expect(await c.review(c.agents.qa, task, 1, 'qa', 'changes_requested')).toBeUndefined();
    expect(await c.review(c.agents.qa, task, 1, 'qa')).toBe(
      'The qa gate was already reviewed in this round',
    );
    await c.submit(task, 2);
    expect(await c.review('board', task, 1, 'qa')).toBe('The review is for an earlier round');
    expect(await c.review('board', task, 2, 'qa')).toBeUndefined();
    expect((await c.work()).tasks[task]?.status).toBe('done');
  });

  it('needs every gate to pass and keeps late reviews of a failed round', async () => {
    const c = await company();
    const task = await c.task(await c.initiative(await c.goal()), { gates: ['qa', 'eng'] });
    await c.submit(task, 1);
    expect(await c.review(c.agents.qa, task, 1, 'qa')).toBeUndefined();
    expect((await c.work()).tasks[task]?.status).toBe('in_review');
    expect(await c.review(c.agents.head, task, 1, 'eng', 'changes_requested')).toBeUndefined();
    expect((await c.work()).tasks[task]?.status).toBe('in_progress');

    await c.submit(task, 2);
    expect(await c.review(c.agents.qa, task, 2, 'qa', 'changes_requested')).toBeUndefined();
    // Another office's pass of the same round arrives after; it is kept but changes nothing.
    expect(await c.review(c.agents.head, task, 2, 'eng')).toBeUndefined();
    const record = (await c.work()).tasks[task];
    expect(record).toMatchObject({ status: 'in_progress', changesRequested: 2 });
    expect(record?.reviews).toHaveLength(4);
  });
});

describe('stalls and escalations', () => {
  it('records a stall once per quiet spell, from the assignee office only', async () => {
    const c = await company();
    const task = await c.task(await c.initiative(await c.goal()));
    const since = (await c.work()).tasks[task]?.lastActivityAt as number;
    const stalled = (fields: Record<string, unknown> = {}, actor: Actor = 'system') =>
      c.write(actor, EVENT_TYPES.taskStalled, { task, since, level: 1, ...fields });

    const { org, work } = await c.test.model();
    const draft = {
      type: EVENT_TYPES.taskStalled,
      actor: 'system',
      payload: { task, since, level: 1 },
    } as const;
    expect(workDenial(org, work, draft, { office: 'ofc_01ARYZ6S41TSV4RRFFQ69G5FAV', ts: 0 })).toBe(
      "Only the assignee's home office records stalls and escalations",
    );
    expect(workDenial(org, work, draft, { office: c.test.keys.officeId, ts: 0 })).toBeNull();

    expect(await stalled({}, c.agents.head)).toBe('Only the system records stalls and escalations');
    expect(await stalled({ since: since - 1 })).toBe('The task has had activity since');
    expect(await stalled({ level: 2 })).toBe('A stall starts at level 1');
    expect(await stalled()).toBeUndefined();
    expect(await stalled()).toBe('The task is already stalled');

    const escalate = (level: number, to: string = c.agents.head) =>
      c.write('system', EVENT_TYPES.taskEscalated, { task, to, level, reason: 'stalled' });
    expect(await escalate(2)).toBe('Expected escalation level 1');
    expect(await escalate(1)).toBeUndefined();
    expect(await escalate(1)).toBe('The task was already escalated');
    expect(await escalate(2, c.agents.cto)).toBeUndefined();
    expect(await escalate(3, 'board')).toBeUndefined();
    expect(missedHeartbeats((await c.work()).tasks[task] as never)).toBe(4);

    // Any work on the task ends the stall.
    await c.ok(c.agents.dev, EVENT_TYPES.taskUpdated, { task, status: 'in_progress', note: '' });
    const record = (await c.work()).tasks[task];
    expect(missedHeartbeats(record as never)).toBe(0);
    expect(record?.escalations.map((e) => [e.level, e.to])).toEqual([
      [1, c.agents.head],
      [2, c.agents.cto],
      [3, 'board'],
    ]);
    expect(await escalate(1)).toBe('The task is not stalled');
  });

  it('escalates blocked tasks and thrash only when they apply', async () => {
    const c = await company();
    const task = await c.task(await c.initiative(await c.goal()));
    const escalate = (reason: string) =>
      c.write('system', EVENT_TYPES.taskEscalated, {
        task,
        to: c.agents.head,
        level: 1,
        reason,
      });
    expect(await escalate('blocked')).toBe('The task is not blocked');
    await c.ok(c.agents.dev, EVENT_TYPES.taskUpdated, {
      task,
      status: 'blocked',
      note: 'Need credentials.',
    });
    expect(await escalate('blocked')).toBeUndefined();

    expect(await escalate('thrash')).toBe('Changes were requested in only 0 rounds');
    for (let round = 1; round <= 4; round++) {
      expect(await c.submit(task, round)).toBeUndefined();
      expect(await c.review(c.agents.qa, task, round, 'qa', 'changes_requested')).toBeUndefined();
    }
    expect(await escalate('thrash')).toBeUndefined();
    expect(await escalate('thrash')).toBe('The task was already escalated');
  });
});

describe('notices', () => {
  const reasons = async (c: Awaited<ReturnType<typeof company>>, agent: string) =>
    ((await c.work()).notices[agent] ?? []).map((n) => n.reason);

  it('tells each agent what needs it next, and clears what a wake saw', async () => {
    const c = await company();
    const { agents } = c;
    const goal = await c.goal();
    expect(await reasons(c, agents.ceo)).toEqual(['goal_set']);
    const initiative = await c.initiative(goal);
    // The CEO created it, so only the owner hears about it.
    expect(await reasons(c, agents.ceo)).toEqual(['goal_set']);
    expect(await reasons(c, agents.head)).toEqual(['initiative_created']);
    const task = await c.task(initiative);
    expect(await reasons(c, agents.dev)).toEqual(['task_assigned']);

    await c.submit(task, 1);
    expect(await reasons(c, agents.qa)).toEqual(['review_requested']);
    await c.review(agents.qa, task, 1, 'qa', 'changes_requested');
    expect(await reasons(c, agents.dev)).toEqual(['task_assigned', 'changes_requested']);
    await c.submit(task, 2);
    await c.review(agents.qa, task, 2, 'qa');
    // The task is done: nobody needs to act on it any more, but its initiative needs an audit.
    expect(await reasons(c, agents.dev)).toEqual([]);
    expect(await reasons(c, agents.qa)).toEqual([]);
    expect(await reasons(c, agents.cto)).toEqual(['initiative_audit']);
    await c.ok(agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'OK',
    });
    expect(await reasons(c, agents.cto)).toEqual([]);
    expect(await reasons(c, agents.ceo)).toEqual(['goal_set', 'goal_audit']);

    const notices = (await c.work()).notices[agents.ceo] ?? [];
    expect(notices.map((n) => n.item)).toEqual([goal, goal]);
    const wake = newId('wak', seededIds(5));
    const entry = notices[0]?.entry as string;
    expect(
      await c.write(agents.ceo, EVENT_TYPES.agentWoke, {
        wake,
        trigger: { kind: 'work', message: entry, entry },
      }),
    ).toMatch(/A work wake names the entry/);
    await c.ok(agents.ceo, EVENT_TYPES.agentWoke, {
      wake,
      trigger: { kind: 'work', message: null, entry },
    });
    await c.ok(agents.ceo, EVENT_TYPES.agentSlept, {
      wake,
      outcome: 'completed',
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      read: [],
      error: null,
      work: [entry],
    });
    expect(await reasons(c, agents.ceo)).toEqual(['goal_audit']);
  });

  it('forgets cancelled work and tells owners about gaps and rejections', async () => {
    const c = await company();
    const { agents } = c;
    const goal = await c.goal({ signOffRequired: true });
    const initiative = await c.initiative(goal);
    const dropped = await c.task(initiative);
    await c.ok('board', EVENT_TYPES.workCancelled, { item: dropped, reason: 'Not needed.' });
    expect(await reasons(c, agents.dev)).toEqual([]);

    const task = await c.task(initiative, { gates: [] });
    await c.submit(task, 1);
    expect(await reasons(c, agents.head)).toEqual(['initiative_created', 'review_requested']);
    await c.review(agents.head, task, 1, 'acceptance');
    await c.ok('board', EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'gaps',
      notes: 'Docs?',
    });
    expect(await reasons(c, agents.head)).toEqual(['initiative_created', 'initiative_gaps']);
    expect(await reasons(c, agents.cto)).toEqual([]);

    const docs = await c.task(initiative, { gates: [] });
    await c.submit(docs, 1);
    await c.review(agents.head, docs, 1, 'acceptance');
    await c.ok(agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'OK',
    });
    await c.ok(agents.ceo, EVENT_TYPES.workAudited, { item: goal, verdict: 'passed', notes: 'OK' });
    await c.ok('board', EVENT_TYPES.goalSignedOff, { goal, approved: false, note: 'More.' });
    // The CEO's own audit cleared its audit notice.
    expect(await reasons(c, agents.ceo)).toEqual(['goal_set', 'goal_rejected']);
    await c.ok('board', EVENT_TYPES.workCancelled, { item: goal, reason: 'Enough.' });
    expect((await c.work()).notices).toEqual({});
  });

  it('tells an author about work its own entry gave it', async () => {
    const c = await company();
    const { agents } = c;
    const goal = await c.goal();
    const initiative = await c.initiative(goal);
    const own = await c.task(initiative, { assignee: agents.head, gates: [] });
    expect(await reasons(c, agents.head)).toEqual(['initiative_created', 'task_assigned']);
    await c.submit(own, 1, agents.head);
    // The head cannot accept its own task, so the eng sponsor does, and its review closes the
    // last task: the sponsor now audits the initiative.
    await c.review(agents.cto, own, 1, 'acceptance');
    expect(await reasons(c, agents.cto)).toEqual(['initiative_audit']);
  });
});

describe('tool helpers', () => {
  it('finds who unblocks a task and resolves id prefixes', async () => {
    const c = await company();
    const { agents } = c;
    const goal = await c.goal();
    const initiative = await c.initiative(goal);
    const fromHead = await c.task(initiative);
    // The head assigns itself; the eng sponsor, the CTO, unblocks it.
    const own = await c.task(initiative, { assignee: agents.head });
    const fromBoard = await c.task(initiative, {}, 'board');
    const { org, work } = await c.test.model();
    const target = (id: string) => blockedEscalationTarget(org, work.tasks[id] as TaskRecord);
    expect([target(fromHead), target(own), target(fromBoard)]).toEqual([
      agents.head,
      agents.cto,
      'board',
    ]);

    expect(resolveWorkRef(work, 'goal', goal)).toEqual({ ok: true, id: goal });
    expect(resolveWorkRef(work, 'goal', goal.slice(0, 12))).toEqual({ ok: true, id: goal });
    expect(resolveWorkRef(work, 'goal', goal.slice(0, 7))).toMatchObject({
      ok: false,
      ambiguous: false,
    });
    // Ids from the same millisecond share a long prefix.
    expect(resolveWorkRef(work, 'task', fromHead.slice(0, 10))).toEqual({
      ok: false,
      reason: `"${fromHead.slice(0, 10)}" matches 3 tasks; use more of the id`,
      ambiguous: true,
    });
    expect(resolveWorkRef(work, 'initiative', goal)).toMatchObject({ ok: false });
  });

  it('resolves review gates from kinds and named departments', async () => {
    const test = await foundTestCompany({ files: gatedTemplateFiles() });
    const { org } = await test.model();
    const gates = (kinds: string[], named: string[] = []) =>
      resolveTaskGates(test.definition, org, kinds, named);
    expect(gates(['code', 'docs'])).toEqual({ ok: true, gates: ['qa'] });
    expect(gates(['docs'], ['qa', 'eng'])).toEqual({ ok: true, gates: ['eng', 'qa'] });
    expect(gates([])).toEqual({ ok: true, gates: [] });
    expect(gates([], ['ops'])).toEqual({
      ok: false,
      reason: 'There is no department "ops". The departments are #eng, #qa.',
    });
    expect(gates([], ['qa-team'])).toMatchObject({
      reason: 'There is no department "qa-team". Did you mean #qa?',
    });
  });
});

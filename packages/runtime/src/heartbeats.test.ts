import {
  foundTestCompany,
  gatedTemplateFiles,
  seedWork,
  type TestCompany,
} from '@directorate/core/testing';
import { type Actor, EVENT_TYPES, type JsonValue } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { dueWorkEntries } from './heartbeats.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function setup() {
  const test = await foundTestCompany({ files: gatedTemplateFiles() });
  const { task } = await seedWork(test);
  const { handles } = (await test.model()).org;
  const agents = {
    head: handles['eng-head'] as Actor,
    dev: handles.dev as Actor,
    cto: handles.cto as Actor,
  };
  return { test, task, agents };
}

/** Records what is due now, as the scheduler does, and returns it as [type, payload] pairs. */
async function record(test: TestCompany): Promise<[string, JsonValue][]> {
  const due = dueWorkEntries(await test.model(), test.keys.officeId, test.clock.now(), HOUR);
  if (due.length > 0) await test.ledger.append(due);
  expect((await test.model()).rejected).toEqual([]);
  return due.map((d) => [d.type, d.payload]);
}

async function write(test: TestCompany, actor: Actor, type: string, payload: JsonValue) {
  await test.ledger.append({ type, actor, payload });
  expect((await test.model()).rejected).toEqual([]);
}

describe('heartbeats', () => {
  it('stalls an idle task, then escalates it a level each heartbeat', async () => {
    const { test, task, agents } = await setup();
    const since = (await test.model()).work.tasks[task]?.lastActivityAt;
    expect(await record(test)).toEqual([]);
    test.clock.advance(HOUR - MINUTE);
    expect(await record(test)).toEqual([]);
    test.clock.advance(MINUTE);
    expect(await record(test)).toEqual([[EVENT_TYPES.taskStalled, { task, since, level: 1 }]]);
    expect(await record(test)).toEqual([]);

    const escalated = (to: string, level: number) => [
      [EVENT_TYPES.taskEscalated, { task, to, level, reason: 'stalled' }],
    ];
    test.clock.advance(HOUR);
    expect(await record(test)).toEqual(escalated(agents.head, 1));
    test.clock.advance(HOUR);
    expect(await record(test)).toEqual(escalated(agents.cto, 2));
    test.clock.advance(HOUR);
    expect(await record(test)).toEqual(escalated('board', 3));
    test.clock.advance(HOUR);
    expect(await record(test)).toEqual([]);
    const { notices } = (await test.model()).work;
    expect(notices[agents.dev]?.map((n) => n.reason)).toEqual(['task_assigned', 'task_stalled']);
    expect(notices[agents.cto]?.map((n) => n.reason)).toEqual(['task_escalated']);

    // Work resets the count.
    await write(test, agents.dev, EVENT_TYPES.taskUpdated, {
      task,
      status: 'in_progress',
      note: 'On it.',
    });
    test.clock.advance(HOUR - MINUTE);
    expect(await record(test)).toEqual([]);
    test.clock.advance(MINUTE);
    expect((await record(test)).map(([type]) => type)).toEqual([EVENT_TYPES.taskStalled]);

    // Another office leaves this office's agents alone, and blocked tasks do not stall.
    test.clock.advance(10 * HOUR);
    const model = await test.model();
    expect(dueWorkEntries(model, 'ofc_01ARYZ6S41TSV4RRFFQ69G5FAV', test.clock.now(), HOUR)).toEqual(
      [],
    );
    await write(test, agents.dev, EVENT_TYPES.taskUpdated, { task, status: 'blocked', note: '' });
    test.clock.advance(10 * HOUR);
    expect(await record(test)).toEqual([]);
  });

  it('escalates a task to its sponsor each time changes are requested past the limit', async () => {
    const { test, task, agents } = await setup();
    const round = async (n: number) => {
      await write(test, agents.dev, EVENT_TYPES.taskSubmitted, {
        task,
        round: n,
        summary: 'Done.',
        result: 'It works.',
      });
      await write(test, agents.head, EVENT_TYPES.reviewSubmitted, {
        task,
        round: n,
        gate: 'acceptance',
        verdict: 'changes_requested',
        findings: ['Not yet.'],
      });
    };
    for (const n of [1, 2, 3]) await round(n);
    expect(await record(test)).toEqual([]);
    await round(4);
    expect(await record(test)).toEqual([
      [EVENT_TYPES.taskEscalated, { task, to: agents.cto, level: 1, reason: 'thrash' }],
    ]);
    expect(await record(test)).toEqual([]);
    await round(5);
    expect(await record(test)).toEqual([
      [EVENT_TYPES.taskEscalated, { task, to: agents.cto, level: 2, reason: 'thrash' }],
    ]);
  });
});

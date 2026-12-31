import { type Actor, EVENT_TYPES, type EventDraft, type JsonValue } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { foundTestCompany, boardPost as post, type TestCompany } from './testing/index.js';
import { RECENT_TOOLS_KEPT, wakesInLastHour } from './wakes.js';

const WAKE = 'wak_01ARYZ6S41TSV4RRFFQ69G5FAV';
const OTHER_WAKE = 'wak_01BX5ZZKBKACTAV9WEVGEMMVRZ';

async function setup() {
  const test = await foundTestCompany();
  const dev = (await test.model()).org.handles.dev as Actor;
  return { test, dev };
}

const woke = (actor: Actor, wake = WAKE): EventDraft => ({
  type: EVENT_TYPES.agentWoke,
  actor,
  payload: { wake, trigger: { kind: 'manual', message: null } },
});

const slept = (actor: Actor, read: string[] = [], wake = WAKE): EventDraft => ({
  type: EVENT_TYPES.agentSlept,
  actor,
  payload: {
    wake,
    outcome: 'completed',
    modelCalls: 1,
    inputTokens: 100,
    outputTokens: 20,
    read,
    error: null,
  },
});

const called = (actor: Actor, wake = WAKE): EventDraft => ({
  type: EVENT_TYPES.modelCalled,
  actor,
  payload: {
    wake,
    model: 'mock/scripted',
    inputTokens: 100,
    outputTokens: 20,
    latencyMs: 5,
    stopReason: 'end',
  },
});

async function boardPost(test: TestCompany, to: string, body: string): Promise<string> {
  return (await post(test, to, body)).id;
}

describe('wakes', () => {
  it("keeps each agent's latest tool calls, with why they failed or were denied", async () => {
    const { test, dev } = await setup();
    const tool = (ok: boolean, name = 'message.send'): EventDraft => ({
      type: EVENT_TYPES.toolCalled,
      actor: dev,
      payload: { wake: WAKE, tool: name, ok, error: ok ? null : 'No such channel' },
    });
    await test.ledger.append([
      woke(dev),
      tool(true),
      tool(false),
      {
        type: EVENT_TYPES.toolDenied,
        actor: dev,
        payload: { wake: WAKE, tool: 'shell.run', reason: 'Not among your tools' },
      },
    ]);
    const { ts } = (await test.store.readOrdered(null, 1000)).at(-1) as { ts: number };
    expect((await test.model()).wakes.agents[dev]?.tools).toEqual([
      { tool: 'message.send', outcome: 'ok', detail: null, at: ts },
      { tool: 'message.send', outcome: 'failed', detail: 'No such channel', at: ts },
      { tool: 'shell.run', outcome: 'denied', detail: 'Not among your tools', at: ts },
    ]);
    await test.ledger.append(
      Array.from({ length: RECENT_TOOLS_KEPT }, () => tool(true, 'wiki.read')),
    );
    const kept = (await test.model()).wakes.agents[dev]?.tools ?? [];
    expect(kept).toHaveLength(RECENT_TOOLS_KEPT);
    expect(kept.every((t) => t.tool === 'wiki.read')).toBe(true);
  });

  it('tracks the active wake and usage, and marks what the agent read', async () => {
    const { test, dev } = await setup();
    const message = await boardPost(test, '@dev', 'Hello');
    await test.ledger.append([woke(dev), called(dev), called(dev)]);
    let model = await test.model();
    expect(model.wakes.active[dev]).toMatchObject({ wake: WAKE, trigger: 'manual' });
    expect(model.wakes.agents[dev]).toMatchObject({
      wakes: 1,
      modelCalls: 2,
      inputTokens: 200,
      outputTokens: 40,
    });

    await test.ledger.append(slept(dev, [message]));
    model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.wakes.active[dev]).toBeUndefined();
    expect(model.wakes.agents[dev]?.lastOutcome).toBe('completed');
    expect(model.messaging.read[dev]).toEqual({ [message]: true });
  });

  it('rejects wake entries outside the current wake or from non-agents', async () => {
    const { test, dev } = await setup();
    const message = await boardPost(test, '@dev', 'Hello');
    await test.ledger.append([
      woke('board'),
      called(dev),
      woke(dev),
      called(dev, OTHER_WAKE),
      slept(dev, [message], OTHER_WAKE),
    ]);
    const model = await test.model();
    expect(model.rejected.map((r) => r.reason)).toEqual([
      'Only a hired agent can wake',
      'The agent is not awake',
      'The entry belongs to a wake that is not the current one',
      'The entry belongs to a wake that is not the current one',
    ]);
    // The rejected agent.slept marked nothing read.
    expect(model.messaging.read[dev]).toBeUndefined();
    expect(model.wakes.active[dev]?.wake).toBe(WAKE);
  });

  it('lets a new wake supersede one that never ended, and counts wakes per hour', async () => {
    const { test, dev } = await setup();
    await test.ledger.append(woke(dev, OTHER_WAKE));
    test.clock.advance(30 * 60_000);
    await test.ledger.append(woke(dev));
    test.clock.advance(45 * 60_000);
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.wakes.active[dev]?.wake).toBe(WAKE);
    expect(model.wakes.agents[dev]?.wakes).toBe(2);
    expect(wakesInLastHour(model.wakes, dev, test.clock.now())).toBe(1);
    expect(wakesInLastHour(model.wakes, dev, test.clock.now() - 20 * 60_000)).toBe(2);
  });

  it('names the conflict a conflict wake is about, and only a conflict wake names one', async () => {
    const { test, dev } = await setup();
    const conflict = 'c'.repeat(64);
    const wakeFor = (trigger: { [key: string]: JsonValue }): EventDraft => ({
      type: EVENT_TYPES.agentWoke,
      actor: dev,
      payload: { wake: WAKE, trigger },
    });
    await test.ledger.append([
      wakeFor({ kind: 'conflict', message: null }),
      wakeFor({ kind: 'conflict', message: null, item: 'apr_01ARYZ6S41TSV4RRFFQ69G5FAV' }),
      wakeFor({ kind: 'manual', message: null, item: conflict }),
      wakeFor({ kind: 'conflict', message: null, item: conflict }),
    ]);
    const model = await test.model();
    expect(model.rejected.map((r) => r.reason)).toEqual(
      Array.from({ length: 3 }, () =>
        expect.stringContaining('A knowledge, governance or conflict wake names the item'),
      ),
    );
    expect(model.wakes.active[dev]?.wake).toBe(WAKE);
  });

  it('accepts dropped triggers only from the system, without changing who is awake', async () => {
    const { test, dev } = await setup();
    const message = await boardPost(test, '@dev', 'Hello');
    const dropped = (actor: Actor): EventDraft => ({
      type: EVENT_TYPES.triggerDropped,
      actor,
      payload: { agent: dev, trigger: { kind: 'message', message }, reason: 'rate_limit' },
    });
    const before = (await test.model()).wakes;
    await test.ledger.append([dropped('system'), dropped(dev)]);
    const model = await test.model();
    expect(model.rejected.map((r) => r.reason)).toEqual(['Only the system drops triggers']);
    expect(model.wakes).toEqual(before);
  });
});

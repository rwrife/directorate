import {
  MemoryEventStore,
  type ModelRequest,
  type ModelResponse,
  type OfficeObservation,
  type OverseerReport,
  openCompany,
  type ToolCall,
} from '@directorate/core';
import {
  appendChecked,
  foundTestCompany,
  gatedTemplateFiles,
  seededIds,
  type TestCompany,
  testOfficeKeys,
  withTools,
} from '@directorate/core/testing';
import {
  type Actor,
  DEFAULT_RUNTIME_LIMITS,
  EVENT_TYPES,
  type EventDraft,
  MESH_PROTOCOL,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { runApproval } from './approvals.js';
import { placementSection } from './placement-tools.js';
import { runWake, type WakeTrigger } from './wake.js';

const HOUR = 3_600_000;
const REASON = 'The laptop is away and the server can host @dev.';
let seed = 300;

const stamp = (ts: number) => `${new Date(ts).toISOString().slice(0, 16)}Z`;

async function write(test: TestCompany, draft: EventDraft): Promise<void> {
  const rejected = await appendChecked(test, draft);
  if (rejected) throw new Error(`${draft.type} was rejected: ${rejected}`);
}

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

/**
 * The gated template's company, its directors holding org.place, on three offices: this one ("Test
 * Office"), the laptop, which is away and has not said what it can do, and the server. @dev works
 * from the laptop; everyone else from here.
 */
async function setup(options: { supervised?: boolean; pin?: string } = {}) {
  const files = new Map(
    [...withTools(gatedTemplateFiles(), ['message.send'])].map(([path, text]) => [
      path,
      path === 'agents/ceo.md' || path === 'agents/cto.md'
        ? text.replace('tools: [', 'tools: [org.place, ')
        : text,
    ]),
  );
  if (options.pin) {
    const dev = files.get('agents/dev.md') as string;
    files.set(
      'agents/dev.md',
      dev.replace(/^reports_to: .*$/m, `$&\nplacement:\n  pin: ${options.pin}`),
    );
  }
  const test = await foundTestCompany({ files });
  const desk = test.keys.officeId;
  const laptop = testOfficeKeys(2);
  const server = testOfficeKeys(3);
  for (const [keys, name] of [
    [laptop, 'Laptop'],
    [server, 'Server'],
  ] as const) {
    await write(test, {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: keys.officeId,
      payload: { office: keys.officeId, publicKey: keys.publicKey, name },
    });
  }
  await write(test, advertise(desk));
  // The server says what it can do in its own ledger.
  const opened = await openCompany({
    keys: server,
    store: new MemoryEventStore(),
    clock: test.clock,
    company: test.company,
    bootstrap: [{ office: desk, publicKey: test.keys.publicKey }],
  });
  await opened.ledger.ingest(await test.store.readOrdered(null, 10_000));
  await test.ledger.ingest(await opened.ledger.append(advertise(server.officeId)));
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as Actor,
    cto: handles.cto as Actor,
    head: handles['eng-head'] as Actor,
    dev: handles.dev as Actor,
  };
  await write(test, move(agents.dev, laptop.officeId));
  if (options.supervised) {
    await write(test, {
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'supervised' },
    });
  }
  const away = new Set([laptop.officeId]);
  // Nobody has heard from the offices that are away since two hours ago.
  const heard = test.clock.now() - 2 * HOUR;
  const offices: OfficeObservation = {
    away: (office) => away.has(office),
    forked: () => false,
    lastHeard: (office) => (away.has(office) ? heard : test.clock.now()),
  };
  return {
    test,
    agents,
    desk,
    laptop: laptop.officeId,
    server: server.officeId,
    away,
    heard,
    offices,
  };
}

const move = (agent: string, office: string): EventDraft => ({
  type: EVENT_TYPES.agentRehomed,
  actor: 'board',
  subject: agent,
  payload: { agent, office },
});

/** Wakes an agent that makes these tool calls in its first model call, then stops. */
async function wakeWith(
  test: TestCompany,
  agent: string,
  offices: OfficeObservation,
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
    offices: async () => offices,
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
  const replies = (requests[1]?.messages ?? [])
    .filter((m) => m.role === 'tool')
    .map((m) => (m.content.startsWith('Error: ') ? m.content : JSON.parse(m.content)));
  const context = requests[0]?.messages[1]?.content ?? '';
  return { result, requests, replies, context };
}

const place = (args: Record<string, string>) => ({ name: 'org.place', arguments: args });

describe('org.place', () => {
  it('moves an agent, as the CEO, from the office it works from to one that can host it', async () => {
    const { test, agents, laptop, server, offices } = await setup();
    const { replies, result } = await wakeWith(test, agents.ceo, offices, [
      place({ agent: '@dev', office: 'server', from: 'Laptop', reason: REASON }),
    ]);

    expect(replies).toEqual([
      {
        ok: true,
        moved: '@dev',
        from: 'Laptop',
        to: 'Server',
        note: '@dev works from Server from now on.',
      },
    ]);
    const moved = result.events.find((e) => e.type === EVENT_TYPES.agentRehomed);
    expect(moved).toMatchObject({
      actor: agents.ceo,
      subject: agents.dev,
      payload: { agent: agents.dev, office: server, from: laptop, reason: REASON },
    });
    const model = await test.model();
    expect(model.org.agents[agents.dev]?.homeOffice).toBe(server);
    expect(model.rejected).toEqual([]);
  });

  it('refuses moves the CEO cannot make, saying where the agent can go instead', async () => {
    const { test, agents, offices } = await setup();
    const { replies, result } = await wakeWith(test, agents.ceo, offices, [
      place({ agent: '@nobody', office: 'Server', reason: REASON }),
      place({ agent: '@dev', office: 'Laptop', reason: REASON }),
      place({ agent: '@dev', office: 'Nowhere', reason: REASON }),
      place({ agent: '@dev', office: 'Server', from: 'Test Office', reason: REASON }),
      place({ agent: '@eng-head', office: 'Laptop', reason: REASON }),
      place({ agent: '@dev', office: 'Server', reason: ' ' }),
    ]);

    expect(replies).toEqual([
      'Error: There is no agent @nobody',
      'Error: @dev already works from Laptop',
      expect.stringMatching(/^Error: There is no enrolled office "Nowhere"\. The offices are /),
      'Error: @dev works from Laptop now, not Test Office: it was moved since. Look again before moving it.',
      'Error: Laptop cannot host @eng-head: Laptop is away; Laptop has not said what it can do. It can work from Server.',
      'Error: Invalid arguments: reason: Say why',
    ]);
    expect(result.events.filter((e) => e.type === EVENT_TYPES.agentRehomed)).toEqual([]);

    // Another director holding the tool cannot use it.
    const cto = await wakeWith(test, agents.cto, offices, [
      place({ agent: '@dev', office: 'Server', reason: REASON }),
    ]);
    expect(cto.replies).toEqual(['Error: Only the CEO places agents']);
  });

  it('leaves an agent pinned to an office to the Board', async () => {
    const { test, agents, offices } = await setup({ pin: 'Laptop' });
    const { replies } = await wakeWith(test, agents.ceo, offices, [
      place({ agent: '@dev', office: 'Server', reason: REASON }),
    ]);
    expect(replies).toEqual(['Error: @dev is pinned to Laptop; only the Board moves it']);
  });

  it('asks the Board first in a supervised company, and checks the move again once approved', async () => {
    const { test, agents, desk, laptop, server, away, offices } = await setup({
      supervised: true,
    });
    const asked = async () => {
      const { replies, result } = await wakeWith(test, agents.ceo, offices, [
        place({ agent: 'dev', office: 'Server', reason: REASON }),
      ]);
      expect(replies[0]).toMatchObject({ ok: false, pending: true, waits_for: 'the Board' });
      const request = result.events.find((e) => e.type === EVENT_TYPES.approvalRequested);
      return request?.payload as { approval: string; arguments: unknown; summary: string };
    };
    const approve = async (approval: string) => {
      await write(test, {
        type: EVENT_TYPES.approvalDecided,
        actor: 'board',
        subject: approval,
        payload: { approval, verdict: 'approved', note: '' },
      });
      const run = {
        ledger: test.ledger,
        state: test.model,
        definition: test.definition,
        office: desk,
        clock: test.clock,
        ids: seededIds(seed++),
        offices: async () => offices,
      };
      const [executed] = (await runApproval(run, approval)).filter(
        (e) => e.type === EVENT_TYPES.approvalExecuted,
      );
      return executed?.payload;
    };

    // The request records the office @dev worked from.
    const first = await asked();
    expect(first.summary).toBe('Move @dev from Laptop to Server');
    expect(first.arguments).toEqual({
      agent: '@dev',
      office: 'Server',
      from: laptop,
      reason: REASON,
    });
    // The Board moves @dev itself before approving: the approved move would undo that.
    await write(test, move(agents.dev, desk));
    expect(await approve(first.approval)).toMatchObject({
      ok: false,
      error: `@dev works from Test Office now, not ${laptop}: it was moved since. Look again before moving it.`,
    });

    // Asked again, from here; the server goes away before the Board approves.
    const second = await asked();
    away.add(server);
    expect(await approve(second.approval)).toMatchObject({
      ok: false,
      error:
        'Server cannot host @dev: Server is away. No other office can host it now; tell the Board.',
    });

    away.delete(server);
    const third = await asked();
    expect(await approve(third.approval)).toEqual({
      approval: third.approval,
      ok: true,
      error: null,
    });
    expect((await test.model()).org.agents[agents.dev]?.homeOffice).toBe(server);
  });
});

describe('where agents work, in the CEO’s wakes', () => {
  it('wakes the CEO for an office reported away with its agents, where they can go and when the Overseer moves them', async () => {
    const { test, agents, desk, laptop, server, heard: lastHeard, offices } = await setup();
    const [report] = await test.ledger.append({
      type: EVENT_TYPES.officeAway,
      actor: 'overseer',
      subject: laptop,
      payload: { office: laptop, lastHeard, reason: 'away' },
    });
    const notices = (await test.model()).governance.notices;
    expect(notices[agents.ceo]).toMatchObject([{ item: report?.id, reason: 'office_away' }]);

    test.clock.advance(5 * 60_000);
    const { context } = await wakeWith(test, agents.ceo, offices, [], {
      kind: 'governance',
      message: null,
      item: report?.id ?? null,
    });
    const acting = [desk, server].sort()[0] === desk ? 'Test Office' : 'Server';
    expect(context).toContain(
      [
        `You were woken because the Overseer reported Laptop away: no office has heard from it since ${stamp(lastHeard)}.`,
        '',
        `Agents that cannot work where they are (the Overseer acts at ${acting}):`,
        `- @dev works from Laptop, which is away. It can work from Server or Test Office. Unless it is moved first, the Overseer moves it to Server at ${stamp((report?.ts ?? 0) + 30 * 60_000)} (in 25 minutes).`,
        'Move an agent with org.place to an office that can host it, saying why, or leave it to the Overseer. If an agent cannot be placed, tell the Board with message.send.',
      ].join('\n'),
    );
    expect(context.match(/Agents that cannot work where they are/g)).toHaveLength(1);
    expect((await test.model()).governance.notices[agents.ceo]).toBeUndefined();
  });

  it('shows the CEO, and nobody else, the agents that cannot work where they are in every wake', async () => {
    const { test, agents, offices } = await setup();
    const ceo = await wakeWith(test, agents.ceo, offices, []);
    expect(ceo.context).toMatch(
      /\nAgents that cannot work where they are \(the Overseer acts at \w[^)]*\):\n- @dev works from Laptop, which is away\. It can work from Server or Test Office\. Once the Overseer reports Laptop, it moves it to Server unless it is moved first\.\n/,
    );
    expect(ceo.requests[0]?.messages[0]?.content).toContain(
      '- You decide where agents work. When an office goes away',
    );
    const head = await wakeWith(test, agents.head, offices, []);
    expect(head.context).not.toContain('Agents that cannot work where they are');
    expect(head.requests[0]?.messages[0]?.content).not.toContain('You decide where agents work');
  });

  it('says why each agent stays or moves, and when this office hears from no other', async () => {
    const { test, desk, laptop, server } = await setup();
    const model = await test.model();
    const now = test.clock.now();
    const agent = (handle: string, more: Partial<OverseerReport['stranded'][number]>) => ({
      agent: `agt_${handle}`,
      handle,
      office: laptop,
      reason: 'away' as const,
      reasons: [],
      report: null,
      eligible: [server, desk],
      pinned: false,
      choice: { office: server, reason: 'Server can host it' },
      movesAt: null,
      ...more,
    });
    const report: OverseerReport = {
      acting: desk,
      isolated: true,
      stranded: [
        agent('pinned', { pinned: true, choice: null }),
        agent('stuck', { eligible: [], choice: null }),
        agent('wrong', {
          office: desk,
          reason: 'ineligible',
          reasons: ['Test Office runs linux, not darwin'],
          eligible: [server],
        }),
        agent('revoked', {
          office: server,
          reason: 'revoked',
          eligible: [desk],
          choice: { office: desk, reason: '' },
          movesAt: now,
        }),
        agent('later', { reason: 'below_floor', movesAt: now + 3 * HOUR }),
        agent('cut-off', {}),
      ],
    };
    expect(placementSection(model, report, ['message.send'], now)).toBe(
      [
        'Agents that cannot work where they are (the Overseer acts at Test Office):',
        '- @pinned works from Laptop, which is away. It can work from Server or Test Office. It is pinned, so only the Board moves it.',
        '- @stuck works from Laptop, which is away. No office can host it now. It stays there until an office can host it or the Board moves it.',
        '- @wrong works from Test Office, which cannot host it: Test Office runs linux, not darwin. It can work from Server. The Overseer leaves it there, since its office is present.',
        '- @revoked works from Server, which was revoked. It can work from Test Office. The Overseer is moving it to Test Office now.',
        `- @later works from Laptop, which is below the protocol floor. It can work from Server or Test Office. Unless it is moved first, the Overseer moves it to Server at ${stamp(now + 3 * HOUR)} (in 3 hours).`,
        '- @cut-off works from Laptop, which is away. It can work from Server or Test Office. The Overseer will not move it while this office hears from no other.',
        'This office hears from no other office, so it cannot tell whether they went away or it did: the Overseer moves no agent away from an office that is away until it hears from one again.',
        'You cannot move agents yourself; tell the Board with message.send what you recommend.',
      ].join('\n'),
    );
    expect(placementSection(model, { ...report, stranded: [] }, [], now)).toBeNull();
  });
});

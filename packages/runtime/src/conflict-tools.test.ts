import {
  buildOrgIndex,
  conflictNoticesFor,
  contentHash,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '@directorate/core';
import {
  foundTestCompany,
  knowledgeTemplateFiles,
  seededIds,
  type TestCompany,
  withTools,
} from '@directorate/core/testing';
import { createDemoProvider } from '@directorate/providers';
import {
  type Actor,
  DEFAULT_RUNTIME_LIMITS,
  EVENT_TYPES,
  type EventDraft,
  newId,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { CONFLICT_DIFF_LINES } from './conflict-context.js';
import { assembleContext } from './context.js';
import { offeredTools } from './tools.js';
import { runWake } from './wake.js';

const lines = (...items: string[]) => items.map((line) => `${line}\n`).join('');
const V1 = lines('# Standards', 'Test everything.', 'Review every change.');
const OURS = V1.replace('Test everything.', 'Test what matters.');
const THEIRS = V1.replace('Test everything.', 'Test nothing twice.');
const STANDARDS = 'departments/eng/standards.md';
/** An agent's file, whose conflicts fall to the CEO, standing in for the Board that hired it. */
const DEV = 'agents/dev.md';
const h = contentHash;
const REASON = 'What matters is what we agreed.';
let seed = 900;

/** Gives directors and department heads these tools, as the software-studio template does. */
function leadTools(files: Map<string, string>, tools: readonly string[]): Map<string, string> {
  const result = new Map(files);
  for (const [path, text] of result) {
    if (!path.startsWith('agents/') || !/^tier: [12]$/m.test(text)) continue;
    result.set(
      path,
      text.includes('tools: [')
        ? text.replace('tools: [', `tools: [${tools.join(', ')}, `)
        : text.replace(/^reports_to: .*$/m, `$&\ntools: [${tools.join(', ')}]`),
    );
  }
  return result;
}

async function record(test: TestCompany, draft: EventDraft): Promise<string> {
  const before = (await test.model()).rejected.length;
  const [event] = await test.ledger.append(draft);
  const { rejected } = await test.model();
  if (rejected.length > before) throw new Error(rejected.at(-1)?.reason);
  return event?.id ?? '';
}

const write = (path: string, content: string, base: string | null): EventDraft => ({
  type: EVENT_TYPES.fileWritten,
  actor: 'board',
  payload: { path, content, base, resolves: [] },
});

/**
 * The knowledge template's company, its directors and heads holding the conflict tools, with
 * `path` holding OURS and THEIRS lost to it.
 */
async function setup(options: { path?: string; supervised?: boolean } = {}) {
  const files = leadTools(withTools(knowledgeTemplateFiles(), ['message.send']), [
    'conflict.resolve',
    'conflict.escalate',
  ]);
  const test = await foundTestCompany({ files });
  if (options.supervised) {
    await record(test, {
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'supervised' },
    });
  }
  const path = options.path ?? STANDARDS;
  await record(test, write(path, V1, null));
  const kept = await record(test, write(path, OURS, h(V1)));
  test.clock.advance(60_000);
  const lost = await record(test, write(path, THEIRS, h(V1)));
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as Actor,
    cto: handles.cto as Actor,
    cko: handles.cko as Actor,
    head: handles['eng-head'] as Actor,
  };
  return { test, lost, kept, agents };
}

/** Wakes an agent for a conflict, making these tool calls in its first model call. */
async function wakeWith(
  test: TestCompany,
  agent: string,
  conflict: string | null,
  calls: Omit<ToolCall, 'id'>[],
  provider?: ModelProvider,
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
    trigger: conflict
      ? { kind: 'conflict', message: null, item: conflict }
      : { kind: 'manual', message: null },
    ids: seededIds(seed++),
    provider: provider ?? {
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
  return { result, replies, context };
}

const resolve = (args: Record<string, string>) => ({ name: 'conflict.resolve', arguments: args });

describe('the owner of a conflict', () => {
  it('is woken with both sides and what each changed, and keeps one, against what is there', async () => {
    const { test, lost, agents } = await setup({ path: DEV });
    const short = lost.slice(0, 12);
    const { context, replies, result } = await wakeWith(test, agents.ceo, lost, [
      resolve({ conflict: short, against: h(OURS).slice(0, 12), keep: 'current', reason: REASON }),
    ]);

    expect(context).toMatch(
      new RegExp(
        `^You were woken because a conflict on the company file ${DEV} falls to you \\(conflict ${short}\\)\\.\\n\\n<conflict id="${short}" on="${DEV}" present="${h(OURS)}">\\nWhy: It changed the same lines as another change\\.\\nThe change that lost: by the Board at Test Office, \\S+Z\\.\\nWhat stayed: written by the Board at Test Office, \\S+Z\\.\\n`,
      ),
    );
    expect(context).toContain(
      [
        'What is there changed from the base the two share:',
        '- Test everything.',
        '+ Test what matters.',
        'What the change that lost would change from the base:',
        '- Test everything.',
        '+ Test nothing twice.',
        '</conflict>',
        '',
        'Resolve a conflict with conflict.resolve, giving its id, its present hash as against, and why: keep "current" leaves what is there; "proposed" takes the whole change that lost. For a company file you choose a whole side: only the Board writes the two together or removes a file. If you cannot decide, hand it to the Board with conflict.escalate. One left for 1440 minutes waits for the Board too, though you can resolve it until the Board does.',
      ].join('\n'),
    );
    expect(replies).toEqual([
      {
        ok: true,
        resolved: short,
        keep: 'current',
        note: `What is there stays, and conflict ${short} is resolved.`,
      },
    ]);
    const { files, conflictsShown } = await test.model();
    expect(files.conflicts).toEqual([]);
    expect(files.resolved).toEqual([
      expect.objectContaining({ by: agents.ceo, keep: 'current', reason: REASON }),
    ]);
    expect(conflictsShown).toEqual({});
    const woke = result.events.find((e) => e.type === EVENT_TYPES.agentWoke);
    expect(woke?.payload).toMatchObject({
      trigger: { kind: 'conflict', message: null, item: lost },
    });
    expect(result.conflicts).toEqual([{ conflict: lost, present: h(OURS) }]);
  });

  it('is refused what it may not do, and may hand a conflict to the Board once', async () => {
    const { test, lost, agents } = await setup();
    const short = lost.slice(0, 12);
    const at = { conflict: short, against: h(OURS), reason: REASON };
    const cto = await wakeWith(test, agents.cto, null, [resolve({ ...at, keep: 'current' })]);
    expect(cto.replies).toEqual([`Error: Conflict ${short} falls to @eng-head, not you`]);

    const { replies } = await wakeWith(test, agents.head, null, [
      resolve({ ...at, keep: 'merged', content: 'Both.' }),
      resolve({ ...at, against: h(V1), keep: 'proposed' }),
      resolve({ ...at, conflict: 'abcdef12', keep: 'current' }),
      resolve({ ...at, keep: 'current', reason: ' ' }),
      { name: 'conflict.escalate', arguments: { conflict: short, reason: 'The Board decides.' } },
      { name: 'conflict.escalate', arguments: { conflict: short, reason: 'Again.' } },
    ]);
    expect(replies).toEqual([
      'Error: You choose a whole side of a company file: keep current or proposed, or hand it to the Board with conflict.escalate. Only the Board writes the two together',
      `Error: ${STANDARDS} changed since the conflict was shown; you will be shown it again as it is now, and can resolve it then`,
      'Error: There is no open conflict abcdef12',
      'Error: Invalid arguments: reason: Say why',
      {
        ok: true,
        escalated: short,
        note: 'It waits for the Board now. You can still resolve it until the Board does.',
      },
      'Error: You handed it to the Board already',
    ]);

    await record(test, {
      type: EVENT_TYPES.conflictResolved,
      actor: 'board',
      payload: { conflict: lost, against: h(OURS), keep: 'proposed', reason: 'Ours.' },
    });
    const late = await wakeWith(test, agents.head, null, [resolve({ ...at, keep: 'current' })]);
    expect(late.replies).toEqual([`Error: Conflict ${short} was resolved already, by the Board`]);
  });

  it('cannot take a removal that lost', async () => {
    const { test, agents } = await setup();
    const removal = await record(test, {
      type: EVENT_TYPES.fileRemoved,
      actor: 'board',
      payload: { path: STANDARDS, base: h(V1), resolves: [] },
    });
    const { context, replies } = await wakeWith(test, agents.head, removal, [
      resolve({ conflict: removal, against: h(OURS), keep: 'proposed', reason: REASON }),
    ]);
    expect(context).toContain('The change that lost would remove the file.');
    expect(replies).toEqual([
      'Error: The change that lost removes the file, and only the Board removes a company file',
    ]);
  });

  it('is shown what the change that lost would change, when the base is not known here', async () => {
    const { test, agents } = await setup({ path: DEV });
    const unknown = await record(test, write(DEV, THEIRS, h('A version from elsewhere.\n')));
    const { context } = await wakeWith(test, agents.ceo, unknown, []);
    expect(context).toContain('Why: It was made against a version this ledger never had.');
    expect(context).toContain(
      [
        'The base the two were made against is not known here.',
        'What the change that lost would change from what is there:',
        '- Test what matters.',
        '+ Test nothing twice.',
        '</conflict>',
      ].join('\n'),
    );
  });

  it('asks first in a supervised company: for standards as standards, and otherwise as a plan', async () => {
    const { test, lost, agents } = await setup({ supervised: true });
    const { replies } = await wakeWith(test, agents.head, lost, [
      resolve({ conflict: lost.slice(0, 12), against: 'none', keep: 'proposed', reason: REASON }),
      resolve({ conflict: lost.slice(0, 12), against: h(OURS), keep: 'proposed', reason: REASON }),
    ]);
    expect(replies[0]).toBe(
      `Error: ${STANDARDS} changed since the conflict was shown; you will be shown it again as it is now, and can resolve it then`,
    );
    expect(replies[1]).toMatchObject({ ok: false, pending: true });
    const approvals = Object.values((await test.model()).governance.approvals);
    // The request records the whole id and what was present, so it is checked again when it runs.
    expect(approvals).toEqual([
      expect.objectContaining({
        tool: 'conflict.resolve',
        class: 'standards',
        arguments: { conflict: lost, against: h(OURS), keep: 'proposed', reason: REASON },
      }),
    ]);

    const agentFile = await setup({ path: 'agents/dev.md', supervised: true });
    await wakeWith(agentFile.test, agentFile.agents.ceo, agentFile.lost, [
      resolve({ conflict: agentFile.lost, against: h(OURS), keep: 'current', reason: REASON }),
    ]);
    const [plan] = Object.values((await agentFile.test.model()).governance.approvals);
    expect(plan).toMatchObject({ tool: 'conflict.resolve', class: 'plan' });
  });

  it('lists the other conflicts that fall to it, cut to fit, in any wake', async () => {
    const { test, lost, agents } = await setup();
    // A second conflict on the standards, whose losing side rewrites every line.
    const long = lines(...Array.from({ length: 60 }, (_, i) => `Rule ${i}.`));
    await record(test, write(STANDARDS, OURS.replace('Review', 'Read'), h(OURS)));
    const losing = await record(test, write(STANDARDS, long, h(OURS)));

    // Short of room, the other conflicts go before the work lists; the one that woke it stays.
    const model = await test.model();
    const agent = buildOrgIndex(test.definition, model.org).agents.find(
      (a) => a.id === agents.head,
    );
    const [notice] = conflictNoticesFor(model, agents.head);
    if (!agent || !notice) throw new Error('No conflict for the head');
    const tiny = assembleContext({
      model,
      definition: test.definition,
      agent,
      trigger: { kind: 'conflict', message: null, conflict: notice },
      inbox: [],
      tools: offeredTools(agent.tools),
      budget: 100,
    });
    expect(tiny.dropped).toEqual(['conflicts', 'work', 'standards', 'charter']);
    expect(tiny.shownConflicts).toEqual([{ conflict: lost, present: notice.present }]);

    const { context, result } = await wakeWith(test, agents.head, lost, []);
    expect(context).toContain('# Other conflicts that fall to you (1, oldest first)');
    expect(context).toContain(`<conflict id="${losing.slice(0, 12)}" on="${STANDARDS}"`);
    expect(context).toContain(`  …and ${3 + 60 - CONFLICT_DIFF_LINES} more changed lines.`);
    const present = (await test.model()).files.files[STANDARDS]?.hash ?? null;
    expect(result.conflicts).toEqual([
      { conflict: lost, present },
      { conflict: losing, present },
    ]);

    // A wake about something else lists them with how to resolve them.
    const manual = await wakeWith(test, agents.head, null, []);
    expect(manual.context).toContain('# Conflicts that fall to you (2, oldest first)');
    expect(manual.context).toContain('Resolve a conflict with conflict.resolve');
  });

  it('as the curator, writes the two versions of a page together', async () => {
    const files = leadTools(knowledgeTemplateFiles(), ['conflict.resolve', 'conflict.escalate']);
    const test = await foundTestCompany({ files });
    const cko = (await test.model()).org.handles.cko as Actor;
    const page = newId('pag', seededIds(seed++));
    const payload = (fields: Record<string, unknown>) => ({
      page,
      base: null,
      path: 'wiki/faq/release.md',
      title: 'Release',
      kind: 'faq',
      department: null,
      acl: null,
      body: 'One.\n\nTwo.\n\nThree.',
      sources: [],
      resolves: [],
      ...fields,
    });
    const pageWritten = (fields: Record<string, unknown>): EventDraft => ({
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      payload: payload(fields),
    });
    await record(test, pageWritten({}));
    const first = (await test.model()).knowledge.pages[page];
    const against = { base: first?.revision, baseHash: first?.snapshot };
    await record(test, pageWritten({ ...against, body: 'One!\n\nTwo.\n\nThree.' }));
    const lost = await record(test, pageWritten({ ...against, body: 'One?\n\nTwo.\n\nThree.' }));
    const present = (await test.model()).knowledge.pages[page]?.snapshot as string;

    const { context, replies } = await wakeWith(test, cko, lost, [
      resolve({
        conflict: lost,
        against: present,
        keep: 'merged',
        content: 'One?!\n\nTwo.\n\nThree.',
        reason: REASON,
      }),
    ]);
    expect(context).toContain(
      `a conflict on the wiki page "Release" (wiki/faq/release.md) falls to you (conflict ${lost.slice(0, 12)})`,
    );
    expect(context).toContain('- One.\n+ One!');
    expect(context).toContain('- One.\n+ One?');
    expect(context).toContain(
      'for a page, "merged" with content writes a new body that puts the two together, keeping its title and readers.',
    );
    expect(replies).toEqual([expect.objectContaining({ ok: true, keep: 'merged' })]);
    const { knowledge } = await test.model();
    expect(knowledge.pages[page]?.body).toBe('One?!\n\nTwo.\n\nThree.');
    expect(knowledge.conflicts).toEqual([]);
  });

  it('keeps what is there on the demo model, saying no real judgement was made', async () => {
    const { test, lost, agents } = await setup({ path: DEV });
    await wakeWith(test, agents.ceo, lost, [], createDemoProvider());
    const { files } = await test.model();
    expect(files.conflicts).toEqual([]);
    expect(files.resolved[0]).toMatchObject({ by: agents.ceo, keep: 'current' });
    expect(files.resolved[0]?.reason).toMatch(/no real judgement was made/);
  });
});

describe('who may hold the conflict tools', () => {
  it('refuses them to individual contributors', async () => {
    const files = withTools(knowledgeTemplateFiles(), ['conflict.resolve']);
    await expect(foundTestCompany({ files })).rejects.toThrow(
      'tools: only directors and department heads may hold conflict.resolve',
    );
  });
});

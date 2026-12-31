import {
  draftMessage,
  type EmbeddingRequest,
  KnowledgeSearch,
  MemoryTextIndex,
  MemoryVectorStore,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '@directorate/core';
import {
  appendChecked,
  foundTestCompany,
  knowledgeTemplateFiles,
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
  type PageAcl,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { READ_MAX } from './knowledge-tools.js';
import { runWake, type WakeTrigger } from './wake.js';

const TOOLS = ['message.send', 'knowledge.search', 'wiki.read', 'wiki.write'];
let seed = 500;

async function setup() {
  const test = await foundTestCompany({ files: withTools(knowledgeTemplateFiles(), TOOLS) });
  const { handles } = (await test.model()).org;
  const agents = {
    cko: handles.cko as Actor,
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

/** The Board publishes a page; returns its id and revision. */
async function publish(
  test: TestCompany,
  page: { title: string; kind?: string; body: string; acl?: PageAcl | null; path: string },
): Promise<{ id: string; revision: string }> {
  const id = newId('pag', seededIds(seed++));
  await write(test, {
    type: EVENT_TYPES.wikiPageWritten,
    actor: 'board',
    subject: id,
    payload: {
      page: id,
      base: null,
      path: page.path,
      title: page.title,
      kind: page.kind ?? 'faq',
      department: null,
      acl: page.acl ?? null,
      body: page.body,
      sources: [],
      resolves: [],
    },
  });
  return { id, revision: (await test.model()).knowledge.pages[id]?.revision as string };
}

async function post(test: TestCompany, to: string, body: string): Promise<string> {
  const model = await test.model();
  const drafted = draftMessage(model.org, model.messaging, { author: 'board', to, body, hops: 0 });
  if (!drafted.ok) throw new Error(drafted.reason);
  const [event] = await test.ledger.append(drafted.draft);
  return event?.id as string;
}

/** Wakes an agent that makes these tool calls in its first model call, then stops. */
async function wakeWith(
  test: TestCompany,
  agent: string,
  calls: Omit<ToolCall, 'id'>[],
  trigger: WakeTrigger = { kind: 'manual', message: null },
  search?: KnowledgeSearch,
) {
  const requests: ModelRequest[] = [];
  const result = await runWake({
    ...(search ? { search } : {}),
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
  const replies = (requests[1]?.messages ?? [])
    .filter((m) => m.role === 'tool')
    .map((m) => (m.content.startsWith('Error: ') ? m.content : JSON.parse(m.content)));
  return { result, requests, replies };
}

describe('knowledge tools', () => {
  it('knowledge.search finds what the agent may read, citing short message ids', async () => {
    const { test, agents } = await setup();
    const schedule = await publish(test, {
      title: 'Release schedule',
      body: 'We release on Fridays after the release review.',
      path: 'wiki/faq/release-schedule.md',
    });
    const rota = await publish(test, {
      title: 'Hotfix rota',
      body: 'Hotfix reviewers rotate weekly.',
      acl: { read: ['#qa'] },
      path: 'wiki/faq/hotfix-rota.md',
    });
    const message = await post(test, '#company', 'Reminder: the release freeze starts Thursday.');

    const { replies } = await wakeWith(test, agents.dev, [
      { name: 'knowledge.search', arguments: { query: 'release' } },
      { name: 'knowledge.search', arguments: { query: 'hotfix', limit: 3 } },
      { name: 'knowledge.search', arguments: { query: ' ' } },
    ]);
    expect(replies[0]).toMatchObject({
      ok: true,
      results: [
        { ref: schedule.id, source: 'wiki', title: 'Release schedule' },
        { ref: message.slice(0, 12), source: 'message' },
      ],
    });
    expect(replies[0].results[0].snippet).toContain('We release on Fridays');
    expect(replies[1]).toEqual({
      ok: true,
      results: [],
      note: 'Nothing you may read matched. Try other words, or ask a colleague.',
    });
    expect(replies[2]).toMatch(/^Error: Invalid arguments: query/);

    const qa = await wakeWith(test, agents.qa, [
      { name: 'knowledge.search', arguments: { query: 'hotfix' } },
    ]);
    expect(qa.replies[0].results.map((r: { ref: string }) => r.ref)).toEqual([rota.id]);
  });

  it('wiki.read returns a page, a section or a candidate to those who may read it', async () => {
    const { test, agents } = await setup();
    const handbook = await publish(test, {
      title: 'Handbook',
      kind: 'playbook',
      body: 'Intro.\n\n## Setup\n\nInstall pnpm.\n\n## Releases\n\nShip on Fridays.',
      path: 'wiki/playbooks/handbook.md',
    });
    const rota = await publish(test, {
      title: 'Hotfix rota',
      body: 'Weekly.',
      acl: { read: ['#qa'] },
      path: 'wiki/faq/hotfix-rota.md',
    });
    const candidate = newId('kcd', seededIds(seed++));
    await write(test, {
      type: EVENT_TYPES.knowledgeCandidateProposed,
      actor: agents.head,
      subject: candidate,
      payload: {
        candidate,
        page: handbook.id,
        base: handbook.revision,
        title: 'Handbook',
        kind: 'playbook',
        department: null,
        acl: null,
        body: 'Intro.\n\n## Setup\n\nInstall pnpm 11.',
        sources: [],
      },
    });

    const { replies } = await wakeWith(test, agents.dev, [
      { name: 'wiki.read', arguments: { ref: 'wiki/playbooks/handbook.md' } },
      { name: 'wiki.read', arguments: { ref: `${handbook.id.slice(0, 20)}#releases` } },
      { name: 'wiki.read', arguments: { ref: `${handbook.id}#nope` } },
      { name: 'wiki.read', arguments: { ref: rota.id } },
      { name: 'wiki.read', arguments: { ref: candidate } },
      { name: 'wiki.read', arguments: { ref: newId('tsk', seededIds(1)) } },
    ]);
    expect(replies[0]).toMatchObject({
      ok: true,
      page: handbook.id,
      path: 'wiki/playbooks/handbook.md',
      kind: 'playbook',
      status: 'published',
      version: 1,
      revision: handbook.revision,
      readers: 'everyone',
      updated_by: 'the Board',
      sections: [
        { ref: `${handbook.id}#setup`, title: 'Setup' },
        { ref: `${handbook.id}#releases`, title: 'Releases' },
      ],
      body: 'Intro.\n\n## Setup\n\nInstall pnpm.\n\n## Releases\n\nShip on Fridays.',
    });
    expect(replies[1]).toMatchObject({
      section: 'releases',
      body: '## Releases\n\nShip on Fridays.',
    });
    expect(replies[2]).toBe(
      `Error: ${handbook.id} has no section #nope; its sections are #setup, #releases`,
    );
    expect(replies[3]).toBe(`Error: ${rota.id} is a restricted item you may not read`);
    expect(replies[4]).toBe('Error: Only the curator reads candidates others proposed');
    expect(replies[5]).toMatch(/is not a page; wiki.read reads wiki pages and candidates$/);

    const cko = await wakeWith(test, agents.cko, [
      { name: 'wiki.read', arguments: { ref: candidate.slice(0, 16) } },
    ]);
    expect(cko.replies[0]).toMatchObject({
      candidate,
      status: 'pending',
      proposed_by: '@eng-head',
      page: handbook.id,
      base: handbook.revision,
      current_revision: handbook.revision,
      body: 'Intro.\n\n## Setup\n\nInstall pnpm 11.',
    });
    expect(cko.replies[0].note).toBeUndefined();
  });

  it('wiki.read returns long pages in parts', async () => {
    const { test, agents } = await setup();
    const long = await publish(test, {
      title: 'Long',
      kind: 'note',
      body: 'word '.repeat(READ_MAX / 4).trim(),
      path: 'wiki/notes/long.md',
    });
    const { replies } = await wakeWith(test, agents.dev, [
      { name: 'wiki.read', arguments: { ref: long.id } },
    ]);
    expect(replies[0].body).toHaveLength(READ_MAX);
    expect(replies[0].note).toMatch(/^This is the first 16000 of \d+ characters/);
  });

  it('wiki.write publishes for the curator and proposes for everyone else', async () => {
    const { test, agents } = await setup();
    const message = await post(test, '#company', 'We ship on Fridays now.');
    const task = newId('tsk', seededIds(seed++));
    const secret = await publish(test, {
      title: 'Incident notes',
      body: 'Restricted.',
      acl: { read: ['#qa'] },
      path: 'wiki/faq/incident-notes.md',
    });

    const { replies } = await wakeWith(test, agents.cko, [
      {
        name: 'wiki.write',
        arguments: {
          title: 'Release schedule',
          kind: 'faq',
          body: 'We ship on Fridays.',
          sources: [message.slice(0, 12)],
        },
      },
      { name: 'wiki.write', arguments: { title: 'Missing kind' } },
      { name: 'wiki.write', arguments: { title: 'X', kind: 'faq', body: 'x', sources: [task] } },
      // A path that names no page yet is a new page, unless a base says it was read.
      {
        name: 'wiki.write',
        arguments: { page: 'wiki/deploys.md', title: 'Deploys', kind: 'faq', body: 'Ask QA.' },
      },
      { name: 'wiki.write', arguments: { page: 'wiki/none.md', base: 'abcdef12', body: 'x' } },
      {
        name: 'wiki.write',
        arguments: { page: 'pag_nothing', title: 'T', kind: 'faq', body: 'x' },
      },
    ]);
    expect(replies[0]).toMatchObject({
      ok: true,
      path: 'wiki/faq/release-schedule.md',
      status: 'published',
      version: 1,
    });
    expect(replies[1]).toBe('Error: A new page needs kind, body');
    expect(replies[2]).toBe(`Error: There is no ${task}`);
    expect(replies[3]).toMatchObject({ ok: true, path: 'wiki/faq/deploys.md', version: 1 });
    expect(replies[4]).toBe('Error: There is no page "wiki/none.md"');
    expect(replies[5]).toBe('Error: There is no page "pag_nothing"');
    const page = (await test.model()).knowledge.pages[replies[0].page];
    expect(page).toMatchObject({
      title: 'Release schedule',
      sources: [message],
      createdBy: agents.cko,
    });

    const revised = await wakeWith(test, agents.cko, [
      {
        name: 'wiki.write',
        arguments: {
          page: 'wiki/faq/release-schedule.md',
          base: replies[0].revision.slice(0, 10),
          body: 'We ship on Fridays at noon.',
        },
      },
      {
        name: 'wiki.write',
        arguments: { page: replies[0].page, base: replies[0].revision, body: 'Thursdays.' },
      },
      { name: 'wiki.write', arguments: { page: replies[0].page, title: 'No base' } },
      {
        name: 'wiki.write',
        arguments: { page: replies[0].page, base: replies[0].revision, kind: 'memo' },
      },
    ]);
    expect(revised.replies[0]).toMatchObject({ ok: true, version: 2 });
    expect(revised.replies[1]).toBe(
      'Error: The page changed since you read it, and your change does not merge: it changed the same lines as another revision. Read it again with wiki.read',
    );
    expect(revised.replies[2]).toBe(
      'Error: Name the revision you read as base; wiki.read shows it',
    );
    expect(revised.replies[3]).toBe("Error: A page's kind cannot change");

    const head = await wakeWith(test, agents.head, [
      {
        name: 'wiki.write',
        arguments: {
          page: replies[0].page,
          base: revised.replies[0].revision,
          body: 'We ship on Fridays at noon, after QA signs off.',
        },
      },
      {
        name: 'wiki.write',
        arguments: { title: 'On-call', kind: 'playbook', body: 'Page the head.', resolves: ['x'] },
      },
      {
        name: 'wiki.write',
        arguments: { page: replies[0].page, base: revised.replies[0].revision },
      },
      {
        name: 'wiki.write',
        arguments: { title: 'Leak', kind: 'note', body: 'See it.', sources: [secret.id] },
      },
      { name: 'wiki.write', arguments: { page: secret.id, base: secret.revision, body: 'x' } },
    ]);
    expect(head.replies[0]).toMatchObject({
      ok: true,
      status: 'proposed',
      page: replies[0].page,
      note: 'Only the curator publishes pages; @cko will review this proposal.',
    });
    expect(head.replies[1]).toBe('Error: Only the curator resolves candidates; leave resolves out');
    expect(head.replies[2]).toBe('Error: Nothing to change');
    expect(head.replies[3]).toBe(`Error: @eng-head cannot read ${secret.id}`);
    expect(head.replies[4]).toBe(`Error: ${secret.id} is a restricted item you may not read`);
    const model = await test.model();
    expect(model.knowledge.pages[replies[0].page]?.version).toBe(2);
    expect(model.knowledge.candidates[head.replies[0].candidate]).toMatchObject({
      status: 'pending',
      proposedBy: agents.head,
      base: revised.replies[0].revision,
    });

    // The curator promotes the proposal by writing a revision that resolves it.
    const promoted = await wakeWith(test, agents.cko, [
      {
        name: 'wiki.write',
        arguments: {
          page: replies[0].page,
          base: revised.replies[0].revision,
          body: 'We ship on Fridays at noon, after QA signs off.',
          resolves: [head.replies[0].candidate.slice(0, 12)],
        },
      },
    ]);
    expect(promoted.replies[0]).toMatchObject({ ok: true, version: 3 });
    expect((await test.model()).knowledge.candidates[head.replies[0].candidate]?.status).toBe(
      'promoted',
    );
  });

  it('puts what the knowledge base knows about the trigger in the context', async () => {
    const { test, agents } = await setup();
    const schedule = await publish(test, {
      title: 'Release schedule',
      body: 'We release on Fridays after the release review.',
      path: 'wiki/faq/release-schedule.md',
    });
    await publish(test, {
      title: 'Hotfix rota',
      body: 'Hotfix releases need the rota.',
      acl: { read: ['#qa'] },
      path: 'wiki/faq/hotfix-rota.md',
    });
    const trigger = await post(test, '@dev', 'When do we release the next hotfix?');
    const { requests } = await wakeWith(test, agents.dev, [], {
      kind: 'message',
      message: trigger,
    });
    const [system, user] = requests[0]?.messages ?? [];
    expect(system?.content).toContain('- Search the knowledge base with knowledge.search');
    expect(system?.content).toContain('- wiki.write proposes a page or a change to one');
    expect(user?.content).toContain('# From the knowledge base');
    expect(user?.content).toContain(
      `<knowledge ref="${schedule.id}" source="wiki" title="Release schedule">\nWe release on Fridays after the release review.\n</knowledge>`,
    );
    // Neither the restricted page nor the trigger itself.
    expect(user?.content).not.toContain('Hotfix rota');
    expect(user?.content).not.toContain(`ref="${trigger.slice(0, 12)}"`);

    const curator = await wakeWith(test, agents.cko, []);
    expect(curator.requests[0]?.messages[0]?.content).toContain(
      '- You are the curator: wiki.write publishes pages directly.',
    );
    expect(curator.requests[0]?.messages[1]?.content).not.toContain('# From the knowledge base');
  });

  it('match by meaning too when the company has an embedding model', async () => {
    const { test, agents } = await setup();
    const schedule = await publish(test, {
      title: 'Release schedule',
      body: 'We ship on Fridays.',
      path: 'wiki/faq/release-schedule.md',
    });
    // A fake model that knows "launch", "rollout", "ship" and "release" mean much the same.
    const embedded: string[] = [];
    const search = new KnowledgeSearch(new MemoryTextIndex(), {
      now: () => test.clock.now(),
      semantic: {
        model: 'mock/concepts',
        store: new MemoryVectorStore(),
        embed: async (request: EmbeddingRequest) => {
          embedded.push(...request.input);
          return {
            model: request.model,
            vectors: request.input.map((text) =>
              Float32Array.of(/launch|rollout|ship|release/i.test(text) ? 1 : 0),
            ),
            usage: { inputTokens: 0 },
            latencyMs: 0,
          };
        },
      },
    });
    await search.embedPending(await test.model());

    // Neither the trigger nor the search shares a word with the page.
    const trigger = await post(test, '@dev', 'When is the next launch?');
    const { requests, replies } = await wakeWith(
      test,
      agents.dev,
      [{ name: 'knowledge.search', arguments: { query: 'rollout' } }],
      { kind: 'message', message: trigger },
      search,
    );
    expect(requests[0]?.messages[1]?.content).toContain(
      `<knowledge ref="${schedule.id}" source="wiki" title="Release schedule">`,
    );
    expect(replies[0].results.map((r: { ref: string }) => r.ref)).toEqual([schedule.id]);
    expect(embedded.slice(1)).toEqual(['When is the next launch?', 'rollout']);
    search.close();
  });
});

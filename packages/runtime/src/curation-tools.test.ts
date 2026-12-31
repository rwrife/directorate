import type { ModelRequest, ModelResponse, ToolCall } from '@directorate/core';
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
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { runWake } from './wake.js';

const TOOLS = [
  'message.send',
  'knowledge.search',
  'wiki.read',
  'wiki.write',
  'knowledge.reject',
  'wiki.review',
];
let seed = 1200;

/** The knowledge template with the curation tools for everyone; @cko is the curator. */
async function setup() {
  const test = await foundTestCompany({ files: withTools(knowledgeTemplateFiles(), TOOLS) });
  const { handles } = (await test.model()).org;
  const agents = { cko: handles.cko as Actor, dev: handles.dev as Actor };
  const write = async (draft: EventDraft) => {
    const rejected = await appendChecked(test, draft);
    if (rejected) throw new Error(`${draft.type} was rejected: ${rejected}`);
  };
  const page = async (title: string, slug: string) => {
    const id = newId('pag', seededIds(seed++));
    await write({
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      subject: id,
      payload: {
        page: id,
        base: null,
        path: `wiki/faq/${slug}.md`,
        title,
        kind: 'faq',
        department: null,
        acl: null,
        body: `${title}.`,
        sources: [],
        resolves: [],
      },
    });
    return id;
  };
  const propose = async (title: string) => {
    const id = newId('kcd', seededIds(seed++));
    await write({
      type: EVENT_TYPES.knowledgeCandidateProposed,
      actor: agents.dev,
      subject: id,
      payload: {
        candidate: id,
        page: null,
        base: null,
        title,
        kind: 'faq',
        department: null,
        acl: null,
        body: `${title}.`,
        sources: [],
      },
    });
    return id;
  };
  return { test, agents, write, page, propose };
}

/** Wakes an agent that makes these tool calls in its first model call, then stops. */
async function wakeWith(test: TestCompany, agent: string, calls: Omit<ToolCall, 'id'>[]) {
  const requests: ModelRequest[] = [];
  const result = await runWake({
    ledger: test.ledger,
    state: test.model,
    definition: test.definition,
    office: test.keys.officeId,
    clock: test.clock,
    limits: DEFAULT_RUNTIME_LIMITS,
    agent,
    trigger: { kind: 'manual', message: null },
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
  return { requests, replies };
}

const reject = (candidates: string[], reason = 'Already covered.') => ({
  name: 'knowledge.reject',
  arguments: { candidates, reason },
});
const review = (args: Record<string, string>) => ({ name: 'wiki.review', arguments: args });

describe('the curation tools', () => {
  it('let the curator reject candidates, confirm stale pages and mark pages superseded', async () => {
    const { test, agents, write, page, propose } = await setup();
    const old = await page('Release days', 'release-days');
    const current = await page('Release schedule', 'release-schedule');
    const first = await propose('When we release');
    const second = await propose('Release timing');
    const revision = (await test.model()).knowledge.pages[current]?.revision as string;
    test.clock.advance(60_000);
    await write({
      type: EVENT_TYPES.knowledgeMarkedStale,
      actor: 'system',
      payload: { curator: agents.cko, pages: [{ page: current, revision }] },
    });

    const curated = await wakeWith(test, agents.cko, [
      reject([first.slice(0, 20), second]),
      review({ page: old, verdict: 'superseded', superseded_by: 'wiki/faq/release-schedule.md' }),
      review({
        page: 'wiki/faq/release-schedule.md',
        verdict: 'current',
        revision: revision.slice(0, 16),
        note: 'Checked with QA.',
      }),
    ]);
    expect(curated.requests[0]?.messages[0]?.content).toContain(
      'reject the rest with knowledge.reject and a reason',
    );
    expect(curated.replies).toEqual([
      { ok: true, rejected: [first, second] },
      {
        ok: true,
        page: old,
        path: 'wiki/faq/release-days.md',
        status: 'superseded',
        superseded_by: current,
      },
      { ok: true, page: current, path: 'wiki/faq/release-schedule.md', status: 'published' },
    ]);

    const { knowledge, rejected } = await test.model();
    expect(rejected).toEqual([]);
    expect(knowledge.candidates[first]).toMatchObject({
      status: 'rejected',
      resolution: { by: agents.cko, page: null, reason: 'Already covered.' },
    });
    expect(knowledge.pages[old]).toMatchObject({ status: 'superseded', supersededBy: current });
    expect(knowledge.pages[current]).toMatchObject({
      status: 'published',
      reviewedAt: test.clock.now(),
    });
    // The stale mark's notice went with the review.
    expect(knowledge.curation).toEqual([]);
  });

  it('refuse anyone but the curator, and reviews the rules do not allow', async () => {
    const { test, agents, write, page, propose } = await setup();
    const candidate = await propose('When we release');
    const one = await page('Release days', 'release-days');
    const archived = await page('Old notes', 'old-notes');
    const revisionOf = async (id: string) =>
      (await test.model()).knowledge.pages[id]?.revision as string;
    const first = await revisionOf(one);
    await write({
      type: EVENT_TYPES.wikiPageArchived,
      actor: 'board',
      subject: archived,
      payload: {
        page: archived,
        revision: await revisionOf(archived),
        reason: 'Old.',
      },
    });
    await write({
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      subject: one,
      payload: {
        page: one,
        base: first,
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

    expect(
      (
        await wakeWith(test, agents.dev, [
          reject([candidate]),
          review({ page: one, verdict: 'current' }),
        ])
      ).replies,
    ).toEqual([
      'Error: Only the curator rejects candidates, and that is @cko',
      'Error: Only the curator reviews pages, and that is @cko',
    ]);

    const refused = await wakeWith(test, agents.cko, [
      reject([candidate]),
      reject([candidate]),
      reject(['kcd_nothing']),
      review({ page: one, verdict: 'current', revision: first }),
      review({ page: one, verdict: 'current', revision: 'deadbeef' }),
      review({ page: one, verdict: 'superseded' }),
      review({ page: one, verdict: 'current', superseded_by: archived }),
      review({ page: one, verdict: 'superseded', superseded_by: one }),
      review({ page: archived, verdict: 'current' }),
    ]);
    expect(refused.replies).toEqual([
      { ok: true, rejected: [candidate] },
      `Error: Candidate ${candidate} is rejected`,
      'Error: There is no candidate "kcd_nothing"',
      `Error: ${one} changed since the revision you read; read it again`,
      `Error: ${one} has no revision "deadbeef"; read it again with wiki.read`,
      'Error: Name the page that replaces it as superseded_by',
      'Error: superseded_by is only for the superseded verdict',
      'Error: A page cannot supersede itself',
      'Error: The page is archived',
    ]);
    expect((await test.model()).rejected).toEqual([]);
  });
});

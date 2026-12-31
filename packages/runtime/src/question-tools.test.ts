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
import { runWake, type WakeTrigger } from './wake.js';

const TOOLS = [
  'message.send',
  'knowledge.search',
  'wiki.read',
  'knowledge.ask',
  'knowledge.answer',
];
let seed = 900;

/**
 * The knowledge template with question tools for everyone: @ceo, @cto, @cko (the curator), eng led
 * by @eng-head with @dev, and qa led by @qa-head, who declares skills in flaky tests.
 */
async function setup() {
  const files = withTools(knowledgeTemplateFiles(), TOOLS);
  files.set(
    'agents/qa-head.md',
    (files.get('agents/qa-head.md') as string).replace(
      'department: qa',
      'department: qa\nskills: [testing, flaky tests]',
    ),
  );
  const test = await foundTestCompany({ files });
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as Actor,
    cto: handles.cto as Actor,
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
  const replies = (requests[1]?.messages ?? [])
    .filter((m) => m.role === 'tool')
    .map((m) => (m.content.startsWith('Error: ') ? m.content : JSON.parse(m.content)));
  const prompt = requests[0]?.messages[1]?.content ?? '';
  return { result, requests, replies, prompt };
}

const about = (item: string): WakeTrigger => ({ kind: 'knowledge', message: null, item });
const ask = (question: string, to?: string) => ({
  name: 'knowledge.ask',
  arguments: to ? { question, to } : { question },
});

describe('the question tools', () => {
  it('route a question to the expert, wake them with it, and wake the asker with the answer', async () => {
    const { test, agents } = await setup();
    const page = newId('pag', seededIds(seed++));
    await write(test, {
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      subject: page,
      payload: {
        page,
        base: null,
        path: 'wiki/faq/release-checks.md',
        title: 'Release checks',
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Every release waits for the flaky test report.',
        sources: [],
        resolves: [],
      },
    });

    const asked = await wakeWith(test, agents.dev, [
      ask('Which flaky tests block the release?\nThe nightly run failed twice.'),
    ]);
    const [reply] = asked.replies;
    expect(reply).toMatchObject({
      ok: true,
      routed_to: '@qa-head',
      note: '@qa-head will be woken to answer it, and you will be woken with the answer.',
      related: [{ ref: page, title: 'Release checks' }],
    });
    const id = reply.question as string;
    expect((await test.model()).knowledge.questions[id]).toMatchObject({
      asker: agents.dev,
      to: { kind: 'experts' },
      routedTo: [agents.qa],
      kbHits: [page],
      depth: 1,
      inReplyTo: null,
    });
    expect((await test.model()).knowledge.notices[agents.qa]).toMatchObject([
      { item: id, reason: 'question_asked' },
    ]);

    const answered = await wakeWith(
      test,
      agents.qa,
      [
        {
          name: 'knowledge.answer',
          arguments: {
            question: id.slice(0, 12),
            answer: 'Only the checkout suite blocks it.',
            citations: [page],
          },
        },
      ],
      about(id),
    );
    expect(answered.prompt).toMatch(
      /^You were woken because @dev asked the experts a question, and it was routed to you \(\d{4}-\d\d-\d\dT\d\d:\d\dZ\):\n\n<question id="qst_\w+" from="@dev" to="the experts" at="[^"]+">\nWhich flaky tests block the release\?\nThe nightly run failed twice\.\n<\/question>\n\nWhat to do: answer it with knowledge.answer/,
    );
    expect(answered.prompt).toContain(`<knowledge ref="${page}" source="wiki"`);
    expect(answered.replies).toEqual([
      {
        ok: true,
        question: id,
        status: 'answered',
        note: '@dev will be woken with your answer, and the curator may add it to the wiki.',
      },
    ]);
    expect(answered.result).toMatchObject({ outcome: 'completed', knowledge: [id] });
    const woke = answered.result.events.find((e) => e.type === EVENT_TYPES.agentWoke);
    expect(woke?.payload).toMatchObject({
      trigger: { kind: 'knowledge', message: null, item: id },
    });

    let model = await test.model();
    expect(model.knowledge.questions[id]?.answer).toMatchObject({
      by: agents.qa,
      citations: [page],
    });
    expect(model.knowledge.notices[agents.qa]).toBeUndefined();
    expect(model.knowledge.notices[agents.dev]).toMatchObject([
      { item: id, reason: 'question_answered' },
    ]);

    const told = await wakeWith(test, agents.dev, [], about(id));
    expect(told.prompt).toMatch(/^You were woken because @qa-head answered your question/);
    expect(told.prompt).toContain(`by="@qa-head"`);
    expect(told.prompt).toContain(`Only the checkout suite blocks it.\nCitations: ${page}`);
    expect(told.prompt).toContain('No reply is needed.');
    model = await test.model();
    expect(model.knowledge.notices).toEqual({});
    expect(model.rejected).toEqual([]);
  });

  it('ask colleagues and departments directly, and list open questions for whoever they wait for', async () => {
    const { test, agents } = await setup();
    const direct = await wakeWith(test, agents.dev, [ask('Can you rerun the suite?', '@qa-head')]);
    expect(direct.replies[0]).toMatchObject({ routed_to: '@qa-head' });
    const board = await wakeWith(test, agents.qa, [ask('Who owns the build scripts?', '#eng')]);
    expect(board.replies[0]).toMatchObject({ routed_to: '@eng-head' });
    const id = board.replies[0].question as string;
    const { questions } = (await test.model()).knowledge;
    expect(questions[direct.replies[0].question]?.to).toEqual({ kind: 'agent', agent: agents.qa });
    expect(questions[id]?.to).toEqual({ kind: 'department', department: 'eng' });

    // @dev sees the question on its department's ask board, but not its own question.
    const dev = await wakeWith(test, agents.dev, []);
    expect(dev.prompt).toContain('# Questions for you (1, oldest first)');
    expect(dev.prompt).toContain(`<question id="${id}" from="@qa-head" to="#eng"`);
    expect(dev.prompt).not.toContain('Can you rerun the suite?');
    expect(dev.requests[0]?.messages[0]?.content).toContain(
      'ask with knowledge.ask rather than a message',
    );
    expect(dev.result).toMatchObject({ knowledge: [] });

    // Listing it to @eng-head, whom it was routed to, counts as showing it.
    const head = await wakeWith(test, agents.head, []);
    expect(head.prompt).toContain(`<question id="${id}"`);
    expect(head.result).toMatchObject({ knowledge: [id] });
    expect((await test.model()).knowledge.notices[agents.head]).toBeUndefined();
  });

  it('ask while answering one level deeper, up to the depth limit', async () => {
    const { test, agents } = await setup();
    const first = (await wakeWith(test, agents.dev, [ask('Why is CI red?', '@qa-head')])).replies[0]
      .question as string;
    const second = (
      await wakeWith(test, agents.qa, [ask('Did the runner change?', '@eng-head')], about(first))
    ).replies[0].question as string;
    const third = (
      await wakeWith(test, agents.head, [ask('Who changed the runner?', '@cto')], about(second))
    ).replies[0].question as string;
    const { questions } = (await test.model()).knowledge;
    expect(questions[second]).toMatchObject({ depth: 2, inReplyTo: first });
    expect(questions[third]).toMatchObject({ depth: 3, inReplyTo: second });

    const deepest = await wakeWith(test, agents.cto, [ask('Anyone?', '@ceo')], about(third));
    expect(deepest.replies).toEqual([
      `Error: You are answering ${third}, which is already 3 questions deep; answer it with what you know instead of asking another`,
    ]);
    // Outside a question's wake, a question starts a new chain.
    const fresh = await wakeWith(test, agents.cto, [ask('Anyone?', '@ceo')]);
    expect((await test.model()).knowledge.questions[fresh.replies[0].question]?.depth).toBe(1);
  });

  it('refuse questions and answers the rules do not allow', async () => {
    const { test, agents } = await setup();
    const asked = await wakeWith(test, agents.dev, [
      ask('Q?', '@dev'),
      ask('Q?', '#nowhere'),
      ask('Q?', 'board'),
      ask('Q?', '@nobody'),
      ask('Is the build green?', '@qa-head'),
      ask('Is the build green?', '@eng-head'),
    ]);
    const id = (asked.replies[4] as { question: string }).question;
    expect(asked.replies).toEqual([
      'Error: Ask someone other than yourself',
      'Error: There is no department #nowhere. The departments are #eng, #qa.',
      'Error: The Board does not take questions; send it a message with message.send',
      'Error: There is no agent @nobody. The agents are @ceo, @cko, @cto, @dev, @eng-head, @qa-head.',
      expect.objectContaining({ ok: true }),
      `Error: You already asked this as ${id}; you will be woken with the answer`,
    ]);

    const answer = (question: string, body = 'Yes.') => ({
      name: 'knowledge.answer',
      arguments: { question, answer: body },
    });
    // A direct question is only for those it involves; the asker cannot answer it either.
    expect((await wakeWith(test, agents.head, [answer(id)])).replies).toEqual([
      `Error: There is no question "${id}"`,
    ]);
    expect((await wakeWith(test, agents.dev, [answer(id)])).replies).toEqual([
      'Error: You asked it; nobody answers their own question',
    ]);
    expect((await wakeWith(test, agents.qa, [answer(id), answer(id, 'No.')])).replies).toEqual([
      expect.objectContaining({ status: 'answered' }),
      `Error: ${id} was already answered by @qa-head`,
    ]);
    expect((await wakeWith(test, agents.qa, [answer('qst_')])).replies).toEqual([
      'Error: There is no question "qst_"',
    ]);
    // Models reach for knowledge.answer to reply to messages; the error points them back.
    expect((await wakeWith(test, agents.qa, [answer('msg_1234abcd')])).replies).toEqual([
      expect.stringMatching(/qst_…\); to answer a message, reply with message\.send$/),
    ]);
    expect((await test.model()).rejected).toEqual([]);
  });
});

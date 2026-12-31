import { type Actor, EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  dueQuestionEscalations,
  expertProfiles,
  openQuestionsFor,
  questionHolders,
  routeQuestion,
} from './questions.js';
import {
  appendChecked,
  foundTestCompany,
  knowledgeTemplateFiles,
  seededIds,
} from './testing/index.js';

type AgentId = `agt_${string}`;

/**
 * The knowledge template: @ceo, @cto (sponsors eng and qa), @cko (the curator), eng led by
 * @eng-head with @dev, and qa led by @qa-head.
 */
async function company() {
  const test = await foundTestCompany({ files: knowledgeTemplateFiles() });
  const { handles } = (await test.model()).org;
  const agents = {
    ceo: handles.ceo as AgentId,
    cto: handles.cto as AgentId,
    cko: handles.cko as AgentId,
    head: handles['eng-head'] as AgentId,
    dev: handles.dev as AgentId,
    qa: handles['qa-head'] as AgentId,
  };
  const ids = seededIds(21);
  const ok = async (actor: Actor, type: string, payload: Record<string, unknown>) => {
    const rejected = await appendChecked(test, { type, actor, payload } as EventDraft);
    if (rejected) throw new Error(`${type} was rejected: ${rejected}`);
  };
  const ask = async (asker: AgentId, fields: Record<string, unknown>) => {
    test.clock.advance(1000);
    const question = newId('qst', ids);
    await ok(asker, EVENT_TYPES.questionAsked, {
      question,
      body: 'A question?',
      to: { kind: 'experts' },
      kbHits: [],
      depth: 1,
      inReplyTo: null,
      ...fields,
    });
    return question;
  };
  return { test, agents, ids, ok, ask, model: () => test.model() };
}

describe('routing questions', () => {
  it('sends a question for the experts to the best match, falling back when nobody matches', async () => {
    const { agents, model } = await company();
    const skills = { [agents.qa]: ['testing', 'regressions'], [agents.dev]: ['TypeScript'] };
    const route = async (asker: AgentId, body: string) =>
      routeQuestion(await model(), { asker, to: { kind: 'experts' }, body, skills });

    expect(await route(agents.dev, 'How should we test this?')).toEqual([agents.qa]);
    expect(await route(agents.qa, 'Why does the TypeScript build fail?')).toEqual([agents.dev]);
    // Common words match nobody: the asker's department head, then its sponsor, then the curator.
    expect(await route(agents.dev, 'Who should we ask about this?')).toEqual([agents.head]);
    expect(await route(agents.head, 'Who should we ask about this?')).toEqual([agents.cto]);
    expect(await route(agents.ceo, 'Who should we ask about this?')).toEqual([agents.cko]);
    // The curator asking has nowhere left to go but the Board.
    expect(await route(agents.cko, 'Who should we ask about this?')).toEqual(['board']);
    // Nobody is routed their own question, however well they match it.
    expect(await route(agents.qa, 'What about regressions?')).toEqual([agents.cto]);
  });

  it("sends an ask-board question to the department's best member, else its head", async () => {
    const { agents, model } = await company();
    const skills = { [agents.dev]: ['databases'], [agents.qa]: ['databases'] };
    const route = async (asker: AgentId, department: string, body: string) =>
      routeQuestion(await model(), { asker, to: { kind: 'department', department }, body, skills });

    expect(await route(agents.qa, 'eng', 'Which databases do we use?')).toEqual([agents.dev]);
    expect(await route(agents.qa, 'eng', 'Who owns the build?')).toEqual([agents.head]);
    expect(await route(agents.head, 'eng', 'Who owns the build?')).toEqual([agents.cto]);
    expect(await route(agents.dev, 'qa', 'Which databases do we use?')).toEqual([agents.qa]);
    expect(
      routeQuestion(await model(), {
        asker: agents.dev,
        to: { kind: 'agent', agent: agents.cko },
        body: 'Anything?',
        skills,
      }),
    ).toEqual([agents.cko]);
  });

  it('profiles agents only by what everyone may see', async () => {
    const { agents, ids, ok, ask, model } = await company();
    const page = (title: string, acl: unknown) => ({
      page: newId('pag', ids),
      base: null,
      path: `wiki/notes/${title.toLowerCase().replace(' ', '-')}.md`,
      title,
      kind: 'note',
      department: null,
      acl,
      body: 'Notes.',
      sources: [],
      resolves: [],
    });
    await ok(agents.cko, EVENT_TYPES.wikiPageWritten, page('Zebra crossings', null));
    await ok(agents.cko, EVENT_TYPES.wikiPageWritten, page('Quokka care', { read: ['directors'] }));
    const question = await ask(agents.dev, {
      body: 'How do we feed the kangaroos?\nThey look hungry.',
      routedTo: [agents.qa],
    });
    await ok(agents.qa, EVENT_TYPES.questionAnswered, {
      question,
      body: 'Twice a day.',
      citations: [],
    });

    const profiles = expertProfiles(await model(), {});
    const cko = profiles.find((p) => p.agent === agents.cko)?.text ?? '';
    expect(cko).toContain('Zebra crossings');
    expect(cko).not.toContain('Quokka');
    expect(profiles.find((p) => p.agent === agents.qa)?.text).toContain(
      'How do we feed the kangaroos?',
    );
    const route = async (body: string) =>
      routeQuestion(await model(), {
        asker: agents.dev,
        to: { kind: 'experts' },
        body,
        skills: {},
      });
    expect(await route('Where are the zebra crossings?')).toEqual([agents.cko]);
    expect(await route('Is the quokka well?')).toEqual([agents.head]);
    expect(await route('Do kangaroos like carrots?')).toEqual([agents.qa]);
  });
});

describe('open questions for an agent', () => {
  it('are those routed or passed to it and those on its ask board, not its own', async () => {
    const { agents, ok, ask, model } = await company();
    const direct = await ask(agents.ceo, {
      to: { kind: 'agent', agent: agents.dev },
      routedTo: [agents.dev],
    });
    const board = await ask(agents.cto, {
      to: { kind: 'department', department: 'eng' },
      routedTo: [agents.head],
    });
    const expert = await ask(agents.qa, { routedTo: [agents.dev] });
    await ask(agents.dev, { routedTo: [agents.qa] });
    await ask(agents.head, { to: { kind: 'department', department: 'qa' }, routedTo: [agents.qa] });

    const open = async (agent: AgentId) => openQuestionsFor(await model(), agent).map((q) => q.id);
    expect(await open(agents.dev)).toEqual([direct, board, expert]);
    expect(await open(agents.head)).toEqual([board]);
    await ok(agents.dev, EVENT_TYPES.questionAnswered, {
      question: direct,
      body: 'Yes.',
      citations: [],
    });
    expect(await open(agents.dev)).toEqual([board, expert]);
  });
});

describe('unanswered questions', () => {
  const HOUR = 3_600_000;

  it('are passed on each hour to the head, then the curator, then the Board', async () => {
    const { test, agents, ask, model } = await company();
    const office = test.keys.officeId;
    // QA asks the experts, and the question reaches an engineer.
    const question = await ask(agents.qa, { routedTo: [agents.dev] });
    const asked = (await model()).knowledge.questions[question]?.askedAt as number;
    const pass = async (now: number) => {
      test.clock.set(now);
      const drafts = dueQuestionEscalations(await model(), office, now, HOUR);
      if (drafts.length > 0) await test.ledger.append(drafts);
      return drafts.map((d) => d.payload);
    };

    expect(await pass(asked + HOUR - 1)).toEqual([]);
    expect(await pass(asked + HOUR)).toEqual([{ question, to: agents.head, level: 1 }]);
    // The hour restarts once it is passed on.
    expect(await pass(asked + 2 * HOUR - 1)).toEqual([]);
    expect(await pass(asked + 2 * HOUR)).toEqual([{ question, to: agents.cko, level: 2 }]);
    expect(await pass(asked + 3 * HOUR)).toEqual([{ question, to: 'board', level: 3 }]);
    expect(await pass(asked + 10 * HOUR)).toEqual([]);

    const done = (await model()).knowledge.questions[question];
    expect(done?.escalations.map((e) => e.to)).toEqual([agents.head, agents.cko, 'board']);
    expect(questionHolders(done as never)).toEqual(['board']);
    // Each one it reached was told; the Board has no notices.
    expect((await model()).knowledge.notices[agents.cko]).toMatchObject([
      { item: question, reason: 'question_escalated' },
    ]);
    expect((await model()).rejected).toEqual([]);
  });

  it("skip the asker and anyone already asked, and only their asker's office passes them on", async () => {
    const { test, agents, ok, ask, model } = await company();
    const office = test.keys.officeId;
    // The head of eng asks its own ask board: the head is skipped for the curator.
    const board = await ask(agents.head, {
      to: { kind: 'department', department: 'eng' },
      routedTo: [agents.dev],
    });
    // A direct question to the curator skips straight to the Board.
    const direct = await ask(agents.dev, {
      to: { kind: 'agent', agent: agents.cko },
      routedTo: [agents.cko],
    });
    // Nothing is passed on from a question that already waits for the Board, or is answered.
    await ask(agents.ceo, { routedTo: ['board'] });
    const answered = await ask(agents.cto, { routedTo: [agents.qa] });
    await ok(agents.qa, EVENT_TYPES.questionAnswered, {
      question: answered,
      body: 'Done.',
      citations: [],
    });

    const later = test.clock.now() + HOUR;
    expect(dueQuestionEscalations(await model(), 'ofc_elsewhere', later, HOUR)).toEqual([]);
    expect(
      dueQuestionEscalations(await model(), office, later, HOUR).map((d) => d.payload),
    ).toEqual([
      { question: board, to: agents.cko, level: 1 },
      { question: direct, to: 'board', level: 1 },
    ]);
  });
});

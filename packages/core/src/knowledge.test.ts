import { type Actor, EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  clearKnowledgeNotices,
  curatorOf,
  emptyKnowledge,
  knowledgeBatchDenial,
  pagePathFor,
} from './knowledge.js';
import {
  appendChecked,
  boardPost,
  foundTestCompany,
  gatedTemplateFiles,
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
  const ids = seededIds(11);
  const write = (actor: Actor, type: string, payload: Record<string, unknown>) =>
    appendChecked(test, { type, actor, payload } as EventDraft);
  const ok = async (actor: Actor, type: string, payload: Record<string, unknown>) => {
    const rejected = await write(actor, type, payload);
    if (rejected) throw new Error(`${type} was rejected: ${rejected}`);
  };
  const model = () => test.model();
  const knowledge = async () => (await model()).knowledge;

  const pagePayload = (fields: Record<string, unknown> = {}) => ({
    page: newId('pag', ids),
    base: null,
    path: 'wiki/faq/release-schedule.md',
    title: 'Release schedule',
    kind: 'faq',
    department: null,
    acl: null,
    body: 'We release on Fridays.',
    sources: [],
    resolves: [],
    ...fields,
  });
  const page = async (fields: Record<string, unknown> = {}, by: Actor = agents.cko) => {
    const payload = pagePayload(fields);
    await ok(by, EVENT_TYPES.wikiPageWritten, payload);
    const written = (await knowledge()).pages[payload.page];
    if (!written) throw new Error('The page was not written');
    return written;
  };
  const askPayload = (fields: Record<string, unknown> = {}) => ({
    question: newId('qst', ids),
    body: 'When do we release?',
    to: { kind: 'experts' },
    routedTo: [agents.head],
    kbHits: [],
    depth: 1,
    inReplyTo: null,
    ...fields,
  });
  const ask = async (asker: AgentId, fields: Record<string, unknown> = {}) => {
    const payload = askPayload(fields);
    await ok(asker, EVENT_TYPES.questionAsked, payload);
    return payload.question;
  };
  const answer = (by: Actor, question: string, citations: string[] = []) =>
    write(by, EVENT_TYPES.questionAnswered, { question, body: 'On Fridays.', citations });
  const propose = (by: Actor, fields: Record<string, unknown> = {}) => {
    const candidate = newId('kcd', ids);
    return {
      candidate,
      result: write(by, EVENT_TYPES.knowledgeCandidateProposed, {
        candidate,
        page: null,
        base: null,
        title: 'Deploy checklist',
        kind: 'playbook',
        department: 'eng',
        acl: null,
        body: '1. Run the tests.',
        sources: [],
        ...fields,
      }),
    };
  };
  return {
    test,
    agents,
    ids,
    write,
    ok,
    model,
    knowledge,
    pagePayload,
    page,
    askPayload,
    ask,
    answer,
    propose,
  };
}

describe('wiki pages', () => {
  it('are written by the curator in revisions, each based on the one before', async () => {
    const { agents, write, page, pagePayload, knowledge } = await company();
    const first = await page();
    expect(first).toMatchObject({ version: 1, status: 'published', createdBy: agents.cko });

    const second = pagePayload({ page: first.id, base: first.revision, body: 'Fridays at noon.' });
    expect(await write(agents.cko, EVENT_TYPES.wikiPageWritten, second)).toBeUndefined();
    const updated = (await knowledge()).pages[first.id];
    expect(updated).toMatchObject({ version: 2, body: 'Fridays at noon.' });
    expect(updated?.lastChange).toMatchObject({ entry: updated?.revision, by: agents.cko });
    expect(updated?.revisions.map((r) => r.version)).toEqual([1, 2]);

    // A write on the old revision is refused, as are changes to the path or kind.
    const stale = pagePayload({ page: first.id, base: first.revision });
    expect(await write(agents.cko, EVENT_TYPES.wikiPageWritten, stale)).toBe(
      'The page changed since you read it; it is now version 2',
    );
    const moved = pagePayload({
      page: first.id,
      base: updated?.revision,
      path: 'wiki/faq/releases.md',
    });
    expect(await write(agents.cko, EVENT_TYPES.wikiPageWritten, moved)).toBe(
      "A page's path cannot change",
    );
    expect(
      await write(agents.cko, EVENT_TYPES.wikiPageWritten, {
        ...pagePayload({ page: first.id, base: updated?.revision }),
        kind: 'note',
        path: 'wiki/notes/release-schedule.md',
      }),
    ).toBe("A page's kind cannot change");
  });

  it('may be written only by the curator or the Board, at a free path in the right folder', async () => {
    const { agents, write, page, pagePayload } = await company();
    expect(await write(agents.head, EVENT_TYPES.wikiPageWritten, pagePayload())).toBe(
      'Only the curator (the CKO, or the CEO without one) or the Board writes wiki pages; others propose them',
    );
    await page({}, 'board');
    expect(
      await write(
        agents.cko,
        EVENT_TYPES.wikiPageWritten,
        pagePayload({ path: 'wiki/faq/release-schedule.md' }),
      ),
    ).toBe('Another page already uses wiki/faq/release-schedule.md');
    expect(
      await write(
        agents.cko,
        EVENT_TYPES.wikiPageWritten,
        pagePayload({ path: 'wiki/notes/x.md' }),
      ),
    ).toBe('Invalid payload at path: The path must be in the folder for its kind');
  });

  it('go stale, and are confirmed current or superseded by the curator', async () => {
    const { agents, write, ok, page, knowledge } = await company();
    const first = await page();
    const other = await page({ path: 'wiki/faq/releases.md', title: 'Releases' });
    await ok('system', EVENT_TYPES.knowledgeMarkedStale, {
      curator: agents.cko,
      pages: [{ page: first.id, revision: first.revision }],
    });
    let state = await knowledge();
    expect(state.pages[first.id]?.status).toBe('stale');
    expect(state.curation).toMatchObject([{ item: first.id, reason: 'page_stale' }]);

    // Only the system marks pages stale, for the current curator.
    expect(
      await write('system', EVENT_TYPES.knowledgeMarkedStale, {
        curator: agents.ceo,
        pages: [{ page: other.id, revision: other.revision }],
      }),
    ).toBe('@ceo is not the curator');

    await ok(agents.cko, EVENT_TYPES.wikiPageReviewed, {
      page: first.id,
      revision: first.revision,
      verdict: 'current',
      note: 'Still right.',
      supersededBy: null,
    });
    state = await knowledge();
    expect(state.pages[first.id]?.status).toBe('published');
    expect(state.curation).toEqual([]);

    await ok(agents.cko, EVENT_TYPES.wikiPageReviewed, {
      page: first.id,
      revision: first.revision,
      verdict: 'superseded',
      note: '',
      supersededBy: other.id,
    });
    expect((await knowledge()).pages[first.id]).toMatchObject({
      status: 'superseded',
      supersededBy: other.id,
    });
  });
});

describe('knowledge candidates', () => {
  it('are proposed by others, requested in batches, and promoted or rejected by the curator', async () => {
    const { agents, ok, write, page, propose, knowledge } = await company();
    const proposal = propose(agents.head);
    expect(await proposal.result).toBeUndefined();
    expect((await knowledge()).candidates[proposal.candidate]).toMatchObject({
      source: 'proposal',
      status: 'pending',
      proposedBy: agents.head,
    });
    expect(await propose(agents.cko).result).toBe(
      'The curator writes pages directly instead of proposing them',
    );

    await ok('system', EVENT_TYPES.knowledgeReviewRequested, {
      curator: agents.cko,
      candidates: [proposal.candidate],
    });
    expect((await knowledge()).curation).toMatchObject([
      { item: proposal.candidate, reason: 'review_requested' },
    ]);

    const promoted = await page({
      path: 'wiki/playbooks/deploy-checklist.md',
      kind: 'playbook',
      title: 'Deploy checklist',
      resolves: [proposal.candidate],
    });
    let state = await knowledge();
    expect(state.candidates[proposal.candidate]).toMatchObject({
      status: 'promoted',
      resolution: { page: promoted.id },
    });
    expect(promoted.candidates).toEqual([proposal.candidate]);
    expect(state.curation).toEqual([]);

    const second = propose(agents.qa);
    await second.result;
    expect(
      await write(agents.head, EVENT_TYPES.knowledgeRejected, {
        candidates: [second.candidate],
        reason: 'Duplicate.',
      }),
    ).toBe(
      'Only the curator (the CKO, or the CEO without one) or the Board rejects knowledge candidates',
    );
    await ok(agents.cko, EVENT_TYPES.knowledgeRejected, {
      candidates: [second.candidate],
      reason: 'Duplicate.',
    });
    state = await knowledge();
    expect(state.candidates[second.candidate]?.status).toBe('rejected');
    expect(
      await write(agents.cko, EVENT_TYPES.knowledgeRejected, {
        candidates: [second.candidate],
        reason: 'Again.',
      }),
    ).toBe(`Candidate ${second.candidate} is rejected`);
  });
});

describe('questions', () => {
  it('reach whom they were routed to, are answered once, and become candidates', async () => {
    const { agents, write, ask, answer, knowledge } = await company();
    const question = await ask(agents.dev, {
      to: { kind: 'agent', agent: agents.head },
      routedTo: [agents.head],
    });
    let state = await knowledge();
    expect(state.notices[agents.head]).toMatchObject([
      { item: question, reason: 'question_asked', by: agents.dev },
    ]);

    expect(await answer(agents.dev, question)).toBe('Nobody answers their own question');
    // A direct question is between the people involved.
    expect(await answer(agents.qa, question)).toBe('@qa-head may not answer this question');
    expect(await answer(agents.head, question)).toBeUndefined();
    state = await knowledge();
    expect(state.questions[question]).toMatchObject({
      status: 'answered',
      answer: { by: agents.head, body: 'On Fridays.' },
    });
    expect(state.candidates[question]).toMatchObject({ source: 'question', status: 'pending' });
    expect(state.notices[agents.head]).toBeUndefined();
    expect(state.notices[agents.dev]).toMatchObject([
      { item: question, reason: 'question_answered' },
    ]);
    expect(await answer(agents.cko, question)).toBe('The question is already answered');

    expect(
      await write(agents.dev, EVENT_TYPES.questionAsked, {
        question: newId('qst', seededIds(99)),
        body: 'Me?',
        to: { kind: 'agent', agent: agents.dev },
        routedTo: [agents.dev],
        kbHits: [],
        depth: 1,
        inReplyTo: null,
      }),
    ).toBe('Ask someone other than yourself');
  });

  it('chain at most three deep, and an agent keeps at most five open', async () => {
    const { agents, write, ask, askPayload } = await company();
    const first = await ask(agents.dev);
    const second = await ask(agents.head, { inReplyTo: first, depth: 2, routedTo: [agents.qa] });
    expect(
      await write(
        agents.qa,
        EVENT_TYPES.questionAsked,
        askPayload({ inReplyTo: second, depth: 2, routedTo: [agents.cto] }),
      ),
    ).toBe('Expected depth 3');
    const third = await ask(agents.qa, { inReplyTo: second, depth: 3, routedTo: [agents.cto] });
    expect(
      await write(
        agents.cto,
        EVENT_TYPES.questionAsked,
        askPayload({ inReplyTo: third, depth: 4 }),
      ),
    ).toMatch(/^Invalid payload at depth/);

    for (let n = 0; n < 4; n++) await ask(agents.dev);
    expect(await write(agents.dev, EVENT_TYPES.questionAsked, askPayload())).toBe(
      '@dev already has 5 open questions; wait for answers first',
    );
  });

  it('escalate level by level, bringing each target into the audience', async () => {
    const { agents, write, ok, ask, answer, knowledge } = await company();
    const question = await ask(agents.dev, {
      to: { kind: 'agent', agent: agents.head },
      routedTo: [agents.head],
    });
    const escalation = { question, to: agents.qa, level: 2 };
    expect(await write('system', EVENT_TYPES.questionEscalated, escalation)).toBe(
      'Expected level 1',
    );
    expect(
      await write('system', EVENT_TYPES.questionEscalated, {
        ...escalation,
        to: agents.dev,
        level: 1,
      }),
    ).toBe('A question is not escalated to its asker');
    await ok('system', EVENT_TYPES.questionEscalated, { ...escalation, level: 1 });
    expect((await knowledge()).notices[agents.qa]).toMatchObject([
      { item: question, reason: 'question_escalated' },
    ]);
    expect(await answer(agents.qa, question)).toBeUndefined();
    expect((await knowledge()).notices[agents.qa]).toBeUndefined();
  });
});

describe('audiences', () => {
  it('keep restricted pages from reaching people who may not read them', async () => {
    const { agents, page, pagePayload, write, ask, answer, propose } = await company();
    const restricted = await page({
      path: 'wiki/notes/qa-findings.md',
      kind: 'note',
      title: 'QA findings',
      acl: { read: ['#qa'] },
    });

    // @dev is not in qa, so it cannot draw on the page; @qa-head is, but an answer for everyone
    // may not cite it; the CTO sponsors qa and may.
    expect(await propose(agents.dev, { sources: [restricted.id] }).result).toBe(
      `@dev cannot read ${restricted.id}`,
    );
    const open = await ask(agents.dev, { routedTo: [agents.qa] });
    expect(await answer(agents.qa, open, [restricted.id])).toBe(
      `The answer would show ${restricted.id} to people who cannot read it; narrow its ACL or leave ${restricted.id} out`,
    );
    const toCto = await ask(agents.qa, {
      to: { kind: 'agent', agent: agents.cto },
      routedTo: [agents.cto],
    });
    expect(await answer(agents.cto, toCto, [restricted.id])).toBeUndefined();

    // The curator may only publish it on as widely as its sources allow; the Board may choose to.
    const summary = pagePayload({
      path: 'wiki/notes/summary.md',
      kind: 'note',
      sources: [restricted.id],
    });
    expect(await write(agents.cko, EVENT_TYPES.wikiPageWritten, summary)).toMatch(
      /^The page would show pag_/,
    );
    expect(
      await write(agents.cko, EVENT_TYPES.wikiPageWritten, { ...summary, acl: { read: ['#qa'] } }),
    ).toBeUndefined();
    expect(
      await write(
        'board',
        EVENT_TYPES.wikiPageWritten,
        pagePayload({ path: 'wiki/notes/public.md', kind: 'note', sources: [restricted.id] }),
      ),
    ).toBeUndefined();
  });

  it('cite messages only for those who can read their channel', async () => {
    const { test, agents, ask, answer } = await company();
    const message = await boardPost(test, '#qa', 'The flaky test is in checkout.');
    const question = await ask(agents.dev, { routedTo: [agents.qa] });
    expect(await answer(agents.qa, question, [message.id])).toMatch(
      /^The answer would show [0-9a-f]{64} to people who cannot read it/,
    );
  });
});

describe('the curator', () => {
  it('is the CKO, or the CEO without one', async () => {
    const withCko = await foundTestCompany({ files: knowledgeTemplateFiles() });
    const org = (await withCko.model()).org;
    expect(curatorOf(org)).toBe(org.handles.cko);
    const without = await foundTestCompany({ files: gatedTemplateFiles() });
    const other = (await without.model()).org;
    expect(curatorOf(other)).toBe(other.handles.ceo);
  });

  it('is told when a goal closes, until a page draws on it', async () => {
    const { agents, ok, ids, knowledge, page } = await company();
    const goal = newId('gol', ids);
    const initiative = newId('ini', ids);
    const task = newId('tsk', ids);
    await ok('board', EVENT_TYPES.goalSet, {
      goal,
      title: 'Ship the beta',
      outcome: 'Customers can sign up.',
      dod: ['Sign-up works'],
      priority: 'normal',
      signOffRequired: false,
    });
    await ok(agents.ceo, EVENT_TYPES.initiativeCreated, {
      initiative,
      goal,
      title: 'Sign-up',
      scope: 'The page.',
      dod: ['It exists'],
      owner: agents.head,
    });
    await ok(agents.head, EVENT_TYPES.taskCreated, {
      task,
      initiative,
      title: 'Build it',
      description: 'The page.',
      dod: ['It exists'],
      assignee: agents.dev,
      kinds: [],
      gates: [],
      due: null,
    });
    await ok(agents.dev, EVENT_TYPES.taskSubmitted, {
      task,
      round: 1,
      summary: 'Done.',
      result: 'Built.',
    });
    await ok(agents.head, EVENT_TYPES.reviewSubmitted, {
      task,
      round: 1,
      gate: 'acceptance',
      verdict: 'passed',
      findings: [],
    });
    await ok(agents.cto, EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'Done.',
    });
    expect((await knowledge()).curation).toEqual([]);
    await ok(agents.ceo, EVENT_TYPES.workAudited, {
      item: goal,
      verdict: 'passed',
      notes: 'Done.',
    });
    expect((await knowledge()).curation).toMatchObject([{ item: goal, reason: 'goal_closed' }]);

    await page({ path: 'wiki/notes/beta.md', kind: 'note', title: 'Beta', sources: [goal] });
    expect((await knowledge()).curation).toEqual([]);
  });

  it('clears the notices a wake showed it, as anyone does', async () => {
    const { agents, ask, ok, propose, model } = await company();
    const question = await ask(agents.dev);
    const proposal = propose(agents.head);
    await proposal.result;
    await ok('system', EVENT_TYPES.knowledgeReviewRequested, {
      curator: agents.cko,
      candidates: [proposal.candidate],
    });
    const { org, knowledge } = await model();
    const head = clearKnowledgeNotices(knowledge, org, agents.head, [question]);
    expect(head.notices[agents.head]).toBeUndefined();
    expect(head.curation).toHaveLength(1);
    // Only the curator clears the curator's notices.
    expect(
      clearKnowledgeNotices(knowledge, org, agents.head, [proposal.candidate]).curation,
    ).toHaveLength(1);
    expect(
      clearKnowledgeNotices(knowledge, org, agents.cko, [proposal.candidate]).curation,
    ).toEqual([]);
  });
});

describe('knowledge helpers', () => {
  it('find a free page path, numbering it when the slug is taken', async () => {
    const { page, knowledge } = await company();
    expect(pagePathFor(emptyKnowledge(), 'faq', 'Release schedule!')).toBe(
      'wiki/faq/release-schedule.md',
    );
    await page();
    expect(pagePathFor(await knowledge(), 'faq', 'Release Schedule')).toBe(
      'wiki/faq/release-schedule-2.md',
    );
    expect(pagePathFor(emptyKnowledge(), 'decision', '???')).toBe('wiki/decisions/page.md');
  });

  it('dry-run a batch of entries without writing them', async () => {
    const { agents, model, pagePayload } = await company();
    const { org, work, messaging, knowledge } = await model();
    const first = pagePayload();
    const context = { org, work, messaging };
    const at = { office: 'ofc_test', ts: 1 };
    const draft = (actor: Actor, payload: Record<string, unknown>) =>
      ({ type: EVENT_TYPES.wikiPageWritten, actor, payload }) as EventDraft;
    expect(knowledgeBatchDenial(context, knowledge, [draft(agents.cko, first)], at)).toBeNull();
    // The second sees the first, so reusing its path is refused.
    expect(
      knowledgeBatchDenial(
        context,
        knowledge,
        [draft(agents.cko, first), draft(agents.cko, pagePayload())],
        at,
      ),
    ).toBe('Another page already uses wiki/faq/release-schedule.md');
  });
});

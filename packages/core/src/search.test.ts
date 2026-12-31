import { type Actor, EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { type PageRecord, pagePathFor } from './knowledge.js';
import {
  KnowledgeSearch,
  knowledgeCorpus,
  pageSections,
  pageSectionText,
  snippetOf,
} from './search.js';
import {
  appendChecked,
  boardPost,
  describeTextIndexContract,
  foundTestCompany,
  knowledgeTemplateFiles,
  seededIds,
  seedWork,
} from './testing/index.js';
import { type IndexedText, MemoryTextIndex } from './text-index.js';

describeTextIndexContract('memory', () => new MemoryTextIndex());

const DAY = 86_400_000;

/** An index that records what it is asked to store. */
class CountingIndex extends MemoryTextIndex {
  readonly puts: string[][] = [];
  readonly removes: string[][] = [];
  override put(documents: readonly IndexedText[]): void {
    this.puts.push(documents.map((d) => d.id));
    super.put(documents);
  }
  override remove(ids: readonly string[]): void {
    this.removes.push([...ids]);
    super.remove(ids);
  }
}

/** The knowledge template (see knowledge.test.ts) with helpers to write pages and Q&A. */
async function company(index = new MemoryTextIndex()) {
  const test = await foundTestCompany({ files: knowledgeTemplateFiles() });
  const { handles } = (await test.model()).org;
  const agent = (handle: string) => handles[handle] as Actor;
  const ids = seededIds(21);
  const ok = async (actor: Actor, type: string, payload: Record<string, unknown>) => {
    const rejected = await appendChecked(test, { type, actor, payload } as EventDraft);
    if (rejected) throw new Error(`${type} was rejected: ${rejected}`);
  };
  const page = async (title: string, body: string, fields: Record<string, unknown> = {}) => {
    const id = newId('pag', ids);
    await ok(agent('cko'), EVENT_TYPES.wikiPageWritten, {
      page: id,
      base: null,
      path: pagePathFor((await test.model()).knowledge, 'note', title),
      title,
      kind: 'note',
      department: null,
      acl: null,
      body,
      sources: [],
      resolves: [],
      ...fields,
    });
    return (await test.model()).knowledge.pages[id] as PageRecord;
  };
  const ask = async (asker: string, body: string) => {
    const question = newId('qst', ids);
    await ok(agent(asker), EVENT_TYPES.questionAsked, {
      question,
      body,
      to: { kind: 'experts' },
      routedTo: [agent('eng-head')],
      kbHits: [],
      depth: 1,
      inReplyTo: null,
    });
    return question;
  };
  const answer = (question: string, body: string) =>
    ok(agent('eng-head'), EVENT_TYPES.questionAnswered, { question, body, citations: [] });
  const search = new KnowledgeSearch(index, { now: () => test.clock.now() });
  const find = async (viewer: Actor, query: string, limit?: number) =>
    search.search(await test.model(), { viewer, query, ...(limit ? { limit } : {}) });
  return { test, agent, ok, page, ask, answer, search, find };
}

describe('page sections', () => {
  it('split a page at its headings, outside code fences, with unique anchors', () => {
    const body = [
      'Intro text.',
      '',
      '# Setup',
      '## Install',
      'Run the installer.',
      '```sh',
      '# not a heading',
      '```',
      '## Install ##',
      'Again.',
      '# Ünïcode 日本',
      '### 日本',
      'Words.',
    ].join('\n');
    expect(pageSections(body)).toEqual([
      { anchor: null, headings: [], text: 'Intro text.' },
      {
        anchor: 'install',
        headings: ['Setup', 'Install'],
        text: 'Run the installer.\n```sh\n# not a heading\n```',
      },
      { anchor: 'install-2', headings: ['Setup', 'Install'], text: 'Again.' },
      { anchor: 'section', headings: ['Ünïcode 日本', '日本'], text: 'Words.' },
    ]);
    expect(pageSections('   ')).toEqual([]);

    // A section in full: its heading and everything under it, up to the next heading as high.
    expect(pageSectionText(body, 'setup')).toBe(
      body.slice(body.indexOf('# Setup'), body.indexOf('# Ü') - 1),
    );
    expect(pageSectionText(body, 'install')).toBe(
      '## Install\nRun the installer.\n```sh\n# not a heading\n```',
    );
    expect(pageSectionText(body, 'section')).toBe('### 日本\nWords.');
    expect(pageSectionText(body, 'nope')).toBeNull();
  });
});

describe('knowledge search', () => {
  it('finds page sections, answered questions, work and messages, wiki first', async () => {
    const { test, ask, answer, page, find } = await company();
    const release = await page(
      'Release schedule',
      'We ship every Friday.\n\n## Hotfixes\nHotfixes ship any day after a review.',
    );
    const answered = await ask('dev', 'How do hotfixes get reviewed?');
    await answer(answered, 'A second engineer reviews every hotfix.');
    await ask('dev', 'Where are the hotfix logs?');
    const work = await seedWork(test);
    const message = await boardPost(test, '#company', 'Remember: hotfixes need a ticket.');

    const hits = await find('board', 'hotfixes');
    expect(hits.map((h) => h.ref)).toEqual([`${release.id}#hotfixes`, answered, message.id]);
    expect(hits[0]).toMatchObject({
      source: 'wiki',
      title: 'Release schedule › Hotfixes',
      snippet: 'Hotfixes ship any day after a review.',
      stale: false,
    });
    expect(hits[1]).toMatchObject({ source: 'question', title: 'How do hotfixes get reviewed?' });
    expect(hits[2]).toMatchObject({ source: 'message', title: 'the Board in #company' });

    const signUp = await find('board', 'sign-up');
    expect(signUp.map((h) => h.ref).sort()).toEqual([work.goal, work.initiative, work.task].sort());
    expect((await find('board', 'friday'))[0]?.ref).toBe(release.id);
    expect(await find('board', '?!')).toEqual([]);
    expect(await find('board', 'hotfixes', 1)).toHaveLength(1);

    const refs = knowledgeCorpus(await test.model(), { now: test.clock.now() }).map((d) => d.ref);
    expect(refs.filter((r) => r.startsWith('qst_'))).toEqual([answered]);
  });

  it('ranks only what the viewer may see, so hidden content does not move its results', async () => {
    const { test, agent, page, find } = await company();
    await page('Hotfix rotation', 'Each hotfix gets a reviewer from the rotation.');
    await boardPost(test, '#company', 'Hotfix reviews take priority this week.');
    const before = await find(agent('dev'), 'hotfix');

    const restricted = await page('QA hotfix checklist', 'Hotfix hotfix hotfix checklist.', {
      acl: { read: ['#qa'] },
    });
    const dm = await boardPost(test, '@ceo', 'Confidential: the hotfix budget.');

    expect(await find(agent('dev'), 'hotfix')).toEqual(before);
    const refs = async (viewer: Actor) => (await find(viewer, 'hotfix')).map((h) => h.ref);
    expect(await refs(agent('qa-head'))).toContain(restricted.id);
    expect(await refs(agent('qa-head'))).not.toContain(dm.id);
    // The CTO sponsors QA; the CEO is in the conversation; the curator and the Board see all.
    expect(await refs(agent('cto'))).toContain(restricted.id);
    expect(await refs(agent('ceo'))).toContain(dm.id);
    for (const viewer of [agent('cko'), 'board' as const]) {
      expect(await refs(viewer)).toEqual(expect.arrayContaining([restricted.id, dm.id]));
    }
  });

  it('halves superseded pages and leaves out archived pages and old messages', async () => {
    const { test, agent, ok, page, find } = await company();
    const old = await page('Deploys', 'Deploy with the script.');
    const current = await page('Deploys', 'Deploy with the script.');
    await ok(agent('cko'), EVENT_TYPES.wikiPageReviewed, {
      page: old.id,
      revision: old.revision,
      verdict: 'superseded',
      note: 'Replaced.',
      supersededBy: current.id,
    });
    const [first, second] = await find('board', 'deploy');
    expect(first).toMatchObject({ ref: current.id, stale: false });
    expect(second).toMatchObject({ ref: old.id, stale: true });
    expect(second?.score).toBeCloseTo((first?.score ?? 0) / 2, 2);

    await ok(agent('cko'), EVENT_TYPES.wikiPageArchived, {
      page: current.id,
      revision: current.revision,
      reason: 'Obsolete.',
    });
    expect((await find('board', 'deploy')).map((h) => h.ref)).toEqual([old.id]);

    const message = await boardPost(test, '#company', 'Deploy freeze starts now.');
    expect((await find('board', 'freeze')).map((h) => h.ref)).toEqual([message.id]);
    test.clock.advance(91 * DAY);
    expect(await find('board', 'freeze')).toEqual([]);
  });

  it('indexes only what changed', async () => {
    const index = new CountingIndex();
    const { test, page, search } = await company(index);
    const first = await page('Onboarding', 'Read the handbook.');
    search.refresh(await test.model());
    expect(index.puts).toEqual([[first.id]]);
    search.refresh(await test.model());
    expect(index.puts).toHaveLength(1);

    const message = await boardPost(test, '#company', 'Welcome!');
    search.refresh(await test.model());
    expect(index.puts.at(-1)).toEqual([message.id]);
    expect(index.removes).toEqual([]);
    expect(search.document(message.id)).toMatchObject({ source: 'message', text: 'Welcome!' });
  });
});

describe('snippets', () => {
  it('show the text around the first match, cut at words', () => {
    const text = `${'Lorem ipsum dolor sit amet. '.repeat(10)}The deployment checklist lives in the wiki. ${'More filler text here. '.repeat(10)}`;
    const snippet = snippetOf(text, 'deploy', 80);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).toContain('The deployment checklist');
    expect(snippet.length).toBeLessThanOrEqual(82);
    expect(snippetOf('Short   text\nhere.', 'x')).toBe('Short text here.');
    expect(snippetOf(text, 'nomatch', 40).startsWith('Lorem')).toBe(true);
  });
});

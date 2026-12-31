import { type Actor, EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { type PageRecord, pagePathFor } from './knowledge.js';
import type { EmbeddingRequest, EmbeddingResponse } from './llm.js';
import {
  KnowledgeSearch,
  knowledgeCorpus,
  pageSections,
  pageSectionText,
  QUERY_RETRY_MS,
  RRF_K,
  type SemanticSearchOptions,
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
import { type IndexedText, MemoryTextIndex, words } from './text-index.js';
import { MemoryVectorStore } from './vectors.js';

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

/** Words that mean much the same, each group one dimension of the fake embeddings below. */
const CONCEPTS = [
  ['deploy', 'ship', 'launch', 'release', 'rollout'],
  ['budget', 'spend', 'cost', 'money'],
  ['hotfix', 'patch', 'fix'],
];

/** A fake embedding model that knows synonyms, recording what it is sent. */
function embedder(behaviour: 'works' | 'fails' | 'hangs' = 'works') {
  const inputs: string[] = [];
  const embed = async (request: EmbeddingRequest): Promise<EmbeddingResponse> => {
    inputs.push(...request.input);
    if (behaviour === 'fails') throw new Error('The embedding server is down');
    if (behaviour === 'hangs') return new Promise(() => {});
    return {
      model: request.model,
      vectors: request.input.map((text) => {
        const found = words(text);
        return Float32Array.from(
          CONCEPTS.map((group) => found.filter((w) => group.some((g) => w.startsWith(g))).length),
        );
      }),
      usage: { inputTokens: 0 },
      latencyMs: 0,
    };
  };
  return { inputs, embed };
}

/** The knowledge template (see knowledge.test.ts) with helpers to write pages and Q&A. */
async function company(index = new MemoryTextIndex(), semantic?: SemanticSearchOptions) {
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
  const search = new KnowledgeSearch(index, {
    now: () => test.clock.now(),
    ...(semantic ? { semantic } : {}),
  });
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

  it('ignores common words, unless they are all the query has', async () => {
    const { test, find } = await company();
    const release = await boardPost(test, '#company', 'When do we release the beta?');
    expect(await find('board', 'Who owns the billing service?')).toEqual([]);
    expect((await find('board', 'when do we')).map((h) => h.ref)).toEqual([release.id]);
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

describe('semantic search', () => {
  const semantic = (
    embed: SemanticSearchOptions['embed'],
    options: Partial<SemanticSearchOptions> = {},
  ): SemanticSearchOptions => ({
    model: 'local/concepts',
    embed,
    store: new MemoryVectorStore(),
    ...options,
  });

  it('finds what is worded differently once the corpus and the query are embedded', async () => {
    const model = embedder();
    const { test, page, search, find } = await company(undefined, semantic(model.embed));
    const deploys = await page('Deploys', 'Ship with the script on Fridays.');
    const rollouts = await page('Rollouts', 'Rollout behind a flag, then ship to everyone.');
    await page('Budget', 'Spend what the plan allows.');
    expect(search.embeddingModel).toBe('local/concepts');

    // Nothing is embedded yet, so search is by keyword alone.
    expect(await find('board', 'release')).toEqual([]);
    expect(await search.embedPending(await test.model())).toBe(3);
    expect(await find('board', 'release')).toEqual([]);

    expect(await search.prepare('release')).toBe(true);
    const hits = await find('board', 'release');
    // Both point the same way; the newer ranks first, and each is fused at its semantic rank.
    expect(hits.map((h) => h.ref)).toEqual([rollouts.id, deploys.id]);
    expect(hits[0]?.score).toBeCloseTo(1 / (RRF_K + 1), 4);

    // A result both rankings agree on beats one only either has.
    await search.prepare('Fridays launch');
    expect((await find('board', 'Fridays launch')).map((h) => h.ref)).toEqual([
      deploys.id,
      rollouts.id,
    ]);
    expect(model.inputs.filter((i) => !i.includes('\n'))).toEqual(['release', 'Fridays launch']);
  });

  it('embeds only what everyone may read unless the company allows more', async () => {
    for (const restricted of [false, true]) {
      const model = embedder();
      const { test, agent, ask, answer, page, search, find } = await company(
        undefined,
        semantic(model.embed, { restricted }),
      );
      const open = await page('Release notes', 'We ship on Fridays.');
      const hidden = await page('QA release gate', 'Ship only after QA signs.', {
        acl: { read: ['#qa'] },
      });
      const question = await ask('dev', 'When do we ship?');
      await answer(question, 'Fridays.');
      await boardPost(test, '#company', 'Launch party at five.');

      await search.embedPending(await test.model());
      const sent = model.inputs.join('\n---\n');
      expect(sent).toContain('We ship on Fridays.');
      expect(sent).toContain('When do we ship?');
      expect(sent.includes('Ship only after QA signs.')).toBe(restricted);
      expect(sent.includes('Launch party')).toBe(restricted);

      // Semantic matches respect what the viewer may read.
      await search.prepare('rollout');
      expect((await find(agent('dev'), 'rollout')).map((h) => h.ref)).not.toContain(hidden.id);
      expect((await find(agent('qa-head'), 'rollout')).map((h) => h.ref)).toContain(
        restricted ? hidden.id : open.id,
      );
    }
  });

  it('embeds each text once, again when it changes, and forgets what leaves the corpus', async () => {
    const model = embedder();
    const store = new MemoryVectorStore();
    const { test, agent, ok, page, search } = await company(
      undefined,
      semantic(model.embed, { store }),
    );
    const first = await page('Deploys', 'Ship with the script.');
    await page('Budget', 'Spend carefully.');
    expect(await search.embedPending(await test.model())).toBe(2);
    expect(await search.embedPending(await test.model())).toBe(0);

    await page('Deploys', 'Ship with the new script.', {
      page: first.id,
      base: first.revision,
      path: first.path,
    });
    const revised = (await test.model()).knowledge.pages[first.id] as PageRecord;
    expect(await search.embedPending(await test.model())).toBe(1);
    expect(store.load('local/concepts').size).toBe(2);

    await ok(agent('cko'), EVENT_TYPES.wikiPageArchived, {
      page: revised.id,
      revision: revised.revision,
      reason: 'Obsolete.',
    });
    expect(await search.embedPending(await test.model())).toBe(0);
    expect(store.load('local/concepts').size).toBe(1);

    // Another search over the same store, as after a restart, embeds nothing again.
    const again = new KnowledgeSearch(new MemoryTextIndex(), {
      now: () => test.clock.now(),
      semantic: semantic(model.embed, { store }),
    });
    expect(await again.embedPending(await test.model())).toBe(0);
  });

  it('searches by keyword alone while the embedding model fails or is slow', async () => {
    const slow = embedder('hangs');
    const { test, page, search, find } = await company(
      undefined,
      semantic(slow.embed, { queryTimeoutMs: 20 }),
    );
    const deploys = await page('Deploys', 'Ship with the script.');
    expect(await search.prepare('ship')).toBe(false);
    expect((await find('board', 'ship')).map((h) => h.ref)).toEqual([deploys.id]);

    // After a failure the model is left alone for a while.
    expect(await search.prepare('launch')).toBe(false);
    expect(slow.inputs).toEqual(['ship']);
    test.clock.advance(QUERY_RETRY_MS);
    await search.prepare('launch');
    expect(slow.inputs).toEqual(['ship', 'launch']);

    const failing = await company(undefined, semantic(embedder('fails').embed));
    await failing.page('Deploys', 'Ship with the script.');
    await expect(failing.search.embedPending(await failing.test.model())).rejects.toThrow(
      'The embedding server is down',
    );
    expect(await failing.search.prepare('ship')).toBe(false);

    const keywordOnly = await company();
    expect(await keywordOnly.search.prepare('ship')).toBe(false);
    expect(await keywordOnly.search.embedPending(await keywordOnly.test.model())).toBe(0);
    expect(keywordOnly.search.embeddingModel).toBeNull();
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

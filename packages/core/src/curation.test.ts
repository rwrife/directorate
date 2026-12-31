import { EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { dueCuration } from './curation.js';
import {
  appendChecked,
  foundTestCompany,
  knowledgeTemplateFiles,
  seededIds,
} from './testing/index.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const timing = { reviewBatch: 3, reviewMs: 24 * HOUR, staleMs: 90 * DAY };

/** The knowledge template, where @cko is the curator and @dev proposes pages. */
async function company() {
  const test = await foundTestCompany({ files: knowledgeTemplateFiles() });
  const { handles } = (await test.model()).org;
  const cko = handles.cko as `agt_${string}`;
  const dev = handles.dev as `agt_${string}`;
  const ids = seededIds(41);
  const ok = async (draft: EventDraft) => {
    const rejected = await appendChecked(test, draft);
    if (rejected) throw new Error(`${draft.type} was rejected: ${rejected}`);
  };
  const propose = async () => {
    test.clock.advance(1000);
    const candidate = newId('kcd', ids);
    await ok({
      type: EVENT_TYPES.knowledgeCandidateProposed,
      actor: dev,
      payload: {
        candidate,
        page: null,
        base: null,
        title: 'A page',
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Text.',
        sources: [],
      },
    });
    return candidate;
  };
  const page = async (n: number) => {
    test.clock.advance(1000);
    const id = newId('pag', ids);
    await ok({
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      payload: {
        page: id,
        base: null,
        path: `wiki/faq/page-${n}.md`,
        title: `Page ${n}`,
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Text.',
        sources: [],
        resolves: [],
      },
    });
    return id;
  };
  const due = async (office = test.keys.officeId) =>
    dueCuration(await test.model(), office, test.clock.now(), timing);
  /** Records what is due now, returning each entry's type and payload. */
  const record = async () => {
    const drafts = await due();
    for (const draft of drafts) await ok(draft);
    return drafts.map((d) => ({ type: d.type, payload: d.payload }));
  };
  return { test, cko, ok, propose, page, due, record };
}

describe('curation', () => {
  it('asks the curator to review candidates in batches, one batch at a time', async () => {
    const { test, cko, ok, propose, due, record } = await company();
    const a = await propose();
    const b = await propose();
    expect(await due()).toEqual([]);
    const c = await propose();
    expect(await record()).toEqual([
      {
        type: EVENT_TYPES.knowledgeReviewRequested,
        payload: { curator: cko, candidates: [a, b, c] },
      },
    ]);
    expect((await test.model()).knowledge.curation.map((n) => [n.item, n.reason])).toEqual([
      [a, 'review_requested'],
      [b, 'review_requested'],
      [c, 'review_requested'],
    ]);

    // Nothing more is asked until the batch is resolved, however long the next one waits.
    const d = await propose();
    test.clock.advance(25 * HOUR);
    expect(await due()).toEqual([]);
    const reject = (candidates: string[]) =>
      ok({
        type: EVENT_TYPES.knowledgeRejected,
        actor: cko,
        payload: { candidates, reason: 'Covered.' },
      });
    await reject([a, b]);
    expect(await due()).toEqual([]);
    await reject([c]);
    // One candidate is fewer than a batch, but it has waited a day.
    expect(await record()).toEqual([
      { type: EVENT_TYPES.knowledgeReviewRequested, payload: { curator: cko, candidates: [d] } },
    ]);

    await reject([d]);
    const many: string[] = [];
    for (let i = 0; i < 12; i++) many.push(await propose());
    const [batch] = await record();
    expect(batch?.payload).toEqual({ curator: cko, candidates: many.slice(0, 10) });
  });

  it('marks unreviewed pages stale, oldest first and ten at a time, once the last are dealt with', async () => {
    const { test, cko, ok, page, due, record } = await company();
    const pages: string[] = [];
    for (let i = 0; i < 12; i++) pages.push(await page(i));
    expect(await due()).toEqual([]);

    test.clock.advance(90 * DAY);
    // The curator's home office records curation; any other leaves it alone.
    expect(await due('ofc_elsewhere')).toEqual([]);
    const revisionOf = async (id: string) =>
      (await test.model()).knowledge.pages[id]?.revision as string;
    const [mark] = await record();
    expect(mark).toEqual({
      type: EVENT_TYPES.knowledgeMarkedStale,
      payload: {
        curator: cko,
        pages: await Promise.all(
          pages.slice(0, 10).map(async (id) => ({ page: id, revision: await revisionOf(id) })),
        ),
      },
    });
    expect((await test.model()).knowledge.pages[pages[0] as string]?.status).toBe('stale');
    // The last two are stale too, but wait until the curator has dealt with the first ten.
    expect(await due()).toEqual([]);
    for (const id of pages.slice(0, 10)) {
      await ok({
        type: EVENT_TYPES.wikiPageReviewed,
        actor: cko,
        payload: {
          page: id,
          revision: await revisionOf(id),
          verdict: 'current',
          note: '',
          supersededBy: null,
        },
      });
    }
    expect((await record()).map((d) => d.payload)).toEqual([
      {
        curator: cko,
        pages: [
          { page: pages[10], revision: await revisionOf(pages[10] as string) },
          { page: pages[11], revision: await revisionOf(pages[11] as string) },
        ],
      },
    ]);
  });
});

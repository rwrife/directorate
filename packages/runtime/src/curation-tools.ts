import {
  curatorOf,
  type OrgState,
  resolveCandidateRef,
  resolvePageRef,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  CURATION_BATCH_MAX,
  EVENT_TYPES,
  knowledgeRejectArgumentsSchema,
  PAGE_REVIEW_VERDICTS,
  parsePayload,
  wikiReviewArgumentsSchema,
} from '@directorate/shared';
import { checked } from './knowledge-tools.js';
import { argumentsError, type Tool } from './tool-types.js';

/**
 * The curator's tools (ADR-0026): `knowledge.reject` turns candidates down with a reason, and
 * `wiki.review` confirms a page is current or marks it superseded. The curator promotes candidates
 * with `wiki.write`, by writing a page that resolves them.
 */

export const KNOWLEDGE_REJECT: ToolSpec = {
  name: 'knowledge.reject',
  description:
    'Curator only: reject knowledge candidates (proposed pages, kcd_…, or answered questions, qst_…) that should not become pages, saying why. To promote candidates instead, write a page with wiki.write that resolves them.',
  parameters: {
    type: 'object',
    properties: {
      candidates: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: CURATION_BATCH_MAX,
        description: 'The candidates, by id.',
      },
      reason: {
        type: 'string',
        description: 'Why they will not become pages, for the record.',
        maxLength: 1000,
      },
    },
    required: ['candidates', 'reason'],
    additionalProperties: false,
  },
};

export const WIKI_REVIEW: ToolSpec = {
  name: 'wiki.review',
  description:
    'Curator only: confirm a wiki page is still current, which clears a stale mark, or mark it superseded by another page. Read it with wiki.read first. To correct a page, write a new revision with wiki.write instead.',
  parameters: {
    type: 'object',
    properties: {
      page: { type: 'string', description: 'The page ref or path.' },
      verdict: {
        type: 'string',
        enum: [...PAGE_REVIEW_VERDICTS],
        description: 'current, or superseded by another page.',
      },
      revision: {
        type: 'string',
        description: 'Optional: the revision you read, from wiki.read.',
      },
      superseded_by: {
        type: 'string',
        description: 'For superseded: the page that replaces it.',
      },
      note: { type: 'string', description: 'Optional: what you checked.', maxLength: 2000 },
    },
    required: ['page', 'verdict'],
    additionalProperties: false,
  },
};

export const knowledgeReject: Tool = {
  spec: KNOWLEDGE_REJECT,
  plan(raw, run) {
    const args = parsePayload(knowledgeRejectArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, knowledge } = run.model;
    const actor = run.agent.id as Actor;
    if (actor !== curatorOf(org)) return { error: notCurator(org, 'rejects candidates') };
    const candidates: string[] = [];
    for (const written of args.value.candidates) {
      const found = resolveCandidateRef(knowledge, written);
      if (!found.ok) return { error: found.reason };
      if (!candidates.includes(found.candidate.id)) candidates.push(found.candidate.id);
    }
    return checked(
      run,
      {
        type: EVENT_TYPES.knowledgeRejected,
        actor,
        payload: { candidates, reason: args.value.reason },
      },
      () => ({ rejected: candidates }),
    );
  },
};

export const wikiReview: Tool = {
  spec: WIKI_REVIEW,
  plan(raw, run) {
    const args = parsePayload(wikiReviewArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const a = args.value;
    const { org, knowledge } = run.model;
    const actor = run.agent.id as Actor;
    if (actor !== curatorOf(org)) return { error: notCurator(org, 'reviews pages') };
    const found = resolvePageRef(knowledge, a.page);
    if (!found.ok) return { error: found.reason };
    const { page } = found;
    if (page.status === 'archived') return { error: 'The page is archived' };
    if (a.revision) {
      const prefix = a.revision;
      const read =
        prefix.length >= 8 ? page.revisions.find((r) => r.entry.startsWith(prefix)) : undefined;
      if (!read) {
        return {
          error: `${page.id} has no revision "${a.revision}"; read it again with wiki.read`,
        };
      }
      if (read.entry !== page.revision) {
        return { error: `${page.id} changed since the revision you read; read it again` };
      }
    }
    let supersededBy: string | null = null;
    if (a.verdict === 'superseded') {
      if (!a.superseded_by) return { error: 'Name the page that replaces it as superseded_by' };
      const by = resolvePageRef(knowledge, a.superseded_by);
      if (!by.ok) return { error: by.reason };
      supersededBy = by.page.id;
    } else if (a.superseded_by) {
      return { error: 'superseded_by is only for the superseded verdict' };
    }
    return checked(
      run,
      {
        type: EVENT_TYPES.wikiPageReviewed,
        actor,
        subject: page.id,
        payload: {
          page: page.id,
          revision: page.revision,
          verdict: a.verdict,
          note: a.note ?? '',
          supersededBy,
        },
      },
      () => ({
        page: page.id,
        path: page.path,
        status: a.verdict === 'current' ? 'published' : 'superseded',
        ...(supersededBy ? { superseded_by: supersededBy } : {}),
      }),
    );
  },
};

export const CURATION_TOOLS: readonly Tool[] = [knowledgeReject, wikiReview];

function notCurator(org: OrgState, what: string): string {
  const curator = curatorOf(org);
  const handle = curator ? org.agents[curator]?.handle : undefined;
  return `Only the curator ${what}, and that is ${handle ? `@${handle}` : 'the Board'}`;
}

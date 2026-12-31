import {
  type CandidateRecord,
  knowledgeBatchDenial,
  type PageRecord,
  pagePathFor,
  resolveCandidateRef,
  resolvePageRef,
} from '@directorate/core';
import {
  type ActorRef,
  type ArchivePageRequest,
  type CandidateInfo,
  type createPageRequestSchema,
  EVENT_TYPES,
  type EventDraft,
  newId,
  PAGE_STATUSES,
  type PageDetail,
  type PageSummary,
  type RejectCandidatesRequest,
  type RevisePageRequest,
  type reviewPageRequestSchema,
  type SignedEvent,
  type WikiPageWrittenPayload,
} from '@directorate/shared';
import type { HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** The wiki and knowledge candidates as the Board sees and edits them (ADR-0026). */

type CreatePage = ReturnType<typeof createPageRequestSchema.parse>;
type ReviewPage = ReturnType<typeof reviewPageRequestSchema.parse>;

/** Pages by path; archived ones only when asked for with `status: 'all'` or `'archived'`. */
export function listPages(
  company: HostedCompany,
  filter: { status?: string | undefined } = {},
): PageSummary[] {
  const status = filter.status ?? 'current';
  const allowed: readonly string[] = ['current', 'all', ...PAGE_STATUSES];
  if (!allowed.includes(status)) {
    throw new ApiError('bad_request', `"status" must be one of: ${allowed.join(', ')}`);
  }
  return Object.values(company.runner.state.knowledge.pages)
    .filter((page) =>
      status === 'all'
        ? true
        : status === 'current'
          ? page.status !== 'archived'
          : page.status === status,
    )
    .sort((a, b) => (a.path < b.path ? -1 : 1))
    .map(pageSummary);
}

export function pageDetail(company: HostedCompany, ref: string): PageDetail {
  const page = findPage(company, ref);
  return {
    ...pageSummary(page),
    acl: page.acl,
    body: page.body,
    revision: page.revision,
    supersededBy: page.supersededBy,
    candidates: [...page.candidates],
    sources: [...page.sources],
    revisions: page.revisions.map((r) => ({
      version: r.version,
      revision: r.entry,
      by: actorRef(company, r.by),
      at: iso(r.at),
    })),
    createdBy: actorRef(company, page.createdBy),
    createdAt: iso(page.createdAt),
    reviewedAt: iso(page.reviewedAt),
  };
}

/** The Board publishes a new page, at a path made from its title. */
export async function createPage(
  company: HostedCompany,
  request: CreatePage,
): Promise<{ page: PageDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const payload: WikiPageWrittenPayload = {
    page: newId('pag'),
    base: null,
    path: pagePathFor(company.runner.state.knowledge, request.kind, request.title),
    ...request,
  };
  const events = await writeKnowledge(company, pageWritten(payload));
  return { page: pageDetail(company, payload.page), events };
}

/** The Board writes a new revision of a page it has read. */
export async function revisePage(
  company: HostedCompany,
  ref: string,
  request: RevisePageRequest,
): Promise<{ page: PageDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const page = findPage(company, ref);
  const payload: WikiPageWrittenPayload = {
    page: page.id,
    base: request.base,
    path: page.path,
    kind: page.kind,
    title: request.title ?? page.title,
    department: request.department === undefined ? page.department : request.department,
    acl: request.acl === undefined ? page.acl : request.acl,
    body: request.body ?? page.body,
    sources: request.sources ?? [],
    resolves: request.resolves ?? [],
  };
  const unchanged =
    payload.title === page.title &&
    payload.department === page.department &&
    JSON.stringify(payload.acl) === JSON.stringify(page.acl) &&
    payload.body === page.body &&
    payload.sources.length === 0 &&
    payload.resolves.length === 0;
  if (unchanged) throw new ApiError('bad_request', 'Nothing to change');
  const events = await writeKnowledge(company, pageWritten(payload));
  return { page: pageDetail(company, page.id), events };
}

/** The Board archives a page: it leaves search and the wiki folder, and stays in the history. */
export async function archivePage(
  company: HostedCompany,
  ref: string,
  request: ArchivePageRequest,
): Promise<{ page: PageDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const page = findPage(company, ref);
  if (page.status === 'archived') throw new ApiError('conflict', 'The page is already archived');
  const events = await writeKnowledge(company, {
    type: EVENT_TYPES.wikiPageArchived,
    actor: 'board',
    subject: page.id,
    payload: { page: page.id, revision: page.revision, reason: request.reason },
  });
  return { page: pageDetail(company, page.id), events };
}

/**
 * The Board confirms a page is current, which clears a stale mark, or marks it superseded by
 * another. It reviews the current revision unless the request names the one it read.
 */
export async function reviewPage(
  company: HostedCompany,
  ref: string,
  request: ReviewPage,
): Promise<{ page: PageDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const page = findPage(company, ref);
  if (page.status === 'archived') throw new ApiError('conflict', 'The page is archived');
  const revision = request.revision ?? page.revision;
  if (revision !== page.revision) {
    throw new ApiError(
      'conflict',
      page.revisions.some((r) => r.entry === revision)
        ? 'The page changed since you read it'
        : `The page has no revision ${revision}`,
    );
  }
  let supersededBy: string | null = null;
  if (request.supersededBy !== undefined) {
    const by = resolvePageRef(company.runner.state.knowledge, request.supersededBy);
    if (!by.ok) throw new ApiError('bad_request', by.reason);
    supersededBy = by.page.id;
  }
  const events = await writeKnowledge(company, {
    type: EVENT_TYPES.wikiPageReviewed,
    actor: 'board',
    subject: page.id,
    payload: {
      page: page.id,
      revision,
      verdict: request.verdict,
      note: request.note,
      supersededBy,
    },
  });
  return { page: pageDetail(company, page.id), events };
}

/** The Board rejects candidates, by id or prefix, so they never become pages. */
export async function rejectCandidates(
  company: HostedCompany,
  request: RejectCandidatesRequest,
): Promise<{ candidates: CandidateInfo[]; events: SignedEvent[] }> {
  await company.runner.idle();
  const ids: string[] = [];
  for (const ref of request.candidates) {
    const found = resolveCandidateRef(company.runner.state.knowledge, ref);
    if (!found.ok) {
      throw new ApiError(
        found.reason.includes('matches') ? 'bad_request' : 'not_found',
        found.reason,
      );
    }
    if (!ids.includes(found.candidate.id)) ids.push(found.candidate.id);
  }
  const events = await writeKnowledge(company, {
    type: EVENT_TYPES.knowledgeRejected,
    actor: 'board',
    payload: { candidates: ids, reason: request.reason },
  });
  const { candidates } = company.runner.state.knowledge;
  return {
    candidates: ids.map((id) => candidateInfo(company, candidates[id] as CandidateRecord)),
    events,
  };
}

/** Candidates, oldest first: pending ones unless `status` is `promoted`, `rejected` or `all`. */
export function listCandidates(
  company: HostedCompany,
  filter: { status?: string | undefined } = {},
): CandidateInfo[] {
  const status = filter.status ?? 'pending';
  const allowed: readonly string[] = ['pending', 'promoted', 'rejected', 'all'];
  if (!allowed.includes(status)) {
    throw new ApiError('bad_request', `"status" must be one of: ${allowed.join(', ')}`);
  }
  return Object.values(company.runner.state.knowledge.candidates)
    .filter((c) => status === 'all' || c.status === status)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .map((c) => candidateInfo(company, c));
}

/** Finds a page by id, a unique prefix of its id, or its path. */
export function findPage(company: HostedCompany, ref: string): PageRecord {
  const found = resolvePageRef(company.runner.state.knowledge, ref);
  if (found.ok) return found.page;
  if (found.ambiguous) throw new ApiError('bad_request', found.reason);
  throw new ApiError('not_found', `No page "${ref}" in ${company.slug}`);
}

/** The Board's revision, made against the revision it names (it has no `baseHash`). */
function pageWritten(payload: WikiPageWrittenPayload): EventDraft {
  const { baseHash: _none, ...written } = payload;
  return {
    type: EVENT_TYPES.wikiPageWritten,
    actor: 'board',
    subject: payload.page,
    payload: written,
  };
}

/** Checks a Board entry against the knowledge rules, then records it. */
async function writeKnowledge(company: HostedCompany, draft: EventDraft): Promise<SignedEvent[]> {
  const model = company.runner.state;
  const denied = knowledgeBatchDenial(model, model.knowledge, [draft], {
    office: company.ledger.officeId,
    ts: Date.now(),
  });
  if (denied) throw new ApiError('conflict', denied);
  const events = await company.ledger.append(draft);
  await company.runner.idle();
  // So the page's file is written and committed when the Board's request returns.
  await company.wiki.flush();
  const id = events[0]?.id;
  const rejected = company.runner.state.rejected.find((r) => r.id === id);
  if (rejected) {
    throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
  }
  return events;
}

function pageSummary(page: PageRecord): PageSummary {
  return {
    id: page.id,
    path: page.path,
    title: page.title,
    kind: page.kind,
    department: page.department,
    status: page.status,
    version: page.version,
    restricted: page.acl !== null,
    updatedAt: iso(page.updatedAt),
  };
}

function candidateInfo(company: HostedCompany, c: CandidateRecord): CandidateInfo {
  return {
    id: c.id,
    source: c.source,
    status: c.status,
    proposedBy: actorRef(company, c.proposedBy),
    page: c.page,
    title: c.title,
    kind: c.kind,
    department: c.department,
    acl: c.acl,
    body: c.body,
    sources: [...c.sources],
    requestedAt: c.requested ? iso(c.requested.at) : null,
    resolution: c.resolution
      ? {
          by: actorRef(company, c.resolution.by),
          page: c.resolution.page,
          reason: c.resolution.reason,
          at: iso(c.resolution.at),
        }
      : null,
    at: iso(c.at),
  };
}

function actorRef(company: HostedCompany, actor: string): ActorRef {
  const handle = company.runner.state.org.agents[actor]?.handle;
  return { id: actor, name: handle ? `@${handle}` : actor };
}

const iso = (ts: number): string => new Date(ts).toISOString();

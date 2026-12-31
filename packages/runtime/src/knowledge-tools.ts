import {
  aclAudience,
  actorName,
  type CandidateRecord,
  type CompanyModel,
  candidateAudience,
  canSee,
  canSeeRef,
  curatorOf,
  knowledgeBatchDenial,
  type PageRecord,
  pagePathFor,
  pageRevisionConflict,
  pageSections,
  pageSectionText,
  resolveCandidateRef,
  resolvePageRef,
  resolveRef,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type JsonValue,
  KNOWLEDGE_SEARCH_TOOL_MAX,
  knowledgeSearchArgumentsSchema,
  newId,
  PAGE_BODY_MAX,
  PAGE_KINDS,
  type PageAcl,
  parsePayload,
  REFS_MAX,
  refKind,
  wikiReadArgumentsSchema,
  wikiWriteArgumentsSchema,
} from '@directorate/shared';
import { SHORT_ID } from './context.js';
import { argumentsError, type Tool, type ToolPlan, type ToolRun } from './tool-types.js';

/**
 * The knowledge tools for reading and writing (ADR-0026): `knowledge.search`, `wiki.read` and
 * `wiki.write`. Agents see only what they may read; the curator publishes pages, and everyone else
 * proposes them for the curator to review.
 */

/** Results `knowledge.search` returns unless asked for more. */
const SEARCH_RESULTS = 5;
/** The most of a page `wiki.read` returns at once; longer pages are read by section. */
export const READ_MAX = 16_000;
const RESTRICTED = 'a restricted item';

export const KNOWLEDGE_SEARCH: ToolSpec = {
  name: 'knowledge.search',
  description:
    'Search what the company knows that you may read: wiki pages, answered questions, goals, initiatives, tasks and recent messages. Search before asking a colleague. Returns refs to cite, titles and snippets, best first.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What you want to know, in words.', maxLength: 500 },
      limit: {
        type: 'integer',
        description: `Optional: how many results, ${SEARCH_RESULTS} by default.`,
        minimum: 1,
        maximum: KNOWLEDGE_SEARCH_TOOL_MAX,
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

export const WIKI_READ: ToolSpec = {
  name: 'wiki.read',
  description:
    'Read a wiki page in full, with the revision to name as base when you revise it. Give its ref (pag_…, optionally #section, as search returns it) or its path (wiki/faq/….md). The curator also reads candidates (kcd_…) this way.',
  parameters: {
    type: 'object',
    properties: {
      ref: { type: 'string', description: 'A page ref or path, or a candidate id.' },
    },
    required: ['ref'],
    additionalProperties: false,
  },
};

export const WIKI_WRITE: ToolSpec = {
  name: 'wiki.write',
  description:
    'Write a wiki page, or a new revision of one. The curator publishes it; anyone else proposes it, and the curator reviews the proposal. For a new page, give title, kind and body. To revise a page, give it with the revision you read as base (wiki.read shows it); fields you leave out keep their values.',
  parameters: {
    type: 'object',
    properties: {
      page: {
        type: 'string',
        description:
          'To revise a page: its ref or path. Leave it out for a new page; a new page gets its path from its kind and title.',
      },
      base: {
        type: 'string',
        description: 'To revise a page: the revision you read, from wiki.read.',
      },
      title: { type: 'string', maxLength: 200 },
      kind: {
        type: 'string',
        enum: [...PAGE_KINDS],
        description: 'For a new page: what kind of page it is. It cannot change.',
      },
      body: { type: 'string', description: 'The page, in Markdown.', maxLength: PAGE_BODY_MAX },
      department: {
        type: 'string',
        description: 'Optional: the department it belongs to, as "#department", or "none".',
      },
      readers: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional: who may read it, as "@handle", "#department" or "directors". Leave it out to keep it open to everyone, or give [] to open a restricted page.',
      },
      sources: {
        type: 'array',
        items: { type: 'string' },
        maxItems: REFS_MAX,
        description: 'Refs it draws on: pages, questions, goals, initiatives, tasks or messages.',
      },
      resolves: {
        type: 'array',
        items: { type: 'string' },
        maxItems: REFS_MAX,
        description: 'Curator only: the candidates this page promotes.',
      },
    },
    additionalProperties: false,
  },
};

export const knowledgeSearch: Tool = {
  spec: KNOWLEDGE_SEARCH,
  searches(raw) {
    const args = parsePayload(knowledgeSearchArgumentsSchema, raw);
    return args.ok ? args.value.query : null;
  },
  plan(raw, run) {
    const args = parsePayload(knowledgeSearchArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const hits = run.search.search(run.model, {
      viewer: run.agent.id as Actor,
      query: args.value.query,
      limit: args.value.limit ?? SEARCH_RESULTS,
    });
    return read(() => ({
      results: hits.map((hit) => ({
        ref: displayRef(hit.ref),
        source: hit.source,
        title: hit.title,
        snippet: hit.snippet,
        updated: day(hit.updatedAt),
        ...(hit.stale ? { stale: true } : {}),
      })),
      ...(hits.length === 0
        ? { note: 'Nothing you may read matched. Try other words, or ask a colleague.' }
        : {}),
    }));
  },
};

export const wikiRead: Tool = {
  spec: WIKI_READ,
  plan(raw, run) {
    const args = parsePayload(wikiReadArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { ref } = args.value;
    const viewer = run.agent.id as Actor;
    if (ref.startsWith('kcd_')) return readCandidate(run, ref);
    const kind = refKind(ref);
    if (kind && kind !== 'page') {
      return {
        error: `${displayRef(ref)} is not a page; wiki.read reads wiki pages and candidates`,
      };
    }
    const found = resolvePageRef(run.model.knowledge, ref);
    if (!found.ok) return { error: found.reason };
    const { page, section } = found;
    const { org } = run.model;
    if (!canSee(org, viewer, aclAudience(org, page.acl))) {
      return { error: `${ref} is ${RESTRICTED} you may not read` };
    }
    const sections = pageSections(page.body).filter((s) => s.anchor !== null);
    let text = page.body;
    if (section) {
      const match = pageSectionText(page.body, section);
      if (match === null) {
        const anchors = sections.map((s) => `#${s.anchor}`).join(', ');
        return {
          error: `${page.id} has no section #${section}${anchors ? `; its sections are ${anchors}` : ''}`,
        };
      }
      text = match;
    }
    const truncated = text.length > READ_MAX;
    const last = page.revisions.at(-1);
    return read(() => ({
      page: page.id,
      path: page.path,
      title: page.title,
      kind: page.kind,
      status: page.status,
      ...(page.supersededBy ? { superseded_by: page.supersededBy } : {}),
      version: page.version,
      revision: page.revision,
      department: page.department,
      readers: page.acl?.read ?? 'everyone',
      updated: day(page.updatedAt),
      updated_by: last ? actorName(org, last.by) : null,
      ...sourcesFor(run.model, viewer, page.sources),
      ...(sections.length > 1 && !section
        ? {
            sections: sections.map((s) => ({
              ref: `${page.id}#${s.anchor}`,
              title: s.headings.join(' › '),
            })),
          }
        : {}),
      ...(section ? { section } : {}),
      body: truncated ? text.slice(0, READ_MAX) : text,
      ...(truncated
        ? {
            note: `This is the first ${READ_MAX} of ${text.length} characters; read the rest by section.`,
          }
        : {}),
    }));
  },
};

/** The curator reads any candidate; an agent reads the ones it proposed. */
function readCandidate(run: ToolRun, ref: string): ToolPlan {
  const { org, knowledge } = run.model;
  const viewer = run.agent.id as Actor;
  const found = resolveCandidateRef(knowledge, ref);
  if (!found.ok) return { error: found.reason };
  const candidate: CandidateRecord = found.candidate;
  if (viewer !== curatorOf(org) && candidate.proposedBy !== viewer) {
    return { error: 'Only the curator reads candidates others proposed' };
  }
  if (!canSee(org, viewer, candidateAudience(org, knowledge, candidate))) {
    return { error: `${ref} is ${RESTRICTED} you may not read` };
  }
  const page = candidate.page ? knowledge.pages[candidate.page] : undefined;
  return read(() => ({
    candidate: candidate.id,
    status: candidate.status,
    proposed_by: actorName(org, candidate.proposedBy),
    proposed: day(candidate.at),
    page: candidate.page,
    ...(page
      ? {
          base: candidate.base,
          current_revision: page.revision,
          ...(candidate.base !== page.revision
            ? { note: 'The page has changed since this was written; read it before promoting.' }
            : {}),
        }
      : {}),
    title: candidate.title,
    kind: candidate.kind,
    department: candidate.department,
    readers: candidate.acl?.read ?? 'everyone',
    ...sourcesFor(run.model, viewer, candidate.sources),
    body: candidate.body,
  }));
}

export const wikiWrite: Tool = {
  spec: WIKI_WRITE,
  plan(raw, run) {
    const args = parsePayload(wikiWriteArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const a = args.value;
    const { model } = run;
    const { org, knowledge } = model;
    const actor = run.agent.id as Actor;
    const curator = curatorOf(org);

    let page: PageRecord | null = null;
    let base: string | null = null;
    /** The snapshot the agent read, so changes made since merge with its revision (ADR-0032). */
    let baseHash: string | undefined;
    // A path that names no page yet, given without a base, is written as a new page.
    const found = a.page ? resolvePageRef(knowledge, a.page) : null;
    if (found && !found.ok && (a.base || found.ambiguous || !/^wiki\//i.test(a.page ?? ''))) {
      return { error: found.reason };
    }
    if (found?.ok) {
      page = found.page;
      if (!canSee(org, actor, aclAudience(org, page.acl))) {
        return { error: `${a.page} is ${RESTRICTED} you may not read` };
      }
      if (page.status === 'archived') return { error: 'The page is archived' };
      if (!a.base) {
        return { error: 'Name the revision you read as base; wiki.read shows it' };
      }
      const prefix = a.base;
      const revision =
        prefix.length >= 8 ? page.revisions.find((r) => r.entry.startsWith(prefix)) : undefined;
      if (!revision) {
        return { error: `${page.id} has no revision "${a.base}"; read it again with wiki.read` };
      }
      base = revision.entry;
      baseHash = revision.snapshot;
      if (a.kind && a.kind !== page.kind) return { error: "A page's kind cannot change" };
    } else {
      if (a.base && !a.page) return { error: 'A base is for revising a page; name the page too' };
      const missing = (['title', 'kind', 'body'] as const).filter((key) => !a[key]);
      if (missing.length > 0) return { error: `A new page needs ${missing.join(', ')}` };
    }

    const department =
      a.department === undefined || a.department === null
        ? (page?.department ?? null)
        : a.department === '' || a.department === 'none'
          ? null
          : a.department;
    const acl: PageAcl | null =
      a.readers === undefined || a.readers === null
        ? (page?.acl ?? null)
        : a.readers.length === 0
          ? null
          : { read: [...new Set(a.readers)] };
    const sources: string[] = [];
    for (const written of a.sources ?? []) {
      const resolved = resolveRef(model, actor, written);
      if (!resolved.ok) return { error: resolved.reason };
      if (!sources.includes(resolved.ref)) sources.push(resolved.ref);
    }
    const resolves: string[] = [];
    if ((a.resolves ?? []).length > 0 && actor !== curator) {
      return { error: 'Only the curator resolves candidates; leave resolves out' };
    }
    for (const written of a.resolves ?? []) {
      const resolved = resolveCandidateRef(knowledge, written);
      if (!resolved.ok) return { error: resolved.reason };
      if (!resolves.includes(resolved.candidate.id)) resolves.push(resolved.candidate.id);
    }
    const content = {
      title: a.title ?? page?.title ?? '',
      kind: page?.kind ?? a.kind ?? 'note',
      department,
      acl,
      body: a.body ?? page?.body ?? '',
    };
    if (
      page &&
      content.title === page.title &&
      content.department === page.department &&
      JSON.stringify(content.acl) === JSON.stringify(page.acl) &&
      content.body === page.body &&
      sources.length === 0 &&
      resolves.length === 0
    ) {
      return { error: 'Nothing to change' };
    }

    if (actor === curator) {
      const id = page?.id ?? newId('pag', run.ids);
      const path = page?.path ?? pagePathFor(knowledge, content.kind, content.title);
      const conflict = pageRevisionConflict(knowledge, {
        page: id,
        baseHash,
        ...content,
        resolves,
      });
      if (conflict) {
        return {
          error: `The page changed since you read it, and your change does not merge: ${conflict.charAt(0).toLowerCase()}${conflict.slice(1)}. Read it again with wiki.read`,
        };
      }
      return checked(
        run,
        {
          type: EVENT_TYPES.wikiPageWritten,
          actor,
          subject: id,
          payload: {
            page: id,
            base,
            ...(baseHash === undefined ? {} : { baseHash }),
            path,
            ...content,
            sources,
            resolves,
          },
        },
        (_events, after) => {
          const written = after.knowledge.pages[id];
          return {
            page: id,
            path,
            status: 'published',
            version: written?.version ?? null,
            revision: written?.revision ?? null,
            ...(page && base !== page.revision
              ? { note: 'The page had changed since you read it; your change was merged with it.' }
              : {}),
          };
        },
      );
    }
    const candidate = newId('kcd', run.ids);
    const reviewer = curator ? `@${org.agents[curator]?.handle ?? curator}` : 'the Board';
    return checked(
      run,
      {
        type: EVENT_TYPES.knowledgeCandidateProposed,
        actor,
        subject: candidate,
        payload: { candidate, page: page?.id ?? null, base, ...content, sources },
      },
      () => ({
        candidate,
        status: 'proposed',
        ...(page ? { page: page.id } : {}),
        note: `Only the curator publishes pages; ${reviewer} will review this proposal.`,
      }),
    );
  },
};

export const KNOWLEDGE_TOOLS: readonly Tool[] = [knowledgeSearch, wikiRead, wikiWrite];

/** A tool that writes nothing and tells the model what it found. */
function read(reply: () => { readonly [key: string]: JsonValue }): ToolPlan {
  return { drafts: [], reply };
}

/** Refuses the call if its entry would be rejected; otherwise plans to write it. */
export function checked(
  run: ToolRun,
  draft: EventDraft,
  reply: Extract<ToolPlan, { drafts: unknown }>['reply'],
): ToolPlan {
  const denied = knowledgeBatchDenial(run.model, run.model.knowledge, [draft], {
    office: run.office,
    ts: run.now,
  });
  if (!denied) return { drafts: [draft], reply };
  return denied.startsWith('Invalid payload') ? argumentsError(denied) : { error: denied };
}

/** Refs as the model sees them: messages by the short id the context shows. */
export function displayRef(ref: string): string {
  return refKind(ref) === 'message' ? ref.slice(0, SHORT_ID) : ref;
}

/** Sources rendered for the viewer: those it may not read are only "a restricted item". */
function sourcesFor(
  model: CompanyModel,
  viewer: Actor,
  sources: readonly string[],
): { sources?: string[] } {
  if (sources.length === 0) return {};
  return {
    sources: sources.map((ref) => (canSeeRef(model, viewer, ref) ? displayRef(ref) : RESTRICTED)),
  };
}

const day = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

import { z } from 'zod';
import { HANDLE_REGEX } from './company-files.js';
import { EVENT_ID_REGEX } from './events.js';
import { SHA256_HEX_REGEX } from './file-events.js';
import { AGENT_ID_REGEX } from './ids.js';

/**
 * Knowledge in the ledger (ADR-0026): wiki pages and their revisions, knowledge candidates,
 * questions and their answers, and what the system records about them.
 */

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
export const PAGE_ID_REGEX = new RegExp(`^pag_${ULID}$`);
export const CANDIDATE_ID_REGEX = new RegExp(`^kcd_${ULID}$`);
export const QUESTION_ID_REGEX = new RegExp(`^qst_${ULID}$`);

/**
 * What answers and pages cite and search returns: a page (optionally one section of it), a
 * question, a goal, initiative or task, or a message (its full entry id).
 */
export const REF_REGEX = new RegExp(
  `^(?:pag_${ULID}(?:#[a-z0-9]+(?:-[a-z0-9]+)*)?|qst_${ULID}|(?:gol|ini|tsk)_${ULID}|[0-9a-f]{64})$`,
);

export type RefKind = 'page' | 'question' | 'goal' | 'initiative' | 'task' | 'message';

/** What a ref names, or null if it is not a ref. */
export function refKind(ref: string): RefKind | null {
  if (!REF_REGEX.test(ref)) return null;
  switch (ref.slice(0, 4)) {
    case 'pag_':
      return 'page';
    case 'qst_':
      return 'question';
    case 'gol_':
      return 'goal';
    case 'ini_':
      return 'initiative';
    case 'tsk_':
      return 'task';
    default:
      return 'message';
  }
}

/** A page ref without its section: the page id. */
export const refItem = (ref: string): string => ref.split('#')[0] as string;

export const PAGE_KINDS = ['faq', 'decision', 'playbook', 'memo', 'meeting', 'note'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

/** The `wiki/` folder each kind of page lives in. */
export const PAGE_FOLDERS: Readonly<Record<PageKind, string>> = {
  faq: 'faq',
  decision: 'decisions',
  playbook: 'playbooks',
  memo: 'memos',
  meeting: 'meetings',
  note: 'notes',
};

export const PAGE_STATUSES = ['published', 'stale', 'superseded', 'archived'] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];

export const PAGE_REVIEW_VERDICTS = ['current', 'superseded'] as const;
export type PageReviewVerdict = (typeof PAGE_REVIEW_VERDICTS)[number];

export const PAGE_BODY_MAX = 50_000;
export const QUESTION_BODY_MAX = 4000;
export const ANSWER_BODY_MAX = 8000;
/** Refs one entry may cite or draw on. */
export const REFS_MAX = 20;
/** Search hits a question records. */
export const KB_HITS_MAX = 10;
/** Principals in one page ACL. */
export const ACL_MAX = 20;
/** Candidates one review request or rejection may name, and pages one stale mark may name. */
export const CURATION_BATCH_MAX = 10;
/** How deep a chain of questions asked while answering others may go (ADR-0026). */
export const QUESTION_DEPTH_MAX = 3;
/** Open questions one agent may have at a time. */
export const OPEN_QUESTIONS_MAX = 5;
/** Agents a question may be routed to at once. */
export const QUESTION_ROUTES_MAX = 5;

/** A page path: `wiki/<folder>/<slug>.md`, all lowercase. */
export const PAGE_PATH_REGEX = new RegExp(
  `^wiki/(?:${Object.values(PAGE_FOLDERS).join('|')})/[a-z0-9]+(?:-[a-z0-9]+)*\\.md$`,
);

/** The folder a page path is in, for checking it against the page's kind. */
export const pathFolder = (path: string): string => path.split('/')[1] ?? '';

/** Who may read a restricted page: `@handle`, `#department` or `directors`. */
export const ACL_PRINCIPAL_REGEX =
  /^(?:@[a-z][a-z0-9]*(?:-[a-z0-9]+)*|#[a-z][a-z0-9]*(?:-[a-z0-9]+)*|directors)$/;

const eventId = z.string().regex(EVENT_ID_REGEX, 'Expected an entry id');
const agentId = z.string().regex(AGENT_ID_REGEX, 'Expected an agent id');
const pageId = z.string().regex(PAGE_ID_REGEX, 'Expected a page id');
const candidateId = z.string().regex(CANDIDATE_ID_REGEX, 'Expected a candidate id');
const questionId = z.string().regex(QUESTION_ID_REGEX, 'Expected a question id');
const department = z
  .string()
  .max(64)
  .regex(HANDLE_REGEX, 'Use lowercase letters, digits and single hyphens');
const ref = z.string().regex(REF_REGEX, 'Expected a ref: a page, question, work item or message');
const title = z.string().trim().min(1).max(200);
const text = (max: number) => z.string().trim().min(1).max(max);
const unique = <T extends z.ZodType<string>>(item: T, max: number, what: string) =>
  z
    .array(item)
    .max(max)
    .refine((items) => new Set(items).size === items.length, `${what} must be unique`);

/** Who may read a restricted page. A page without one is open to the whole company. */
export const pageAclSchema = z.strictObject({
  read: unique(
    z.string().regex(ACL_PRINCIPAL_REGEX, 'Expected @handle, #department or directors'),
    ACL_MAX,
    'Readers',
  ).min(1, 'Name at least one reader, or give no ACL'),
});
export type PageAcl = z.infer<typeof pageAclSchema>;

const pagePath = z.string().regex(PAGE_PATH_REGEX, 'Expected wiki/<folder>/<slug>.md');

/** A candidate: one proposed page (`kcd_`) or an answered question (`qst_`). */
const candidateRef = z.union([candidateId, questionId]);

const pageContent = {
  title,
  kind: z.enum(PAGE_KINDS),
  department: department.nullable(),
  acl: pageAclSchema.nullable(),
  body: text(PAGE_BODY_MAX),
  /** The refs the page draws on. */
  sources: unique(ref, REFS_MAX, 'Sources'),
};

/** The fields a page is written with, for requests that write pages. */
export const pageFieldSchemas = {
  ...pageContent,
  /** Candidates a revision promotes. */
  resolves: unique(candidateRef, REFS_MAX, 'Candidates'),
};

/**
 * The frontmatter of a page file in `wiki/` that a person may edit: the title, department and
 * ACL. Every other key is written by Directorate and ignored when the file is read back.
 */
export const pageFileFrontmatterSchema = z.looseObject({
  title: pageContent.title.optional(),
  department: pageContent.department.optional(),
  acl: pageContent.acl.optional(),
});
export type PageFileFrontmatter = z.infer<typeof pageFileFrontmatterSchema>;

export const wikiPageWrittenPayloadSchema = z
  .strictObject({
    page: pageId,
    /** The revision the writer read: the entry that wrote it. Null for a new page. */
    base: eventId.nullable(),
    /**
     * The snapshot the writer read: the hash of the page's title, kind, department, readers and
     * body (protocol 4, ADR-0032). A revision with one merges with changes made since; one without,
     * from an earlier release, applies only to the revision it names.
     */
    baseHash: z.string().regex(SHA256_HEX_REGEX, 'Expected a SHA-256 hash').optional(),
    path: pagePath,
    ...pageContent,
    resolves: pageFieldSchemas.resolves,
  })
  .refine((p) => pathFolder(p.path) === PAGE_FOLDERS[p.kind], {
    message: 'The path must be in the folder for its kind',
    path: ['path'],
  })
  .refine((p) => p.base !== null || p.baseHash === undefined, {
    message: 'A new page has no base to name',
    path: ['baseHash'],
  });
export type WikiPageWrittenPayload = z.infer<typeof wikiPageWrittenPayloadSchema>;

export const wikiPageReviewedPayloadSchema = z
  .strictObject({
    page: pageId,
    /** The revision reviewed. */
    revision: eventId,
    verdict: z.enum(PAGE_REVIEW_VERDICTS),
    note: z.string().trim().max(2000),
    supersededBy: pageId.nullable(),
  })
  .refine((p) => (p.verdict === 'superseded') === (p.supersededBy !== null), {
    message: 'A superseded page names the page that supersedes it, and only then',
    path: ['supersededBy'],
  });
export type WikiPageReviewedPayload = z.infer<typeof wikiPageReviewedPayloadSchema>;

export const wikiPageArchivedPayloadSchema = z.strictObject({
  page: pageId,
  revision: eventId,
  reason: text(1000),
});
export type WikiPageArchivedPayload = z.infer<typeof wikiPageArchivedPayloadSchema>;

export const knowledgeCandidateProposedPayloadSchema = z
  .strictObject({
    candidate: candidateId,
    /** The page it would change, or null for a new page. */
    page: pageId.nullable(),
    /** The revision of that page it was written against. */
    base: eventId.nullable(),
    ...pageContent,
  })
  .refine((p) => (p.page === null) === (p.base === null), {
    message: 'A change to a page names the revision it was written against, and only then',
    path: ['base'],
  });
export type KnowledgeCandidateProposedPayload = z.infer<
  typeof knowledgeCandidateProposedPayloadSchema
>;

export const knowledgeRejectedPayloadSchema = z.strictObject({
  candidates: unique(candidateRef, CURATION_BATCH_MAX, 'Candidates').min(1),
  reason: text(1000),
});
export type KnowledgeRejectedPayload = z.infer<typeof knowledgeRejectedPayloadSchema>;

export const knowledgeReviewRequestedPayloadSchema = z.strictObject({
  curator: agentId,
  candidates: unique(candidateRef, CURATION_BATCH_MAX, 'Candidates').min(1),
});
export type KnowledgeReviewRequestedPayload = z.infer<typeof knowledgeReviewRequestedPayloadSchema>;

export const knowledgeMarkedStalePayloadSchema = z.strictObject({
  curator: agentId,
  pages: z
    .array(z.strictObject({ page: pageId, revision: eventId }))
    .min(1)
    .max(CURATION_BATCH_MAX)
    .refine((pages) => new Set(pages.map((p) => p.page)).size === pages.length, {
      message: 'Pages must be unique',
    }),
});
export type KnowledgeMarkedStalePayload = z.infer<typeof knowledgeMarkedStalePayloadSchema>;

/** Whom a question was asked of. */
export const questionTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agent'), agent: agentId }),
  z.strictObject({ kind: z.literal('department'), department }),
  z.strictObject({ kind: z.literal('experts') }),
]);
export type QuestionTarget = z.infer<typeof questionTargetSchema>;

const routeTarget = z.union([z.literal('board'), agentId]);

export const questionAskedPayloadSchema = z.strictObject({
  question: questionId,
  body: text(QUESTION_BODY_MAX),
  to: questionTargetSchema,
  /** Whom the asking office routed it to (ADR-0026); `board` when nobody else could take it. */
  routedTo: unique(routeTarget, QUESTION_ROUTES_MAX, 'Routes').min(1),
  /** What the knowledge base returned for it when it was asked. */
  kbHits: unique(ref, KB_HITS_MAX, 'Hits'),
  /** 1, or one more than the question being answered when it was asked. */
  depth: z.int().min(1).max(QUESTION_DEPTH_MAX),
  inReplyTo: questionId.nullable(),
});
export type QuestionAskedPayload = z.infer<typeof questionAskedPayloadSchema>;

export const questionAnsweredPayloadSchema = z.strictObject({
  question: questionId,
  body: text(ANSWER_BODY_MAX),
  citations: unique(ref, REFS_MAX, 'Citations'),
});
export type QuestionAnsweredPayload = z.infer<typeof questionAnsweredPayloadSchema>;

export const questionEscalatedPayloadSchema = z.strictObject({
  question: questionId,
  to: routeTarget,
  level: z.int().min(1).max(10),
});
export type QuestionEscalatedPayload = z.infer<typeof questionEscalatedPayloadSchema>;

/** Results the `knowledge.search` tool returns at most. */
export const KNOWLEDGE_SEARCH_TOOL_MAX = 10;

const writtenRef = z.string().trim().min(1).max(300);

/** Arguments of the `knowledge.search` tool. Unknown keys are ignored: models add them. */
export const knowledgeSearchArgumentsSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(KNOWLEDGE_SEARCH_TOOL_MAX).nullish(),
});
export type KnowledgeSearchArguments = z.infer<typeof knowledgeSearchArgumentsSchema>;

/** Arguments of the `wiki.read` tool: a page (id, prefix or path, optionally `#section`) or a candidate. */
export const wikiReadArgumentsSchema = z.object({ ref: writtenRef });
export type WikiReadArguments = z.infer<typeof wikiReadArgumentsSchema>;

/**
 * Arguments of the `wiki.write` tool: a new page, or a revision of `page` naming the revision read
 * as `base`, where fields left out keep their values.
 */
export const wikiWriteArgumentsSchema = z.object({
  page: writtenRef.nullish(),
  base: z.string().trim().toLowerCase().min(1).max(64).nullish(),
  title: title.nullish(),
  kind: z.enum(PAGE_KINDS).nullish(),
  /** A department, with or without `#`, or `none`. */
  department: z
    .string()
    .trim()
    .toLowerCase()
    .transform((d) => d.replace(/^#/, ''))
    .nullish(),
  /** Who may read it; empty for everyone. */
  readers: z.array(z.string().trim().toLowerCase()).max(ACL_MAX).nullish(),
  body: text(PAGE_BODY_MAX).nullish(),
  sources: z.array(writtenRef).max(REFS_MAX).nullish(),
  resolves: z.array(writtenRef).max(REFS_MAX).nullish(),
});
export type WikiWriteArguments = z.infer<typeof wikiWriteArgumentsSchema>;

/**
 * Arguments of the `knowledge.ask` tool: `to` is `@handle` for a direct question, `#department` for
 * its ask board, or left out for the expert directory.
 */
export const knowledgeAskArgumentsSchema = z.object({
  question: text(QUESTION_BODY_MAX),
  to: z.string().trim().toLowerCase().max(100).nullish(),
});
export type KnowledgeAskArguments = z.infer<typeof knowledgeAskArgumentsSchema>;

/** Arguments of the `knowledge.reject` tool: candidates by id or prefix, and why. */
export const knowledgeRejectArgumentsSchema = z.object({
  candidates: z.array(writtenRef).min(1).max(CURATION_BATCH_MAX),
  reason: text(1000),
});
export type KnowledgeRejectArguments = z.infer<typeof knowledgeRejectArgumentsSchema>;

/**
 * Arguments of the `wiki.review` tool: a page confirmed `current`, or `superseded` by another, on
 * the revision read (the current one if left out).
 */
export const wikiReviewArgumentsSchema = z.object({
  page: writtenRef,
  verdict: z.enum(PAGE_REVIEW_VERDICTS),
  revision: z.string().trim().toLowerCase().min(1).max(64).nullish(),
  superseded_by: writtenRef.nullish(),
  note: z.string().trim().max(2000).nullish(),
});
export type WikiReviewArguments = z.infer<typeof wikiReviewArgumentsSchema>;

/** Arguments of the `knowledge.answer` tool. */
export const knowledgeAnswerArgumentsSchema = z.object({
  question: writtenRef,
  answer: text(ANSWER_BODY_MAX),
  citations: z.array(writtenRef).max(REFS_MAX).nullish(),
});
export type KnowledgeAnswerArguments = z.infer<typeof knowledgeAnswerArgumentsSchema>;

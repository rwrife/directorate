import {
  type Actor,
  agentSleptPayloadSchema,
  type ConflictKeep,
  conflictEscalatedPayloadSchema,
  conflictResolvedPayloadSchema,
  EVENT_TYPES,
  type EventDraft,
  goalSignedOffPayloadSchema,
  knowledgeCandidateProposedPayloadSchema,
  knowledgeMarkedStalePayloadSchema,
  knowledgeRejectedPayloadSchema,
  knowledgeReviewRequestedPayloadSchema,
  OPEN_QUESTIONS_MAX,
  PAGE_BODY_MAX,
  PAGE_FOLDERS,
  type PageAcl,
  type PageKind,
  type PageStatus,
  parseChannel,
  parsePayload,
  type QuestionTarget,
  questionAnsweredPayloadSchema,
  questionAskedPayloadSchema,
  questionEscalatedPayloadSchema,
  refItem,
  refKind,
  type SignedEvent,
  slugify,
  wikiPageArchivedPayloadSchema,
  wikiPageReviewedPayloadSchema,
  wikiPageWrittenPayloadSchema,
  workAuditedPayloadSchema,
} from '@directorate/shared';
import { type ConflictEscalation, contentHash } from './files.js';
import { mergeLines } from './merge.js';
import type { MessagingState } from './messaging.js';
import type { OrgState } from './org.js';
import { actorName, ceoOf, type WorkState } from './work.js';

/**
 * Knowledge as recorded in the ledger (ADR-0026): wiki pages and their revisions, knowledge
 * candidates, and questions with their answers, with the rules about who may change and see them,
 * checked against the org at the point in the log where each entry applies.
 */

export interface PageRevisionInfo {
  /** The entry that wrote it: the revision's id. */
  readonly entry: string;
  readonly version: number;
  readonly by: Actor;
  readonly at: number;
  /** The page's snapshot once it applied, merged or not: what a writer who read it names. */
  readonly snapshot: string;
}

/** What a revision reads and writes: the parts of a page its `baseHash` names (ADR-0032). */
export interface PageSnapshot {
  readonly title: string;
  readonly kind: PageKind;
  readonly department: string | null;
  readonly acl: PageAcl | null;
  readonly body: string;
}

export const snapshotOf = (page: PageSnapshot): PageSnapshot => ({
  title: page.title,
  kind: page.kind,
  department: page.department,
  acl: page.acl,
  body: page.body,
});

/** A page as text: its title, department and readers, then its body. */
export function pageSnapshotText(page: PageSnapshot): string {
  const readers = page.acl ? page.acl.read.join(', ') : 'everyone';
  return `title: ${page.title}\ndepartment: ${page.department ?? 'none'}\nreaders: ${readers}\n\n${page.body}\n`;
}

/** The hash a revision names as `baseHash`, the same at every office. */
export function pageSnapshotHash(page: PageSnapshot): string {
  return contentHash(
    JSON.stringify([page.title, page.kind, page.department, page.acl?.read ?? null, page.body]),
  );
}

/** A page revision that did not apply because the page changed since it was read (ADR-0032). */
export interface PageConflict {
  readonly page: string;
  readonly path: string;
  /** The revision that lost. */
  readonly change: string;
  readonly office: string;
  readonly by: Actor;
  readonly at: number;
  /** Snapshots: what it read, what it would have written, and what stayed. */
  readonly base: string;
  readonly proposed: string;
  readonly current: string;
  /** The revision that wrote what stayed. */
  readonly kept: string;
  /** When the later of the two was written. */
  readonly since: number;
  readonly reason: string;
  /** What the revision drew on, and the candidates it would have promoted. */
  readonly sources: readonly string[];
  readonly candidates: readonly string[];
  readonly escalated: ConflictEscalation | null;
}

export interface ResolvedPageConflict {
  readonly conflict: PageConflict;
  readonly entry: string;
  readonly by: Actor;
  readonly keep: ConflictKeep;
  readonly reason: string;
  readonly at: number;
}

export interface PageRecord {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly kind: PageKind;
  readonly department: string | null;
  readonly acl: PageAcl | null;
  readonly body: string;
  /** The current revision: the entry that wrote the current text. */
  readonly revision: string;
  /** The hash of its snapshot (ADR-0032). */
  readonly snapshot: string;
  readonly version: number;
  readonly status: PageStatus;
  readonly supersededBy: string | null;
  /** Candidates its revisions promoted, and the refs they drew on, oldest first. */
  readonly candidates: readonly string[];
  readonly sources: readonly string[];
  readonly revisions: readonly PageRevisionInfo[];
  readonly createdBy: Actor;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When it was last written or confirmed current, for staleness. */
  readonly reviewedAt: number;
  /** The entry that last changed it (a write, review, archive or stale mark), and who wrote it. */
  readonly lastChange: PageChange;
}

export interface PageChange {
  readonly entry: string;
  readonly by: Actor;
  readonly at: number;
}

export type CandidateStatus = 'pending' | 'promoted' | 'rejected';

export interface CandidateResolution {
  readonly entry: string;
  readonly by: Actor;
  /** The page that promoted it, or null if it was rejected. */
  readonly page: string | null;
  readonly reason: string | null;
  readonly at: number;
}

export interface CandidateRecord {
  /** A `kcd_` id for a proposed page, or the `qst_` id of an answered question. */
  readonly id: string;
  readonly source: 'proposal' | 'question';
  readonly status: CandidateStatus;
  readonly proposedBy: Actor;
  /** For a proposal, the page it would change and the revision it was written against. */
  readonly page: string | null;
  readonly base: string | null;
  /** For an answered question, the question and the answer. */
  readonly title: string;
  readonly kind: PageKind;
  readonly department: string | null;
  readonly acl: PageAcl | null;
  readonly body: string;
  readonly sources: readonly string[];
  /** The latest review request that named it. */
  readonly requested: { readonly entry: string; readonly at: number } | null;
  readonly resolution: CandidateResolution | null;
  readonly entry: string;
  readonly at: number;
}

export interface AnswerRecord {
  readonly entry: string;
  readonly by: Actor;
  readonly body: string;
  readonly citations: readonly string[];
  readonly at: number;
}

export interface QuestionEscalationRecord {
  readonly entry: string;
  readonly to: string;
  readonly level: number;
  readonly at: number;
}

export interface QuestionRecord {
  readonly id: string;
  readonly asker: string;
  readonly body: string;
  readonly to: QuestionTarget;
  /** Agents (or `board`) it was routed to when asked. */
  readonly routedTo: readonly string[];
  readonly kbHits: readonly string[];
  readonly depth: number;
  readonly inReplyTo: string | null;
  readonly status: 'open' | 'answered';
  readonly answer: AnswerRecord | null;
  readonly escalations: readonly QuestionEscalationRecord[];
  readonly entry: string;
  readonly askedAt: number;
  readonly updatedAt: number;
}

/** Why an agent is told about a knowledge entry: what it is expected to do next. */
export type KnowledgeNoticeReason =
  | 'question_asked'
  | 'question_escalated'
  | 'question_answered'
  | 'review_requested'
  | 'page_stale'
  | 'goal_closed';

/** A knowledge entry that needs someone's attention and wakes them (ADR-0026). */
export interface KnowledgeNotice {
  readonly entry: string;
  /** The question, candidate, page or goal it concerns. */
  readonly item: string;
  readonly reason: KnowledgeNoticeReason;
  readonly by: Actor;
  readonly at: number;
}

export interface KnowledgeState {
  readonly pages: Readonly<Record<string, PageRecord>>;
  readonly candidates: Readonly<Record<string, CandidateRecord>>;
  readonly questions: Readonly<Record<string, QuestionRecord>>;
  /** Notices about questions each agent has not seen yet, oldest first. */
  readonly notices: Readonly<Record<string, readonly KnowledgeNotice[]>>;
  /**
   * Notices for whoever is the curator, oldest first: candidates to review, stale pages and closed
   * goals. They belong to the role, so they pass to a new curator unchanged, and wait for the Board
   * when there is none.
   */
  readonly curation: readonly KnowledgeNotice[];
  /** Every page snapshot written, merged or proposed, by hash, to merge revisions against. */
  readonly snapshots: Readonly<Record<string, PageSnapshot>>;
  /** Page revisions that lost, until resolved, oldest first; and those resolved. */
  readonly conflicts: readonly PageConflict[];
  readonly resolved: readonly ResolvedPageConflict[];
}

export const emptyKnowledge = (): KnowledgeState => ({
  pages: {},
  candidates: {},
  questions: {},
  notices: {},
  curation: [],
  snapshots: {},
  conflicts: [],
  resolved: [],
});

/** What the knowledge rules read besides knowledge itself. */
export interface KnowledgeContext {
  readonly org: OrgState;
  readonly work: WorkState;
  readonly messaging: MessagingState;
  /** Work before this entry applied, to notice goals it closed. Defaults to `work`. */
  readonly workBefore?: WorkState;
}

export type KnowledgeResult = KnowledgeState | { readonly reject: string };

const CURATION_REASONS: readonly KnowledgeNoticeReason[] = [
  'review_requested',
  'page_stale',
  'goal_closed',
];

/** Whether a notice belongs to the curator's role: candidates to review, a stale page, a closed goal. */
export const isCurationNotice = (notice: KnowledgeNotice): boolean =>
  CURATION_REASONS.includes(notice.reason);

/** The knowledge notices waiting for an agent, oldest first: its own, then the curator's if it is the curator. */
export function knowledgeNoticesFor(
  knowledge: KnowledgeState,
  org: OrgState,
  agent: string,
): KnowledgeNotice[] {
  const own = knowledge.notices[agent] ?? [];
  return agent === curatorOf(org) ? [...own, ...knowledge.curation] : [...own];
}

const isActive = (org: OrgState, agent: string | null | undefined): agent is string =>
  !!agent && org.agents[agent]?.status === 'active';

/**
 * The curator (ADR-0026): the active CKO, or the CEO if there is no active CKO. Null when neither
 * is active; curation then waits for the Board.
 */
export function curatorOf(org: OrgState): string | null {
  const cko = Object.values(org.agents)
    .filter((a) => a.tier === 1 && a.role === 'cko' && a.status === 'active')
    .sort((a, b) => (a.handle < b.handle ? -1 : 1))[0];
  if (cko) return cko.id;
  const ceo = ceoOf(org);
  return isActive(org, ceo) ? ceo : null;
}

/** Who may see something: everyone in the company, or the agents, departments and directors named. */
export type Audience =
  | { readonly kind: 'everyone' }
  | {
      readonly kind: 'limited';
      readonly agents: readonly string[];
      readonly departments: readonly string[];
      readonly directors: boolean;
    };

export const EVERYONE: Audience = { kind: 'everyone' };

const limited = (agents: readonly string[], departments: readonly string[] = []): Audience => ({
  kind: 'limited',
  agents: [...new Set(agents)],
  departments: [...new Set(departments)],
  directors: false,
});

/** A page's readers: everyone, unless its ACL narrows them. Unknown handles name nobody. */
export function aclAudience(org: OrgState, acl: PageAcl | null): Audience {
  if (!acl) return EVERYONE;
  const agents: string[] = [];
  const departments: string[] = [];
  let directors = false;
  for (const principal of acl.read) {
    if (principal === 'directors') directors = true;
    else if (principal.startsWith('#')) departments.push(principal.slice(1));
    else {
      const id = org.handles[principal.slice(1)];
      if (id) agents.push(id);
    }
  }
  return { kind: 'limited', agents, departments, directors };
}

/**
 * Who may see a question and its answer: those its route involves (ADR-0026). A direct question
 * is seen by the asker, the agent asked and whoever it escalated to; an ask-board question also by
 * the department; a question for the experts by everyone.
 */
export function questionAudience(question: QuestionRecord): Audience {
  if (question.to.kind === 'experts') return EVERYONE;
  const people = [
    question.asker,
    ...question.routedTo,
    ...question.escalations.map((e) => e.to),
  ].filter((p) => p !== 'board');
  return question.to.kind === 'agent'
    ? limited([...people, question.to.agent])
    : limited(people, [question.to.department]);
}

/** Who may see a message: its channel's readers. */
export function messageAudience(channel: string): Audience {
  const ref = parseChannel(channel);
  if (!ref || ref.kind === 'company') return EVERYONE;
  if (ref.kind === 'department') return limited([], [ref.department]);
  return limited(ref.members.filter((m) => m !== 'board'));
}

export function candidateAudience(
  org: OrgState,
  knowledge: KnowledgeState,
  candidate: CandidateRecord,
): Audience {
  const question = knowledge.questions[candidate.id];
  return candidate.source === 'question' && question
    ? questionAudience(question)
    : aclAudience(org, candidate.acl);
}

/**
 * Whether an agent is in an audience. A department includes its members and its sponsor, as its
 * channel does. The curator and the Board see everything; callers check that separately.
 */
export function inAudience(org: OrgState, audience: Audience, agent: string): boolean {
  if (audience.kind === 'everyone') return true;
  const record = org.agents[agent];
  if (!record) return false;
  if (audience.agents.includes(agent)) return true;
  if (audience.directors && record.tier === 1) return true;
  return audience.departments.some(
    (d) => record.department === d || org.departments[d]?.sponsor === record.handle,
  );
}

/** Everything a ref can resolve against. */
export interface KnowledgeView extends KnowledgeContext {
  readonly knowledge: KnowledgeState;
}

/** Who may see what a ref names, or null if it names nothing (archived pages name nothing). */
export function refAudience(view: KnowledgeView, ref: string): Audience | null {
  const id = refItem(ref);
  switch (refKind(ref)) {
    case 'page': {
      const page = view.knowledge.pages[id];
      return page && page.status !== 'archived' ? aclAudience(view.org, page.acl) : null;
    }
    case 'question': {
      const question = view.knowledge.questions[id];
      return question ? questionAudience(question) : null;
    }
    case 'goal':
      return view.work.goals[id] ? EVERYONE : null;
    case 'initiative':
      return view.work.initiatives[id] ? EVERYONE : null;
    case 'task':
      return view.work.tasks[id] ? EVERYONE : null;
    case 'message': {
      const message = view.messaging.messages[id];
      return message ? messageAudience(message.channel) : null;
    }
    default:
      return null;
  }
}

/** Whether an actor may see an audience's content: the Board and the curator see everything. */
export function canSee(org: OrgState, viewer: Actor, audience: Audience): boolean {
  if (viewer === 'board' || viewer === curatorOf(org)) return true;
  return inAudience(org, audience, viewer);
}

/** Whether an actor may see what a ref names. False if it names nothing. */
export function canSeeRef(view: KnowledgeView, viewer: Actor, ref: string): boolean {
  const audience = refAudience(view, ref);
  return audience !== null && canSee(view.org, viewer, audience);
}

/**
 * Whether content for `target` drawing on content for `source` would show it to someone who may
 * not see it (ADR-0026). Checked against the agents in the org; the curator sees everything anyway.
 */
export function widens(org: OrgState, target: Audience, source: Audience): boolean {
  if (source.kind === 'everyone') return false;
  const curator = curatorOf(org);
  return Object.values(org.agents).some(
    (a) =>
      a.status !== 'archived' &&
      a.id !== curator &&
      inAudience(org, target, a.id) &&
      !inAudience(org, source, a.id),
  );
}

/** A free path for a new page of a kind: `wiki/<folder>/<slug>.md`, numbered if it is taken. */
export function pagePathFor(knowledge: KnowledgeState, kind: PageKind, title: string): string {
  const taken = new Set(Object.values(knowledge.pages).map((p) => p.path.toLowerCase()));
  const slug = slugify(title).slice(0, 60).replace(/-+$/g, '') || 'page';
  const folder = PAGE_FOLDERS[kind];
  for (let n = 1; ; n++) {
    const path = `wiki/${folder}/${n === 1 ? slug : `${slug}-${n}`}.md`;
    if (!taken.has(path)) return path;
  }
}

export function applyKnowledgeEvent(
  state: KnowledgeState,
  context: KnowledgeContext,
  event: SignedEvent,
): KnowledgeResult {
  const view: KnowledgeView = { ...context, knowledge: state };
  switch (event.type) {
    case EVENT_TYPES.wikiPageWritten:
      return writePage(view, event);
    case EVENT_TYPES.wikiPageReviewed:
      return reviewPage(view, event);
    case EVENT_TYPES.wikiPageArchived:
      return archivePage(view, event);
    case EVENT_TYPES.knowledgeCandidateProposed:
      return propose(view, event);
    case EVENT_TYPES.knowledgeRejected:
      return rejectCandidates(view, event);
    case EVENT_TYPES.knowledgeReviewRequested:
      return requestReview(view, event);
    case EVENT_TYPES.knowledgeMarkedStale:
      return markStale(view, event);
    case EVENT_TYPES.questionAsked:
      return ask(view, event);
    case EVENT_TYPES.questionAnswered:
      return answer(view, event);
    case EVENT_TYPES.questionEscalated:
      return escalate(view, event);
    case EVENT_TYPES.workAudited:
    case EVENT_TYPES.goalSignedOff:
      return goalClosed(view, event);
    case EVENT_TYPES.agentSlept: {
      // Already checked by the wake reducer.
      const slept = parsePayload(agentSleptPayloadSchema, event.payload);
      if (!slept.ok || !slept.value.knowledge?.length) return state;
      return clearKnowledgeNotices(state, context.org, event.actor, slept.value.knowledge);
    }
    default:
      return state;
  }
}

/** Clears the notices about items a wake showed an agent, including the curator's if it is it. */
export function clearKnowledgeNotices(
  state: KnowledgeState,
  org: OrgState,
  agent: string,
  items: readonly string[],
): KnowledgeState {
  const seen = new Set(items);
  let next = state;
  const notices = state.notices[agent];
  if (notices) {
    const left = notices.filter((n) => !seen.has(n.item));
    if (left.length !== notices.length) {
      const { [agent]: _cleared, ...others } = state.notices;
      next = { ...next, notices: left.length > 0 ? { ...others, [agent]: left } : others };
    }
  }
  if (agent === curatorOf(org)) {
    const left = state.curation.filter((n) => !seen.has(n.item));
    if (left.length !== state.curation.length) next = { ...next, curation: left };
  }
  return next;
}

function notify(
  state: KnowledgeState,
  org: OrgState,
  event: SignedEvent,
  agent: string,
  item: string,
  reason: KnowledgeNoticeReason,
): KnowledgeState {
  if (!org.agents[agent]) return state;
  const notices = state.notices[agent] ?? [];
  if (notices.some((n) => n.item === item && n.reason === reason)) return state;
  const notice: KnowledgeNotice = { entry: event.id, item, reason, by: event.actor, at: event.ts };
  return { ...state, notices: { ...state.notices, [agent]: [...notices, notice] } };
}

function notifyCurator(
  state: KnowledgeState,
  event: SignedEvent,
  item: string,
  reason: KnowledgeNoticeReason,
): KnowledgeState {
  if (state.curation.some((n) => n.item === item && n.reason === reason)) return state;
  const notice: KnowledgeNotice = { entry: event.id, item, reason, by: event.actor, at: event.ts };
  return { ...state, curation: [...state.curation, notice] };
}

/** Drops notices about items nobody needs to act on any more, for the given reasons only. */
function forget(
  state: KnowledgeState,
  items: readonly string[],
  reasons: readonly KnowledgeNoticeReason[],
): KnowledgeState {
  if (items.length === 0) return state;
  const done = new Set(items);
  const keep = (n: KnowledgeNotice) => !done.has(n.item) || !reasons.includes(n.reason);
  let notices = state.notices;
  for (const [agent, list] of Object.entries(state.notices)) {
    const left = list.filter(keep);
    if (left.length === list.length) continue;
    const { [agent]: _forgotten, ...others } = notices;
    notices = left.length > 0 ? { ...others, [agent]: left } : others;
  }
  const curation = state.curation.filter(keep);
  return notices === state.notices && curation.length === state.curation.length
    ? state
    : { ...state, notices, curation };
}

const isCurator = (org: OrgState, actor: Actor) => actor === 'board' || actor === curatorOf(org);

function curatorOnly(org: OrgState, actor: Actor, what: string): { reject: string } | null {
  return isCurator(org, actor)
    ? null
    : { reject: `Only the curator (the CKO, or the CEO without one) or the Board ${what}` };
}

function aclProblem(org: OrgState, acl: PageAcl | null): string | null {
  for (const principal of acl?.read ?? []) {
    if (principal.startsWith('@') && !org.handles[principal.slice(1)]) {
      return `There is no agent ${principal}`;
    }
    if (principal.startsWith('#') && !org.departments[principal.slice(1)]) {
      return `There is no department ${principal}`;
    }
  }
  return null;
}

function departmentProblem(org: OrgState, department: string | null): string | null {
  return department !== null && !org.departments[department]
    ? `There is no department "${department}"`
    : null;
}

/** Why a ref cannot be drawn on: it names nothing, or the actor may not see it. */
function refProblem(view: KnowledgeView, actor: Actor, ref: string): string | null {
  const audience = refAudience(view, ref);
  if (!audience) return `There is no ${ref}`;
  if (!canSee(view.org, actor, audience)) {
    return `${actorName(view.org, actor)} cannot read ${ref}`;
  }
  return null;
}

function widensProblem(
  view: KnowledgeView,
  actor: Actor,
  target: Audience,
  refs: readonly string[],
  what: string,
): string | null {
  if (actor === 'board') return null;
  for (const ref of refs) {
    const candidate = view.knowledge.candidates[ref];
    const source = candidate
      ? candidateAudience(view.org, view.knowledge, candidate)
      : refAudience(view, ref);
    if (source && widens(view.org, target, source)) {
      return `${what} would show ${ref} to people who cannot read it; narrow its ACL or leave ${ref} out`;
    }
  }
  return null;
}

const append = (list: readonly string[], items: readonly string[]) => [
  ...list,
  ...items.filter((i) => !list.includes(i)),
];

const changeOf = (event: SignedEvent): PageChange => ({
  entry: event.id,
  by: event.actor,
  at: event.ts,
});

function writePage(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(wikiPageWrittenPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const denied = curatorOnly(org, event.actor, 'writes wiki pages; others propose them');
  if (denied) return denied;
  const existing = state.pages[p.page];
  if (existing) {
    if (p.base === null) return { reject: 'The page exists; name the revision you read as base' };
    if (p.kind !== existing.kind) return { reject: "A page's kind cannot change" };
    if (p.path !== existing.path) return { reject: "A page's path cannot change" };
    if (p.baseHash === undefined && p.base !== existing.revision) {
      return {
        reject: `The page changed since you read it; it is now version ${existing.version}`,
      };
    }
  } else {
    if (p.base !== null) return { reject: `There is no page ${p.page}` };
    const path = p.path.toLowerCase();
    if (Object.values(state.pages).some((page) => page.path.toLowerCase() === path)) {
      return { reject: `Another page already uses ${p.path}` };
    }
  }
  const problem = departmentProblem(org, p.department) ?? aclProblem(org, p.acl);
  if (problem) return { reject: problem };
  for (const id of p.resolves) {
    const candidate = state.candidates[id];
    if (!candidate) return { reject: `There is no candidate ${id}` };
    if (candidate.status !== 'pending') return { reject: `Candidate ${id} is ${candidate.status}` };
  }
  for (const ref of p.sources) {
    const missing = refAudience(view, ref) ? null : `There is no ${ref}`;
    if (missing) return { reject: missing };
  }
  const widened = widensProblem(
    view,
    event.actor,
    aclAudience(org, p.acl),
    [...p.resolves, ...p.sources],
    'The page',
  );
  if (widened) return { reject: widened };

  const proposed = snapshotOf(p);
  let body = p.body;
  if (existing && p.baseHash !== undefined && p.baseHash !== existing.snapshot) {
    const merged = mergeRevision(state, existing, p.baseHash, proposed, p.resolves);
    if ('reason' in merged) {
      return pageConflict(state, existing, event, p.baseHash, proposed, merged.reason, p);
    }
    body = merged.body;
  }
  const snapshot = { ...proposed, body };
  const hash = pageSnapshotHash(snapshot);
  const version = (existing?.version ?? 0) + 1;
  const page: PageRecord = {
    id: p.page,
    path: p.path,
    ...snapshot,
    revision: event.id,
    snapshot: hash,
    version,
    status: 'published',
    supersededBy: null,
    candidates: append(existing?.candidates ?? [], p.resolves),
    sources: append(existing?.sources ?? [], p.sources),
    revisions: [
      ...(existing?.revisions ?? []),
      { entry: event.id, version, by: event.actor, at: event.ts, snapshot: hash },
    ],
    createdBy: existing?.createdBy ?? event.actor,
    createdAt: existing?.createdAt ?? event.ts,
    updatedAt: event.ts,
    reviewedAt: event.ts,
    lastChange: changeOf(event),
  };
  const candidates = { ...state.candidates };
  for (const id of p.resolves) {
    candidates[id] = {
      ...(candidates[id] as CandidateRecord),
      status: 'promoted',
      resolution: { entry: event.id, by: event.actor, page: page.id, reason: null, at: event.ts },
    };
  }
  const after = {
    ...state,
    pages: { ...state.pages, [page.id]: page },
    candidates,
    snapshots: withSnapshots(state.snapshots, [proposed, snapshot]),
  };
  const goals = p.sources.filter((ref) => refKind(ref) === 'goal');
  return forget(
    forget(forget(after, p.resolves, ['review_requested']), [page.id], ['page_stale']),
    goals,
    ['goal_closed'],
  );
}

function withSnapshots(
  snapshots: KnowledgeState['snapshots'],
  pages: readonly PageSnapshot[],
): KnowledgeState['snapshots'] {
  let next = snapshots;
  for (const page of pages) {
    const hash = pageSnapshotHash(page);
    if (next[hash] === undefined) next = { ...next, [hash]: page };
  }
  return next;
}

const sameSettings = (a: PageSnapshot, b: PageSnapshot) =>
  a.title === b.title &&
  a.kind === b.kind &&
  a.department === b.department &&
  JSON.stringify(a.acl) === JSON.stringify(b.acl);

/**
 * A revision made against an older snapshot of `page`, merged with the changes since: only bodies
 * merge, line by line (ADR-0032). The reason it is a conflict instead, if it is one.
 */
function mergeRevision(
  state: KnowledgeState,
  page: PageRecord,
  baseHash: string,
  proposed: PageSnapshot,
  promotes: readonly string[],
): { body: string } | { reason: string } {
  const base = state.snapshots[baseHash];
  if (!base) return { reason: 'It was made against a version of the page this ledger never had' };
  if (page.status === 'archived') return { reason: 'The page was archived meanwhile' };
  if (promotes.length > 0) return { reason: 'It promotes candidates, which go with its text' };
  const present = snapshotOf(page);
  if (!sameSettings(base, present) || !sameSettings(base, proposed)) {
    return { reason: 'The title, department or readers changed meanwhile' };
  }
  const merged = mergeLines(`${base.body}\n`, `${present.body}\n`, `${proposed.body}\n`);
  if (merged === null) return { reason: 'It changed the same lines as another revision' };
  const body = merged.trim();
  if (!body || body.length > PAGE_BODY_MAX) {
    return { reason: 'The merged page would be empty or too long' };
  }
  return { body };
}

function pageConflict(
  state: KnowledgeState,
  page: PageRecord,
  event: SignedEvent,
  base: string,
  proposed: PageSnapshot,
  reason: string,
  revision: { readonly sources: readonly string[]; readonly resolves: readonly string[] },
): KnowledgeState {
  const keptAt = page.revisions.find((r) => r.entry === page.revision)?.at ?? page.updatedAt;
  const conflict: PageConflict = {
    page: page.id,
    path: page.path,
    change: event.id,
    office: event.office,
    by: event.actor,
    at: event.ts,
    base,
    proposed: pageSnapshotHash(proposed),
    current: page.snapshot,
    kept: page.revision,
    since: Math.max(event.ts, keptAt),
    reason,
    sources: revision.sources,
    candidates: revision.resolves,
    escalated: null,
  };
  return {
    ...state,
    snapshots: withSnapshots(state.snapshots, [proposed]),
    conflicts: [...state.conflicts, conflict],
  };
}

/**
 * Why a revision written now would be kept as a conflict rather than applied or merged, or null.
 * Tools refuse such a write, so an office never records a conflict with itself.
 */
export function pageRevisionConflict(
  knowledge: KnowledgeState,
  revision: {
    readonly page: string;
    readonly baseHash?: string | undefined;
    readonly title: string;
    readonly kind: PageKind;
    readonly department: string | null;
    readonly acl: PageAcl | null;
    readonly body: string;
    readonly resolves: readonly string[];
  },
): string | null {
  const page = knowledge.pages[revision.page];
  if (!page || revision.baseHash === undefined || revision.baseHash === page.snapshot) return null;
  const merged = mergeRevision(
    knowledge,
    page,
    revision.baseHash,
    snapshotOf(revision),
    revision.resolves,
  );
  return 'reason' in merged ? merged.reason : null;
}

/** Whether `conflict` names a page conflict, open or resolved. */
export function isPageConflict(knowledge: KnowledgeState, conflict: string): boolean {
  return (
    knowledge.conflicts.some((c) => c.change === conflict) ||
    knowledge.resolved.some((r) => r.conflict.change === conflict)
  );
}

function openPageConflict(state: KnowledgeState, id: string): PageConflict | { reject: string } {
  const open = state.conflicts.find((c) => c.change === id);
  if (open) return open;
  return { reject: `Conflict ${id.slice(0, 12)} was resolved already` };
}

/** The curator resolves page conflicts; the Board without one (ADR-0032). */
export const pageConflictOwner = (org: OrgState): string | null => curatorOf(org);

/** Applies `conflict.resolved` to a page conflict. */
export function resolvePageConflict(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(conflictResolvedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const { conflict: id, against, keep, content, reason } = parsed.value;
  const conflict = openPageConflict(state, id);
  if ('reject' in conflict) return conflict;
  if (event.actor !== 'board') {
    const owner = pageConflictOwner(org);
    if (event.actor !== owner) {
      const handle = owner ? org.agents[owner]?.handle : undefined;
      return {
        reject: handle
          ? `Only @${handle} or the Board resolves this conflict`
          : 'Only the Board resolves this conflict',
      };
    }
  }
  const page = state.pages[conflict.page] as PageRecord;
  if (page.snapshot !== against) {
    return { reject: `${page.path} changed since the conflict was shown; look at it again` };
  }
  const settled: KnowledgeState = {
    ...state,
    conflicts: state.conflicts.filter((c) => c.change !== id),
    resolved: [
      ...state.resolved,
      { conflict, entry: event.id, by: event.actor, keep, reason, at: event.ts },
    ],
  };
  if (keep === 'current') return settled;
  if (page.status === 'archived') {
    return { reject: 'The page was archived; it can only keep what is there' };
  }
  let snapshot: PageSnapshot;
  let sources: readonly string[] = [];
  if (keep === 'proposed') {
    snapshot = state.snapshots[conflict.proposed] as PageSnapshot;
    const problem =
      departmentProblem(org, snapshot.department) ??
      aclProblem(org, snapshot.acl) ??
      conflict.sources
        .map((ref) => (refAudience(view, ref) ? null : `There is no ${ref}`))
        .find((missing) => missing !== null) ??
      widensProblem(
        view,
        event.actor,
        aclAudience(org, snapshot.acl),
        [...conflict.candidates.filter((c) => state.candidates[c]), ...conflict.sources],
        'The page',
      );
    if (problem) return { reject: problem };
    sources = conflict.sources;
  } else {
    const body = (content as string).trim();
    if (!body || body.length > PAGE_BODY_MAX) {
      return {
        reject: `Merged text for a page is its body, of 1 to ${PAGE_BODY_MAX} characters`,
      };
    }
    snapshot = { ...snapshotOf(page), body };
  }
  const hash = pageSnapshotHash(snapshot);
  const version = page.version + 1;
  const next: PageRecord = {
    ...page,
    ...snapshot,
    revision: event.id,
    snapshot: hash,
    version,
    status: 'published',
    supersededBy: null,
    sources: append(page.sources, sources),
    revisions: [
      ...page.revisions,
      { entry: event.id, version, by: event.actor, at: event.ts, snapshot: hash },
    ],
    updatedAt: event.ts,
    reviewedAt: event.ts,
    lastChange: changeOf(event),
  };
  return forget(
    {
      ...settled,
      pages: { ...state.pages, [page.id]: next },
      snapshots: withSnapshots(state.snapshots, [snapshot]),
    },
    [page.id],
    ['page_stale'],
  );
}

/** Applies `conflict.escalated` to a page conflict: its owner hands it to the Board, once. */
export function escalatePageConflict(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(conflictEscalatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const conflict = openPageConflict(state, parsed.value.conflict);
  if ('reject' in conflict) return conflict;
  const owner = pageConflictOwner(org);
  if (owner === null) return { reject: 'The Board owns this conflict already' };
  if (event.actor !== owner) {
    return { reject: `Only @${org.agents[owner]?.handle} hands this conflict to the Board` };
  }
  if (conflict.escalated) return { reject: 'The conflict was handed to the Board already' };
  const escalated = { entry: event.id, by: event.actor, reason: parsed.value.reason, at: event.ts };
  return {
    ...state,
    conflicts: state.conflicts.map((c) => (c.change === conflict.change ? { ...c, escalated } : c)),
  };
}

function curatedPage(
  view: KnowledgeView,
  event: SignedEvent,
  id: string,
): PageRecord | { reject: string } {
  const denied = curatorOnly(view.org, event.actor, 'reviews and archives wiki pages');
  if (denied) return denied;
  const page = view.knowledge.pages[id];
  if (!page) return { reject: `There is no page ${id}` };
  if (page.status === 'archived') return { reject: 'The page is archived' };
  return page;
}

function reviewPage(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const state = view.knowledge;
  const parsed = parsePayload(wikiPageReviewedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const page = curatedPage(view, event, p.page);
  if ('reject' in page) return page;
  // A review of a revision the page has moved past changes nothing.
  if (p.revision !== page.revision) return state;
  let next: PageRecord;
  if (p.verdict === 'current') {
    next = {
      ...page,
      status: 'published',
      supersededBy: null,
      reviewedAt: event.ts,
      updatedAt: event.ts,
      lastChange: changeOf(event),
    };
  } else {
    const by = state.pages[p.supersededBy as string];
    if (!by || by.status === 'archived') return { reject: `There is no page ${p.supersededBy}` };
    if (by.id === page.id) return { reject: 'A page cannot supersede itself' };
    next = {
      ...page,
      status: 'superseded',
      supersededBy: by.id,
      updatedAt: event.ts,
      lastChange: changeOf(event),
    };
  }
  return forget(
    { ...state, pages: { ...state.pages, [page.id]: next } },
    [page.id],
    ['page_stale'],
  );
}

function archivePage(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const state = view.knowledge;
  const parsed = parsePayload(wikiPageArchivedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const page = curatedPage(view, event, parsed.value.page);
  if ('reject' in page) return page;
  if (parsed.value.revision !== page.revision) return state;
  const next: PageRecord = {
    ...page,
    status: 'archived',
    updatedAt: event.ts,
    lastChange: changeOf(event),
  };
  return forget(
    { ...state, pages: { ...state.pages, [page.id]: next } },
    [page.id],
    CURATION_REASONS,
  );
}

function propose(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(knowledgeCandidateProposedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  if (event.actor === 'system') return { reject: 'The system does not propose knowledge' };
  if (event.actor !== 'board') {
    if (!isActive(org, event.actor)) return { reject: 'Only active agents propose knowledge' };
    if (event.actor === curatorOf(org)) {
      return { reject: 'The curator writes pages directly instead of proposing them' };
    }
  }
  if (state.candidates[p.candidate]) return { reject: 'The candidate already exists' };
  if (p.page !== null) {
    const page = state.pages[p.page];
    if (!page) return { reject: `There is no page ${p.page}` };
    if (!page.revisions.some((r) => r.entry === p.base)) {
      return { reject: `The page has no revision ${p.base}` };
    }
    if (p.kind !== page.kind) return { reject: "A page's kind cannot change" };
    if (event.actor !== 'board' && !canSee(org, event.actor, aclAudience(org, page.acl))) {
      return { reject: `${actorName(org, event.actor)} cannot read ${p.page}` };
    }
  }
  const problem = departmentProblem(org, p.department) ?? aclProblem(org, p.acl);
  if (problem) return { reject: problem };
  for (const ref of p.sources) {
    const denied = refProblem(view, event.actor, ref);
    if (denied) return { reject: denied };
  }
  const widened = widensProblem(view, event.actor, aclAudience(org, p.acl), p.sources, 'The page');
  if (widened) return { reject: widened };
  const candidate: CandidateRecord = {
    id: p.candidate,
    source: 'proposal',
    status: 'pending',
    proposedBy: event.actor,
    page: p.page,
    base: p.base,
    title: p.title,
    kind: p.kind,
    department: p.department,
    acl: p.acl,
    body: p.body,
    sources: p.sources,
    requested: null,
    resolution: null,
    entry: event.id,
    at: event.ts,
  };
  return { ...state, candidates: { ...state.candidates, [candidate.id]: candidate } };
}

function pendingCandidates(
  state: KnowledgeState,
  ids: readonly string[],
): CandidateRecord[] | { reject: string } {
  const found: CandidateRecord[] = [];
  for (const id of ids) {
    const candidate = state.candidates[id];
    if (!candidate) return { reject: `There is no candidate ${id}` };
    if (candidate.status !== 'pending') return { reject: `Candidate ${id} is ${candidate.status}` };
    found.push(candidate);
  }
  return found;
}

function rejectCandidates(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const state = view.knowledge;
  const parsed = parsePayload(knowledgeRejectedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const denied = curatorOnly(view.org, event.actor, 'rejects knowledge candidates');
  if (denied) return denied;
  const found = pendingCandidates(state, parsed.value.candidates);
  if ('reject' in found) return found;
  const candidates = { ...state.candidates };
  for (const candidate of found) {
    candidates[candidate.id] = {
      ...candidate,
      status: 'rejected',
      resolution: {
        entry: event.id,
        by: event.actor,
        page: null,
        reason: parsed.value.reason,
        at: event.ts,
      },
    };
  }
  return forget({ ...state, candidates }, parsed.value.candidates, ['review_requested']);
}

function systemCurator(
  org: OrgState,
  event: SignedEvent,
  curator: string,
): { reject: string } | null {
  if (event.actor !== 'system') return { reject: 'Only the system records this' };
  if (curator !== curatorOf(org)) {
    return { reject: `${actorName(org, curator)} is not the curator` };
  }
  return null;
}

function requestReview(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(knowledgeReviewRequestedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const denied = systemCurator(org, event, parsed.value.curator);
  if (denied) return denied;
  const found = pendingCandidates(state, parsed.value.candidates);
  if ('reject' in found) return found;
  const candidates = { ...state.candidates };
  let next: KnowledgeState = state;
  for (const candidate of found) {
    candidates[candidate.id] = { ...candidate, requested: { entry: event.id, at: event.ts } };
    next = notifyCurator(next, event, candidate.id, 'review_requested');
  }
  return { ...next, candidates };
}

function markStale(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(knowledgeMarkedStalePayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const denied = systemCurator(org, event, parsed.value.curator);
  if (denied) return denied;
  let next = state;
  for (const { page: id, revision } of parsed.value.pages) {
    const page = next.pages[id];
    if (!page) return { reject: `There is no page ${id}` };
    // A page written, reviewed or archived since it was found stale stays as it is.
    if (page.status !== 'published' || page.revision !== revision) continue;
    next = {
      ...next,
      pages: {
        ...next.pages,
        [id]: { ...page, status: 'stale', updatedAt: event.ts, lastChange: changeOf(event) },
      },
    };
    next = notifyCurator(next, event, id, 'page_stale');
  }
  return next;
}

function ask(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(questionAskedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const asker = event.actor;
  if (!asker.startsWith('agt_') || !isActive(org, asker)) {
    return { reject: 'Only active agents ask questions' };
  }
  if (state.questions[p.question]) return { reject: 'The question already exists' };
  if (p.to.kind === 'agent') {
    if (p.to.agent === asker) return { reject: 'Ask someone other than yourself' };
    if (!isActive(org, p.to.agent)) return { reject: 'The agent asked must be active' };
    if (p.routedTo.length !== 1 || p.routedTo[0] !== p.to.agent) {
      return { reject: 'A direct question goes to the agent asked' };
    }
  }
  if (p.to.kind === 'department' && !org.departments[p.to.department]) {
    return { reject: `There is no department "${p.to.department}"` };
  }
  for (const route of p.routedTo) {
    if (route === 'board') continue;
    if (route === asker) return { reject: 'A question is not routed to its asker' };
    if (!isActive(org, route)) return { reject: `${actorName(org, route)} is not active` };
  }
  for (const ref of p.kbHits) {
    const denied = refProblem(view, asker, ref);
    if (denied) return { reject: denied };
  }
  if (p.inReplyTo === null) {
    if (p.depth !== 1) return { reject: 'A question not asked while answering another is depth 1' };
  } else {
    const parent = state.questions[p.inReplyTo];
    if (!parent) return { reject: `There is no question ${p.inReplyTo}` };
    if (p.depth !== parent.depth + 1) return { reject: `Expected depth ${parent.depth + 1}` };
  }
  const open = Object.values(state.questions).filter(
    (q) => q.asker === asker && q.status === 'open',
  ).length;
  if (open >= OPEN_QUESTIONS_MAX) {
    return {
      reject: `${actorName(org, asker)} already has ${OPEN_QUESTIONS_MAX} open questions; wait for answers first`,
    };
  }
  const question: QuestionRecord = {
    id: p.question,
    asker,
    body: p.body,
    to: p.to,
    routedTo: p.routedTo,
    kbHits: p.kbHits,
    depth: p.depth,
    inReplyTo: p.inReplyTo,
    status: 'open',
    answer: null,
    escalations: [],
    entry: event.id,
    askedAt: event.ts,
    updatedAt: event.ts,
  };
  let next: KnowledgeState = {
    ...state,
    questions: { ...state.questions, [question.id]: question },
  };
  for (const route of p.routedTo) {
    if (route !== 'board') next = notify(next, org, event, route, question.id, 'question_asked');
  }
  return next;
}

/** A question's title as a candidate: its first line, shortened. */
function questionTitle(body: string): string {
  const line = body.split('\n')[0]?.trim() ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || 'A question';
}

function answer(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(questionAnsweredPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const question = state.questions[p.question];
  if (!question) return { reject: `There is no question ${p.question}` };
  if (question.status !== 'open') return { reject: 'The question is already answered' };
  if (event.actor === 'system') return { reject: 'The system does not answer questions' };
  if (event.actor === question.asker) return { reject: 'Nobody answers their own question' };
  const audience = questionAudience(question);
  if (event.actor !== 'board') {
    if (!isActive(org, event.actor)) return { reject: 'Only active agents answer questions' };
    if (!canSee(org, event.actor, audience)) {
      return { reject: `${actorName(org, event.actor)} may not answer this question` };
    }
  }
  for (const ref of p.citations) {
    const denied = refProblem(view, event.actor, ref);
    if (denied) return { reject: denied };
  }
  const widened = widensProblem(view, event.actor, audience, p.citations, 'The answer');
  if (widened) return { reject: widened };
  const answered: QuestionRecord = {
    ...question,
    status: 'answered',
    answer: {
      entry: event.id,
      by: event.actor,
      body: p.body,
      citations: p.citations,
      at: event.ts,
    },
    updatedAt: event.ts,
  };
  const candidate: CandidateRecord = {
    id: question.id,
    source: 'question',
    status: 'pending',
    proposedBy: event.actor,
    page: null,
    base: null,
    title: questionTitle(question.body),
    kind: 'faq',
    department: null,
    acl: null,
    body: p.body,
    sources: p.citations,
    requested: null,
    resolution: null,
    entry: event.id,
    at: event.ts,
  };
  const next = forget(
    {
      ...state,
      questions: { ...state.questions, [question.id]: answered },
      candidates: { ...state.candidates, [candidate.id]: candidate },
    },
    [question.id],
    ['question_asked', 'question_escalated'],
  );
  return notify(next, org, event, question.asker, question.id, 'question_answered');
}

function escalate(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const { org, knowledge: state } = view;
  const parsed = parsePayload(questionEscalatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  if (event.actor !== 'system') return { reject: 'Only the system escalates questions' };
  const question = state.questions[p.question];
  if (!question) return { reject: `There is no question ${p.question}` };
  if (question.status !== 'open') return { reject: 'The question is already answered' };
  if (p.to !== 'board') {
    if (p.to === question.asker) return { reject: 'A question is not escalated to its asker' };
    if (!isActive(org, p.to)) return { reject: `${actorName(org, p.to)} is not active` };
  }
  const level = question.escalations.length + 1;
  if (p.level !== level) return { reject: `Expected level ${level}` };
  const escalated: QuestionRecord = {
    ...question,
    escalations: [...question.escalations, { entry: event.id, to: p.to, level, at: event.ts }],
    updatedAt: event.ts,
  };
  const next = { ...state, questions: { ...state.questions, [question.id]: escalated } };
  return p.to === 'board'
    ? next
    : notify(next, org, event, p.to, question.id, 'question_escalated');
}

/** Tells the curator when a goal closes, so what was learned gets a summary page. */
function goalClosed(view: KnowledgeView, event: SignedEvent): KnowledgeResult {
  const before = view.workBefore ?? view.work;
  let goal: string | undefined;
  if (event.type === EVENT_TYPES.workAudited) {
    const parsed = parsePayload(workAuditedPayloadSchema, event.payload);
    goal = parsed.ok ? parsed.value.item : undefined;
  } else {
    const parsed = parsePayload(goalSignedOffPayloadSchema, event.payload);
    goal = parsed.ok ? parsed.value.goal : undefined;
  }
  if (!goal || view.work.goals[goal]?.status !== 'closed') return view.knowledge;
  if (before.goals[goal]?.status === 'closed') return view.knowledge;
  return notifyCurator(view.knowledge, event, goal, 'goal_closed');
}

/**
 * Checks knowledge entries before they are written, by applying them to the current state in
 * order, so callers can refuse a bad request instead of writing an entry that would be rejected.
 * Null if they would apply.
 */
export function knowledgeBatchDenial(
  context: KnowledgeContext,
  knowledge: KnowledgeState,
  drafts: readonly EventDraft[],
  at: { office: string; ts: number },
): string | null {
  let state = knowledge;
  for (const [index, draft] of drafts.entries()) {
    const event = {
      type: draft.type,
      actor: draft.actor,
      payload: draft.payload,
      office: at.office,
      ts: at.ts,
      id: index.toString(16).padStart(64, '0'),
    } as SignedEvent;
    const result = applyKnowledgeEvent(state, context, event);
    if ('reject' in result) return result.reject;
    state = result;
  }
  return null;
}

/** The candidates waiting for the curator, oldest first. */
export function pendingCandidatesOf(knowledge: KnowledgeState): CandidateRecord[] {
  return Object.values(knowledge.candidates)
    .filter((c) => c.status === 'pending')
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

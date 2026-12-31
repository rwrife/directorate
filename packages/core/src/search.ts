import { type Actor, parseChannel, slugify } from '@directorate/shared';
import type { CompanyModel } from './company-model.js';
import {
  type Audience,
  aclAudience,
  curatorOf,
  EVERYONE,
  inAudience,
  messageAudience,
  questionAudience,
} from './knowledge.js';
import type { OrgState } from './org.js';
import { type TextIndex, words } from './text-index.js';
import { type AuditRecord, actorName, type Cancellation } from './work.js';

/** Where a search result comes from. */
export type SearchSource = 'wiki' | 'question' | 'work' | 'message';

/** How much each source counts in ranking (ADR-0026). Defaults to tune, not a contract. */
export const SEARCH_WEIGHTS: Readonly<Record<SearchSource, number>> = {
  wiki: 2,
  question: 1.5,
  work: 1,
  message: 0.75,
};
/** Stale and superseded pages count half. */
export const STALE_WEIGHT = 0.5;
/** Messages older than this many days are left out of search (`knowledge.message_days`). */
export const MESSAGE_DAYS_DEFAULT = 90;
export const SEARCH_LIMIT_DEFAULT = 10;
export const SNIPPET_MAX = 200;

const DAY_MS = 86_400_000;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** One searchable piece of knowledge. */
export interface SearchDocument {
  /** The ref that cites it: a page or page section, an answered question, a work item or a message. */
  readonly ref: string;
  readonly source: SearchSource;
  readonly title: string;
  readonly text: string;
  readonly audience: Audience;
  /** A stale or superseded page. */
  readonly stale: boolean;
  readonly updatedAt: number;
}

export interface SearchHit {
  readonly ref: string;
  readonly source: SearchSource;
  readonly title: string;
  readonly snippet: string;
  readonly score: number;
  readonly stale: boolean;
  readonly updatedAt: number;
}

export interface PageSection {
  /** The section's anchor, unique within the page; null for the text before the first heading. */
  readonly anchor: string | null;
  /** The headings it sits under, outermost first, ending with its own. */
  readonly headings: readonly string[];
  readonly text: string;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

interface ScannedLine {
  readonly text: string;
  readonly heading: {
    readonly level: number;
    readonly title: string;
    readonly anchor: string;
  } | null;
}

/** A page body's lines, with its headings (outside code fences) and their unique anchors. */
function scanLines(body: string): ScannedLine[] {
  const used = new Set<string>();
  let fence: string | null = null;
  return body.split(/\r?\n/).map((text) => {
    const marker = FENCE.exec(text)?.[1];
    if (marker) {
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }
    const heading = fence === null && !marker ? HEADING.exec(text) : null;
    if (!heading) return { text, heading: null };
    const title = heading[2] as string;
    const base = slugify(title) || 'section';
    let anchor = base;
    for (let n = 2; used.has(anchor); n++) anchor = `${base}-${n}`;
    used.add(anchor);
    return { text, heading: { level: (heading[1] as string).length, title, anchor } };
  });
}

/**
 * A page body split at its headings, ignoring lines inside code fences. Sections with no text of
 * their own are left out; their headings still title the sections under them.
 */
export function pageSections(body: string): PageSection[] {
  const sections: { anchor: string | null; headings: string[]; lines: string[] }[] = [
    { anchor: null, headings: [], lines: [] },
  ];
  const stack: { level: number; title: string }[] = [];
  for (const line of scanLines(body)) {
    const { heading } = line;
    if (heading) {
      while ((stack.at(-1)?.level ?? 0) >= heading.level) stack.pop();
      stack.push(heading);
      sections.push({ anchor: heading.anchor, headings: stack.map((h) => h.title), lines: [] });
      continue;
    }
    sections.at(-1)?.lines.push(line.text);
  }
  return sections
    .map((s) => ({ anchor: s.anchor, headings: s.headings, text: s.lines.join('\n').trim() }))
    .filter((s) => s.text.length > 0);
}

/**
 * One section of a page in full: its heading and everything under it, subsections included.
 * Null if no heading has that anchor.
 */
export function pageSectionText(body: string, anchor: string): string | null {
  const lines = scanLines(body);
  const start = lines.findIndex((l) => l.heading?.anchor === anchor);
  const level = lines[start]?.heading?.level;
  if (level === undefined) return null;
  let end = start + 1;
  while (end < lines.length && !((lines[end]?.heading?.level ?? 7) <= level)) end++;
  return lines
    .slice(start, end)
    .map((l) => l.text)
    .join('\n')
    .trim();
}

export interface CorpusOptions {
  readonly now: number;
  readonly messageDays?: number;
}

/**
 * Everything searchable in a company (ADR-0026): page sections (archived pages excluded), answered
 * questions, goals, initiatives and tasks, and messages from the last `messageDays` days. Pending
 * candidates are not searchable.
 */
export function knowledgeCorpus(model: CompanyModel, options: CorpusOptions): SearchDocument[] {
  const { org, knowledge, work, messaging } = model;
  const documents: SearchDocument[] = [];
  for (const page of Object.values(knowledge.pages)) {
    if (page.status === 'archived') continue;
    const audience = aclAudience(org, page.acl);
    for (const section of pageSections(page.body)) {
      documents.push({
        ref: section.anchor ? `${page.id}#${section.anchor}` : page.id,
        source: 'wiki',
        title: [page.title, ...section.headings].join(' › '),
        text: section.text,
        audience,
        stale: page.status !== 'published',
        updatedAt: page.updatedAt,
      });
    }
  }
  for (const question of Object.values(knowledge.questions)) {
    if (!question.answer) continue;
    documents.push({
      ref: question.id,
      source: 'question',
      title: headline(question.body),
      text: `${question.body}\n\n${question.answer.body}`,
      audience: questionAudience(question),
      stale: false,
      updatedAt: question.answer.at,
    });
  }
  for (const goal of Object.values(work.goals)) {
    documents.push(
      workDocument(goal.id, goal.title, goal.updatedAt, [
        goal.outcome,
        bullets('Definition of done', goal.dod),
        ...auditLines(goal.audits),
        cancelled(goal.cancellation),
      ]),
    );
  }
  for (const initiative of Object.values(work.initiatives)) {
    documents.push(
      workDocument(initiative.id, initiative.title, initiative.updatedAt, [
        initiative.scope,
        bullets('Definition of done', initiative.dod),
        ...auditLines(initiative.audits),
        cancelled(initiative.cancellation),
      ]),
    );
  }
  for (const task of Object.values(work.tasks)) {
    const latest = task.submissions.at(-1);
    const findings = [...new Set(task.reviews.flatMap((r) => r.findings))];
    documents.push(
      workDocument(task.id, task.title, task.updatedAt, [
        task.description,
        bullets('Definition of done', task.dod),
        latest ? `Result: ${latest.summary}\n\n${latest.result}` : null,
        bullets('Review findings', findings),
        cancelled(task.cancellation),
      ]),
    );
  }
  const since = options.now - (options.messageDays ?? MESSAGE_DAYS_DEFAULT) * DAY_MS;
  for (const message of Object.values(messaging.messages)) {
    if (message.ts < since) continue;
    documents.push({
      ref: message.id,
      source: 'message',
      title: `${actorName(org, message.author)} in ${channelName(org, message.channel)}`,
      text: message.body,
      audience: messageAudience(message.channel),
      stale: false,
      updatedAt: message.ts,
    });
  }
  return documents;
}

function workDocument(
  ref: string,
  title: string,
  updatedAt: number,
  parts: readonly (string | null)[],
): SearchDocument {
  return {
    ref,
    source: 'work',
    title,
    text: parts.filter((p): p is string => !!p && p.trim().length > 0).join('\n\n'),
    audience: EVERYONE,
    stale: false,
    updatedAt,
  };
}

const bullets = (label: string, items: readonly string[]): string | null =>
  items.length > 0 ? `${label}:\n${items.map((i) => `- ${i}`).join('\n')}` : null;

const auditLines = (audits: readonly AuditRecord[]): string[] =>
  audits.map((a) => `Audit (${a.verdict}): ${a.notes}`);

const cancelled = (cancellation: Cancellation | null): string | null =>
  cancellation ? `Cancelled: ${cancellation.reason}` : null;

/** A question's first line, shortened, as its title. */
function headline(body: string): string {
  const first = body.trim().split('\n')[0]?.trim() ?? '';
  return first.length > 120 ? `${first.slice(0, 119)}…` : first;
}

function channelName(org: OrgState, channel: string): string {
  const ref = parseChannel(channel);
  if (!ref || ref.kind === 'company') return '#company';
  if (ref.kind === 'department') return `#${ref.department}`;
  return ref.members.map((m) => actorName(org, m)).join(' + ');
}

export interface KnowledgeSearchOptions {
  readonly now: () => number;
  readonly messageDays?: number;
}

export interface SearchRequest {
  readonly viewer: Actor;
  readonly query: string;
  readonly limit?: number;
}

/**
 * A company's search (ADR-0026): keeps a text index in step with the company model, and ranks
 * matches with BM25 over the documents the viewer may see, weighted by source. Hidden documents
 * do not even shift the order of visible ones.
 */
export class KnowledgeSearch {
  readonly #index: TextIndex;
  readonly #options: KnowledgeSearchOptions;
  #documents = new Map<string, SearchDocument>();
  #model: CompanyModel | null = null;
  /** When the oldest message in the corpus leaves the window. */
  #expires = Number.POSITIVE_INFINITY;

  constructor(index: TextIndex, options: KnowledgeSearchOptions) {
    this.#index = index;
    this.#options = options;
  }

  /** Brings the index up to date. Cheap when the model is unchanged and no message has aged out. */
  refresh(model: CompanyModel): void {
    const now = this.#options.now();
    if (model === this.#model && now < this.#expires) return;
    const documents = knowledgeCorpus(model, {
      now,
      ...(this.#options.messageDays === undefined
        ? {}
        : { messageDays: this.#options.messageDays }),
    });
    const next = new Map(documents.map((d) => [d.ref, d]));
    const removed = [...this.#documents.keys()].filter((ref) => !next.has(ref));
    const changed = documents.filter((d) => {
      const old = this.#documents.get(d.ref);
      return !old || old.title !== d.title || old.text !== d.text;
    });
    if (removed.length > 0) this.#index.remove(removed);
    if (changed.length > 0) {
      this.#index.put(changed.map((d) => ({ id: d.ref, text: `${d.title}\n\n${d.text}` })));
    }
    this.#documents = next;
    this.#model = model;
    let oldest = Number.POSITIVE_INFINITY;
    for (const d of documents)
      if (d.source === 'message' && d.updatedAt < oldest) oldest = d.updatedAt;
    this.#expires = oldest + (this.#options.messageDays ?? MESSAGE_DAYS_DEFAULT) * DAY_MS;
  }

  /** The best matches a viewer may see, best first. */
  search(model: CompanyModel, request: SearchRequest): SearchHit[] {
    this.refresh(model);
    const limit = request.limit ?? SEARCH_LIMIT_DEFAULT;
    const terms = this.#index.terms(request.query);
    if (terms.length === 0 || limit <= 0) return [];

    const { org } = model;
    const all = request.viewer === 'board' || request.viewer === curatorOf(org);
    const visible = new Set<string>();
    let total = 0;
    for (const doc of this.#documents.values()) {
      if (!all && !inAudience(org, doc.audience, request.viewer)) continue;
      visible.add(doc.ref);
      total += this.#index.length(doc.ref);
    }
    if (visible.size === 0) return [];
    const n = visible.size;
    const average = total / n || 1;

    const scores = new Map<string, number>();
    for (const term of terms) {
      const postings = [...this.#index.postings(term)].filter(([ref]) => visible.has(ref));
      if (postings.length === 0) continue;
      const idf = Math.log(1 + (n - postings.length + 0.5) / (postings.length + 0.5));
      for (const [ref, tf] of postings) {
        const length = this.#index.length(ref);
        const score =
          (idf * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * length) / average));
        scores.set(ref, (scores.get(ref) ?? 0) + score);
      }
    }

    const hits: SearchHit[] = [];
    for (const [ref, bm25] of scores) {
      const doc = this.#documents.get(ref);
      if (!doc) continue;
      const score = bm25 * SEARCH_WEIGHTS[doc.source] * (doc.stale ? STALE_WEIGHT : 1);
      hits.push({
        ref,
        source: doc.source,
        title: doc.title,
        snippet: '',
        score: Math.round(score * 1000) / 1000,
        stale: doc.stale,
        updatedAt: doc.updatedAt,
      });
    }
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        b.updatedAt - a.updatedAt ||
        (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0),
    );
    return hits.slice(0, limit).map((hit) => ({
      ...hit,
      snippet: snippetOf(this.#documents.get(hit.ref)?.text ?? '', request.query),
    }));
  }

  /** The indexed document a ref names, if any. */
  document(ref: string): SearchDocument | undefined {
    return this.#documents.get(ref);
  }

  close(): void {
    this.#index.close();
    this.#documents.clear();
    this.#model = null;
  }
}

/**
 * A short excerpt of text around the first word that starts like a query word, on one line, with
 * an ellipsis where it was cut.
 */
export function snippetOf(text: string, query: string, max = SNIPPET_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const lower = flat.toLowerCase();
  let at = -1;
  for (const word of new Set(words(query))) {
    if (word.length < 2) continue;
    const prefix = word.length > 5 ? word.slice(0, -2) : word;
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      'u',
    );
    const found = pattern.exec(lower)?.index ?? -1;
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  let start = at > 40 ? at - 40 : 0;
  if (start > 0) {
    const space = flat.indexOf(' ', start);
    start = space >= 0 && space < at ? space + 1 : start;
  }
  let end = Math.min(flat.length, start + max);
  if (end < flat.length) {
    const space = flat.lastIndexOf(' ', end);
    if (space > start + max / 2) end = space;
  }
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

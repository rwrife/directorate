import {
  agentSleptPayloadSchema,
  type ConflictKind,
  conflictEscalatedPayloadSchema,
  conflictResolvedPayloadSchema,
  EVENT_TYPES,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import {
  type ConflictEscalation,
  caseClash,
  contentHash,
  type FileConflict,
  type FilesResult,
  type FilesState,
} from './files.js';
import {
  escalatePageConflict,
  isPageConflict,
  type KnowledgeContext,
  type KnowledgeState,
  type PageConflict,
  pageConflictOwner,
  pageSnapshotText,
  resolvePageConflict,
} from './knowledge.js';
import type { OrgState } from './org.js';
import { ceoOf, headOf } from './work.js';

/**
 * Conflicts and the resolution ladder (ADR-0032). The fold finds conflicts as it applies changes,
 * keyed by the entry that lost. The owner, worked out from the org as it is, or the Board settles
 * one with `conflict.resolved`, bound to what it saw as present, or the owner hands it to the
 * Board with `conflict.escalated`.
 */

const STANDARDS_FILE = /^departments\/([^/]+)\/standards\.md$/;
const AGENT_FILE = /^agents\/([^/]+)\.md$/;

/**
 * Who resolves a conflict on a company file: an active agent's id, or null for the Board. A
 * department's head resolves its standards, and the director who hired an agent its file; the
 * CEO stands in for either, and the Board owns the CEO's own file and every other file.
 */
export function fileConflictOwner(org: OrgState, path: string): string | null {
  const active = (id: string | null | undefined) =>
    id && org.agents[id]?.status === 'active' ? id : null;
  const ceo = ceoOf(org);
  const standards = STANDARDS_FILE.exec(path);
  if (standards) return active(headOf(org, standards[1] as string)) ?? active(ceo);
  const agentFile = AGENT_FILE.exec(path);
  if (agentFile) {
    const agent = org.handles[agentFile[1] as string];
    if (agent !== undefined && agent === ceo) return null;
    const hirer = agent ? org.agents[agent]?.hirer : undefined;
    return active(hirer) ?? active(ceo);
  }
  return null;
}

/**
 * Whether a conflict waits for the Board at `now`: the Board owns it, its owner handed it over, or
 * `escalateMs` have passed since the later of its two sides was written. A view, never folded.
 */
export function waitsForBoard(
  conflict: { readonly since: number; readonly escalated: ConflictEscalation | null },
  owner: string | null,
  now: number,
  escalateMs: number,
): boolean {
  return owner === null || conflict.escalated !== null || now - conflict.since >= escalateMs;
}

/** What an owner was last shown of a conflict: who, and what was present then. */
export interface ConflictShown {
  readonly agent: string;
  readonly present: string | null;
}

/**
 * What conflicts are found in, the company's files and its wiki, and what each conflict's owner
 * was last shown of it, by conflict.
 */
export interface ConflictedState {
  readonly files: FilesState;
  readonly knowledge: KnowledgeState;
  readonly conflictsShown: Readonly<Record<string, ConflictShown>>;
}

/** An open conflict, on a company file or a wiki page. */
export type OpenConflict =
  | { readonly kind: 'file'; readonly conflict: FileConflict }
  | { readonly kind: 'page'; readonly conflict: PageConflict };

/** The open conflicts, oldest first. */
export function openConflicts(state: Omit<ConflictedState, 'conflictsShown'>): OpenConflict[] {
  return [
    ...state.files.conflicts.map((conflict) => ({ kind: 'file' as const, conflict })),
    ...state.knowledge.conflicts.map((conflict) => ({ kind: 'page' as const, conflict })),
  ].sort((a, b) => a.conflict.since - b.conflict.since);
}

/** Who resolves a conflict now: an active agent's id, or null for the Board. */
export function conflictOwner(
  org: OrgState,
  found: { readonly kind: ConflictKind; readonly conflict: { readonly path: string } },
): string | null {
  return found.kind === 'file'
    ? fileConflictOwner(org, found.conflict.path)
    : pageConflictOwner(org);
}

/**
 * What is present where a conflict is, to resolve against: a file's content hash (null where
 * there is no file) or a page's snapshot hash.
 */
export function conflictPresent(
  state: Omit<ConflictedState, 'conflictsShown'>,
  found:
    | { readonly kind: 'file'; readonly conflict: { readonly path: string } }
    | { readonly kind: 'page'; readonly conflict: { readonly page: string } },
): string | null {
  return found.kind === 'file'
    ? (state.files.files[found.conflict.path]?.hash ?? null)
    : (state.knowledge.pages[found.conflict.page]?.snapshot ?? null);
}

/**
 * The text a conflict's side holds, by its hash: a file's content, or a page's title, department
 * and readers, then its body. Null for no file or content this office does not have.
 */
export function conflictText(
  state: Omit<ConflictedState, 'conflictsShown'>,
  kind: ConflictKind,
  hash: string | null,
): string | null {
  if (hash === null) return null;
  if (kind === 'file') return state.files.contents[hash] ?? null;
  const snapshot = state.knowledge.snapshots[hash];
  return snapshot ? pageSnapshotText(snapshot) : null;
}

/** An open conflict that waits for its owner to see it as it is now (ADR-0032). */
export interface ConflictNotice {
  /** The conflict: the entry that lost. */
  readonly conflict: string;
  readonly kind: ConflictKind;
  readonly present: string | null;
  readonly since: number;
}

/**
 * The open conflicts that fall to an agent and that it was not shown as they are now, oldest
 * first. They follow ownership: a conflict whose owner changes waits for the new owner, and one
 * that closes waits for nobody. One the owner handed to the Board waits for the Board instead.
 */
export function conflictNoticesFor(
  state: ConflictedState & { readonly org: OrgState },
  agent: string,
): ConflictNotice[] {
  const notices: ConflictNotice[] = [];
  for (const found of openConflicts(state)) {
    const { conflict } = found;
    if (conflict.escalated !== null || conflictOwner(state.org, found) !== agent) continue;
    const present = conflictPresent(state, found);
    const shown = state.conflictsShown[conflict.change];
    if (shown?.agent === agent && shown.present === present) continue;
    notices.push({ conflict: conflict.change, kind: found.kind, present, since: conflict.since });
  }
  return notices;
}

/**
 * Applies `conflict.resolved` and `conflict.escalated` (ADR-0032), to the page or the file whose
 * conflict they name, and records the conflicts a wake showed its agent.
 */
export function applyConflictEvent(
  state: ConflictedState,
  context: KnowledgeContext,
  event: SignedEvent,
): ConflictedState | { readonly reject: string } {
  if (event.type === EVENT_TYPES.agentSlept) return shownTo(state, event);
  const resolving = event.type === EVENT_TYPES.conflictResolved;
  if (!resolving && event.type !== EVENT_TYPES.conflictEscalated) return state;
  const named = (event.payload as { conflict?: unknown } | null)?.conflict;
  if (typeof named === 'string' && isPageConflict(state.knowledge, named)) {
    const view = { ...context, knowledge: state.knowledge };
    const knowledge = resolving
      ? resolvePageConflict(view, event)
      : escalatePageConflict(view, event);
    return 'reject' in knowledge ? knowledge : { ...state, knowledge };
  }
  const files = resolving
    ? resolve(state.files, context.org, event)
    : escalate(state.files, context.org, event);
  return 'reject' in files ? files : { ...state, files };
}

/** Records what a wake showed its agent of the conflicts still open. */
function shownTo(state: ConflictedState, event: SignedEvent): ConflictedState {
  // Already checked by the wake reducer.
  const slept = parsePayload(agentSleptPayloadSchema, event.payload);
  if (!slept.ok || !slept.value.conflicts?.length) return state;
  const open = new Set(openConflicts(state).map((f) => f.conflict.change));
  let shown = state.conflictsShown;
  for (const { conflict, present } of slept.value.conflicts) {
    if (open.has(conflict)) shown = { ...shown, [conflict]: { agent: event.actor, present } };
  }
  return shown === state.conflictsShown ? state : { ...state, conflictsShown: shown };
}

function resolve(state: FilesState, org: OrgState, event: SignedEvent): FilesResult {
  const parsed = parsePayload(conflictResolvedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const { conflict: id, against, keep, content, reason } = parsed.value;
  const conflict = openConflict(state, id);
  if ('reject' in conflict) return conflict;
  const { path } = conflict;
  if (event.actor !== 'board') {
    const owner = fileConflictOwner(org, path);
    if (event.actor !== owner) return { reject: notOwner(org, owner) };
    if (keep === 'merged') {
      return {
        reject: 'An agent chooses a side of a company file; only the Board writes merged text',
      };
    }
    if (keep === 'proposed' && conflict.proposed === null) {
      return { reject: 'Only the Board removes a company file' };
    }
  }
  if ((state.files[path]?.hash ?? null) !== against) {
    return { reject: `${path} changed since the conflict was shown; look at it again` };
  }

  const settled = {
    ...state,
    conflicts: state.conflicts.filter((c) => c.change !== id),
    resolved: [
      ...state.resolved,
      { conflict, entry: event.id, by: event.actor, keep, reason, at: event.ts },
    ],
  };
  if (keep === 'current') return settled;
  const next = keep === 'merged' ? contentHash(content as string) : conflict.proposed;
  if (next !== null) {
    const clash = caseClash(state, path);
    if (clash) return { reject: clash };
  }
  const contents =
    keep === 'merged' && next !== null && state.contents[next] === undefined
      ? { ...state.contents, [next]: content as string }
      : state.contents;
  return {
    ...settled,
    files: { ...state.files, [path]: { hash: next, entry: event.id, at: event.ts } },
    contents,
  };
}

function escalate(state: FilesState, org: OrgState, event: SignedEvent): FilesResult {
  const parsed = parsePayload(conflictEscalatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const conflict = openConflict(state, parsed.value.conflict);
  if ('reject' in conflict) return conflict;
  const owner = fileConflictOwner(org, conflict.path);
  if (owner === null) return { reject: 'The Board owns this conflict already' };
  if (event.actor !== owner) {
    return { reject: `Only @${org.agents[owner]?.handle} hands this conflict to the Board` };
  }
  if (conflict.escalated) return { reject: 'The conflict was handed to the Board already' };
  const escalated = {
    entry: event.id,
    by: event.actor,
    reason: parsed.value.reason,
    at: event.ts,
  };
  return {
    ...state,
    conflicts: state.conflicts.map((c) => (c.change === conflict.change ? { ...c, escalated } : c)),
  };
}

function openConflict(state: FilesState, id: string): FileConflict | { reject: string } {
  const open = state.conflicts.find((c) => c.change === id);
  if (open) return open;
  const done = state.resolved.some((r) => r.conflict.change === id);
  return {
    reject: done
      ? `Conflict ${id.slice(0, 12)} was resolved already`
      : `There is no open conflict ${id.slice(0, 12)}`,
  };
}

function notOwner(org: OrgState, owner: string | null): string {
  const handle = owner ? org.agents[owner]?.handle : undefined;
  return handle
    ? `Only @${handle} or the Board resolves this conflict`
    : 'Only the Board resolves this conflict';
}

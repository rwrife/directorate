import { createHash } from 'node:crypto';
import {
  type Actor,
  type ConflictKeep,
  EVENT_TYPES,
  fileRemovedPayloadSchema,
  fileWrittenPayloadSchema,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import { mergeLines } from './merge.js';

/** A company file as the ledger has it: its content's hash, or null once it is removed. */
export interface CompanyFile {
  readonly hash: string | null;
  /** The entry that set it: a file event or a conflict's resolution. */
  readonly entry: string;
  /** When that entry says it was written. */
  readonly at: number;
}

/** A change to a file that did not take effect, kept until a later change settles it. */
export interface FileConflict {
  readonly path: string;
  /** The file event that lost. */
  readonly change: string;
  readonly office: string;
  /** What the change was made against, and the content it would have written (null: removal). */
  readonly base: string | null;
  readonly proposed: string | null;
  /** The content that stayed. */
  readonly current: string | null;
  readonly reason: string;
  /** Who made the change that lost, and when it says it was made. */
  readonly by: Actor;
  readonly at: number;
  /** The entry that wrote the content that stayed; null if none had. */
  readonly kept: string | null;
  /** When the later of the two was written; a conflict waits for the Board counting from it. */
  readonly since: number;
  /** The owner handed it to the Board (ADR-0032). */
  readonly escalated: ConflictEscalation | null;
}

export interface ConflictEscalation {
  readonly entry: string;
  readonly by: Actor;
  readonly reason: string;
  readonly at: number;
}

/** A conflict that was resolved, and how (ADR-0032). */
export interface ResolvedFileConflict {
  readonly conflict: FileConflict;
  readonly entry: string;
  readonly by: Actor;
  readonly keep: ConflictKeep;
  readonly reason: string;
  readonly at: number;
}

export interface FilesState {
  readonly files: Readonly<Record<string, CompanyFile>>;
  /**
   * Every content seen during the fold, by hash: what file events recorded and what merges made.
   * A change can only be merged against a base found here, so offices holding the same entries
   * agree on every merge, whatever order the entries arrived in.
   */
  readonly contents: Readonly<Record<string, string>>;
  readonly conflicts: readonly FileConflict[];
  /** Conflicts resolved with `conflict.resolved`, oldest first. */
  readonly resolved: readonly ResolvedFileConflict[];
}

export type FilesResult = FilesState | { readonly reject: string };

export function emptyFiles(): FilesState {
  return { files: {}, contents: {}, conflicts: [], resolved: [] };
}

export const contentHash = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** A file's current content, or undefined if the ledger has none or it was removed. */
export function fileContent(state: FilesState, path: string): string | undefined {
  const hash = state.files[path]?.hash;
  return hash ? state.contents[hash] : undefined;
}

/** The paths of files the ledger holds, sorted. */
export function filePaths(state: FilesState): string[] {
  return Object.entries(state.files)
    .filter(([, file]) => file.hash !== null)
    .map(([path]) => path)
    .sort();
}

/** Why a file cannot be written at `path`: another file differs from it only by case; else null. */
export function caseClash(state: FilesState, path: string): string | null {
  const lower = path.toLowerCase();
  const clash = Object.keys(state.files).find(
    (other) => other !== path && other.toLowerCase() === lower && state.files[other]?.hash,
  );
  return clash ? `"${path}" differs from "${clash}" only by case` : null;
}

/**
 * Applies `file.written` and `file.removed` (ADR-0029). Only the Board, or Directorate on its
 * behalf, records them. A change made against the current content applies; a write made against
 * an older content seen in the ledger is merged line by line; anything else keeps the current
 * content and becomes a conflict.
 */
export function applyFileEvent(state: FilesState, event: SignedEvent): FilesResult {
  if (event.type !== EVENT_TYPES.fileWritten && event.type !== EVENT_TYPES.fileRemoved) {
    return state;
  }
  if (event.actor !== 'board' && event.actor !== 'system') {
    return { reject: 'Only the Board changes company files' };
  }
  const written = event.type === EVENT_TYPES.fileWritten;
  const parsed = written
    ? parsePayload(fileWrittenPayloadSchema, event.payload)
    : parsePayload(fileRemovedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const { path, base, resolves } = parsed.value;
  const content = 'content' in parsed.value ? parsed.value.content : null;

  const clash = caseClash(state, path);
  if (clash) return { reject: clash };

  const hash = content === null ? null : contentHash(content);
  const contents =
    content === null || hash === null || state.contents[hash] !== undefined
      ? state.contents
      : { ...state.contents, [hash]: content };
  const current = state.files[path]?.hash ?? null;
  const settled = new Set(resolves);
  const kept = (extra: FileConflict | null): FilesState => ({
    ...state,
    contents,
    conflicts: [
      ...state.conflicts.filter((c) => c.path !== path || !settled.has(c.change)),
      ...(extra ? [extra] : []),
    ],
  });
  const set = (next: string | null, merged?: string): FilesState => {
    const all =
      merged !== undefined && next !== null && contents[next] === undefined
        ? { ...contents, [next]: merged }
        : contents;
    return {
      ...state,
      files: { ...state.files, [path]: { hash: next, entry: event.id, at: event.ts } },
      contents: all,
      conflicts: state.conflicts.filter((c) => c.path !== path || !settled.has(c.change)),
    };
  };
  const present = state.files[path];
  const conflict = (reason: string): FilesState =>
    kept({
      path,
      change: event.id,
      office: event.office,
      base,
      proposed: hash,
      current,
      reason,
      by: event.actor,
      at: event.ts,
      kept: present?.entry ?? null,
      since: Math.max(event.ts, present?.at ?? event.ts),
      escalated: null,
    });

  // Writing what is already there, or removing what is already gone, changes nothing.
  if (hash === current) return hash === null ? kept(null) : set(hash);
  if (base === current) return set(hash);
  if (base === null) return conflict('The file was created elsewhere meanwhile');
  const baseText = state.contents[base];
  if (baseText === undefined) {
    return conflict('It was made against a version this ledger never had');
  }
  if (current === null) return conflict('The file was removed meanwhile');
  if (content === null) return conflict('The file was changed meanwhile');
  const merged = mergeLines(baseText, state.contents[current] as string, content);
  if (merged === null) return conflict('It changed the same lines as another change');
  return set(contentHash(merged), merged);
}

import { createHash } from 'node:crypto';
import {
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
  /** The file event that set it. */
  readonly entry: string;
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
}

export type FilesResult = FilesState | { readonly reject: string };

export function emptyFiles(): FilesState {
  return { files: {}, contents: {}, conflicts: [] };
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

  const lower = path.toLowerCase();
  const clash = Object.keys(state.files).find(
    (other) => other !== path && other.toLowerCase() === lower && state.files[other]?.hash,
  );
  if (clash) return { reject: `"${path}" differs from "${clash}" only by case` };

  const hash = content === null ? null : contentHash(content);
  const contents =
    content === null || hash === null || state.contents[hash] !== undefined
      ? state.contents
      : { ...state.contents, [hash]: content };
  const current = state.files[path]?.hash ?? null;
  const settled = new Set(resolves);
  const kept = (extra: FileConflict | null): FilesState => ({
    files: state.files,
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
      files: { ...state.files, [path]: { hash: next, entry: event.id } },
      contents: all,
      conflicts: state.conflicts.filter((c) => c.path !== path || !settled.has(c.change)),
    };
  };
  const conflict = (reason: string): FilesState =>
    kept({
      path,
      change: event.id,
      office: event.office,
      base,
      proposed: hash,
      current,
      reason,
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

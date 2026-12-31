import { z } from 'zod';
import { EVENT_ID_REGEX } from './events.js';

/**
 * Company files in the ledger (ADR-0029): `file.written` and `file.removed` record changes to the
 * company's definition, so every office folds them into the same files. Only the definition is
 * covered, by an allowlist; wiki pages have their own events.
 */

/** Largest file the ledger carries, in UTF-8 bytes. */
export const MAX_COMPANY_FILE_BYTES = 256 * 1024;
export const MAX_COMPANY_FILE_PATH = 200;

export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** The company's definition: what file events may change. */
const COVERED: readonly RegExp[] = [
  /^company\.yaml$/,
  /^charter\.md$/,
  /^departments\/[^/]+\/department\.yaml$/,
  /^departments\/[^/]+\/[^/]+\.md$/,
  /^agents\/[^/]+\.md$/,
  /^agents\/archived\/[^/]+\.md$/,
];

/**
 * Why a path cannot be a company file, or null if it can. A path is relative, uses `/`, and each
 * segment is a portable file name: letters, digits, `.`, `_` and `-`, not starting with a dot or
 * ending with one, and not a name Windows reserves. It must be in the allowlist.
 */
export function companyFilePathProblem(path: string): string | null {
  if (path.length === 0 || path.length > MAX_COMPANY_FILE_PATH) {
    return `A company file path has 1 to ${MAX_COMPANY_FILE_PATH} characters`;
  }
  for (const segment of path.split('/')) {
    if (!SEGMENT.test(segment)) return `"${path}" is not a portable relative path`;
    if (WINDOWS_RESERVED.test(segment.split('.')[0] ?? '')) {
      return `"${path}" uses a name Windows reserves`;
    }
  }
  if (!COVERED.some((pattern) => pattern.test(path))) {
    return `"${path}" is not part of the company's definition`;
  }
  return null;
}

const filePath = z.string().superRefine((path, ctx) => {
  const problem = companyFilePathProblem(path);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const contentHash = z.string().regex(SHA256_HEX_REGEX, 'Expected a SHA-256 hex digest');
/** Conflicts on the path that this change settles: the file events that lost. */
const resolves = z
  .array(z.string().regex(EVENT_ID_REGEX, 'Expected an entry id'))
  .max(100)
  .default([]);

export const fileWrittenPayloadSchema = z.strictObject({
  path: filePath,
  content: z
    .string()
    .refine(
      (text) => new TextEncoder().encode(text).length <= MAX_COMPANY_FILE_BYTES,
      `A company file is at most ${MAX_COMPANY_FILE_BYTES} bytes`,
    ),
  /** The hash of the content the change was made against, or null where there was no file. */
  base: contentHash.nullable(),
  resolves,
});
export type FileWrittenPayload = z.infer<typeof fileWrittenPayloadSchema>;

export const fileRemovedPayloadSchema = z.strictObject({
  path: filePath,
  base: contentHash,
  resolves,
});
export type FileRemovedPayload = z.infer<typeof fileRemovedPayloadSchema>;

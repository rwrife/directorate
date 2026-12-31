import { z } from 'zod';
import { EVENT_ID_REGEX } from './events.js';
import { MAX_COMPANY_FILE_BYTES, SHA256_HEX_REGEX } from './file-events.js';

/**
 * Conflicts and their resolution (ADR-0032). The fold finds conflicts, keyed by the entry that
 * lost; `conflict.resolved` settles one, bound to what its resolver saw as present, and
 * `conflict.escalated` hands one to the Board.
 */

/** Keep what is there, take the change that lost, or write the two put together. */
export const CONFLICT_KEEPS = ['current', 'proposed', 'merged'] as const;
export type ConflictKeep = (typeof CONFLICT_KEEPS)[number];

export const CONFLICT_REASON_MAX = 2000;
/** A hash prefix names what is present to the API when it has at least this many characters. */
export const CONFLICT_AGAINST_PREFIX_MIN = 8;
/** What `against` says to the API where there is no file. */
export const CONFLICT_AGAINST_NONE = 'none';

const entryId = z.string().regex(EVENT_ID_REGEX, 'Expected an entry id');
const reason = z.string().trim().min(1, 'Say why').max(CONFLICT_REASON_MAX);
const content = z
  .string()
  .refine(
    (text) => new TextEncoder().encode(text).length <= MAX_COMPANY_FILE_BYTES,
    `Merged text is at most ${MAX_COMPANY_FILE_BYTES} bytes`,
  );

/** Merged text comes with `keep: 'merged'`, and only with it. */
function mergedHasContent(
  value: { readonly keep: ConflictKeep; readonly content?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.keep === 'merged' && value.content === undefined) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'Give the merged text' });
  }
  if (value.keep !== 'merged' && value.content !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'Only merged text has content' });
  }
}

export const conflictResolvedPayloadSchema = z
  .strictObject({
    /** The entry that lost. */
    conflict: entryId,
    /** The hash of what the resolver saw as present; null where there was no file. */
    against: z.string().regex(SHA256_HEX_REGEX, 'Expected a SHA-256 hex digest').nullable(),
    keep: z.enum(CONFLICT_KEEPS),
    content: content.optional(),
    reason,
  })
  .superRefine(mergedHasContent);
export type ConflictResolvedPayload = z.infer<typeof conflictResolvedPayloadSchema>;

export const conflictEscalatedPayloadSchema = z.strictObject({ conflict: entryId, reason });
export type ConflictEscalatedPayload = z.infer<typeof conflictEscalatedPayloadSchema>;

/** `POST /v1/companies/:slug/conflicts/:id/resolve`: the Board resolves a conflict. */
export const resolveConflictRequestSchema = z
  .strictObject({
    /**
     * The hash of what is present, as `conflict show` gave it, or a prefix of it; `none` where
     * there is no file. The Board resolves only what it reviewed.
     */
    against: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        new RegExp(`^(?:[0-9a-f]{${CONFLICT_AGAINST_PREFIX_MIN},64}|${CONFLICT_AGAINST_NONE})$`),
        'Give the hash of what is present, as conflict show printed it',
      ),
    keep: z.enum(CONFLICT_KEEPS),
    content: content.optional(),
    reason,
  })
  .superRefine(mergedHasContent);
export type ResolveConflictRequest = z.infer<typeof resolveConflictRequestSchema>;

/** A conflict as a tool names it: its id, or a unique prefix of 8 or more characters. */
const conflictRef = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{8,64}$/, 'Expected a conflict id, or a prefix of at least 8 characters');

/** What the `conflict.resolve` tool is called with, once checked. */
export interface ConflictResolveArguments {
  readonly conflict: string;
  readonly against: string;
  readonly keep: ConflictKeep;
  readonly content?: string;
  readonly reason: string;
}

/**
 * Arguments of the `conflict.resolve` tool (ADR-0032): the owner resolves a conflict that fell to
 * it, against what it was shown as present. Unknown keys are ignored: models add them, and a null
 * `content` is none.
 */
export const conflictResolveArgumentsSchema = z
  .object({
    conflict: conflictRef,
    /** The hash of what is present, as the wake showed it, or a prefix of it; `none` for no file. */
    against: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        new RegExp(`^(?:[0-9a-f]{${CONFLICT_AGAINST_PREFIX_MIN},64}|${CONFLICT_AGAINST_NONE})$`),
        'Give the present hash the conflict was shown with',
      ),
    keep: z.enum(CONFLICT_KEEPS),
    content: content.nullish(),
    reason,
  })
  .transform(
    ({ content: text, ...rest }): ConflictResolveArguments =>
      text == null ? rest : { ...rest, content: text },
  )
  .superRefine(mergedHasContent);

/** Arguments of the `conflict.escalate` tool: the owner hands a conflict to the Board. */
export const conflictEscalateArgumentsSchema = z.object({ conflict: conflictRef, reason });
export type ConflictEscalateArguments = z.infer<typeof conflictEscalateArgumentsSchema>;

export const CONFLICT_KINDS = ['file', 'page'] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

/** One of the two entries a conflict is between. */
export interface ConflictSideView {
  entry: string;
  /** `board`, `system` or `@handle`. */
  by: string;
  office: string;
  officeName: string;
  at: string;
}

/** `GET /v1/companies/:slug/conflicts` (ADR-0032). */
export interface ConflictView {
  /** The entry that lost. */
  id: string;
  kind: ConflictKind;
  /** The file's path, or the page's. */
  path: string;
  /** The page's id, for a page. */
  page: string | null;
  /** Why the change did not apply. */
  reason: string;
  /** The change that lost. */
  lost: ConflictSideView;
  /** The entry that wrote what was present when the conflict was found; null if none did. */
  kept: ConflictSideView | null;
  /** Who resolves it now: an agent, or null for the Board. */
  owner: { id: string; handle: string } | null;
  status: 'open' | 'resolved';
  /** When the later of its two sides was written; its time to wait for the Board counts from it. */
  since: string;
  /** Whether it waits for the Board: the Board's own, handed over, or left too long. */
  waitsForBoard: boolean;
  escalated: { entry: string; by: string; reason: string; at: string } | null;
  resolution: {
    entry: string;
    by: string;
    keep: ConflictKeep;
    reason: string;
    at: string;
  } | null;
}

export interface ConflictsView {
  /** Minutes an owner has before a conflict waits for the Board. */
  escalateMinutes: number;
  conflicts: ConflictView[];
}

/** One line of a diff: unchanged, removed or added. */
export interface DiffLineView {
  op: ' ' | '-' | '+';
  text: string;
}

/**
 * `GET /v1/companies/:slug/conflicts/:id`: the conflict with both sides and what each changed. For
 * a page, each text is its title, department and readers, then its body, and merged `content` is
 * a new body.
 */
export interface ConflictDetail extends ConflictView {
  /** The hash of what is present now, to resolve against; null where there is no file. */
  present: string | null;
  /** The content the change that lost was made against; null if there was none or it is unknown. */
  baseText: string | null;
  presentText: string | null;
  /** What the change that lost would have written; null for a removal. */
  proposedText: string | null;
  /** What each side changed from the base; empty where the base is unknown. */
  changes: { present: DiffLineView[]; proposed: DiffLineView[] };
}

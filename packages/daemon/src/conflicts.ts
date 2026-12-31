import {
  diffLines,
  type FileConflict,
  fileConflictOwner,
  modelDenial,
  type PageConflict,
  type PageSnapshot,
  pageConflictOwner,
  type ResolvedFileConflict,
  type ResolvedPageConflict,
  waitsForBoard,
} from '@directorate/core';
import {
  CONFLICT_AGAINST_NONE,
  type ConflictCounts,
  type ConflictDetail,
  type ConflictSideView,
  type ConflictsView,
  type ConflictView,
  conflictSettings,
  type DiffLineView,
  EVENT_TYPES,
  type ResolveConflictRequest,
  type SignedEvent,
} from '@directorate/shared';
import type { HostedCompany } from './companies.js';
import { ApiError } from './errors.js';
import { actorName } from './messages.js';

/** A conflict on a company file or a wiki page, open or resolved (ADR-0032). */
type Found =
  | {
      readonly kind: 'file';
      readonly conflict: FileConflict;
      readonly resolution: ResolvedFileConflict | null;
    }
  | {
      readonly kind: 'page';
      readonly conflict: PageConflict;
      readonly resolution: ResolvedPageConflict | null;
    };

const iso = (ms: number) => new Date(ms).toISOString();

/** Open conflicts, oldest first, then resolved ones in the order they were resolved. */
function all(company: HostedCompany): Found[] {
  const { files, knowledge } = company.runner.state;
  const open: Found[] = [
    ...files.conflicts.map((conflict) => ({ kind: 'file' as const, conflict, resolution: null })),
    ...knowledge.conflicts.map((conflict) => ({
      kind: 'page' as const,
      conflict,
      resolution: null,
    })),
  ].sort((a, b) => a.conflict.since - b.conflict.since);
  const resolved: Found[] = [
    ...files.resolved.map((resolution) => ({
      kind: 'file' as const,
      conflict: resolution.conflict,
      resolution,
    })),
    ...knowledge.resolved.map((resolution) => ({
      kind: 'page' as const,
      conflict: resolution.conflict,
      resolution,
    })),
  ].sort((a, b) => (a.resolution?.at ?? 0) - (b.resolution?.at ?? 0));
  return [...open, ...resolved];
}

const escalateMs = (company: HostedCompany) =>
  conflictSettings(company.definition.config).escalateMinutes * 60_000;

/** Who resolves a conflict now: an agent's id, or null for the Board. */
function ownerOf(company: HostedCompany, found: Found): string | null {
  const { org } = company.runner.state;
  return found.kind === 'file'
    ? fileConflictOwner(org, found.conflict.path)
    : pageConflictOwner(org);
}

/** What is present where a conflict is: a file's content hash or a page's snapshot hash. */
function presentOf(company: HostedCompany, found: Found): string | null {
  const { files, knowledge } = company.runner.state;
  return found.kind === 'file'
    ? (files.files[found.conflict.path]?.hash ?? null)
    : (knowledge.pages[found.conflict.page]?.snapshot ?? null);
}

/** Open conflicts, and how many of them wait for the Board. */
export function conflictCounts(company: HostedCompany): ConflictCounts {
  const open = all(company).filter((f) => f.resolution === null);
  const now = company.now();
  const limit = escalateMs(company);
  return {
    open: open.length,
    waitingForBoard: open.filter((f) => waitsForBoard(f.conflict, ownerOf(company, f), now, limit))
      .length,
  };
}

/** The open conflicts, oldest first, and with `all` the resolved ones after them. */
export async function listConflicts(
  company: HostedCompany,
  options: { readonly all?: boolean } = {},
): Promise<ConflictsView> {
  const found = all(company).filter((f) => options.all || f.resolution === null);
  const kept = await keptEntries(company, found);
  return {
    escalateMinutes: conflictSettings(company.definition.config).escalateMinutes,
    conflicts: found.map((f) => view(company, f, kept)),
  };
}

/** A page as text: its title, department and readers, then its body. */
function pageText(page: PageSnapshot | undefined): string | null {
  if (!page) return null;
  const readers = page.acl ? page.acl.read.join(', ') : 'everyone';
  return `title: ${page.title}\ndepartment: ${page.department ?? 'none'}\nreaders: ${readers}\n\n${page.body}\n`;
}

/** A conflict with both sides, what each changed from the base, and what is present now. */
export async function conflictDetail(company: HostedCompany, ref: string): Promise<ConflictDetail> {
  const found = findConflict(company, ref);
  const present = presentOf(company, found);
  const { contents } = company.runner.state.files;
  const { snapshots } = company.runner.state.knowledge;
  const text = (hash: string | null) =>
    hash === null
      ? null
      : found.kind === 'file'
        ? (contents[hash] ?? null)
        : pageText(snapshots[hash]);
  const { base, proposed } = found.conflict;
  const baseText = text(base);
  const presentText = text(present);
  const proposedText = text(proposed);
  const known = base === null || baseText !== null;
  const changes = (after: string | null) =>
    known ? lines(diffLines(baseText ?? '', after ?? '')) : [];
  return {
    ...view(company, found, await keptEntries(company, [found])),
    present,
    baseText,
    presentText,
    proposedText,
    changes: { present: changes(presentText), proposed: changes(proposedText) },
  };
}

/**
 * The Board resolves a conflict, against what it reviewed as present (ADR-0032): `against` is
 * the hash `conflict show` printed, or a prefix of it. If the file or page changed since, it is
 * refused. Hand edits to company files are recorded first, so one made since counts as a change;
 * what the resolution keeps is then written to disk.
 */
export async function resolveConflict(
  company: HostedCompany,
  ref: string,
  request: ResolveConflictRequest,
): Promise<{ conflict: ConflictDetail; events: SignedEvent[] }> {
  await company.files.sync();
  const found = findConflict(company, ref);
  const { conflict, resolution } = found;
  if (resolution) {
    const by = resolution.by === 'board' ? 'the Board' : actorName(company, resolution.by);
    throw new ApiError('conflict', `The conflict was resolved already, by ${by}`);
  }
  const state = company.runner.state;
  const present = presentOf(company, found);
  const seen =
    request.against === CONFLICT_AGAINST_NONE
      ? present === null
      : (present?.startsWith(request.against) ?? false);
  if (!seen) {
    throw new ApiError(
      'conflict',
      `${conflict.path} changed since you looked at it; run conflict show again`,
    );
  }
  const draft = {
    type: EVENT_TYPES.conflictResolved,
    actor: 'board' as const,
    subject: conflict.change,
    payload: {
      conflict: conflict.change,
      against: present,
      keep: request.keep,
      ...(request.content === undefined ? {} : { content: request.content }),
      reason: request.reason,
    },
  };
  const denied = modelDenial(state, draft, { office: company.ledger.officeId, ts: company.now() });
  if (denied) throw new ApiError('conflict', denied);
  const events = await company.ledger.append(draft);
  await company.runner.idle();
  const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
  if (rejected) {
    throw new ApiError('conflict', `The resolution was recorded but rejected: ${rejected.reason}`);
  }
  if (found.kind === 'file') await company.files.sync();
  else await company.wiki.sync();
  return { conflict: await conflictDetail(company, conflict.change), events };
}

/** Finds a conflict by the id of the entry that lost, or a unique prefix of 8 or more of it. */
function findConflict(company: HostedCompany, ref: string): Found {
  const key = ref.trim().toLowerCase();
  const matches =
    key.length >= 8 ? all(company).filter((f) => f.conflict.change.startsWith(key)) : [];
  if (matches.length > 1) {
    throw new ApiError(
      'bad_request',
      `"${ref}" matches ${matches.length} conflicts; give more of the id`,
    );
  }
  const found = matches[0];
  if (!found) throw new ApiError('not_found', `There is no conflict ${ref}`);
  return found;
}

/** The entries that wrote what was present when each conflict was found. */
async function keptEntries(
  company: HostedCompany,
  found: readonly Found[],
): Promise<Map<string, SignedEvent>> {
  const ids = found.flatMap((f) => (f.conflict.kept ? [f.conflict.kept] : []));
  return ids.length > 0 ? company.store.getMany(ids) : new Map();
}

function view(company: HostedCompany, found: Found, kept: Map<string, SignedEvent>): ConflictView {
  const { conflict, resolution } = found;
  const { org, offices } = company.runner.state;
  const side = (entry: string, by: string, office: string, at: number): ConflictSideView => ({
    entry,
    by: actorName(company, by),
    office,
    officeName: offices[office]?.name ?? office,
    at: iso(at),
  });
  const keptEntry = conflict.kept ? kept.get(conflict.kept) : undefined;
  const owner = ownerOf(company, found);
  const handle = owner ? org.agents[owner]?.handle : undefined;
  return {
    id: conflict.change,
    kind: found.kind,
    path: conflict.path,
    page: found.kind === 'page' ? found.conflict.page : null,
    reason: conflict.reason,
    lost: side(conflict.change, conflict.by, conflict.office, conflict.at),
    kept: keptEntry ? side(keptEntry.id, keptEntry.actor, keptEntry.office, keptEntry.ts) : null,
    owner: owner && handle ? { id: owner, handle } : null,
    status: resolution ? 'resolved' : 'open',
    since: iso(conflict.since),
    waitsForBoard:
      resolution === null && waitsForBoard(conflict, owner, company.now(), escalateMs(company)),
    escalated: conflict.escalated
      ? {
          entry: conflict.escalated.entry,
          by: actorName(company, conflict.escalated.by),
          reason: conflict.escalated.reason,
          at: iso(conflict.escalated.at),
        }
      : null,
    resolution: resolution
      ? {
          entry: resolution.entry,
          by: actorName(company, resolution.by),
          keep: resolution.keep,
          reason: resolution.reason,
          at: iso(resolution.at),
        }
      : null,
  };
}

function lines(diff: ReturnType<typeof diffLines>): DiffLineView[] {
  return (diff ?? []).map((line) => ({ op: line.op, text: line.text.replace(/\r?\n$/, '') }));
}

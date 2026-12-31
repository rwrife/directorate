import {
  actorName,
  type CompanyDefinition,
  type CompanyModel,
  type ConflictNotice,
  conflictOwner,
  conflictPresent,
  conflictText,
  diffLines,
  type OpenConflict,
  openConflicts,
} from '@directorate/core';
import { conflictSettings } from '@directorate/shared';

/**
 * What an owner is shown of the conflicts that fall to it (ADR-0032): for each, what it is on and
 * why the two changes conflicted, who made each and where, what each changed from the base they
 * share as line diffs, cut to fit, and the hash of what is present, which it names as `against`.
 */

/** Who wrote an entry, where and when; for the side of a conflict that stayed. */
export interface EntrySide {
  readonly actor: string;
  readonly office: string;
  readonly ts: number;
}

/** A conflict a wake showed, with what was present as shown. */
export type ShownConflict = { readonly conflict: string; readonly present: string | null };

export interface ConflictBriefs {
  /** The conflicts other than the one that woke the agent; null if there are none. */
  readonly text: string | null;
  readonly shown: readonly ShownConflict[];
}

/** Conflicts shown are named by this many characters of their id; tools take 8 or more. */
const SHORT = 12;
/** Conflicts a wake lists besides the one that woke it, at most. */
export const CONFLICTS_SHOWN = 5;
/** Changed lines shown for each side of a conflict, at most, and characters per line. */
export const CONFLICT_DIFF_LINES = 40;
const LINE_MAX = 200;

/** The open conflicts that fall to an agent and that it has not handed to the Board, oldest first. */
export function ownedConflicts(model: CompanyModel, agent: string): OpenConflict[] {
  return openConflicts(model).filter(
    (found) => found.conflict.escalated === null && conflictOwner(model.org, found) === agent,
  );
}

/** The entries that wrote what stayed in the conflicts that fall to an agent, to say who did. */
export function keptEntriesOf(model: CompanyModel, agent: string): string[] {
  return ownedConflicts(model, agent).flatMap((f) => (f.conflict.kept ? [f.conflict.kept] : []));
}

/** What woke the agent for a conflict: the conflict, and how to resolve it. */
export function conflictTrigger(
  model: CompanyModel,
  definition: CompanyDefinition,
  tools: readonly string[],
  notice: ConflictNotice,
  kept: ReadonlyMap<string, EntrySide>,
): string {
  const found = openConflicts(model).find((f) => f.conflict.change === notice.conflict);
  const short = notice.conflict.slice(0, SHORT);
  if (!found) {
    return `You were woken about conflict ${short}, which was resolved meanwhile. Nothing needs doing.`;
  }
  return [
    `You were woken because a conflict on ${subject(model, found)} falls to you (conflict ${short}).`,
    '',
    conflictBlock(model, found, kept),
    '',
    howToResolve(definition, tools, [found]),
  ].join('\n');
}

/** The other conflicts that fall to the agent, besides the one that woke it. */
export function conflictBriefs(
  model: CompanyModel,
  definition: CompanyDefinition,
  agent: { readonly id: string; readonly tools: readonly string[] },
  trigger: ConflictNotice | null,
  kept: ReadonlyMap<string, EntrySide>,
): ConflictBriefs {
  const others = ownedConflicts(model, agent.id).filter(
    (f) => f.conflict.change !== trigger?.conflict,
  );
  if (others.length === 0) return { text: null, shown: [] };
  const listed = others.slice(0, CONFLICTS_SHOWN);
  const heading = trigger ? 'Other conflicts that fall to you' : 'Conflicts that fall to you';
  const lines = [
    `# ${heading} (${others.length}, oldest first)`,
    '',
    'Changes made apart at two offices conflicted, and you decide which stays.',
    '',
  ];
  if (!trigger) lines.push(howToResolve(definition, agent.tools, listed), '');
  for (const found of listed) lines.push(conflictBlock(model, found, kept), '');
  if (others.length > listed.length) {
    lines.push(`…and ${others.length - listed.length} more, shown once these are resolved.`, '');
  }
  return {
    text: lines.join('\n').trimEnd(),
    shown: listed.map((found) => ({
      conflict: found.conflict.change,
      present: conflictPresent(model, found),
    })),
  };
}

/** What a conflict is on: a company file, or a page by its title. */
function subject(model: CompanyModel, found: OpenConflict): string {
  if (found.kind === 'file') return `the company file ${found.conflict.path}`;
  const title = model.knowledge.pages[found.conflict.page]?.title ?? found.conflict.path;
  return `the wiki page "${title}" (${found.conflict.path})`;
}

/** One conflict as clearly delimited content, since its sides are other people's text. */
function conflictBlock(
  model: CompanyModel,
  found: OpenConflict,
  kept: ReadonlyMap<string, EntrySide>,
): string {
  const { conflict } = found;
  const present = conflictPresent(model, found);
  const keptSide = conflict.kept ? kept.get(conflict.kept) : undefined;
  const lines = [
    `Why: ${conflict.reason}.`,
    `The change that lost: by ${side(model, conflict.by, conflict.office, conflict.at)}.`,
    keptSide
      ? `What stayed: written by ${side(model, keptSide.actor, keptSide.office, keptSide.ts)}.`
      : null,
    ...sides(model, found, present),
  ].filter((line): line is string => line !== null);
  const body = lines.join('\n').replace(/<(\/?)conflict/gi, '<$1 conflict');
  const attributes = [
    `id="${conflict.change.slice(0, SHORT)}"`,
    `on="${conflict.path}"`,
    `present="${present ?? 'none'}"`,
  ];
  return `<conflict ${attributes.join(' ')}>\n${body}\n</conflict>`;
}

function side(model: CompanyModel, actor: string, office: string, at: number): string {
  const where = model.offices[office]?.name ?? office;
  return `${actorName(model.org, actor)} at ${where}, ${new Date(at).toISOString().slice(0, 16)}Z`;
}

/**
 * What each side changed from the base the two share, or, where this office does not have the
 * base, what the change that lost would change from what is there.
 */
function sides(model: CompanyModel, found: OpenConflict, present: string | null): string[] {
  const { kind, conflict } = found;
  const text = (hash: string | null) => conflictText(model, kind, hash);
  const presentText = text(present);
  const proposedText = text(conflict.proposed);
  const gone = 'There is no file now: it was removed.';
  const removal = 'The change that lost would remove the file.';
  const base = conflict.base === null ? '' : text(conflict.base);
  if (base === null) {
    return [
      'The base the two were made against is not known here.',
      ...(present === null ? [gone] : []),
      ...(conflict.proposed === null
        ? [removal]
        : changed(
            'What the change that lost would change from what is there',
            presentText ?? '',
            proposedText,
          )),
    ];
  }
  return [
    ...(present === null
      ? [gone]
      : changed('What is there changed from the base the two share', base, presentText)),
    ...(conflict.proposed === null
      ? [removal]
      : changed('What the change that lost would change from the base', base, proposedText)),
  ];
}

/** The lines `after` changes from `before`, with "…" between runs, cut to fit. */
function changed(title: string, before: string, after: string | null): string[] {
  if (after === null) return [`${title}: its content is not known here.`];
  const diff = diffLines(before, after);
  if (diff === null) return [`${title}: too much to compare.`];
  const out: string[] = [];
  let changes = 0;
  let skipped = false;
  for (const line of diff) {
    if (line.op === ' ') {
      skipped = out.length > 0;
      continue;
    }
    changes++;
    if (changes > CONFLICT_DIFF_LINES) continue;
    if (skipped) out.push('  …');
    skipped = false;
    out.push(`${line.op} ${clip(line.text.replace(/\r?\n$/, ''))}`);
  }
  if (changes === 0) return [`${title}: nothing.`];
  if (changes > CONFLICT_DIFF_LINES) {
    out.push(`  …and ${changes - CONFLICT_DIFF_LINES} more changed lines.`);
  }
  return [`${title}:`, ...out];
}

function clip(text: string): string {
  return text.length > LINE_MAX ? `${text.slice(0, LINE_MAX - 1)}…` : text;
}

/** How the owner resolves the conflicts shown, given its tools. */
function howToResolve(
  definition: CompanyDefinition,
  tools: readonly string[],
  shown: readonly OpenConflict[],
): string {
  const minutes = conflictSettings(definition.config).escalateMinutes;
  if (!tools.includes('conflict.resolve')) {
    return 'You cannot resolve conflicts without conflict.resolve: tell the Board with message.send what you recommend, or leave it, and it waits for the Board.';
  }
  const pages = shown.some((f) => f.kind === 'page');
  const files = shown.some((f) => f.kind === 'file');
  const lines = [
    `Resolve a conflict with conflict.resolve, giving its id, its present hash as against, and why: keep "current" leaves what is there; "proposed" takes the whole change that lost${pages ? '; for a page, "merged" with content writes a new body that puts the two together, keeping its title and readers' : ''}.`,
  ];
  if (files) {
    lines.push(
      'For a company file you choose a whole side: only the Board writes the two together or removes a file.',
    );
  }
  lines.push(
    tools.includes('conflict.escalate')
      ? `If you cannot decide, hand it to the Board with conflict.escalate. One left for ${minutes} minutes waits for the Board too, though you can resolve it until the Board does.`
      : `One left for ${minutes} minutes waits for the Board, though you can resolve it until the Board does.`,
  );
  return lines.join(' ');
}

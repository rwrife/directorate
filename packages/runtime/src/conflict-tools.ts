import {
  actorName,
  type CompanyModel,
  conflictOwner,
  conflictPresent,
  modelDenial,
  type OpenConflict,
  openConflicts,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  CONFLICT_AGAINST_NONE,
  CONFLICT_KEEPS,
  CONFLICT_REASON_MAX,
  type ConflictResolveArguments,
  conflictEscalateArgumentsSchema,
  conflictResolveArgumentsSchema,
  EVENT_TYPES,
  type EventDraft,
  parsePayload,
} from '@directorate/shared';
import { argumentsError, type Tool, type ToolRun } from './tool-types.js';

/**
 * Conflicts (ADR-0032): the owner a conflict falls to resolves it, against what it was shown as
 * present, or hands it to the Board.
 */

const SHORT = 12;
const STANDARDS_FILE = /^departments\/[^/]+\/standards\.md$/;

export const CONFLICT_RESOLVE: ToolSpec = {
  name: 'conflict.resolve',
  description:
    'Resolve a conflict that falls to you: two changes to a company file or a wiki page, made apart at two offices, that could not both apply. Keep "current" to leave what is there, or "proposed" to take the whole change that lost; for a page, "merged" with content writes a new body that puts the two together. Name the present hash the conflict was shown with as against: if it changed since, the call is refused and you are shown the conflict again as it is.',
  parameters: {
    type: 'object',
    properties: {
      conflict: {
        type: 'string',
        description: 'The conflict id, as shown, or a prefix of it of at least 8 characters.',
        maxLength: 64,
      },
      against: {
        type: 'string',
        description:
          'The present hash the conflict was shown with ("none" where there is no file), or a prefix of it of at least 8 characters.',
        maxLength: 64,
      },
      keep: {
        type: 'string',
        enum: [...CONFLICT_KEEPS],
        description: '"current", "proposed", or for a page "merged".',
      },
      content: {
        type: 'string',
        description: 'With keep "merged" only: the page\'s new body.',
      },
      reason: {
        type: 'string',
        description: 'Why you chose it, for whoever reads the history.',
        maxLength: CONFLICT_REASON_MAX,
      },
    },
    required: ['conflict', 'against', 'keep', 'reason'],
    additionalProperties: false,
  },
};

export const CONFLICT_ESCALATE: ToolSpec = {
  name: 'conflict.escalate',
  description:
    'Hand a conflict that falls to you to the Board, when you cannot decide it. It then waits for the Board; you can still resolve it until the Board does.',
  parameters: {
    type: 'object',
    properties: {
      conflict: {
        type: 'string',
        description: 'The conflict id, as shown, or a prefix of it of at least 8 characters.',
        maxLength: 64,
      },
      reason: {
        type: 'string',
        description: 'Why the Board should decide it.',
        maxLength: CONFLICT_REASON_MAX,
      },
    },
    required: ['conflict', 'reason'],
    additionalProperties: false,
  },
};

export const conflictResolve: Tool = {
  spec: CONFLICT_RESOLVE,
  plan(raw, run) {
    const args = parsePayload(conflictResolveArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const checked = checkResolution(args.value, run);
    if ('error' in checked) return checked;
    const { found, draft } = checked;
    const short = found.conflict.change.slice(0, SHORT);
    const { keep } = args.value;
    return {
      drafts: [draft],
      reply: () => ({
        resolved: short,
        keep,
        note:
          keep === 'current'
            ? `What is there stays, and conflict ${short} is resolved.`
            : keep === 'proposed'
              ? `The change that lost is now what is there, and conflict ${short} is resolved.`
              : `The merged body is now the page, and conflict ${short} is resolved.`,
      }),
    };
  },
  // A department's standards are resolved as standards are changed; anything else, as a plan.
  actionClass(raw, run) {
    const args = parsePayload(conflictResolveArgumentsSchema, raw);
    const found = args.ok ? findConflict(run.model, args.value.conflict) : null;
    return found && !('error' in found) && isStandards(found) ? 'standards' : 'plan';
  },
  // An approval records the whole id and the present hash, so an approved resolution of a file or
  // page that changed meanwhile is refused.
  approvalArguments(raw, run) {
    const args = parsePayload(conflictResolveArgumentsSchema, raw);
    if (!args.ok) return null;
    const checked = checkResolution(args.value, run);
    if ('error' in checked) return null;
    const { conflict, against } = checked.draft.payload as {
      conflict: string;
      against: string | null;
    };
    return { ...args.value, conflict, against: against ?? CONFLICT_AGAINST_NONE };
  },
  summarize(raw, run) {
    const args = parsePayload(conflictResolveArgumentsSchema, raw);
    if (!args.ok) return 'Resolve a conflict';
    const found = findConflict(run.model, args.value.conflict);
    const on = 'error' in found ? args.value.conflict : found.conflict.path;
    return `Resolve the conflict on ${on}, keeping ${args.value.keep}`;
  },
};

export const conflictEscalate: Tool = {
  spec: CONFLICT_ESCALATE,
  plan(raw, run) {
    const args = parsePayload(conflictEscalateArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const found = ownConflict(run, args.value.conflict);
    if ('error' in found) return found;
    if (found.conflict.escalated) return { error: 'You handed it to the Board already' };
    const id = found.conflict.change;
    const draft: EventDraft = {
      type: EVENT_TYPES.conflictEscalated,
      actor: run.agent.id as Actor,
      subject: id,
      payload: { conflict: id, reason: args.value.reason },
      causationId: run.causationId,
      correlationId: run.correlationId,
    };
    const denied = modelDenial(run.model, draft, { office: run.office, ts: run.now });
    if (denied) return { error: denied };
    return {
      drafts: [draft],
      reply: () => ({
        escalated: id.slice(0, SHORT),
        note: 'It waits for the Board now. You can still resolve it until the Board does.',
      }),
    };
  },
};

export const CONFLICT_TOOLS: readonly Tool[] = [conflictResolve, conflictEscalate];

/** The resolution to record, or why the agent cannot resolve the conflict so. */
function checkResolution(
  args: ConflictResolveArguments,
  run: ToolRun,
): { readonly found: OpenConflict; readonly draft: EventDraft } | { readonly error: string } {
  const found = ownConflict(run, args.conflict);
  if ('error' in found) return found;
  const { model } = run;
  const present = conflictPresent(model, found);
  const seen =
    args.against === CONFLICT_AGAINST_NONE
      ? present === null
      : (present?.startsWith(args.against) ?? false);
  if (!seen) {
    return {
      error: `${found.conflict.path} changed since the conflict was shown; you will be shown it again as it is now, and can resolve it then`,
    };
  }
  if (found.kind === 'file') {
    if (args.keep === 'merged') {
      return {
        error:
          'You choose a whole side of a company file: keep current or proposed, or hand it to the Board with conflict.escalate. Only the Board writes the two together',
      };
    }
    if (args.keep === 'proposed' && found.conflict.proposed === null) {
      return {
        error: 'The change that lost removes the file, and only the Board removes a company file',
      };
    }
  }
  const id = found.conflict.change;
  const draft: EventDraft = {
    type: EVENT_TYPES.conflictResolved,
    actor: run.agent.id as Actor,
    subject: id,
    payload: {
      conflict: id,
      against: present,
      keep: args.keep,
      ...(args.content === undefined ? {} : { content: args.content }),
      reason: args.reason,
    },
    causationId: run.causationId,
    correlationId: run.correlationId,
  };
  const denied = modelDenial(model, draft, { office: run.office, ts: run.now });
  return denied ? { error: denied } : { found, draft };
}

/** An open conflict that falls to the agent, or why it cannot act on the one named. */
function ownConflict(run: ToolRun, ref: string): OpenConflict | { readonly error: string } {
  const found = findConflict(run.model, ref);
  if ('error' in found) return found;
  const owner = conflictOwner(run.model.org, found);
  if (owner === run.agent.id) return found;
  const short = found.conflict.change.slice(0, SHORT);
  return {
    error: owner
      ? `Conflict ${short} falls to ${actorName(run.model.org, owner)}, not you`
      : `Conflict ${short} is the Board's to resolve`,
  };
}

/** An open conflict by its id or a unique prefix of 8 or more characters of it. */
function findConflict(model: CompanyModel, ref: string): OpenConflict | { readonly error: string } {
  const matches = openConflicts(model).filter((f) => f.conflict.change.startsWith(ref));
  if (matches.length > 1) {
    return { error: `"${ref}" matches ${matches.length} conflicts; give more of the id` };
  }
  const [found] = matches;
  if (found) return found;
  const done = [...model.files.resolved, ...model.knowledge.resolved].find((r) =>
    r.conflict.change.startsWith(ref),
  );
  return {
    error: done
      ? `Conflict ${done.conflict.change.slice(0, SHORT)} was resolved already, by ${actorName(model.org, done.by)}`
      : `There is no open conflict ${ref}`,
  };
}

const isStandards = (found: OpenConflict) =>
  found.kind === 'file' && STANDARDS_FILE.test(found.conflict.path);

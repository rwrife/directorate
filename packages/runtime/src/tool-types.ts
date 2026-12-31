import type {
  CompanyDefinition,
  CompanyModel,
  KnowledgeSearch,
  OfficeObservation,
  OrgIndexEntry,
  ToolSpec,
} from '@directorate/core';
import type {
  ActionClass,
  EventDraft,
  IdSource,
  JsonValue,
  SignedEvent,
} from '@directorate/shared';

/** What a tool call acts on: the company as it is now, and who is acting. */
export interface ToolRun {
  readonly model: CompanyModel;
  readonly definition: CompanyDefinition;
  readonly agent: OrgIndexEntry;
  /** This office. */
  readonly office: string;
  readonly now: number;
  readonly ids: IdSource;
  /** The hop count for a message the tool posts. */
  readonly hops: number;
  /** The wake's `agent.woke` entry. */
  readonly causationId: string | null;
  readonly correlationId: string;
  /** The company's knowledge search (ADR-0026). */
  readonly search: KnowledgeSearch;
  /**
   * The open question the wake is about, when a question routed or passed on to the agent woke
   * it: questions the agent asks are then asked while answering it.
   */
  readonly question?: string | null;
  /** The approval being run, when an approved call runs rather than a call in a wake (ADR-0027). */
  readonly approval?: string | null;
  /** What this office observes of the others (ADR-0031); without it, every office is present. */
  readonly offices?: OfficeObservation;
}

/** A refusal, or the entries to write and what to tell the model once they are written. */
export type ToolPlan =
  | { readonly error: string }
  | {
      readonly drafts: readonly EventDraft[];
      /**
       * Tools the call would grant someone, such as a hire's: if any is not `routine` or not built
       * yet, the CISO reviews the call first (ADR-0027).
       */
      readonly grants?: readonly string[];
      /** What the model is told, from the entries written and the company after them. */
      readonly reply: (
        events: readonly SignedEvent[],
        after: CompanyModel,
      ) => { readonly [key: string]: JsonValue };
    };

/**
 * A tool the runtime implements. Planning checks the call against the current state and writes
 * nothing, so a refused call leaves only its `tool.called` entry.
 */
export interface Tool {
  readonly spec: ToolSpec;
  readonly plan: (args: unknown, run: ToolRun) => ToolPlan;
  /**
   * What a call searches the knowledge base for, if anything, so the runtime can embed it for
   * semantic search before planning (ADR-0026).
   */
  readonly searches?: (args: unknown) => string | null;
  /**
   * What a call does, which decides who must approve it (ADR-0027); `routine` if absent. Called
   * only for calls that planned without error.
   */
  readonly actionClass?: (args: unknown, run: ToolRun) => ActionClass;
  /** A one-line summary of a call, for an approval request. */
  readonly summarize?: (args: unknown, run: ToolRun) => string;
  /**
   * The arguments an approval request records for a call that planned without error, when they
   * should pin down what the call relied on, so that the approved call checks it again when it
   * runs; null to record the call's own.
   */
  readonly approvalArguments?: (
    args: unknown,
    run: ToolRun,
  ) => { readonly [key: string]: JsonValue } | null;
}

/** A tool's refusal of arguments that fail their schema, from `parsePayload`'s reason. */
export function argumentsError(reason: string): { readonly error: string } {
  const detail = reason.replace(/^Invalid payload(?: at ([^:]+))?: /, (_match, path?: string) =>
    path ? `${path}: ` : '',
  );
  return { error: `Invalid arguments: ${detail}` };
}

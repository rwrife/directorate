import {
  actorName,
  buildOrgIndex,
  type ChatMessage,
  type Clock,
  type CompanyDefinition,
  type CompanyModel,
  type ConflictNotice,
  ceoOf,
  conflictNoticesFor,
  estimateRequestTokens,
  evaluatePolicy,
  type GovernanceNotice,
  goalOf,
  inboxOf,
  isCurationNotice,
  type KnowledgeNotice,
  KnowledgeSearch,
  knowledgeNoticesFor,
  type Ledger,
  MemoryTextIndex,
  type MessageRecord,
  type ModelProvider,
  ModelProviderError,
  type ModelResponse,
  NOTHING_OBSERVED,
  type OfficeObservation,
  type OrgIndexEntry,
  type OverseerReport,
  overseerInputOf,
  overseerReport,
  type PolicyDecision,
  pendingApprovalsOf,
  type ToolCall,
  type WorkNotice,
} from '@directorate/core';
import {
  type ActionClass,
  type Actor,
  APPROVAL_PENDING_MAX,
  APPROVAL_REASON_MAX,
  APPROVAL_SUMMARY_MAX,
  canonicalJson,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  type JsonValue,
  newId,
  type RuntimeLimits,
  type SignedEvent,
  systemIdSource,
  WAKE_READ_MAX,
  type WakeLimit,
  type WakeOutcome,
  type WakeTriggerKind,
} from '@directorate/shared';
import { type EntrySide, keptEntriesOf, type ShownConflict } from './conflict-context.js';
import { type AssembledContext, assembleContext, type KnowledgeExcerpt } from './context.js';
import { wakeKnowledge } from './knowledge-context.js';
import type { Tool, ToolRun } from './tool-types.js';
import { offeredTools, riskyGrants, toolNamed } from './tools.js';

/**
 * One wake of an agent (ADR-0023): `agent.woke`, then model calls and tool calls until the model
 * answers without a tool call or a limit is reached, then `agent.slept`. Usage is recorded, never
 * prompts or completions.
 */

export interface WakeTrigger {
  readonly kind: WakeTriggerKind;
  /** The message that woke the agent; null for manual, work and knowledge wakes. */
  readonly message: string | null;
  /** The work entry that woke the agent, for a work wake (ADR-0025). */
  readonly entry?: string | null;
  /**
   * The question, candidate, page or goal that woke the agent, for a knowledge wake (ADR-0026),
   * the approval, for a governance wake (ADR-0027), or the conflict, for a conflict wake
   * (ADR-0032).
   */
  readonly item?: string | null;
}

export interface WakeOptions {
  readonly ledger: Ledger;
  /** The company model once every entry appended so far, this wake's included, is applied. */
  readonly state: () => Promise<CompanyModel>;
  readonly definition: CompanyDefinition;
  /** This office: only an agent's home office wakes it. */
  readonly office: string;
  readonly provider: ModelProvider;
  readonly clock: Clock;
  readonly limits: Pick<
    RuntimeLimits,
    'maxModelCallsPerWake' | 'maxTokensPerWake' | 'maxSecondsPerWake' | 'contextTokens'
  >;
  readonly agent: string;
  readonly trigger: WakeTrigger;
  readonly ids?: IdSource;
  /**
   * The company's knowledge search (ADR-0026). Without one, the wake indexes the company itself,
   * which is fine for tests and slow for large companies.
   */
  readonly search?: KnowledgeSearch;
  /**
   * What this office observes of the others (ADR-0031), for the CEO's view of where agents work and
   * for moving them. Without it, every office is present.
   */
  readonly offices?: () => Promise<OfficeObservation>;
  /** Aborting stops the wake; it ends as `failed` with error `interrupted`. */
  readonly signal?: AbortSignal;
}

export type WakeResult =
  | { readonly status: 'skipped'; readonly reason: string }
  | {
      readonly status: 'slept';
      readonly wake: string;
      readonly outcome: WakeOutcome;
      readonly limit: WakeLimit | null;
      readonly error: string | null;
      /**
       * Whether trying again later may succeed: the wake failed because its provider was rate
       * limited or unavailable, or because it was interrupted (ADR-0028).
       */
      readonly retryable: boolean;
      readonly modelCalls: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly read: readonly string[];
      /** Work notices the agent saw, now cleared. */
      readonly work: readonly string[];
      /** Knowledge items the agent saw, their notices now cleared. */
      readonly knowledge: readonly string[];
      /** Approvals whose governance notices the agent saw, now cleared. */
      readonly governance: readonly string[];
      /** Conflicts the agent was shown, with what was present as shown (ADR-0032). */
      readonly conflicts: readonly ShownConflict[];
      /** Messages the agent posted. */
      readonly posted: readonly string[];
      readonly events: readonly SignedEvent[];
    };

const ERROR_MAX = 500;

export async function runWake(options: WakeOptions): Promise<WakeResult> {
  const model = await options.state();
  const agent = buildOrgIndex(options.definition, model.org).agents.find(
    (a) => a.id === options.agent,
  );
  if (!agent) return skipped('The agent is not hired');
  if (agent.status !== 'active') return skipped(`@${agent.handle} is ${agent.status}`);
  if (agent.homeOffice !== options.office)
    return skipped(`@${agent.handle} works from another office`);
  // A runtime hire whose file is not written yet works from the definition its hire recorded.
  if (!agent.definitionPath && !agent.definition)
    return skipped(`@${agent.handle} has no file in agents/`);
  const triggerMessage = options.trigger.message
    ? model.messaging.messages[options.trigger.message]
    : null;
  if (options.trigger.message && !triggerMessage)
    return skipped('The triggering message is unknown');
  let notice: WorkNotice | null = null;
  if (options.trigger.kind === 'work') {
    // Another wake may have shown this notice already; then the oldest one still pending leads.
    const pending = model.work.notices[agent.id] ?? [];
    notice = pending.find((n) => n.entry === options.trigger.entry) ?? pending[0] ?? null;
    if (!notice) return skipped('The work was already seen');
  }
  let knowledge: KnowledgeNotice | null = null;
  if (options.trigger.kind === 'knowledge') {
    const pending = knowledgeNoticesFor(model.knowledge, model.org, agent.id);
    knowledge = pending.find((n) => n.item === options.trigger.item) ?? pending[0] ?? null;
    if (!knowledge) return skipped('What woke it was already seen');
  }
  let governance: GovernanceNotice | null = null;
  if (options.trigger.kind === 'governance') {
    const pending = model.governance.notices[agent.id] ?? [];
    governance = pending.find((n) => n.item === options.trigger.item) ?? pending[0] ?? null;
    if (!governance) return skipped('What woke it was already seen');
  }
  let conflict: ConflictNotice | null = null;
  if (options.trigger.kind === 'conflict') {
    const pending = conflictNoticesFor(model, agent.id);
    conflict = pending.find((n) => n.conflict === options.trigger.item) ?? pending[0] ?? null;
    if (!conflict) return skipped('What woke it was already seen');
  }
  // A work wake is threaded with the entry that created its item, as is a wake about a question
  // or a closed goal; one about candidates or stale pages, with the entry that asked for it.
  const work = model.work;
  const item = notice
    ? (work.goals[notice.item] ?? work.initiatives[notice.item] ?? work.tasks[notice.item])
    : knowledge?.reason === 'goal_closed'
      ? work.goals[knowledge.item]
      : knowledge && !isCurationNotice(knowledge)
        ? model.knowledge.questions[knowledge.item]
        : undefined;

  const ids = options.ids ?? {
    now: () => options.clock.now(),
    randomBytes: systemIdSource.randomBytes,
  };
  const wake = newId('wak', ids);
  const approval = governance ? model.governance.approvals[governance.item] : undefined;
  const correlationId = triggerMessage
    ? (triggerMessage.correlationId ?? triggerMessage.id)
    : (item?.entry ??
      approval?.entry ??
      knowledge?.entry ??
      governance?.entry ??
      conflict?.conflict ??
      wake);
  return new Wake(options, agent, {
    trigger: triggerMessage ?? null,
    notice,
    knowledge,
    governance,
    conflict,
    goal: notice ? goalOf(work, notice.item) : null,
    wake,
    correlationId,
    ids,
  }).run();
}

function skipped(reason: string): WakeResult {
  return { status: 'skipped', reason };
}

class Wake {
  readonly #options: WakeOptions;
  readonly #agent: OrgIndexEntry;
  readonly #actor: Actor;
  readonly #trigger: MessageRecord | null;
  readonly #notice: WorkNotice | null;
  readonly #knowledge: KnowledgeNotice | null;
  readonly #governance: GovernanceNotice | null;
  readonly #conflict: ConflictNotice | null;
  /** The goal of the work that woke the agent, which its spend counts toward. */
  readonly #goal: string | null;
  readonly #wake: string;
  readonly #correlationId: string;
  readonly #ids: IdSource;
  readonly #search: KnowledgeSearch;
  readonly #ownSearch: boolean;
  readonly #events: SignedEvent[] = [];
  readonly #posted: string[] = [];
  #woke: SignedEvent | undefined;
  #modelCalls = 0;
  #inputTokens = 0;
  #outputTokens = 0;

  constructor(
    options: WakeOptions,
    agent: OrgIndexEntry,
    run: {
      trigger: MessageRecord | null;
      notice: WorkNotice | null;
      knowledge: KnowledgeNotice | null;
      governance: GovernanceNotice | null;
      conflict: ConflictNotice | null;
      goal: string | null;
      wake: string;
      correlationId: string;
      ids: IdSource;
    },
  ) {
    this.#options = options;
    this.#agent = agent;
    this.#actor = agent.id as Actor;
    this.#trigger = run.trigger;
    this.#notice = run.notice;
    this.#knowledge = run.knowledge;
    this.#governance = run.governance;
    this.#conflict = run.conflict;
    this.#goal = run.goal;
    this.#wake = run.wake;
    this.#correlationId = run.correlationId;
    this.#ids = run.ids;
    this.#ownSearch = !options.search;
    this.#search =
      options.search ??
      new KnowledgeSearch(new MemoryTextIndex(), { now: () => options.clock.now() });
  }

  async run(): Promise<WakeResult> {
    try {
      return await this.#run();
    } finally {
      if (this.#ownSearch) this.#search.close();
    }
  }

  async #run(): Promise<WakeResult> {
    const { trigger } = this.#options;
    const notice = this.#notice;
    const lead = this.#knowledge;
    const governance = this.#governance;
    const conflict = this.#conflict;
    [this.#woke] = await this.#append({
      type: EVENT_TYPES.agentWoke,
      payload: {
        wake: this.#wake,
        trigger: notice
          ? { kind: 'work', message: null, entry: notice.entry }
          : lead
            ? { kind: 'knowledge', message: null, item: lead.item }
            : governance
              ? { kind: 'governance', message: null, item: governance.item }
              : conflict
                ? { kind: 'conflict', message: null, item: conflict.conflict }
                : { kind: trigger.kind, message: trigger.message },
        ...(this.#goal ? { goal: this.#goal } : {}),
      },
      causationId:
        notice?.entry ?? lead?.entry ?? governance?.entry ?? conflict?.conflict ?? trigger.message,
    });
    const started = this.#options.clock.now();
    const model = await this.#options.state();
    const tools = offeredTools(this.#agent.tools);
    const inbox = inboxOf(model.org, model.messaging, this.#agent.id);
    let excerpts: KnowledgeExcerpt[] = [];
    try {
      excerpts = await wakeKnowledge(this.#search, model, {
        viewer: this.#actor,
        trigger: this.#trigger,
        notice,
        knowledge: lead,
        inbox,
      });
    } catch {
      // The knowledge base is a help, not a requirement: a wake goes on without it.
    }
    const context: AssembledContext = assembleContext({
      model,
      definition: this.#options.definition,
      agent: this.#agent,
      trigger: {
        kind: trigger.kind,
        message: this.#trigger,
        notice,
        knowledge: lead,
        governance,
        conflict,
      },
      inbox,
      knowledge: excerpts,
      tools,
      budget: this.#options.limits.contextTokens,
      now: this.#options.clock.now(),
      placement: await this.#placement(model),
      kept: await this.#kept(model),
    });
    const conversation: ChatMessage[] = [...context.messages];

    let outcome: WakeOutcome = 'completed';
    let limit: WakeLimit | null = null;
    let error: string | null = null;
    let retryable = false;
    const { maxModelCallsPerWake, maxTokensPerWake, maxSecondsPerWake } = this.#options.limits;
    for (;;) {
      if (this.#modelCalls >= maxModelCallsPerWake) {
        limit = 'model_calls';
        break;
      }
      const remainingMs = started + maxSecondsPerWake * 1000 - this.#options.clock.now();
      if (remainingMs <= 0) {
        limit = 'time';
        break;
      }
      const used = this.#inputTokens + this.#outputTokens;
      if (used + estimateRequestTokens({ messages: conversation, tools }) > maxTokensPerWake) {
        limit = 'tokens';
        break;
      }

      const timeout = AbortSignal.timeout(remainingMs);
      const signals = [timeout, ...(this.#options.signal ? [this.#options.signal] : [])];
      let response: ModelResponse;
      try {
        response = await this.#options.provider.complete({
          model: this.#agent.model,
          messages: [...conversation],
          ...(tools.length > 0 ? { tools } : {}),
          metadata: {
            agent: this.#agent.handle,
            purpose: 'wake',
            correlationId: this.#correlationId,
          },
          signal: AbortSignal.any(signals),
        });
      } catch (caught) {
        if (this.#options.signal?.aborted) {
          outcome = 'failed';
          error = 'interrupted';
          retryable = true;
        } else if (timeout.aborted) {
          limit = 'time';
        } else {
          outcome = 'failed';
          error = truncate(caught instanceof Error ? caught.message : String(caught));
          retryable = caught instanceof ModelProviderError && caught.retryable;
        }
        break;
      }

      this.#modelCalls++;
      this.#inputTokens += response.usage.inputTokens;
      this.#outputTokens += response.usage.outputTokens;
      await this.#append({
        type: EVENT_TYPES.modelCalled,
        payload: {
          wake: this.#wake,
          model: response.model,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          latencyMs: Math.max(0, Math.round(response.latencyMs)),
          stopReason: response.stopReason,
          ...(response.attempts && response.attempts > 1
            ? { attempts: Math.min(response.attempts, 100) }
            : {}),
        },
      });
      const calls = response.message.toolCalls;
      conversation.push({
        role: 'assistant',
        content: response.message.content,
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
      });
      if (calls.length === 0) break;
      for (const call of calls) {
        const result = await this.#runTool(
          call,
          tools.map((t) => t.name),
          response.message.content,
        );
        conversation.push({ role: 'tool', toolCallId: call.id, content: result });
      }
      if (this.#options.signal?.aborted) {
        outcome = 'failed';
        error = 'interrupted';
        retryable = true;
        break;
      }
    }

    if (limit) {
      outcome = 'limit';
      await this.#append({
        type: EVENT_TYPES.wakeLimitReached,
        payload: { wake: this.#wake, limit },
      });
    }
    // A failed wake marks nothing read or seen, so it is all shown next time.
    const read = outcome === 'failed' ? [] : context.shown.slice(-WAKE_READ_MAX);
    const work = outcome === 'failed' ? [] : context.shownWork.slice(-WAKE_READ_MAX);
    const knowledge = outcome === 'failed' ? [] : context.shownKnowledge.slice(-WAKE_READ_MAX);
    const approvals = outcome === 'failed' ? [] : context.shownGovernance.slice(-WAKE_READ_MAX);
    const conflicts = outcome === 'failed' ? [] : context.shownConflicts.slice(-WAKE_READ_MAX);
    await this.#append({
      type: EVENT_TYPES.agentSlept,
      payload: {
        wake: this.#wake,
        outcome,
        modelCalls: this.#modelCalls,
        inputTokens: this.#inputTokens,
        outputTokens: this.#outputTokens,
        read,
        error,
        ...(work.length > 0 ? { work } : {}),
        ...(knowledge.length > 0 ? { knowledge } : {}),
        ...(approvals.length > 0 ? { governance: approvals } : {}),
        ...(conflicts.length > 0 ? { conflicts } : {}),
      },
    });
    return {
      status: 'slept',
      wake: this.#wake,
      outcome,
      limit,
      error,
      retryable,
      modelCalls: this.#modelCalls,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      read,
      work,
      knowledge,
      governance: approvals,
      conflicts,
      posted: this.#posted,
      events: this.#events,
    };
  }

  /**
   * Runs one tool call and returns what the model is told. A call the policy engine gates becomes
   * an approval request instead (ADR-0027), with what the model said alongside it as the reason.
   */
  async #runTool(call: ToolCall, offered: readonly string[], said: string): Promise<string> {
    const tool = offered.includes(call.name) ? toolNamed(call.name) : undefined;
    if (!tool) {
      await this.#append({
        type: EVENT_TYPES.toolDenied,
        payload: {
          wake: this.#wake,
          tool: call.name.slice(0, 100),
          reason: 'Not among your tools',
        },
      });
      return `Error: ${call.name} is not one of your tools.`;
    }
    const failed = async (reason: string) => {
      await this.#append({
        type: EVENT_TYPES.toolCalled,
        payload: { wake: this.#wake, tool: call.name, ok: false, error: truncate(reason) },
      });
      return `Error: ${reason}`;
    };
    const query = tool.searches?.(call.arguments);
    if (query) await this.#search.prepare(query);
    const run: ToolRun = {
      model: await this.#options.state(),
      definition: this.#options.definition,
      agent: this.#agent,
      office: this.#options.office,
      now: this.#options.clock.now(),
      ids: this.#ids,
      hops: (this.#trigger?.hops ?? 0) + 1,
      causationId: this.#woke?.id ?? null,
      correlationId: this.#correlationId,
      search: this.#search,
      question: this.#answering(),
      offices: await this.#observe(),
    };
    const plan = tool.plan(call.arguments, run);
    if ('error' in plan) return failed(plan.error);
    const actionClass = tool.actionClass?.(call.arguments, run) ?? 'routine';
    const risky = riskyGrants(plan.grants ?? []);
    // Security rules can gate any call, routine ones included.
    const decision = evaluatePolicy({
      model: run.model,
      definition: this.#options.definition,
      agent: this.#agent.id,
      tool: call.name,
      actionClass,
      review: risky.length > 0 ? `grant:${risky.join(',')}` : null,
    });
    if (decision.effect === 'deny') {
      await this.#append({
        type: EVENT_TYPES.toolDenied,
        payload: { wake: this.#wake, tool: call.name, reason: truncate(decision.reason) },
      });
      return `Error: ${decision.reason}`;
    }
    if (decision.effect === 'approval') {
      return this.#requestApproval(call, tool, run, actionClass, decision, said, failed);
    }
    const events = await this.#append(...plan.drafts);
    // Another office's entries may have landed since the plan was checked.
    const written = new Set(events.map((e) => e.id));
    const after = await this.#options.state();
    const rejected = after.rejected.find((r) => written.has(r.id));
    if (rejected) return failed(`It was recorded but rejected: ${rejected.reason}`);
    await this.#append({
      type: EVENT_TYPES.toolCalled,
      payload: { wake: this.#wake, tool: call.name, ok: true, error: null },
    });
    for (const event of events) {
      if (event.type === EVENT_TYPES.messagePosted) this.#posted.push(event.id);
    }
    return JSON.stringify({ ok: true, ...plan.reply(events, after) });
  }

  /**
   * Records a gated call as an approval request, or returns the identical one already pending. The
   * call runs by itself once approved, as the agent, on its home office.
   */
  async #requestApproval(
    call: ToolCall,
    tool: Tool,
    run: ToolRun,
    actionClass: ActionClass,
    decision: Extract<PolicyDecision, { effect: 'approval' }>,
    said: string,
    failed: (reason: string) => Promise<string>,
  ): Promise<string> {
    const args = (tool.approvalArguments?.(call.arguments, run) ??
      (call.arguments !== null &&
      typeof call.arguments === 'object' &&
      !Array.isArray(call.arguments)
        ? call.arguments
        : {})) as { [key: string]: JsonValue };
    const key = canonicalJson(args);
    const pending = pendingApprovalsOf(run.model.governance, this.#agent.id);
    const same = pending.find(
      (a) => a.tool === call.name && a.arguments !== null && canonicalJson(a.arguments) === key,
    );
    const told = (approval: string, reviewers: readonly string[], note: string) =>
      JSON.stringify({
        ok: false,
        pending: true,
        approval,
        waits_for: reviewers.map((r) => actorName(run.model.org, r)).join(', then '),
        note,
      });
    if (same) {
      return told(
        same.id,
        same.reviewers,
        'This call is already waiting for approval. It runs by itself once approved; do not call it again.',
      );
    }
    if (pending.length >= APPROVAL_PENDING_MAX) {
      return failed(
        `This needs approval, and you already have ${APPROVAL_PENDING_MAX} approvals pending; wait for one to be decided`,
      );
    }
    const approval = newId('apr', this.#ids);
    const summary = clip(
      tool.summarize?.(call.arguments, run) ?? `Call ${call.name}`,
      APPROVAL_SUMMARY_MAX,
    );
    const [requested] = await this.#append({
      type: EVENT_TYPES.approvalRequested,
      subject: approval,
      payload: {
        approval,
        tool: call.name,
        arguments: args,
        class: actionClass,
        summary,
        reason: clip(said.trim(), APPROVAL_REASON_MAX),
        reviewers: [...decision.reviewers],
        rule: decision.rule,
      },
    });
    const after = await this.#options.state();
    const rejected = after.rejected.find((r) => r.id === requested?.id);
    if (rejected) return failed(`The approval request was rejected: ${rejected.reason}`);
    return told(
      approval,
      decision.reviewers,
      `This needs approval (${decision.rule}). It runs by itself once approved, and you will be woken with the outcome; do not call it again.`,
    );
  }

  /** Who wrote what stayed in the conflicts that fall to the agent, to show it (ADR-0032). */
  async #kept(model: CompanyModel): Promise<Map<string, EntrySide>> {
    const ids = keptEntriesOf(model, this.#agent.id);
    if (ids.length === 0) return new Map();
    const found = await this.#options.ledger.store.getMany(ids);
    return new Map(
      [...found].map(([id, e]) => [id, { actor: e.actor, office: e.office, ts: e.ts }]),
    );
  }

  /** What this office observes of the others; every office present if it cannot say. */
  async #observe(): Promise<OfficeObservation> {
    try {
      return (await this.#options.offices?.()) ?? NOTHING_OBSERVED;
    } catch {
      return NOTHING_OBSERVED;
    }
  }

  /**
   * Where agents can work, for the CEO, who places them, and for whoever an office reported away
   * woke (ADR-0031).
   */
  async #placement(model: CompanyModel): Promise<OverseerReport | null> {
    const ceo = ceoOf(model.org) === this.#agent.id;
    if (!ceo && this.#governance?.reason !== 'office_away') return null;
    const observed = await this.#observe();
    const { definition, office, clock } = this.#options;
    return overseerReport(overseerInputOf(model, definition, office, observed, clock.now()));
  }

  /** The open question the wake is about, if a question routed or passed on to the agent woke it. */
  #answering(): string | null {
    const lead = this.#knowledge;
    if (!lead || (lead.reason !== 'question_asked' && lead.reason !== 'question_escalated')) {
      return null;
    }
    return lead.item;
  }

  /** Appends wake entries as the agent, caused by the wake unless a draft says otherwise. */
  async #append(
    ...drafts: (Omit<EventDraft, 'actor'> & { actor?: Actor })[]
  ): Promise<SignedEvent[]> {
    const events = await this.#options.ledger.append(
      drafts.map((draft) => ({
        actor: this.#actor,
        subject: this.#agent.id,
        causationId: this.#woke?.id ?? null,
        correlationId: this.#correlationId,
        ...draft,
      })),
    );
    this.#events.push(...events);
    return events;
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function truncate(text: string): string {
  return text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text;
}

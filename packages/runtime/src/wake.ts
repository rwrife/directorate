import {
  buildOrgIndex,
  type ChatMessage,
  type Clock,
  type CompanyDefinition,
  type CompanyModel,
  draftMessage,
  estimateRequestTokens,
  inboxOf,
  type Ledger,
  type MessageRecord,
  type ModelProvider,
  type ModelResponse,
  messagesWithPrefix,
  type OrgIndexEntry,
  resolveRecipient,
  type ToolCall,
  type WorkNotice,
} from '@directorate/core';
import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  messageSendArgumentsSchema,
  newId,
  parsePayload,
  type RuntimeLimits,
  type SignedEvent,
  systemIdSource,
  WAKE_READ_MAX,
  type WakeLimit,
  type WakeOutcome,
  type WakeTriggerKind,
} from '@directorate/shared';
import { type AssembledContext, assembleContext, SHORT_ID } from './context.js';
import { offeredTools } from './tools.js';

/**
 * One wake of an agent (ADR-0023): `agent.woke`, then model calls and tool calls until the model
 * answers without a tool call or a limit is reached, then `agent.slept`. Usage is recorded, never
 * prompts or completions.
 */

export interface WakeTrigger {
  readonly kind: WakeTriggerKind;
  /** The message that woke the agent; null for manual and work wakes. */
  readonly message: string | null;
  /** The work entry that woke the agent, for a work wake (ADR-0025). */
  readonly entry?: string | null;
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
      readonly modelCalls: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly read: readonly string[];
      /** Work notices the agent saw, now cleared. */
      readonly work: readonly string[];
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
  if (!agent.definitionPath) return skipped(`@${agent.handle} has no file in agents/`);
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
  // A work wake is threaded with the entry that created its item.
  const work = model.work;
  const item = notice
    ? (work.goals[notice.item] ?? work.initiatives[notice.item] ?? work.tasks[notice.item])
    : undefined;

  const ids = options.ids ?? {
    now: () => options.clock.now(),
    randomBytes: systemIdSource.randomBytes,
  };
  const wake = newId('wak', ids);
  const correlationId = triggerMessage
    ? (triggerMessage.correlationId ?? triggerMessage.id)
    : (item?.entry ?? wake);
  return new Wake(options, agent, triggerMessage ?? null, notice, wake, correlationId).run();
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
  readonly #wake: string;
  readonly #correlationId: string;
  readonly #events: SignedEvent[] = [];
  readonly #posted: string[] = [];
  #woke: SignedEvent | undefined;
  #modelCalls = 0;
  #inputTokens = 0;
  #outputTokens = 0;

  constructor(
    options: WakeOptions,
    agent: OrgIndexEntry,
    trigger: MessageRecord | null,
    notice: WorkNotice | null,
    wake: string,
    correlationId: string,
  ) {
    this.#options = options;
    this.#agent = agent;
    this.#actor = agent.id as Actor;
    this.#trigger = trigger;
    this.#notice = notice;
    this.#wake = wake;
    this.#correlationId = correlationId;
  }

  async run(): Promise<WakeResult> {
    const { trigger } = this.#options;
    const notice = this.#notice;
    [this.#woke] = await this.#append({
      type: EVENT_TYPES.agentWoke,
      payload: {
        wake: this.#wake,
        trigger: notice
          ? { kind: 'work', message: null, entry: notice.entry }
          : { kind: trigger.kind, message: trigger.message },
      },
      causationId: notice?.entry ?? trigger.message,
    });
    const started = this.#options.clock.now();
    const model = await this.#options.state();
    const tools = offeredTools(this.#agent.tools);
    const context: AssembledContext = assembleContext({
      model,
      definition: this.#options.definition,
      agent: this.#agent,
      trigger: { kind: trigger.kind, message: this.#trigger, notice },
      inbox: inboxOf(model.org, model.messaging, this.#agent.id),
      tools,
      budget: this.#options.limits.contextTokens,
    });
    const conversation: ChatMessage[] = [...context.messages];

    let outcome: WakeOutcome = 'completed';
    let limit: WakeLimit | null = null;
    let error: string | null = null;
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
        } else if (timeout.aborted) {
          limit = 'time';
        } else {
          outcome = 'failed';
          error = truncate(caught instanceof Error ? caught.message : String(caught));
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
        );
        conversation.push({ role: 'tool', toolCallId: call.id, content: result });
      }
      if (this.#options.signal?.aborted) {
        outcome = 'failed';
        error = 'interrupted';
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
      },
    });
    return {
      status: 'slept',
      wake: this.#wake,
      outcome,
      limit,
      error,
      modelCalls: this.#modelCalls,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      read,
      work,
      posted: this.#posted,
      events: this.#events,
    };
  }

  /** Runs one tool call and returns what the model is told. */
  async #runTool(call: ToolCall, offered: readonly string[]): Promise<string> {
    if (!offered.includes(call.name)) {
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
    // Only message.send is implemented in this version.
    const failed = async (reason: string) => {
      await this.#append({
        type: EVENT_TYPES.toolCalled,
        payload: { wake: this.#wake, tool: call.name, ok: false, error: truncate(reason) },
      });
      return `Error: ${reason}`;
    };
    const args = parsePayload(messageSendArgumentsSchema, call.arguments);
    if (!args.ok) return failed(`Invalid arguments: ${args.reason}`);
    const { org, messaging } = await this.#options.state();
    const recipient = resolveRecipient(org, this.#actor, args.value.to);
    if (!recipient.ok) return failed(recipient.reason);
    let replyTo: string | null = null;
    if (args.value.reply_to) {
      const matches = messagesWithPrefix(messaging, recipient.channel, args.value.reply_to);
      if (matches.length !== 1) {
        return failed(
          matches.length === 0
            ? `No message ${args.value.reply_to} in that conversation`
            : `${args.value.reply_to} matches several messages; give more of the id`,
        );
      }
      replyTo = matches[0] as string;
    }
    const drafted = draftMessage(org, messaging, {
      author: this.#actor,
      to: recipient.channel,
      body: args.value.body,
      replyTo,
      hops: (this.#trigger?.hops ?? 0) + 1,
      causationId: this.#woke?.id ?? null,
      correlationId: this.#correlationId,
    });
    if (!drafted.ok) return failed(drafted.reason);
    const [posted] = await this.#append(drafted.draft, {
      type: EVENT_TYPES.toolCalled,
      payload: { wake: this.#wake, tool: call.name, ok: true, error: null },
    });
    if (posted) this.#posted.push(posted.id);
    return JSON.stringify({
      ok: true,
      message: posted?.id.slice(0, SHORT_ID),
      channel: drafted.channel,
    });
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

function truncate(text: string): string {
  return text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text;
}

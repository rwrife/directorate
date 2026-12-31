import {
  type Clock,
  type CompanyDefinition,
  type CompanyModel,
  curatorOf,
  dueCuration,
  dueQuestionEscalations,
  type KnowledgeSearch,
  knowledgeNoticesFor,
  type Ledger,
  type MessageRecord,
  type ModelProvider,
  wakesInLastHour,
} from '@directorate/core';
import {
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  knowledgeSettings,
  parseChannel,
  type RuntimeLimits,
  type SignedEvent,
  type WakeTriggerKind,
} from '@directorate/shared';
import { dueWorkEntries } from './heartbeats.js';
import { runWake, type WakeResult, type WakeTrigger } from './wake.js';

/**
 * Decides when agents wake (ADR-0023). A direct message, a mention, a work notice (ADR-0025) or a
 * knowledge notice (ADR-0026) wakes its recipient, if the agent is active and homed at this
 * office. Each agent has at most one wake at a time: triggers that arrive while it is queued or
 * awake are coalesced, and if unread triggers remain when it sleeps it wakes once more, messages
 * first, then work, then questions. Wakes run at most `maxActiveAgents` at a time. Messages at the
 * hop limit wake no one, and automatic wakes beyond the hourly rate limit are dropped; both are
 * recorded as `trigger.dropped`. Work and questions have no hop limit: questions have a depth
 * limit instead.
 *
 * While agents wake by themselves, the scheduler also watches its agents' tasks (ADR-0025) and
 * questions (ADR-0026): once a minute, and whenever a review lands, it records the stalls and
 * escalations that are due. If the curator works from this office, it also asks the curator to
 * review candidates and marks stale pages when they are due; the curator wakes for those, and for
 * closed goals to summarize, with the knowledge trigger.
 */

/** Entries that can leave work notices. */
const WORK_TYPES: ReadonlySet<string> = new Set([
  EVENT_TYPES.goalSet,
  EVENT_TYPES.initiativeCreated,
  EVENT_TYPES.taskCreated,
  EVENT_TYPES.taskUpdated,
  EVENT_TYPES.taskSubmitted,
  EVENT_TYPES.reviewSubmitted,
  EVENT_TYPES.workAudited,
  EVENT_TYPES.goalSignedOff,
  EVENT_TYPES.workCancelled,
  EVENT_TYPES.taskStalled,
  EVENT_TYPES.taskEscalated,
]);

/** Entries that can leave knowledge notices for agents or the curator. */
const KNOWLEDGE_TYPES: ReadonlySet<string> = new Set([
  EVENT_TYPES.questionAsked,
  EVENT_TYPES.questionAnswered,
  EVENT_TYPES.questionEscalated,
  EVENT_TYPES.knowledgeReviewRequested,
  EVENT_TYPES.knowledgeMarkedStale,
  EVENT_TYPES.workAudited,
  EVENT_TYPES.goalSignedOff,
]);

export interface SchedulerOptions {
  readonly ledger: Ledger;
  /** The company model once every stored entry is applied. */
  readonly state: () => Promise<CompanyModel>;
  readonly definition: () => CompanyDefinition;
  readonly limits: () => RuntimeLimits;
  readonly office: string;
  readonly provider: ModelProvider;
  readonly clock: Clock;
  /**
   * Wake agents for messages, mentions, work and questions. When false, only manual wakes run.
   * Default true.
   */
  readonly automatic?: boolean;
  readonly ids?: IdSource;
  /** The company's knowledge search, shared by its wakes (ADR-0026). */
  readonly search?: KnowledgeSearch;
  /** How often to check tasks for stalls, in milliseconds. Default one minute. */
  readonly heartbeatCheckMs?: number;
  /** Called after every wake, for logging. */
  readonly onWake?: (agent: string, result: WakeResult) => void;
  /** Called when scheduling itself fails; wakes record their own failures. */
  readonly onError?: (error: unknown) => void;
}

interface Pending {
  readonly trigger: WakeTrigger;
  /** Manual wakes waiting for this one to end. */
  readonly waiters: ((result: WakeResult) => void)[];
}

interface AgentSlot {
  /** Waiting to run. */
  queued: Pending | null;
  /** Running now. */
  running: Pending | null;
}

export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #slots = new Map<string, AgentSlot>();
  readonly #queue: string[] = [];
  readonly #runs = new Set<Promise<void>>();
  readonly #abort = new AbortController();
  #unsubscribe: (() => void) | undefined;
  #ticker: ReturnType<typeof setInterval> | undefined;
  #work: Promise<unknown> = Promise.resolve();
  #started = false;
  #stopped = false;

  constructor(options: SchedulerOptions) {
    this.#options = options;
  }

  get automatic(): boolean {
    return this.#options.automatic !== false;
  }

  /** Closes wakes this office left open when it stopped, then starts watching for triggers. */
  async start(): Promise<void> {
    if (this.#started) throw new Error('The scheduler has already started');
    this.#started = true;
    await this.#recoverInterrupted();
    this.#unsubscribe = this.#options.ledger.subscribe((events) => {
      this.#serially(() => this.#onEntries(events));
    });
    if (!this.automatic) return;
    await this.#serially(() => this.#wakeForUnread());
    await this.checkWork();
    this.#ticker = setInterval(() => {
      void this.checkWork();
    }, this.#options.heartbeatCheckMs ?? 60_000);
    this.#ticker.unref();
  }

  /**
   * Records the stalls and escalations due now on this office's tasks, and on the questions its
   * agents asked, and the curation due if the curator works from it, and returns them. Runs once a
   * minute and after reviews while agents wake by themselves.
   */
  async checkWork(): Promise<SignedEvent[]> {
    let written: SignedEvent[] = [];
    await this.#serially(async () => {
      written = await this.#recordDueWork();
    });
    return written;
  }

  async #recordDueWork(): Promise<SignedEvent[]> {
    if (this.#stopped) return [];
    const model = await this.#options.state();
    const { office, clock } = this.#options;
    const now = clock.now();
    const heartbeatMs = this.#options.limits().heartbeatMinutes * 60_000;
    const knowledge = knowledgeSettings(this.#options.definition().config);
    const drafts = [
      ...dueWorkEntries(model, office, now, heartbeatMs),
      ...dueQuestionEscalations(model, office, now, knowledge.answerMinutes * 60_000),
      ...dueCuration(model, office, now, {
        reviewBatch: knowledge.reviewBatch,
        reviewMs: knowledge.reviewHours * 3_600_000,
        staleMs: knowledge.staleDays * 86_400_000,
      }),
    ];
    return drafts.length > 0 ? this.#options.ledger.append(drafts) : [];
  }

  /** Stops watching, drops queued wakes and interrupts running ones, waiting for them to end. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#unsubscribe?.();
    clearInterval(this.#ticker);
    await this.#work.catch(() => {});
    for (const agent of this.#queue.splice(0)) {
      const slot = this.#slots.get(agent);
      if (slot?.queued)
        settle(slot.queued, { status: 'skipped', reason: 'The daemon is stopping' });
      if (slot) slot.queued = null;
    }
    this.#abort.abort();
    await Promise.all(this.#runs);
  }

  /** Resolves once no wake is queued or running. */
  async idle(): Promise<void> {
    for (;;) {
      const work = this.#work;
      await work;
      if (this.#runs.size > 0) await Promise.all(this.#runs);
      else if (work === this.#work) return;
    }
  }

  /** Agents awake now, and agents waiting for a free slot. */
  status(): { running: string[]; queued: string[] } {
    const running = [...this.#slots].filter(([, s]) => s.running).map(([agent]) => agent);
    return { running, queued: [...this.#queue] };
  }

  /**
   * A manual wake by the Board: runs after any wake already queued or running for the agent,
   * ignoring the rate limit. Resolves with the result of the wake that served it.
   */
  wake(agent: string): Promise<WakeResult> {
    if (this.#stopped)
      return Promise.resolve({ status: 'skipped', reason: 'The daemon is stopping' });
    return new Promise((resolve) => {
      this.#enqueue(agent, { kind: 'manual', message: null }, null, resolve);
    });
  }

  #serially(task: () => Promise<void>): Promise<void> {
    const run = this.#work.then(task).catch((error: unknown) => this.#options.onError?.(error));
    this.#work = run;
    return run;
  }

  async #recoverInterrupted(): Promise<void> {
    const model = await this.#options.state();
    const drafts: EventDraft[] = [];
    for (const [agent, wake] of Object.entries(model.wakes.active)) {
      if (wake.office !== this.#options.office) continue;
      drafts.push({
        type: EVENT_TYPES.agentSlept,
        actor: agent as EventDraft['actor'],
        subject: agent,
        causationId: wake.startedBy,
        payload: {
          wake: wake.wake,
          outcome: 'failed',
          modelCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          read: [],
          error: 'interrupted',
        },
      });
    }
    if (drafts.length > 0) await this.#options.ledger.append(drafts);
  }

  async #onEntries(events: readonly SignedEvent[]): Promise<void> {
    if (!this.automatic || this.#stopped) return;
    const posted = events.filter((e) => e.type === EVENT_TYPES.messagePosted);
    const work = new Set(events.filter((e) => WORK_TYPES.has(e.type)).map((e) => e.id));
    const knowledge = new Set(events.filter((e) => KNOWLEDGE_TYPES.has(e.type)).map((e) => e.id));
    if (posted.length === 0 && work.size === 0 && knowledge.size === 0) return;
    const model = await this.#options.state();
    const dropped: EventDraft[] = [];
    for (const event of posted) {
      const message = model.messaging.messages[event.id];
      // Rejected entries never wake anyone.
      if (!message) continue;
      for (const [agent, kind] of triggersOf(model, message)) {
        if (!this.#wakeable(model, agent)) continue;
        if (message.hops >= this.#options.limits().maxHops) {
          dropped.push(droppedDraft(agent, kind, message, 'hop_limit'));
          continue;
        }
        const drop = this.#enqueue(agent, { kind, message: message.id }, model);
        if (drop) dropped.push(droppedDraft(agent, kind, message, drop));
      }
    }
    for (const [agent, notices] of Object.entries(model.work.notices)) {
      // Rejected entries leave no notices.
      const notice = notices.find((n) => work.has(n.entry));
      if (!notice || !this.#wakeable(model, agent)) continue;
      const drop = this.#enqueue(agent, workTrigger(notice.entry), model);
      if (drop) dropped.push(droppedWorkDraft(agent, notice.entry, drop));
    }
    for (const [agent, notices] of Object.entries(model.knowledge.notices)) {
      const notice = notices.find((n) => knowledge.has(n.entry));
      if (!notice || !this.#wakeable(model, agent)) continue;
      const drop = this.#enqueue(agent, knowledgeTrigger(notice.item), model);
      if (drop) dropped.push(droppedKnowledgeDraft(agent, notice.entry, notice.item, drop));
    }
    const curator = curatorOf(model.org);
    const curation = model.knowledge.curation.find((n) => knowledge.has(n.entry));
    if (curator && curation && this.#wakeable(model, curator)) {
      const drop = this.#enqueue(curator, knowledgeTrigger(curation.item), model);
      if (drop) dropped.push(droppedKnowledgeDraft(curator, curation.entry, curation.item, drop));
    }
    if (dropped.length > 0) await this.#options.ledger.append(dropped);
    // A review may have pushed a task past the thrash limit.
    if (events.some((e) => e.type === EVENT_TYPES.reviewSubmitted)) await this.#recordDueWork();
  }

  /** Queues every agent with unread triggers, as after a restart. */
  async #wakeForUnread(): Promise<void> {
    const model = await this.#options.state();
    for (const agent of Object.keys(model.org.agents)) {
      if (!this.#wakeable(model, agent)) continue;
      const trigger = nextTrigger(model, agent, this.#options.limits().maxHops);
      if (trigger) this.#enqueue(agent, trigger, model);
    }
  }

  #wakeable(model: CompanyModel, agent: string): boolean {
    const record = model.org.agents[agent];
    return record?.status === 'active' && record.homeOffice === this.#options.office;
  }

  /**
   * Queues a wake unless one is already queued, in which case the trigger is coalesced into it.
   * An automatic wake passes the current model for the rate limit; a manual one passes null.
   * Returns `rate_limit` if an automatic wake was dropped.
   */
  #enqueue(
    agent: string,
    trigger: WakeTrigger,
    model: CompanyModel | null,
    waiter?: (result: WakeResult) => void,
  ): 'rate_limit' | null {
    const manual = model === null;
    const slot = this.#slots.get(agent) ?? { queued: null, running: null };
    this.#slots.set(agent, slot);
    if (slot.queued) {
      if (waiter) slot.queued.waiters.push(waiter);
      return null;
    }
    if (slot.running && !manual) {
      // Checked again when the running wake ends: it may see this trigger itself.
      return null;
    }
    if (model && this.#overRateLimit(model, agent)) {
      if (!slot.running) this.#slots.delete(agent);
      return 'rate_limit';
    }
    slot.queued = { trigger, waiters: waiter ? [waiter] : [] };
    this.#queue.push(agent);
    this.#pump();
    return null;
  }

  #overRateLimit(model: CompanyModel, agent: string): boolean {
    const recent = wakesInLastHour(model.wakes, agent, this.#options.clock.now());
    return recent >= this.#options.limits().maxWakesPerHour;
  }

  #pump(): void {
    const cap = this.#options.limits().maxActiveAgents;
    let index = 0;
    while (!this.#stopped && index < this.#queue.length && this.#runningCount() < cap) {
      const agent = this.#queue[index] as string;
      const slot = this.#slots.get(agent);
      if (!slot?.queued) {
        this.#queue.splice(index, 1);
        continue;
      }
      // An agent wakes once at a time; its next wake waits for this one.
      if (slot.running) {
        index++;
        continue;
      }
      this.#queue.splice(index, 1);
      slot.running = slot.queued;
      slot.queued = null;
      const run = this.#run(agent, slot);
      this.#runs.add(run);
      void run.finally(() => this.#runs.delete(run));
    }
  }

  #runningCount(): number {
    let count = 0;
    for (const slot of this.#slots.values()) if (slot.running) count++;
    return count;
  }

  async #run(agent: string, slot: AgentSlot): Promise<void> {
    const pending = slot.running as Pending;
    let result: WakeResult;
    try {
      result = await runWake({
        ledger: this.#options.ledger,
        state: this.#options.state,
        definition: this.#options.definition(),
        office: this.#options.office,
        provider: this.#options.provider,
        clock: this.#options.clock,
        limits: this.#options.limits(),
        agent,
        trigger: pending.trigger,
        signal: this.#abort.signal,
        ...(this.#options.ids ? { ids: this.#options.ids } : {}),
        ...(this.#options.search ? { search: this.#options.search } : {}),
      });
    } catch (error) {
      this.#options.onError?.(error);
      result = {
        status: 'skipped',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    slot.running = null;
    if (!slot.queued) this.#slots.delete(agent);
    settle(pending, result);
    this.#options.onWake?.(agent, result);
    if (
      !this.#stopped &&
      this.automatic &&
      result.status === 'slept' &&
      result.outcome !== 'failed'
    ) {
      await this.#serially(async () => {
        const model = await this.#options.state();
        const trigger = nextTrigger(model, agent, this.#options.limits().maxHops);
        if (!trigger || !this.#wakeable(model, agent)) return;
        if (this.#enqueue(agent, trigger, model) !== 'rate_limit') return;
        if (trigger.entry) {
          await this.#options.ledger.append(droppedWorkDraft(agent, trigger.entry, 'rate_limit'));
          return;
        }
        if (trigger.item) {
          const notice = knowledgeNoticesFor(model.knowledge, model.org, agent).find(
            (n) => n.item === trigger.item,
          );
          await this.#options.ledger.append(
            droppedKnowledgeDraft(agent, notice?.entry ?? null, trigger.item, 'rate_limit'),
          );
          return;
        }
        const message = model.messaging.messages[trigger.message as string] as MessageRecord;
        await this.#options.ledger.append(droppedDraft(agent, trigger.kind, message, 'rate_limit'));
      });
    }
    this.#pump();
  }
}

function settle(pending: Pending, result: WakeResult): void {
  for (const waiter of pending.waiters.splice(0)) waiter(result);
}

/** The agents a message wakes: the other member of a DM, and everyone it mentions. */
export function triggersOf(
  model: CompanyModel,
  message: MessageRecord,
): Map<string, WakeTriggerKind> {
  const triggers = new Map<string, WakeTriggerKind>();
  const ref = parseChannel(message.channel);
  if (ref?.kind === 'dm') {
    for (const member of ref.members) {
      if (member !== 'board' && member !== message.author) triggers.set(member, 'message');
    }
  }
  for (const agent of message.mentions) {
    if (agent !== message.author && !triggers.has(agent)) triggers.set(agent, 'mention');
  }
  for (const agent of triggers.keys()) if (!model.org.agents[agent]) triggers.delete(agent);
  return triggers;
}

/** The newest unread message that would wake an agent, if any. */
export function newestUnreadTrigger(
  model: CompanyModel,
  agent: string,
  maxHops: number,
): WakeTrigger | null {
  const read = model.messaging.read[agent] ?? {};
  let best: { message: MessageRecord; kind: WakeTriggerKind } | null = null;
  const consider = (id: string, kind: WakeTriggerKind) => {
    const message = model.messaging.messages[id];
    if (!message || read[id] || message.author === agent || message.hops >= maxHops) return;
    if (!best || message.seq > best.message.seq) best = { message, kind };
  };
  for (const [channel, ids] of Object.entries(model.messaging.channels)) {
    const ref = parseChannel(channel);
    if (ref?.kind !== 'dm' || !ref.members.includes(agent as never)) continue;
    for (const id of ids) consider(id, 'message');
  }
  for (const id of model.messaging.mentions[agent] ?? []) consider(id, 'mention');
  const found = best as { message: MessageRecord; kind: WakeTriggerKind } | null;
  return found ? { kind: found.kind, message: found.message.id } : null;
}

/** What an agent should wake for next: unread messages, then work, then questions. */
export function nextTrigger(
  model: CompanyModel,
  agent: string,
  maxHops: number,
): WakeTrigger | null {
  return (
    newestUnreadTrigger(model, agent, maxHops) ??
    nextWorkTrigger(model, agent) ??
    nextKnowledgeTrigger(model, agent)
  );
}

/** The oldest work notice an agent has not seen, as a trigger, if any. */
export function nextWorkTrigger(model: CompanyModel, agent: string): WakeTrigger | null {
  const notice = model.work.notices[agent]?.[0];
  return notice ? workTrigger(notice.entry) : null;
}

function workTrigger(entry: string): WakeTrigger {
  return { kind: 'work', message: null, entry };
}

/**
 * The oldest knowledge notice an agent has not seen, as a trigger, if any: its own first, then the
 * curator's if it is the curator.
 */
export function nextKnowledgeTrigger(model: CompanyModel, agent: string): WakeTrigger | null {
  const notice = knowledgeNoticesFor(model.knowledge, model.org, agent)[0];
  return notice ? knowledgeTrigger(notice.item) : null;
}

function knowledgeTrigger(item: string): WakeTrigger {
  return { kind: 'knowledge', message: null, item };
}

function droppedKnowledgeDraft(
  agent: string,
  entry: string | null,
  item: string,
  reason: 'rate_limit',
): EventDraft {
  return {
    type: EVENT_TYPES.triggerDropped,
    actor: 'system',
    subject: agent,
    causationId: entry,
    correlationId: entry,
    payload: { agent, trigger: { kind: 'knowledge', item }, reason },
  };
}

function droppedWorkDraft(agent: string, entry: string, reason: 'rate_limit'): EventDraft {
  return {
    type: EVENT_TYPES.triggerDropped,
    actor: 'system',
    subject: agent,
    causationId: entry,
    correlationId: entry,
    payload: { agent, trigger: { kind: 'work', entry }, reason },
  };
}

function droppedDraft(
  agent: string,
  kind: WakeTriggerKind,
  message: MessageRecord,
  reason: 'hop_limit' | 'rate_limit',
): EventDraft {
  return {
    type: EVENT_TYPES.triggerDropped,
    actor: 'system',
    subject: agent,
    causationId: message.id,
    correlationId: message.correlationId ?? message.id,
    payload: { agent, trigger: { kind, message: message.id }, reason },
  };
}

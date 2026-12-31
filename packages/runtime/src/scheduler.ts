import {
  type ApartView,
  apartHeadroom,
  apartViewOf,
  budgetHeadroom,
  type Clock,
  type CompanyDefinition,
  type CompanyModel,
  conflictNoticesFor,
  curatorOf,
  dueCrossings,
  dueCuration,
  dueQuestionEscalations,
  goalOf,
  type KnowledgeSearch,
  knowledgeNoticesFor,
  type Ledger,
  type MessageRecord,
  type ModelProvider,
  type OfficeObservation,
  scopesOf,
  wakesInLastHour,
} from '@directorate/core';
import {
  allowanceSettings,
  type BudgetThresholdCrossedPayload,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  knowledgeSettings,
  parseChannel,
  type RuntimeLimits,
  type SignedEvent,
  type WakeTriggerKind,
} from '@directorate/shared';
import { approvalsToRun, runApproval } from './approvals.js';
import { dueWorkEntries } from './heartbeats.js';
import { runWake, type WakeResult, type WakeTrigger } from './wake.js';

/**
 * Decides when agents wake (ADR-0023). A direct message, a mention, a work notice (ADR-0025), a
 * knowledge notice (ADR-0026), a governance notice (ADR-0027) or a conflict that falls to the
 * agent and that it was not shown as it is (ADR-0032) wakes its recipient, if the agent is active
 * and homed at this office. Each agent has at most one wake at a time: triggers that arrive while
 * it is queued or awake are coalesced, and if unread triggers remain when it sleeps it wakes once
 * more, messages first, then approvals, then conflicts, then work, then questions. Wakes run at
 * most `maxActiveAgents` at a time. Messages at the
 * hop limit wake no one, and automatic wakes beyond the hourly rate limit are dropped; both are
 * recorded as `trigger.dropped`. Work and questions have no hop limit: questions have a depth
 * limit instead.
 *
 * While agents wake by themselves, the scheduler also watches its agents' tasks (ADR-0025) and
 * questions (ADR-0026): once a minute, and whenever a review lands, it records the stalls and
 * escalations that are due. If the curator works from this office, it also asks the curator to
 * review candidates and marks stale pages when they are due; the curator wakes for those, and for
 * closed goals to summarize, with the knowledge trigger.
 *
 * Budgets (ADR-0027) hold wakes back without dropping them. Each running wake reserves its token
 * limit against its scopes: the company, the agent's department, the agent, and the goal of the
 * work that woke it. An automatic wake whose least headroom is below `context_tokens`, because a
 * scope is paused or the running wakes have reserved what is left, waits with its triggers unread;
 * it is tried again when a wake ends, when a cap changes and every minute. Otherwise its token
 * limit is clipped to that headroom. Wakes the Board starts, by hand or with a message,
 * governance wakes and escalations run anyway with the normal limit. After each wake and each cap change, and every
 * minute, the scheduler records the thresholds crossed.
 *
 * Approved actions (ADR-0027) are run here too, as their requester, when it works from this office:
 * when the decision arrives, and on start for any left from before. This happens whether or not
 * agents wake by themselves.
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
  EVENT_TYPES.agentOffboarded,
]);

/** Entries that can leave governance notices (ADR-0027), and for the CEO, an office away (ADR-0031). */
const GOVERNANCE_TYPES: ReadonlySet<string> = new Set([
  EVENT_TYPES.approvalRequested,
  EVENT_TYPES.approvalDecided,
  EVENT_TYPES.approvalExecuted,
  EVENT_TYPES.budgetThresholdCrossed,
  EVENT_TYPES.agentHired,
  EVENT_TYPES.officeAway,
]);

/**
 * Entries that can open a conflict, change what is present where one is, or change who owns one
 * (ADR-0032).
 */
const CONFLICT_TYPES: ReadonlySet<string> = new Set([
  EVENT_TYPES.fileWritten,
  EVENT_TYPES.fileRemoved,
  EVENT_TYPES.wikiPageWritten,
  EVENT_TYPES.conflictResolved,
  EVENT_TYPES.departmentConfigLoaded,
  EVENT_TYPES.agentHired,
  EVENT_TYPES.agentPaused,
  EVENT_TYPES.agentResumed,
  EVENT_TYPES.agentOffboarded,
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
  /**
   * What this office observes of the others (ADR-0031), for the CEO's wakes, for moving agents and
   * for spending while apart (ADR-0033). Without it, every office is present and in touch.
   */
  readonly offices?: () => Promise<OfficeObservation>;
  /** How often to check tasks for stalls, in milliseconds. Default one minute. */
  readonly heartbeatCheckMs?: number;
  /**
   * When to wake an agent again after a wake its provider failed: the first delay, doubled after each
   * failure in a row up to the most. Default 30 seconds, up to 15 minutes (ADR-0028).
   */
  readonly failedWakeRetry?: { readonly firstMs: number; readonly maxMs: number };
  /**
   * Why this office may not write to the company now, as when it is below the company's protocol
   * floor (ADR-0030); null when it may. Meanwhile no agent wakes and nothing due is recorded.
   */
  readonly halted?: (model: CompanyModel) => string | null;
  /** Called after every wake, for logging. */
  readonly onWake?: (agent: string, result: WakeResult) => void;
  /** Called when a failed wake is to be retried, for logging. */
  readonly onRetry?: (agent: string, delayMs: number) => void;
  /** Called for each budget threshold this office records, for logging. */
  readonly onThreshold?: (crossing: BudgetThresholdCrossedPayload) => void;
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
  /** What the running wake may spend, against which scopes. */
  reserved: Reservation | null;
  /** Interrupts the running wake, as when the agent moves to another office. */
  abort: AbortController | null;
}

interface Reservation {
  readonly scopes: readonly string[];
  readonly tokens: number;
}

/** The backoff for an agent whose wakes its provider failed. */
interface Retry {
  readonly delayMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const DEFAULT_FAILED_WAKE_RETRY = { firstMs: 30_000, maxMs: 15 * 60_000 };

/** Skips a wake while the office may not write; not a failure of scheduling. */
class HaltedError extends Error {}

export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #slots = new Map<string, AgentSlot>();
  readonly #queue: string[] = [];
  /** Agents with unread triggers that a budget holds back. */
  readonly #held = new Set<string>();
  /** Which offices this one was in touch with when it last looked (ADR-0033). */
  #apart: ApartView | null = null;
  /** Each agent's home office, as the projection had it when the scheduler last looked. */
  #homes = new Map<string, string>();
  /** Agents whose last wakes failed for their provider. */
  readonly #retries = new Map<string, Retry>();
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
    this.#homes = homesOf(await this.#options.state());
    this.#unsubscribe = this.#options.ledger.subscribe((events) => {
      this.#serially(() => this.#onEntries(events));
    });
    await this.#serially(() => this.#runApproved());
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
    if (this.#halted(model)) return [];
    const { office, clock } = this.#options;
    const now = clock.now();
    const heartbeatMs = this.#options.limits().heartbeatMinutes * 60_000;
    const knowledge = knowledgeSettings(this.#options.definition().config);
    const drafts = [
      ...dueCrossings(model.governance.budget, now),
      ...dueWorkEntries(model, office, now, heartbeatMs),
      ...dueQuestionEscalations(model, office, now, knowledge.answerMinutes * 60_000),
      ...dueCuration(model, office, now, {
        reviewBatch: knowledge.reviewBatch,
        reviewMs: knowledge.reviewHours * 3_600_000,
        staleMs: knowledge.staleDays * 86_400_000,
      }),
    ];
    const written = drafts.length > 0 ? await this.#options.ledger.append(drafts) : [];
    this.#reportCrossings(written);
    // A new month, or spend recorded elsewhere, changes what budgets allow.
    await this.#retryHeld();
    return written;
  }

  /** Runs the approved actions due at this office, one at a time. */
  async #runApproved(): Promise<void> {
    const model = await this.#options.state();
    if (this.#halted(model)) return;
    for (const id of approvalsToRun(model, this.#options.office)) {
      if (this.#stopped) return;
      await runApproval(
        {
          ledger: this.#options.ledger,
          state: this.#options.state,
          definition: this.#options.definition(),
          office: this.#options.office,
          clock: this.#options.clock,
          ...(this.#options.ids ? { ids: this.#options.ids } : {}),
          ...(this.#options.search ? { search: this.#options.search } : {}),
          ...(this.#options.offices ? { offices: this.#options.offices } : {}),
        },
        id,
      );
    }
  }

  /** Records the budget thresholds crossed and not yet recorded. */
  async #recordCrossings(): Promise<void> {
    const model = await this.#options.state();
    if (this.#halted(model)) return;
    const drafts = dueCrossings(model.governance.budget, this.#options.clock.now());
    if (drafts.length > 0) this.#reportCrossings(await this.#options.ledger.append(drafts));
  }

  #reportCrossings(written: readonly SignedEvent[]): void {
    for (const event of written) {
      if (event.type === EVENT_TYPES.budgetThresholdCrossed)
        this.#options.onThreshold?.(event.payload as BudgetThresholdCrossedPayload);
    }
  }

  /** Tries again the agents a budget held back. */
  async #retryHeld(): Promise<void> {
    if (!this.automatic || this.#stopped || this.#held.size === 0) return;
    await this.#observeApart();
    const model = await this.#options.state();
    const held = [...this.#held];
    this.#held.clear();
    for (const agent of held) await this.#wakeNext(model, agent);
  }

  /**
   * Queues an agent's next unread trigger, if it has one; records the trigger as dropped if the
   * rate limit stops it.
   */
  async #wakeNext(model: CompanyModel, agent: string): Promise<void> {
    const trigger = nextTrigger(model, agent, this.#options.limits().maxHops);
    if (!trigger || !this.#wakeable(model, agent)) return;
    if (this.#enqueue(agent, trigger, model) !== 'rate_limit') return;
    if (trigger.entry) {
      await this.#options.ledger.append(droppedWorkDraft(agent, trigger.entry, 'rate_limit'));
      return;
    }
    if (trigger.kind === 'governance' && trigger.item) {
      const notice = model.governance.notices[agent]?.find((n) => n.item === trigger.item);
      await this.#options.ledger.append(
        droppedGovernanceDraft(agent, notice?.entry ?? null, trigger.item, 'rate_limit'),
      );
      return;
    }
    if (trigger.kind === 'conflict' && trigger.item) {
      await this.#options.ledger.append(droppedConflictDraft(agent, trigger.item, 'rate_limit'));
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
  }

  /** Stops watching, drops queued wakes and interrupts running ones, waiting for them to end. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#unsubscribe?.();
    clearInterval(this.#ticker);
    for (const retry of this.#retries.values()) clearTimeout(retry.timer);
    this.#retries.clear();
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

  /**
   * Agents awake now, agents waiting for a free slot, and agents to be woken again after a wake
   * their provider failed.
   */
  status(): { running: string[]; queued: string[]; retrying: string[] } {
    const running = [...this.#slots].filter(([, s]) => s.running).map(([agent]) => agent);
    const retrying = [...this.#retries].filter(([, r]) => r.timer).map(([agent]) => agent);
    return { running, queued: [...this.#queue], retrying };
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
    if (this.#halted(model)) return;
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
    if (this.#stopped) return;
    if (events.some((e) => e.type === EVENT_TYPES.budgetSet)) {
      await this.#recordCrossings();
      await this.#retryHeld();
    } else if (events.some((e) => e.office !== this.#options.office)) {
      // An office back in touch may free a share of a budget held apart (ADR-0033).
      await this.#retryHeld();
    }
    if (events.some((e) => e.type === EVENT_TYPES.approvalDecided)) await this.#runApproved();
    await this.#followHomes();
    if (!this.automatic) return;
    const resumed = events.filter((e) => e.type === EVENT_TYPES.agentResumed);
    if (resumed.length > 0) await this.#wakeResumed(resumed);
    const posted = events.filter((e) => e.type === EVENT_TYPES.messagePosted);
    const work = new Set(events.filter((e) => WORK_TYPES.has(e.type)).map((e) => e.id));
    const knowledge = new Set(events.filter((e) => KNOWLEDGE_TYPES.has(e.type)).map((e) => e.id));
    const governance = new Set(events.filter((e) => GOVERNANCE_TYPES.has(e.type)).map((e) => e.id));
    const conflicts = events.some((e) => CONFLICT_TYPES.has(e.type));
    if (
      posted.length === 0 &&
      work.size === 0 &&
      knowledge.size === 0 &&
      governance.size === 0 &&
      !conflicts
    )
      return;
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
    for (const [agent, notices] of Object.entries(model.governance.notices)) {
      const notice = notices.find((n) => governance.has(n.entry));
      if (!notice || !this.#wakeable(model, agent)) continue;
      const drop = this.#enqueue(agent, governanceTrigger(notice.item), model);
      if (drop) dropped.push(droppedGovernanceDraft(agent, notice.entry, notice.item, drop));
    }
    if (conflicts) {
      for (const agent of Object.keys(model.org.agents)) {
        if (!this.#wakeable(model, agent)) continue;
        const [notice] = conflictNoticesFor(model, agent);
        if (!notice) continue;
        const drop = this.#enqueue(agent, conflictTrigger(notice.conflict), model);
        if (drop) dropped.push(droppedConflictDraft(agent, notice.conflict, drop));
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

  /** Wakes agents the Board resumed for what reached them while they were paused. */
  async #wakeResumed(events: readonly SignedEvent[]): Promise<void> {
    const model = await this.#options.state();
    for (const event of events) {
      const agent = (event.payload as { agent?: string }).agent ?? '';
      if (!this.#wakeable(model, agent)) continue;
      const trigger = nextTrigger(model, agent, this.#options.limits().maxHops);
      if (trigger) this.#enqueue(agent, trigger, model);
    }
  }

  /**
   * Follows agents' homes as the projection has them (ADR-0029, ADR-0031), whatever changed them: a
   * move, a late entry that rewound one, or one voided by trust. An agent whose home is no longer
   * here is let go: its queued wake is dropped and its running wake interrupted. One that moved
   * here is woken for what it has not read.
   */
  async #followHomes(): Promise<void> {
    const model = await this.#options.state();
    const homes = homesOf(model);
    const here = this.#options.office;
    const arrived: string[] = [];
    for (const [agent, before] of this.#homes) {
      const after = homes.get(agent);
      if (before === here && after !== here)
        this.#release(agent, 'The agent moved to another office');
    }
    for (const [agent, after] of homes) {
      const before = this.#homes.get(agent);
      if (before !== undefined && before !== here && after === here) arrived.push(agent);
    }
    this.#homes = homes;
    if (!this.automatic) return;
    for (const agent of arrived) {
      if (!this.#wakeable(model, agent)) continue;
      const trigger = nextTrigger(model, agent, this.#options.limits().maxHops);
      if (trigger) this.#enqueue(agent, trigger, model);
    }
  }

  #release(agent: string, reason: string): void {
    this.#clearRetry(agent);
    this.#held.delete(agent);
    const slot = this.#slots.get(agent);
    if (!slot) return;
    if (slot.queued) settle(slot.queued, { status: 'skipped', reason });
    slot.queued = null;
    const index = this.#queue.indexOf(agent);
    if (index >= 0) this.#queue.splice(index, 1);
    slot.abort?.abort();
    if (!slot.running) this.#slots.delete(agent);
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
    return (
      record?.status === 'active' &&
      record.homeOffice === this.#options.office &&
      !this.#halted(model)
    );
  }

  #halted(model: CompanyModel): boolean {
    return (this.#options.halted?.(model) ?? null) !== null;
  }

  /**
   * Queues a wake unless one is already queued, in which case the trigger is coalesced into it.
   * An automatic wake passes the current model for the rate limit and budgets; a manual one passes
   * null. Returns `rate_limit` if an automatic wake was dropped. One a budget holds back is not
   * dropped: it waits, with its trigger unread, to be tried again.
   */
  #enqueue(
    agent: string,
    trigger: WakeTrigger,
    model: CompanyModel | null,
    waiter?: (result: WakeResult) => void,
  ): 'rate_limit' | null {
    const manual = model === null;
    const slot = this.#slots.get(agent) ?? {
      queued: null,
      running: null,
      reserved: null,
      abort: null,
    };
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
    if (model && this.#budgetLimit(model, agent, trigger, false) === null) {
      if (!slot.running) this.#slots.delete(agent);
      this.#held.add(agent);
      return null;
    }
    slot.queued = { trigger, waiters: waiter ? [waiter] : [] };
    this.#queue.push(agent);
    this.#pump();
    return null;
  }

  /**
   * The token limit a wake may run with, given its budgets, this office's share of them while
   * offices are apart (ADR-0033) and what running wakes have reserved, or null if a budget holds it
   * back. Wakes the Board starts and escalations always run, with the normal limit.
   */
  #budgetLimit(
    model: CompanyModel,
    agent: string,
    trigger: WakeTrigger,
    manual: boolean,
  ): number | null {
    const { maxTokensPerWake, contextTokens } = this.#options.limits();
    if (manual || unbudgeted(model, agent, trigger)) return maxTokensPerWake;
    const scopes = budgetScopes(model, agent, trigger);
    const now = this.#options.clock.now();
    const reserved = (scope: string) => this.#reserved(scope, agent);
    const limits = [
      budgetHeadroom(model.governance.budget, scopes, now, reserved),
      this.#apart
        ? apartHeadroom(model, this.#options.office, scopes, now, this.#apart, reserved)
        : null,
    ].filter((left) => left !== null);
    if (limits.length === 0) return maxTokensPerWake;
    const headroom = Math.min(...limits);
    if (headroom < contextTokens) return null;
    return Math.min(maxTokensPerWake, headroom);
  }

  /** Looks again at which offices this one is in touch with, if it observes them. */
  async #observeApart(): Promise<void> {
    if (!this.#options.offices) return;
    const observed = await this.#options.offices();
    const apartMs = allowanceSettings(this.#options.definition().config).apartMinutes * 60_000;
    this.#apart = apartViewOf(observed, this.#options.office, this.#options.clock.now(), apartMs);
  }

  /** Tokens the other agents' running wakes have reserved against a scope. */
  #reserved(scope: string, except: string): number {
    let total = 0;
    for (const [agent, slot] of this.#slots) {
      if (agent !== except && slot.reserved?.scopes.includes(scope)) total += slot.reserved.tokens;
    }
    return total;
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
      // Checked again now that the wake is about to run: other wakes may have reserved or spent
      // what was left, and offices may have come or gone. A manual wake that joined this one makes
      // it manual.
      await this.#observeApart();
      const model = await this.#options.state();
      const halted = this.#options.halted?.(model) ?? null;
      const tokens =
        halted === null
          ? this.#budgetLimit(model, agent, pending.trigger, pending.waiters.length > 0)
          : 0;
      if (tokens === null) {
        slot.running = null;
        if (!slot.queued) this.#slots.delete(agent);
        this.#held.add(agent);
        this.#pump();
        return;
      }
      if (halted !== null) throw new HaltedError(halted);
      slot.reserved = { scopes: budgetScopes(model, agent, pending.trigger), tokens };
      slot.abort = new AbortController();
      result = await runWake({
        ledger: this.#options.ledger,
        state: this.#options.state,
        definition: this.#options.definition(),
        office: this.#options.office,
        provider: this.#options.provider,
        clock: this.#options.clock,
        limits: { ...this.#options.limits(), maxTokensPerWake: tokens },
        agent,
        trigger: pending.trigger,
        signal: AbortSignal.any([this.#abort.signal, slot.abort.signal]),
        ...(this.#options.ids ? { ids: this.#options.ids } : {}),
        ...(this.#options.search ? { search: this.#options.search } : {}),
        ...(this.#options.offices ? { offices: this.#options.offices } : {}),
      });
    } catch (error) {
      if (!(error instanceof HaltedError)) this.#options.onError?.(error);
      result = {
        status: 'skipped',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    slot.running = null;
    slot.reserved = null;
    slot.abort = null;
    if (!slot.queued) this.#slots.delete(agent);
    settle(pending, result);
    this.#options.onWake?.(agent, result);
    if (!this.#stopped) {
      await this.#serially(async () => {
        if (result.status === 'slept') await this.#recordCrossings();
        if (!this.automatic) return;
        if (result.status === 'slept' && result.outcome !== 'failed') {
          this.#clearRetry(agent);
          await this.#wakeNext(await this.#options.state(), agent);
        } else if (
          result.status === 'slept' &&
          result.retryable &&
          this.#wakeable(await this.#options.state(), agent)
        ) {
          this.#retryLater(agent);
        } else if (result.status === 'slept') {
          // Trying again cannot help; the next trigger wakes the agent.
          this.#clearRetry(agent);
        }
        // What this wake reserved is free again.
        await this.#retryHeld();
      });
    }
    this.#pump();
  }

  /**
   * Wakes an agent again for what is still unread after a backoff, doubled after each failure in a
   * row. Its triggers stay unread meanwhile, and a new one may wake it sooner.
   */
  #retryLater(agent: string): void {
    if (this.#stopped) return;
    const { firstMs, maxMs } = this.#options.failedWakeRetry ?? DEFAULT_FAILED_WAKE_RETRY;
    const previous = this.#retries.get(agent);
    clearTimeout(previous?.timer);
    const delayMs = previous ? Math.min(previous.delayMs * 2, maxMs) : firstMs;
    const retry: Retry = { delayMs, timer: undefined };
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      void this.#serially(async () => {
        if (this.#stopped) return;
        await this.#wakeNext(await this.#options.state(), agent);
      });
    }, delayMs);
    retry.timer.unref?.();
    this.#retries.set(agent, retry);
    this.#options.onRetry?.(agent, delayMs);
  }

  #clearRetry(agent: string): void {
    clearTimeout(this.#retries.get(agent)?.timer);
    this.#retries.delete(agent);
  }
}

/**
 * The budget scopes a wake spends against: the company, the agent's department, the agent, and
 * for a work wake the goal of the work that woke it.
 */
export function budgetScopes(model: CompanyModel, agent: string, trigger: WakeTrigger): string[] {
  let goal: string | null = null;
  if (trigger.kind === 'work') {
    const pending = model.work.notices[agent] ?? [];
    const notice = pending.find((n) => n.entry === trigger.entry) ?? pending[0];
    goal = notice ? goalOf(model.work, notice.item) : null;
  }
  return scopesOf(model.org, agent, goal);
}

/**
 * Whether a trigger wakes its agent whatever the budgets say: the Board's messages, governance
 * notices and escalations.
 */
function unbudgeted(model: CompanyModel, agent: string, trigger: WakeTrigger): boolean {
  if (trigger.message) return model.messaging.messages[trigger.message]?.author === 'board';
  if (trigger.kind === 'governance') return true;
  if (trigger.kind === 'work') {
    const notice = model.work.notices[agent]?.find((n) => n.entry === trigger.entry);
    return notice?.reason === 'task_escalated';
  }
  if (trigger.kind === 'knowledge') {
    const notice = knowledgeNoticesFor(model.knowledge, model.org, agent).find(
      (n) => n.item === trigger.item,
    );
    return notice?.reason === 'question_escalated';
  }
  return false;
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

/**
 * What an agent should wake for next: unread messages, then approvals, then conflicts, then work,
 * then questions.
 */
export function nextTrigger(
  model: CompanyModel,
  agent: string,
  maxHops: number,
): WakeTrigger | null {
  return (
    newestUnreadTrigger(model, agent, maxHops) ??
    nextGovernanceTrigger(model, agent) ??
    nextConflictTrigger(model, agent) ??
    nextWorkTrigger(model, agent) ??
    nextKnowledgeTrigger(model, agent)
  );
}

/** The oldest governance notice an agent has not seen, as a trigger, if any. */
export function nextGovernanceTrigger(model: CompanyModel, agent: string): WakeTrigger | null {
  const notice = model.governance.notices[agent]?.[0];
  return notice ? governanceTrigger(notice.item) : null;
}

function governanceTrigger(item: string): WakeTrigger {
  return { kind: 'governance', message: null, item };
}

function droppedGovernanceDraft(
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
    payload: { agent, trigger: { kind: 'governance', item }, reason },
  };
}

/** The oldest conflict that falls to an agent and that it was not shown as it is, if any. */
export function nextConflictTrigger(model: CompanyModel, agent: string): WakeTrigger | null {
  const [notice] = conflictNoticesFor(model, agent);
  return notice ? conflictTrigger(notice.conflict) : null;
}

function conflictTrigger(conflict: string): WakeTrigger {
  return { kind: 'conflict', message: null, item: conflict };
}

function droppedConflictDraft(agent: string, conflict: string, reason: 'rate_limit'): EventDraft {
  return {
    type: EVENT_TYPES.triggerDropped,
    actor: 'system',
    subject: agent,
    causationId: conflict,
    correlationId: conflict,
    payload: { agent, trigger: { kind: 'conflict', item: conflict }, reason },
  };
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

function homesOf(model: CompanyModel): Map<string, string> {
  return new Map(Object.values(model.org.agents).map((agent) => [agent.id, agent.homeOffice]));
}

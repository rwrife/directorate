import {
  type AgentSleptPayload,
  agentRehomedPayloadSchema,
  agentSleptPayloadSchema,
  agentWokePayloadSchema,
  EVENT_TYPES,
  modelCalledPayloadSchema,
  parsePayload,
  type Schema,
  type SignedEvent,
  toolCalledPayloadSchema,
  toolDeniedPayloadSchema,
  triggerDroppedPayloadSchema,
  type WakeOutcome,
  type WakeTriggerKind,
  wakeLimitReachedPayloadSchema,
} from '@directorate/shared';
import type { OrgState } from './org.js';

/** Who is awake, and what each agent's wakes have used (ADR-0023). */

export interface ActiveWake {
  readonly wake: string;
  readonly trigger: WakeTriggerKind;
  readonly message: string | null;
  /** The work entry that woke the agent, for a work wake. */
  readonly entry: string | null;
  /** The question, candidate, page or goal that woke the agent, for a knowledge wake. */
  readonly item: string | null;
  /** The goal of the work that woke the agent, which its spend counts toward. */
  readonly goal: string | null;
  /** The `agent.woke` entry. */
  readonly startedBy: string;
  readonly startedAt: number;
  readonly office: string;
}

/** A tool call an agent made, as the CISO sees it when reviewing the agent's requests. */
export interface ToolUse {
  readonly tool: string;
  readonly outcome: 'ok' | 'failed' | 'denied';
  /** Why it failed or was denied. */
  readonly detail: string | null;
  readonly at: number;
}

export interface AgentActivity {
  readonly wakes: number;
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly lastWokeAt: number | null;
  readonly lastOutcome: WakeOutcome | null;
  /** Start times of the latest wakes, newest last, for rate limits. */
  readonly recent: readonly number[];
  /** The latest tool calls, newest last. */
  readonly tools: readonly ToolUse[];
}

export interface WakeState {
  /** The wake each agent is in, if any. */
  readonly active: Readonly<Record<string, ActiveWake>>;
  readonly agents: Readonly<Record<string, AgentActivity>>;
}

/** Wake start times kept per agent: enough for any hourly rate limit the schema allows. */
export const RECENT_WAKES_KEPT = 256;
/** Tool calls kept per agent. */
export const RECENT_TOOLS_KEPT = 20;

export const emptyWakes = (): WakeState => ({ active: {}, agents: {} });

const idleActivity: AgentActivity = {
  wakes: 0,
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  lastWokeAt: null,
  lastOutcome: null,
  recent: [],
  tools: [],
};

export type WakeResult = WakeState | { readonly reject: string };

const IN_WAKE: Readonly<Record<string, Schema<{ wake: string }>>> = {
  [EVENT_TYPES.modelCalled]: modelCalledPayloadSchema,
  [EVENT_TYPES.toolCalled]: toolCalledPayloadSchema,
  [EVENT_TYPES.toolDenied]: toolDeniedPayloadSchema,
  [EVENT_TYPES.wakeLimitReached]: wakeLimitReachedPayloadSchema,
};

export function applyWakeEvent(state: WakeState, org: OrgState, event: SignedEvent): WakeResult {
  if (event.type === EVENT_TYPES.agentWoke) {
    const parsed = parsePayload(agentWokePayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const agent = org.agents[event.actor];
    if (!agent) return { reject: 'Only a hired agent can wake' };
    if (agent.status !== 'active') return { reject: `@${agent.handle} is ${agent.status}` };
    // A wake that never ended (its office stopped mid-wake) is superseded by the next one.
    const before = state.agents[event.actor] ?? idleActivity;
    const activity: AgentActivity = {
      ...before,
      wakes: before.wakes + 1,
      lastWokeAt: event.ts,
      recent: [...before.recent, event.ts].slice(-RECENT_WAKES_KEPT),
    };
    const wake: ActiveWake = {
      wake: parsed.value.wake,
      trigger: parsed.value.trigger.kind,
      message: parsed.value.trigger.message,
      entry: parsed.value.trigger.entry ?? null,
      item: parsed.value.trigger.item ?? null,
      goal: parsed.value.goal ?? null,
      startedBy: event.id,
      startedAt: event.ts,
      office: event.office,
    };
    return {
      active: { ...state.active, [event.actor]: wake },
      agents: { ...state.agents, [event.actor]: activity },
    };
  }

  const schema = IN_WAKE[event.type];
  if (schema) {
    const parsed = parsePayload(schema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const problem = notInWake(state, event, parsed.value.wake);
    if (problem) return { reject: problem };
    if (event.type === EVENT_TYPES.toolCalled || event.type === EVENT_TYPES.toolDenied) {
      return recordToolUse(state, event);
    }
    if (event.type !== EVENT_TYPES.modelCalled) return state;
    const usage = parsePayload(modelCalledPayloadSchema, event.payload);
    if (!usage.ok) return { reject: usage.reason };
    const before = state.agents[event.actor] ?? idleActivity;
    return {
      ...state,
      agents: {
        ...state.agents,
        [event.actor]: {
          ...before,
          modelCalls: before.modelCalls + 1,
          inputTokens: before.inputTokens + usage.value.inputTokens,
          outputTokens: before.outputTokens + usage.value.outputTokens,
        },
      },
    };
  }

  if (event.type === EVENT_TYPES.triggerDropped) {
    const parsed = parsePayload(triggerDroppedPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    if (event.actor !== 'system') return { reject: 'Only the system drops triggers' };
    return state;
  }

  // A moved agent's wake at its old office ends there; what that wake writes next is fenced off.
  if (event.type === EVENT_TYPES.agentRehomed) {
    const parsed = parsePayload(agentRehomedPayloadSchema, event.payload);
    if (!parsed.ok || !state.active[parsed.value.agent]) return state;
    const { [parsed.value.agent]: _ended, ...active } = state.active;
    return { ...state, active };
  }

  if (event.type === EVENT_TYPES.agentSlept) {
    const parsed = parsePayload(agentSleptPayloadSchema, event.payload);
    if (!parsed.ok) return { reject: parsed.reason };
    const payload: AgentSleptPayload = parsed.value;
    const problem = notInWake(state, event, payload.wake);
    if (problem) return { reject: problem };
    const { [event.actor]: _ended, ...active } = state.active;
    const before = state.agents[event.actor] ?? idleActivity;
    return {
      active,
      agents: { ...state.agents, [event.actor]: { ...before, lastOutcome: payload.outcome } },
    };
  }

  return state;
}

function recordToolUse(state: WakeState, event: SignedEvent): WakeState {
  const payload = event.payload as { tool: string; ok?: boolean; error?: string | null };
  const reason = (event.payload as { reason?: string }).reason;
  const use: ToolUse =
    event.type === EVENT_TYPES.toolDenied
      ? { tool: payload.tool, outcome: 'denied', detail: reason ?? null, at: event.ts }
      : {
          tool: payload.tool,
          outcome: payload.ok ? 'ok' : 'failed',
          detail: payload.error ?? null,
          at: event.ts,
        };
  const before = state.agents[event.actor] ?? idleActivity;
  return {
    ...state,
    agents: {
      ...state.agents,
      [event.actor]: { ...before, tools: [...before.tools, use].slice(-RECENT_TOOLS_KEPT) },
    },
  };
}

function notInWake(state: WakeState, event: SignedEvent, wake: string): string | null {
  const active = state.active[event.actor];
  if (!active) return 'The agent is not awake';
  if (active.wake !== wake) return 'The entry belongs to a wake that is not the current one';
  return null;
}

/** How many wakes an agent started in the hour before `now`. */
export function wakesInLastHour(state: WakeState, agent: string, now: number): number {
  const since = now - 3_600_000;
  return (state.agents[agent]?.recent ?? []).filter((ts) => ts > since).length;
}

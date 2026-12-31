import {
  type Actor,
  agentSleptPayloadSchema,
  type ChannelRef,
  COMPANY_CHANNEL,
  type DmMember,
  departmentChannel,
  dmChannel,
  EVENT_TYPES,
  type EventDraft,
  MESSAGE_MENTIONS_MAX,
  type MessagePostedPayload,
  mentionedHandles,
  messagePostedPayloadSchema,
  parseChannel,
  parsePayload,
  type SignedEvent,
} from '@directorate/shared';
import type { OrgState } from './org.js';
import { findDepartment, findHandle, withAgentHint, withDepartmentHint } from './suggest.js';

/** Channels, messages and who has read what (ADR-0023). */

export interface MessageRecord {
  /** The id of the `message.posted` entry. */
  readonly id: string;
  /** Position among all messages, in global order. */
  readonly seq: number;
  readonly channel: string;
  readonly author: Actor;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly replyTo: string | null;
  readonly hops: number;
  /** The conversation it belongs to, carried by everything it causes. */
  readonly correlationId: string | null;
  /** Wall-clock time the author's office wrote it, in epoch milliseconds. */
  readonly ts: number;
  readonly office: string;
}

export interface MessagingState {
  readonly count: number;
  readonly messages: Readonly<Record<string, MessageRecord>>;
  /** Message ids per channel, in global order. Only channels with messages appear. */
  readonly channels: Readonly<Record<string, readonly string[]>>;
  /** Message ids that mention each agent, in global order. */
  readonly mentions: Readonly<Record<string, readonly string[]>>;
  /** Message ids each agent has read. */
  readonly read: Readonly<Record<string, Readonly<Record<string, true>>>>;
}

export const emptyMessaging = (): MessagingState => ({
  count: 0,
  messages: {},
  channels: {},
  mentions: {},
  read: {},
});

export type MessagingResult = MessagingState | { readonly reject: string };

/** Applies one event to the messaging state. `org` is the org after the same event. */
export function applyMessagingEvent(
  state: MessagingState,
  org: OrgState,
  event: SignedEvent,
): MessagingResult {
  if (event.type === EVENT_TYPES.agentSlept) {
    // Already checked by the wake reducer.
    const slept = parsePayload(agentSleptPayloadSchema, event.payload);
    return slept.ok ? markRead(state, event.actor, slept.value.read) : state;
  }
  if (event.type !== EVENT_TYPES.messagePosted) return state;
  const parsed = parsePayload(messagePostedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const payload: MessagePostedPayload = parsed.value;
  const denied = postingDenial(org, event.actor, payload.channel);
  if (denied) return { reject: denied };
  const unknown = payload.mentions.filter((id) => !org.agents[id]);
  if (unknown.length > 0)
    return { reject: `Mentions agents that are not hired: ${unknown.join(', ')}` };
  if (payload.replyTo !== null) {
    const original = state.messages[payload.replyTo];
    if (!original) return { reject: 'Replies to a message that does not exist' };
    if (original.channel !== payload.channel) {
      return { reject: 'Replies to a message in another channel' };
    }
  }
  if (state.messages[event.id]) return { reject: 'The message already exists' };

  const record: MessageRecord = {
    id: event.id,
    seq: state.count,
    channel: payload.channel,
    author: event.actor,
    body: payload.body,
    mentions: payload.mentions,
    replyTo: payload.replyTo,
    hops: payload.hops,
    correlationId: event.correlationId,
    ts: event.ts,
    office: event.office,
  };
  const mentions = { ...state.mentions };
  for (const agent of record.mentions) mentions[agent] = [...(mentions[agent] ?? []), record.id];
  return {
    ...state,
    count: state.count + 1,
    messages: { ...state.messages, [record.id]: record },
    channels: {
      ...state.channels,
      [record.channel]: [...(state.channels[record.channel] ?? []), record.id],
    },
    mentions,
  };
}

/** Marks messages read by an agent. Unknown ids are ignored: they may not have synced yet. */
export function markRead(
  state: MessagingState,
  agent: string,
  ids: readonly string[],
): MessagingState {
  if (ids.length === 0) return state;
  const read = { ...(state.read[agent] ?? {}) };
  for (const id of ids) read[id] = true;
  return { ...state, read: { ...state.read, [agent]: read } };
}

/**
 * Why `actor` may not post in `channel`, or null if it may. The Board may post anywhere; an active
 * agent in `company`, its own department, departments it sponsors and DMs it is part of.
 */
export function postingDenial(org: OrgState, actor: Actor, channel: string): string | null {
  const ref = parseChannel(channel);
  if (!ref) return `"${channel}" is not a channel`;
  const missing = channelProblem(org, ref);
  if (missing) return missing;
  if (actor === 'board') return null;
  if (!actor.startsWith('agt_')) return 'Only the Board and agents post messages';
  const agent = org.agents[actor];
  if (!agent) return 'The author is not a hired agent';
  if (agent.status !== 'active') return `@${agent.handle} is ${agent.status}`;
  if (canRead(org, actor, ref)) return null;
  return ref.kind === 'dm'
    ? `@${agent.handle} is not part of this conversation`
    : `@${agent.handle} may only post in its own department and the departments it sponsors`;
}

/** Whether an agent may read (and post in) a channel, ignoring whether it is active. */
export function canRead(org: OrgState, agentId: string, ref: ChannelRef): boolean {
  const agent = org.agents[agentId];
  if (!agent) return false;
  switch (ref.kind) {
    case 'company':
      return true;
    case 'department':
      return (
        agent.department === ref.department ||
        org.departments[ref.department]?.sponsor === agent.handle
      );
    case 'dm':
      return ref.members.includes(agentId as DmMember);
  }
}

function channelProblem(org: OrgState, ref: ChannelRef): string | null {
  if (ref.kind === 'department' && !org.departments[ref.department]) {
    return `There is no department "${ref.department}"`;
  }
  if (ref.kind === 'dm') {
    const unknown = ref.members.filter((m) => m !== 'board' && !org.agents[m]);
    if (unknown.length > 0) return `There is no agent ${unknown.join(', ')}`;
  }
  return null;
}

/** The department channels an agent reads: its own, and those it sponsors. */
export function departmentChannelsOf(org: OrgState, agentId: string): string[] {
  const agent = org.agents[agentId];
  if (!agent) return [];
  const departments = Object.values(org.departments)
    .filter((d) => d.id === agent.department || d.sponsor === agent.handle)
    .map((d) => departmentChannel(d.id));
  return [...new Set(departments)].sort();
}

/**
 * An agent's unread messages, oldest first: everything in its channels plus anything that
 * mentions it, except what it wrote or has already read (ADR-0023).
 */
export function inboxOf(
  org: OrgState,
  messaging: MessagingState,
  agentId: string,
): MessageRecord[] {
  const read = messaging.read[agentId] ?? {};
  const channels = [COMPANY_CHANNEL, ...departmentChannelsOf(org, agentId)];
  for (const channel of Object.keys(messaging.channels)) {
    const ref = parseChannel(channel);
    if (ref?.kind === 'dm' && ref.members.includes(agentId as DmMember)) channels.push(channel);
  }
  const ids = new Set(messaging.mentions[agentId] ?? []);
  for (const channel of channels) for (const id of messaging.channels[channel] ?? []) ids.add(id);
  const inbox: MessageRecord[] = [];
  for (const id of ids) {
    const message = messaging.messages[id];
    if (message && message.author !== agentId && !read[id]) inbox.push(message);
  }
  return inbox.sort((a, b) => a.seq - b.seq);
}

/** Messages in a channel whose id starts with `prefix`, for replies given a short id. */
export function messagesWithPrefix(
  messaging: MessagingState,
  channel: string,
  prefix: string,
): string[] {
  return (messaging.channels[channel] ?? []).filter((id) => id.startsWith(prefix));
}

/**
 * Turns `to` into a channel id for `from`: `@handle` or `board` for a direct message, `#company`
 * or `#<department>`, a channel id, or a bare handle.
 */
export function resolveRecipient(
  org: OrgState,
  from: Actor,
  to: string,
): { ok: true; channel: string } | { ok: false; reason: string } {
  const target = to.trim();
  const board = /^@?(the )?board$/i.test(target);
  if (board || target.startsWith('@')) {
    if (from !== 'board' && !from.startsWith('agt_')) {
      return { ok: false, reason: 'Only the Board and agents have direct messages' };
    }
    let other: DmMember;
    if (board) other = 'board';
    else {
      const id = findHandle(org, target);
      if (!id) {
        return { ok: false, reason: withAgentHint(org, `There is no agent ${target}`, target) };
      }
      other = id as DmMember;
    }
    if (other === from) return { ok: false, reason: 'You cannot message yourself' };
    return { ok: true, channel: dmChannel(from as DmMember, other) };
  }
  if (target.toLowerCase() === '#company') return { ok: true, channel: COMPANY_CHANNEL };
  if (target.startsWith('#')) {
    const department = findDepartment(org, target);
    if (!department) {
      const reason = `There is no department "${target.slice(1)}"`;
      return { ok: false, reason: withDepartmentHint(org, reason, target) };
    }
    return { ok: true, channel: departmentChannel(department) };
  }
  if (parseChannel(target)) return { ok: true, channel: target };
  // A bare handle, for shells where `@` and `#` need quoting.
  const agent = findHandle(org, target);
  if (agent) return resolveRecipient(org, from, `@${target}`);
  return { ok: false, reason: `"${to}" is not @handle, board, #department or a channel id` };
}

/** Resolves the `@handle` mentions in a body to agent ids. Unknown handles are an error. */
export function resolveMentions(
  org: OrgState,
  body: string,
): { ok: true; mentions: string[] } | { ok: false; reason: string } {
  const handles = mentionedHandles(body);
  const unknown = handles.filter((h) => !org.handles[h]);
  if (unknown.length > 0) {
    const reason = `Unknown mention: ${unknown.map((h) => `@${h}`).join(', ')}`;
    return { ok: false, reason: withAgentHint(org, reason, unknown[0] as string) };
  }
  if (handles.length > MESSAGE_MENTIONS_MAX) {
    return { ok: false, reason: `A message can mention at most ${MESSAGE_MENTIONS_MAX} agents` };
  }
  return { ok: true, mentions: handles.map((h) => org.handles[h] as string) };
}

export interface MessageRequest {
  readonly author: Actor;
  readonly to: string;
  readonly body: string;
  readonly replyTo?: string | null;
  readonly hops: number;
  readonly causationId?: string | null;
  readonly correlationId?: string | null;
}

/**
 * Checks a message against the current org and messages and builds its `message.posted` draft,
 * so callers can refuse a bad message instead of writing an entry that would be rejected.
 */
export function draftMessage(
  org: OrgState,
  messaging: MessagingState,
  request: MessageRequest,
): { ok: true; draft: EventDraft; channel: string } | { ok: false; reason: string } {
  const recipient = resolveRecipient(org, request.author, request.to);
  if (!recipient.ok) return recipient;
  const { channel } = recipient;
  const denied = postingDenial(org, request.author, channel);
  if (denied) return { ok: false, reason: denied };
  const mentions = resolveMentions(org, request.body);
  if (!mentions.ok) return mentions;
  const replyTo = request.replyTo ?? null;
  if (replyTo !== null && messaging.messages[replyTo]?.channel !== channel) {
    return { ok: false, reason: 'The message being answered is not in that channel' };
  }
  const payload = {
    channel,
    body: request.body.trim(),
    mentions: mentions.mentions,
    replyTo,
    hops: request.hops,
  };
  const parsed = parsePayload(messagePostedPayloadSchema, payload);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return {
    ok: true,
    channel,
    draft: {
      type: EVENT_TYPES.messagePosted,
      actor: request.author,
      subject: channel,
      payload: parsed.value,
      causationId: request.causationId ?? null,
      correlationId: request.correlationId ?? null,
    },
  };
}

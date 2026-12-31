import {
  draftMessage,
  inboxOf,
  type MessageRecord,
  messagesWithPrefix,
  postingDenial,
  resolveRecipient,
} from '@directorate/core';
import {
  type ChannelInfo,
  COMPANY_CHANNEL,
  departmentChannel,
  type MessageInfo,
  type MessagesPage,
  type PostMessageRequest,
  parseChannel,
  type SignedEvent,
} from '@directorate/shared';
import { findAgent, type HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** Channels and messages as the Board sees them (ADR-0023). */

export function listChannels(company: HostedCompany): ChannelInfo[] {
  const { org, messaging } = company.runner.state;
  const departments = Object.keys(org.departments)
    .sort()
    .map((d) => departmentChannel(d));
  const dms = Object.keys(messaging.channels)
    .filter((id) => id.startsWith('dm:'))
    .map((id) => channelInfo(company, id))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return [...[COMPANY_CHANNEL, ...departments].map((id) => channelInfo(company, id)), ...dms];
}

export function channelInfo(company: HostedCompany, id: string): ChannelInfo {
  const { messaging } = company.runner.state;
  const ref = parseChannel(id);
  const ids = messaging.channels[id] ?? [];
  const last = ids.length > 0 ? messaging.messages[ids[ids.length - 1] as string] : undefined;
  let name: string;
  if (!ref || ref.kind === 'company') name = '#company';
  else if (ref.kind === 'department') name = `#${ref.department}`;
  else name = ref.members.map((m) => actorName(company, m)).join(' + ');
  return {
    id,
    kind: ref?.kind ?? 'company',
    name,
    messages: ids.length,
    lastMessageAt: last ? new Date(last.ts).toISOString() : null,
  };
}

/** The latest `limit` messages of a channel named by id, `#name` or `@handle` (a DM with the Board). */
export function channelMessages(company: HostedCompany, ref: string, limit: number): MessagesPage {
  const channel = resolveChannelRef(company, ref);
  const { messaging } = company.runner.state;
  const ids = messaging.channels[channel] ?? [];
  return {
    data: ids
      .slice(-limit)
      .map((id) => messageInfo(company, messaging.messages[id] as MessageRecord)),
    channel: channelInfo(company, channel),
    total: ids.length,
  };
}

/** The Board posts a message. Mentions are resolved now; a message that breaks the rules is refused. */
export async function postBoardMessage(
  company: HostedCompany,
  request: PostMessageRequest,
): Promise<{ message: MessageInfo; events: SignedEvent[] }> {
  await company.runner.idle();
  const { org, messaging } = company.runner.state;
  const recipient = resolveRecipient(org, 'board', request.to);
  if (!recipient.ok) throw new ApiError('bad_request', recipient.reason);
  let replyTo: string | null = null;
  if (request.replyTo) {
    const prefix = request.replyTo;
    const matches = messagesWithPrefix(messaging, recipient.channel, prefix);
    const where = channelInfo(company, recipient.channel).name;
    if (matches.length === 0) throw new ApiError('bad_request', `No message ${prefix} in ${where}`);
    if (matches.length > 1) {
      throw new ApiError(
        'bad_request',
        `${prefix} matches ${matches.length} messages in ${where}; use more characters`,
      );
    }
    replyTo = matches[0] as string;
  }
  const drafted = draftMessage(org, messaging, {
    author: 'board',
    to: recipient.channel,
    body: request.body,
    replyTo,
    hops: 0,
  });
  if (!drafted.ok) throw new ApiError('bad_request', drafted.reason);
  const events = await company.ledger.append(drafted.draft);
  await company.runner.idle();
  const event = events[0] as SignedEvent;
  const record = company.runner.state.messaging.messages[event.id];
  if (!record) {
    const reason = company.runner.state.rejected.find((r) => r.id === event.id)?.reason;
    throw new ApiError(
      'conflict',
      `The message was recorded but rejected: ${reason ?? 'unknown reason'}`,
    );
  }
  return { message: messageInfo(company, record), events };
}

/** An agent's unread messages, oldest first. */
export function agentInbox(company: HostedCompany, ref: string): MessageInfo[] {
  const agent = findAgent(company, ref);
  const { org, messaging } = company.runner.state;
  return inboxOf(org, messaging, agent.id).map((m) => messageInfo(company, m));
}

export function messageInfo(company: HostedCompany, record: MessageRecord): MessageInfo {
  const { org } = company.runner.state;
  return {
    id: record.id,
    channel: record.channel,
    channelName: channelInfo(company, record.channel).name,
    author: record.author,
    authorName: actorName(company, record.author),
    body: record.body,
    mentions: record.mentions.map((id) => ({ id, handle: org.agents[id]?.handle ?? id })),
    replyTo: record.replyTo,
    hops: record.hops,
    postedAt: new Date(record.ts).toISOString(),
    office: record.office,
  };
}

function resolveChannelRef(company: HostedCompany, ref: string): string {
  const { org } = company.runner.state;
  const recipient = resolveRecipient(org, 'board', ref);
  if (!recipient.ok) throw new ApiError('not_found', recipient.reason);
  const problem = postingDenial(org, 'board', recipient.channel);
  if (problem) throw new ApiError('not_found', problem);
  return recipient.channel;
}

/** How the Board and agents are named to people: `board`, or `@handle`. */
export function actorName(company: HostedCompany, actor: string): string {
  if (actor === 'board') return 'board';
  const handle = company.runner.state.org.agents[actor]?.handle;
  return handle ? `@${handle}` : actor;
}

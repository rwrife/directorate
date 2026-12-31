import { z } from 'zod';
import { HANDLE_REGEX } from './company-files.js';
import { EVENT_ID_REGEX } from './events.js';
import { AGENT_ID_REGEX } from './ids.js';

/**
 * Channels and messages (ADR-0023). Channel ids are deterministic, so no event creates a channel
 * and two offices never create the same one twice:
 *
 * - `company`: everyone.
 * - `dept:<department>`: a department.
 * - `dm:<a>:<b>`: a direct conversation between two actors (`board` or agent ids), sorted.
 */

export const MESSAGE_BODY_MAX = 8000;
export const MESSAGE_MENTIONS_MAX = 32;
export const COMPANY_CHANNEL = 'company';

const HANDLE_SOURCE = HANDLE_REGEX.source.slice(1, -1);
const MEMBER_SOURCE = `board|${AGENT_ID_REGEX.source.slice(1, -1)}`;
export const CHANNEL_ID_REGEX = new RegExp(
  `^(?:company|dept:${HANDLE_SOURCE}|dm:(?:${MEMBER_SOURCE}):(?:${MEMBER_SOURCE}))$`,
);

/** Someone who can take part in a direct conversation. */
export type DmMember = 'board' | `agt_${string}`;

export type ChannelRef =
  | { readonly kind: 'company'; readonly id: string }
  | { readonly kind: 'department'; readonly id: string; readonly department: string }
  | { readonly kind: 'dm'; readonly id: string; readonly members: readonly [DmMember, DmMember] };

export function departmentChannel(department: string): string {
  return `dept:${department}`;
}

/** The id of the direct conversation between two actors, whichever of them asks. */
export function dmChannel(a: DmMember, b: DmMember): string {
  return a < b ? `dm:${a}:${b}` : `dm:${b}:${a}`;
}

/**
 * Parses a channel id. Returns undefined for anything that is not a well-formed, canonical id: a
 * DM must name two different members in sorted order.
 */
export function parseChannel(id: string): ChannelRef | undefined {
  if (!CHANNEL_ID_REGEX.test(id)) return undefined;
  if (id === COMPANY_CHANNEL) return { kind: 'company', id };
  if (id.startsWith('dept:')) return { kind: 'department', id, department: id.slice(5) };
  const [a, b] = id.slice(3).split(':') as [DmMember, DmMember];
  if (!(a < b)) return undefined;
  return { kind: 'dm', id, members: [a, b] };
}

const MENTION = new RegExp(`(?<![\\w@.-])@(${HANDLE_SOURCE})(?![\\w-])`, 'g');

/** The distinct `@handle` mentions in a message body, in order of first appearance. */
export function mentionedHandles(body: string): string[] {
  return [...new Set([...body.matchAll(MENTION)].map((m) => m[1] as string))];
}

export const messagePostedPayloadSchema = z.strictObject({
  channel: z.string().regex(CHANNEL_ID_REGEX, 'Expected a channel id'),
  body: z.string().trim().min(1).max(MESSAGE_BODY_MAX),
  /** Agents mentioned, resolved from `@handle` when the message was posted. */
  mentions: z
    .array(z.string().regex(AGENT_ID_REGEX, 'Expected an agent id'))
    .max(MESSAGE_MENTIONS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Mentions must be unique'),
  /** The message this one answers. */
  replyTo: z.string().regex(EVENT_ID_REGEX).nullable(),
  /** How many agent replies separate this message from the Board's (ADR-0023 loop guards). */
  hops: z.int().min(0).max(1000),
});
export type MessagePostedPayload = z.infer<typeof messagePostedPayloadSchema>;

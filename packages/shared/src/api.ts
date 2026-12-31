import { z } from 'zod';
import { AUTONOMY_LEVELS, type Autonomy, SLUG_REGEX } from './company.js';
import { HANDLE_REGEX } from './company-files.js';
import type { SignedEvent } from './events.js';
import { MESSAGE_BODY_MAX } from './messaging.js';
import type { AgentStatus, HireSource } from './org.js';
import type { WakeLimit, WakeOutcome } from './wake.js';

/**
 * The daemon's client API, version 1 (ADR-0003, docs/ARCHITECTURE.md section 12). Requests are
 * validated with these schemas on the server; clients use the types. JSON is camelCase and
 * timestamps are ISO 8601 strings.
 */

export const API_PREFIX = '/v1';
export const DEFAULT_DAEMON_PORT = 7357;
/** Name of the file in the Directorate home where a running daemon advertises itself. */
export const DAEMON_INFO_FILE = 'daemon.json';
export const DEFAULT_TEMPLATE = 'software-studio';

export const ERROR_CODES = [
  'bad_request',
  'invalid_json',
  'unauthorized',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Every error response has this shape. */
export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export const createCompanyRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  /** Derived from the name when omitted. */
  slug: z
    .string()
    .max(64)
    .regex(SLUG_REGEX, 'Use lowercase letters, digits and single hyphens')
    .optional(),
  template: z.string().max(64).regex(HANDLE_REGEX, 'Unknown template').default(DEFAULT_TEMPLATE),
});
export type CreateCompanyRequest = z.input<typeof createCompanyRequestSchema>;

export const updateCompanyRequestSchema = z.strictObject({ autonomy: z.enum(AUTONOMY_LEVELS) });
export type UpdateCompanyRequest = z.infer<typeof updateCompanyRequestSchema>;

/** `POST /v1/companies/:slug/messages`: the Board posts a message. */
export const postMessageRequestSchema = z.strictObject({
  /** `@handle` (a direct message), `#company`, `#<department>` or a channel id. */
  to: z.string().trim().min(1).max(100),
  body: z.string().max(MESSAGE_BODY_MAX),
  /** The message being answered: its id, or a unique prefix of at least 8 characters. */
  replyTo: z
    .string()
    .regex(/^[0-9a-f]{8,64}$/, 'Expected a message id or a prefix of at least 8 characters')
    .optional(),
});
export type PostMessageRequest = z.input<typeof postMessageRequestSchema>;

export interface HealthResponse {
  status: 'ok';
  version: string;
  office: string;
}

export interface OfficeInfo {
  id: string;
  name: string;
  publicKey: string;
}

/** `POST /v1/daemon/shutdown`: the daemon stops after answering. */
export interface ShutdownResponse {
  status: 'stopping';
}

export interface TemplateSummary {
  id: string;
  name: string;
  version: string;
  description: string;
}

export interface CompanySummary {
  id: string;
  slug: string;
  name: string;
  template: string | null;
  autonomy: Autonomy;
  createdAt: string;
  offices: number;
  events: number;
}

export interface CompanyDetail extends CompanySummary {
  foundingOffice: string;
  officeList: { id: string; name: string; status: string }[];
  departments: { id: string; name: string; head: string; sponsor: string; reviewGate: boolean }[];
  /** Hired agents, from the ledger, with model and tools from their files. */
  agents: AgentSummary[];
  /** Disagreements between the ledger's org and the agent files. */
  orgProblems: OrgProblemInfo[];
  /** Entries kept in the ledger that had no effect because they were invalid when applied. */
  rejected: number;
  /** The company repo on this office: its folder, and its git commit (null if not versioned). */
  repo: { path: string; head: string | null };
}

export interface AgentSummary {
  id: string;
  handle: string;
  name: string;
  role: string;
  tier: 1 | 2 | 3;
  department: string | null;
  reportsTo: string;
  model: string;
  status: AgentStatus;
  /** The office that runs this agent. */
  homeOffice: string;
  /** In a wake right now. */
  awake: boolean;
}

/** What an agent's wakes have used so far. */
export interface AgentActivity {
  wakes: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  lastWokeAt: string | null;
  lastOutcome: WakeOutcome | null;
}

/** `GET /v1/companies/:slug/agents/:ref`, where `ref` is an agent id or handle. */
export interface AgentDetail extends AgentSummary {
  source: HireSource;
  /** The ledger entry that hired the agent. */
  hiredBy: string;
  tools: string[];
  skills: string[];
  /** The agent's file in the company repo; null if it is missing. */
  definitionPath: string | null;
  persona: string;
  activity: AgentActivity;
}

/**
 * `POST /v1/companies/:slug/agents/:ref/wake`: the Board wakes an agent and the response comes
 * once it is asleep again. A wake that cannot run (the agent is paused or works from another
 * office) is a `conflict` error.
 */
export interface WakeSummary {
  agent: string;
  handle: string;
  wake: string;
  outcome: WakeOutcome;
  /** The limit that ended the wake, if one did. */
  limit: WakeLimit | null;
  error: string | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Messages the agent read. */
  read: number;
  /** Messages the agent posted. */
  posted: MessageInfo[];
}

export interface OrgProblemInfo {
  kind: 'not_hired' | 'missing_definition' | 'mismatch';
  handle: string;
  message: string;
}

/** `GET /v1/companies/:slug/agents`. */
export interface AgentsPage extends ListResponse<AgentSummary> {
  problems: OrgProblemInfo[];
}

/** `GET /v1/companies/:slug/channels`: every channel the Board can see. */
export interface ChannelInfo {
  id: string;
  kind: 'company' | 'department' | 'dm';
  /** `#company`, `#<department>`, or the members of a direct conversation. */
  name: string;
  messages: number;
  lastMessageAt: string | null;
}

export interface MessageInfo {
  id: string;
  channel: string;
  /** The channel's display name, as in `ChannelInfo`. */
  channelName: string;
  /** The author's actor id: `board` or an agent id. */
  author: string;
  /** `board` or the author's `@handle`. */
  authorName: string;
  body: string;
  mentions: { id: string; handle: string }[];
  replyTo: string | null;
  hops: number;
  postedAt: string;
  /** The office that wrote it. */
  office: string;
}

/** `GET /v1/companies/:slug/channels/:channel/messages?limit`: the latest messages, oldest first. */
export interface MessagesPage extends ListResponse<MessageInfo> {
  channel: ChannelInfo;
  /** Messages in the channel, including those not returned. */
  total: number;
}

export const MESSAGES_PAGE_DEFAULT = 50;
export const MESSAGES_PAGE_MAX = 500;

/** Every successful response wraps its result in `data`. */
export interface DataResponse<T> {
  data: T;
}

export type ListResponse<T> = DataResponse<T[]>;

/** Every mutation also returns the events it produced. */
export interface MutationResponse<T> extends DataResponse<T> {
  events: SignedEvent[];
}

export interface EventRecord {
  /** Position in this office's copy of the company log; use it as a cursor. */
  seq: number;
  event: SignedEvent;
}

export interface EventsPage extends ListResponse<EventRecord> {
  /** Pass as `after` to get the next page. Equal to `after` when there was nothing new. */
  next: number;
}

export const EVENTS_PAGE_DEFAULT = 100;
export const EVENTS_PAGE_MAX = 500;

/** Messages the server sends on `/v1/events/stream?company=<slug>&after=<seq>`. */
export type StreamMessage =
  | { type: 'events'; company: string; events: EventRecord[] }
  | { type: 'caught_up'; company: string; seq: number }
  | { type: 'error'; error: { code: ErrorCode; message: string } };

export const daemonInfoSchema = z.strictObject({
  pid: z.int().positive(),
  url: z.url(),
  token: z.string().min(32),
  office: z.string(),
  version: z.string(),
  startedAt: z.string(),
});
export type DaemonInfo = z.infer<typeof daemonInfoSchema>;

/** A slug from a display name: "Acme Studio!" becomes "acme-studio". Empty if nothing is left. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

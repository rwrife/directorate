import { z } from 'zod';
import type { JsonValue } from './canonical-json.js';
import { AUTONOMY_LEVELS, type Autonomy, BOARD_ADOPTION_EXCLUDED_MAX } from './company.js';
import { HANDLE_REGEX, MODEL_REF_REGEX } from './company-files.js';
import { EVENT_ID_REGEX, type SignedEvent } from './events.js';
import {
  type ActionClass,
  APPROVAL_NOTE_MAX,
  APPROVAL_VERDICTS,
  type ApprovalStatus,
  type ApprovalVerdict,
  type BudgetStatus,
  type PolicyEffect,
} from './governance.js';
import { SLUG_REGEX } from './ids.js';
import {
  ANSWER_BODY_MAX,
  CURATION_BATCH_MAX,
  PAGE_REVIEW_VERDICTS,
  type PageAcl,
  type PageKind,
  type PageStatus,
  pageFieldSchemas,
  REFS_MAX,
} from './knowledge.js';
import { MESSAGE_BODY_MAX } from './messaging.js';
import type { AgentStatus, HireSource } from './org.js';
import type { AgentPlacement, OfficeCapabilities } from './placement.js';
import type { WakeLimit, WakeOutcome } from './wake.js';
import {
  type AuditVerdict,
  definitionOfDoneSchema,
  type EscalationReason,
  type GoalStatus,
  type InitiativeStatus,
  type ReviewVerdict,
  type TaskStatus,
  WORK_PRIORITIES,
  type WorkItemKind,
  type WorkPriority,
} from './work.js';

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
  /** Another office could not be reached, or refused. */
  'bad_gateway',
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

export const MODEL_TIERS = ['directors', 'heads', 'ics'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/**
 * `POST /v1/companies/:slug/model`: the Board sets the model agents use (ADR-0028). Without a tier
 * or an agent it is every agent's that has no model of its own; tier overrides are removed.
 */
export const setModelRequestSchema = z
  .strictObject({
    model: z.string().max(200).regex(MODEL_REF_REGEX, 'Expected <provider>/<model>'),
    /** Only this tier's agents that have no model of their own. */
    tier: z.enum(MODEL_TIERS).optional(),
    /** Only this agent, by id or handle: its file gets the model. */
    agent: z.string().trim().min(1).max(100).optional(),
  })
  .refine((r) => !(r.tier && r.agent), 'Give a tier or an agent, not both');
export type SetModelRequest = z.infer<typeof setModelRequestSchema>;

export interface SetModelResponse {
  data: CompanyDetail;
  /** False when the files already said so. */
  changed: boolean;
}

/** A model provider the daemon serves (ADR-0024, ADR-0028). */
export interface ProviderInfo {
  id: string;
  /** `built-in` for the offline `mock` provider. */
  kind: 'built-in' | 'openai-compatible';
  baseUrl: string | null;
  /** The environment variable that holds the API key, if the provider needs one. */
  apiKeyEnv: string | null;
  /** Whether the daemon's environment has the key; true when none is needed. */
  keySet: boolean;
  requestsPerMinute: number | null;
}

/** `GET /v1/providers` and `POST /v1/providers/reload`. */
export interface ProvidersResponse {
  data: ProviderInfo[];
  /** Why the daemon could not load `config.yaml` as it is now; the providers listed are the last good ones. */
  problem: string | null;
}

/** `POST /v1/providers/:id/test`: one short completion, to check a provider works. */
export const testProviderRequestSchema = z.strictObject({
  /** The model, without the provider id: `gpt-4.1-mini` for `openai/gpt-4.1-mini`. */
  model: z.string().trim().min(1).max(200),
});
export type TestProviderRequest = z.infer<typeof testProviderRequestSchema>;

export type ProviderTestResult =
  | {
      ok: true;
      model: string;
      answer: string;
      latencyMs: number;
      /** Requests it took, retries included. */
      attempts: number;
      inputTokens: number;
      outputTokens: number;
    }
  | { ok: false; model: string; reason: string };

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

/** Open conflicts, and how many of them wait for the Board (ADR-0032). */
export interface ConflictCounts {
  open: number;
  waitingForBoard: number;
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
  /** Pending approvals whose next reviewer is the Board (ADR-0027). */
  approvalsWaiting: number;
  /** Why the company's files do not load, while they do not; it runs on its last valid definition. */
  definitionProblem: string | null;
  /** Changes that lost to another change and are not resolved yet (ADR-0032). */
  conflicts: ConflictCounts;
  /** Why this office cannot act for the Board here; null when it can (ADR-0030). */
  boardRefusal: string | null;
  /** Files and wiki pages edited at this office that wait for it to be able to act for the Board. */
  waitingForBoard: string[];
}

/** `GET /v1/companies/:slug/board`: the offices that can act for the Board (ADR-0030). */
export interface BoardView {
  /**
   * Whether the Board's entries need a Board key's signature: false in a company made before
   * Board keys until it adopts them, when no office can act for the Board.
   */
  keyed: boolean;
  /** Why this office cannot act for the Board; null when it can. */
  refusal: string | null;
  devices: BoardDeviceInfo[];
  /** Files and wiki pages edited at this office that wait for it to be able to act for the Board. */
  waiting: string[];
}

export interface BoardDeviceInfo {
  /** The Board key's public half. */
  key: string;
  office: string;
  officeName: string;
  status: 'enrolled' | 'revoked';
  /** Whether it is this office's key. */
  self: boolean;
  /** The entry that enrolled it, and the one that revoked it. */
  enrolledBy: string;
  removedBy: string | null;
}

/** `POST /v1/companies/:slug/board/:office/grant` and `.../revoke`. */
export interface BoardChangeResponse {
  board: BoardView;
  /** The office whose Board key changed. */
  office: { id: string; name: string };
}

/**
 * `GET /v1/companies/:slug/board/adoption`: the unsigned Board decisions in this office's history
 * of a company made before Board keys, by office, for `board adopt` (ADR-0030).
 */
export interface BoardAdoptionView {
  /** The entry that adopted Board keys, once the company has. */
  adopted: string | null;
  /** Why this office cannot adopt Board keys for the company; null when it can. */
  refusal: string | null;
  offices: BoardAdoptionOffice[];
}

export interface BoardAdoptionOffice {
  office: string;
  name: string;
  self: boolean;
  /** Its unsigned Board decisions that count now. */
  count: number;
  /** The first of them in history order, up to `BOARD_ADOPTION_SHOWN`. */
  decisions: BoardDecisionInfo[];
}

export interface BoardDecisionInfo {
  id: string;
  type: string;
  actor: string;
  subject: string | null;
  at: string;
}

/** Decisions listed per office in a `board adopt` preview. */
export const BOARD_ADOPTION_SHOWN = 50;

/** `POST /v1/companies/:slug/board/adopt`. */
export const adoptBoardRequestSchema = z.strictObject({
  exclude: z
    .array(z.string().regex(EVENT_ID_REGEX, 'Expected an entry id'))
    .max(BOARD_ADOPTION_EXCLUDED_MAX)
    .default([]),
});
export type AdoptBoardRequest = z.input<typeof adoptBoardRequestSchema>;

export interface BoardAdoptionResponse {
  board: BoardView;
  /** The entry that adopted Board keys. */
  adoption: string;
  excluded: string[];
}

/**
 * `POST /v1/companies/:slug/board/floor`: raises the lowest protocol the company's offices need,
 * once every office it trusts has said it speaks it (ADR-0030).
 */
export const raiseFloorRequestSchema = z.strictObject({
  floor: z.number().int().positive(),
});
export type RaiseFloorRequest = z.infer<typeof raiseFloorRequestSchema>;

export interface RaiseFloorResponse {
  /** The company's floor now. */
  floor: number;
}

/** How this office syncs a company with its other offices (ADR-0029). */
export interface MeshView {
  /** Where this office's mesh listener is, or null when it is off. */
  listening: string | null;
  /** Where this office tells the company's other offices to reach it. */
  advertised: string[];
  syncSeconds: number;
  /** The protocol this office speaks. */
  protocol: number;
  /**
   * The lowest protocol the company's offices need (ADR-0030); null in a company made before the
   * floor until the Board raises one.
   */
  floor: number | null;
  /** Why this office only reads the company, being below its floor; null when it writes. */
  readOnly: string | null;
  /** Minutes an office may go unheard from before it is away (ADR-0031). */
  awayMinutes: number;
  /** Minutes after the Overseer reports an office away before it moves the office's agents. */
  fallbackMinutes: number;
  /** The office that writes the Overseer's entries, as this one sees it; null if none can. */
  overseer: string | null;
  /**
   * Whether this office hears from no other office, so it cannot tell whether they went away or
   * it did; its Overseer then reports offices away but moves none of their agents.
   */
  isolated: boolean;
  /** Agents that cannot work where they are, by agent id. */
  stranded: StrandedAgentView[];
  offices: MeshOfficeView[];
  /** The company's git relay (ADR-0034), as this office syncs through it; null without one. */
  relay: MeshRelayView | null;
  /** Entries from other offices that wait for an earlier entry to arrive. */
  deferred: number;
  conflicts: ConflictCounts;
  definitionProblem: string | null;
}

/** How this office syncs a company through its git relay (ADR-0034). */
export interface MeshRelayView {
  /** Where the relay is, as `mesh.relays` names it. */
  url: string;
  /** When a round last fetched it and pushed what it had to. */
  lastSynced: string | null;
  lastAttempt: string | null;
  lastError: string | null;
  nextAttempt: string | null;
  /** Rounds that failed in a row. */
  failures: number;
  /** Entries taken from it and pushed to it since the daemon started. */
  took: number;
  pushed: number;
  /** Entries taken and pushed by the last round that worked; null before one has. */
  lastRound: { took: number; pushed: number } | null;
  /** Bundles dropped from this office's ref since the daemon started, and when it last did (ADR-0035). */
  dropped: number;
  lastCompacted: string | null;
  /**
   * Files on it skipped for good since the daemon started, other than those not sealed to this
   * office, and how many of them may be forged or tampered with; the daemon's log says which.
   */
  skipped: number;
  suspect: number;
  /** Each office with files on it, as of the last round. */
  offices: MeshRelayOfficeView[];
}

export interface MeshRelayOfficeView {
  id: string;
  /** Its name, or its id if this office has not heard of it. */
  name: string;
  self: boolean;
  /** Bundles of entries it has pushed. */
  bundles: number;
  /** When it made its newest bundle. */
  newest: string | null;
  /** When it last wrote its state, if that is sealed to this office. */
  stateAt: string | null;
}

/** An agent that cannot work where it is (ADR-0031). */
export interface StrandedAgentView {
  agent: string;
  handle: string;
  /** The office it works from. */
  office: string;
  officeName: string;
  reason: 'away' | 'below_floor' | 'revoked' | 'retired' | 'ineligible';
  /** Why its office cannot host it, when that office is present. */
  reasons: string[];
  /** When its office was reported away or below the floor; null until it is. */
  reportedAt: string | null;
  /** Whether it is pinned to an office, so the Overseer leaves it where it is. */
  pinned: boolean;
  /** The offices that can host it, by name. */
  eligible: string[];
  /** Where the Overseer's fallback would move it, and why; null if pinned or no office can host it. */
  moveTo: { office: string; name: string; reason: string } | null;
  /** When the fallback moves it; null if it will not. */
  movesAt: string | null;
}

export interface MeshOfficeView {
  id: string;
  name: string;
  status: string;
  /** Whether this is the office answering. */
  self: boolean;
  /** Where it says it can be reached. */
  addresses: string[];
  /** The protocol it last said it speaks; null until it says. */
  protocol: number | null;
  /** What it last said it can do (ADR-0031); null until it says. */
  capabilities: OfficeCapabilities | null;
  /**
   * The last time any office heard from it, as far as this one knows (ADR-0031); null if none has,
   * and null for this office.
   */
  lastHeard: string | null;
  /** Whether nobody has heard from it in the company's `placement.away_minutes`. */
  away: boolean;
  /** Whether it is enrolled and has not said it speaks the company's floor. */
  behind: boolean;
  /** Agents that work from it, not counting archived ones. */
  agents: number;
  /**
   * The first sequence number at which it signed two different entries, as when a backup of it
   * was restored while it ran on; none of its entries from there count (ADR-0030). Null if not.
   */
  forkedAt: number | null;
  /** The address that answered last. */
  address: string | null;
  lastSynced: string | null;
  lastAttempt: string | null;
  lastError: string | null;
  /** When the next attempt is due; null while there is no address to try. */
  nextAttempt: string | null;
  /** Attempts that failed in a row. */
  failures: number;
  /** Entries taken from it and given to it since the daemon started. */
  pulled: number;
  pushed: number;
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
  homeOfficeName: string;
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

export interface AgentStatusChangeInfo {
  /** The ledger entry. */
  entry: string;
  status: AgentStatus;
  /** The reason the Board gave, or for an offboarding, the handoff note. */
  note: string;
  /** Who took over an offboarded agent's work. */
  successor: ActorRef | null;
  at: string;
}

/** `GET /v1/companies/:slug/agents/:ref`, where `ref` is an agent id or handle. */
export interface AgentDetail extends AgentSummary {
  source: HireSource;
  /** The ledger entry that hired the agent. */
  hiredBy: string;
  /** Who hired it: the Board, or a director. */
  hirer: ActorRef;
  /** The colleague who shows a runtime hire around. */
  buddy: ActorRef | null;
  /** Why it was hired; empty for founding members. */
  reason: string;
  /** The Board's last pause, resumption or offboarding; null if there was none. */
  statusChange: AgentStatusChangeInfo | null;
  tools: string[];
  skills: string[];
  /** The agent's file in the company repo; null if it is missing. */
  definitionPath: string | null;
  persona: string;
  /** Where it may work, from the `placement` block of its file (ADR-0031). */
  placement: AgentPlacement | null;
  /** Every enrolled office, and whether it can host the agent. */
  offices: AgentOfficeFit[];
  activity: AgentActivity;
}

/** Whether an office can host an agent, and if not, why (ADR-0031). */
export interface AgentOfficeFit {
  id: string;
  name: string;
  eligible: boolean;
  reasons: string[];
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

/** `POST /v1/companies/:slug/goals`: the Board sets a goal for the CEO (ADR-0025). */
export const setGoalRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  outcome: z.string().trim().min(1).max(4000),
  dod: definitionOfDoneSchema,
  priority: z.enum(WORK_PRIORITIES).default('normal'),
  signOffRequired: z.boolean().default(false),
});
export type SetGoalRequest = z.input<typeof setGoalRequestSchema>;

/** `POST /v1/companies/:slug/budget`: the Board sets or removes a cap (ADR-0027). */
export const setBudgetRequestSchema = z.strictObject({
  /** `company`, a department (`#engineering`), an agent (`@handle` or id) or a goal id. */
  scope: z.string().trim().min(1).max(100),
  /** Tokens a month (for a goal, over its life), or null to remove the cap. */
  tokens: z.int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  /** The company scope only: the share of every cap at which spend warns. */
  warnAt: z.number().gt(0).lt(1).optional(),
  /** The company scope only: the share of every cap at which work pauses. */
  pauseAt: z.number().gt(0).max(1).optional(),
});
export type SetBudgetRequest = z.infer<typeof setBudgetRequestSchema>;

/** A budget scope's cap and what it spent in the current period. */
export interface BudgetScopeInfo {
  /** `company`, `department:<id>`, `agent:<agent id>` or `goal:<goal id>`. */
  scope: string;
  /** The company's name, `#department`, `@handle` or the goal's title. */
  name: string;
  /** The calendar month (`2027-01`), or `total` for a goal. */
  period: string;
  cap: number | null;
  spent: number;
  /** Null when the scope has no cap. */
  status: BudgetStatus | null;
  /** What each office's entries spent in the period, most first (ADR-0033). */
  byOffice: BudgetOfficeSpend[];
  /**
   * While offices that may spend in the scope are apart from this one, what this office and those
   * in touch with it may spend between them (ADR-0033); null otherwise.
   */
  apart: BudgetApartShare | null;
}

export interface BudgetOfficeSpend {
  office: string;
  /** The office's name. */
  name: string;
  spent: number;
}

/** A group of offices' share of a capped scope while others are apart (ADR-0033). */
export interface BudgetApartShare {
  /** The offices that may spend in the scope and are apart from this one, by name. */
  from: string[];
  /** This office and those in touch with it, by name. */
  group: string[];
  /** What the group may spend in the period before the pause point. */
  share: number;
  /** What the group has spent in the period. */
  spent: number;
  /** What is left of the share, never below zero. */
  left: number;
}

/** `GET /v1/companies/:slug/budget`. */
export interface BudgetView {
  /** The current calendar month in UTC. */
  period: string;
  warnAt: number;
  pauseAt: number;
  /** The company, every department, and agents and goals with a cap or spend this period. */
  scopes: BudgetScopeInfo[];
}

/** `GET /v1/companies/:slug/approvals`: pending approvals unless `status` says otherwise. */
export interface ApprovalSummary {
  id: string;
  status: ApprovalStatus;
  requester: ActorRef;
  /** The tool call that runs once approved, or null for a decision. */
  tool: string | null;
  class: ActionClass | null;
  summary: string;
  /** What required it: an autonomy level, a security rule, or `decision`. */
  rule: string;
  /** Who decides next; null once decided. The Board may decide at any step. */
  waitingOn: ActorRef | null;
  requestedAt: string;
  decidedAt: string | null;
}

/** `GET /v1/companies/:slug/approvals/:approval`, by id or a unique prefix of one. */
export interface ApprovalDetail extends ApprovalSummary {
  reason: string;
  arguments: { [key: string]: JsonValue } | null;
  reviewers: ActorRef[];
  decisions: { by: ActorRef; verdict: ApprovalVerdict; note: string; at: string }[];
  /** How the approved action went, once it ran. */
  executed: { ok: boolean; error: string | null; at: string } | null;
}

/**
 * `GET /v1/companies/:slug/policy`: the security rules in force (ADR-0027). The Board adds them with
 * `POST /v1/companies/:slug/policy` and removes one with `POST …/policy/:rule/remove`.
 */
export interface PolicyRuleInfo {
  id: string;
  effect: PolicyEffect;
  tools: string[];
  /** The department it is narrowed to, if any. */
  department: string | null;
  /** The agent it is narrowed to, if any. */
  agent: ActorRef | null;
  reason: string;
  /** The rule in one line, such as "anyone in #eng may not use wiki.write". */
  description: string;
  addedBy: ActorRef;
  addedAt: string;
}

/** `POST /v1/companies/:slug/approvals/:approval/decide`: the Board approves or denies. */
export const decideApprovalRequestSchema = z.strictObject({
  verdict: z.enum(APPROVAL_VERDICTS),
  note: z.string().trim().max(APPROVAL_NOTE_MAX).default(''),
});
export type DecideApprovalRequest = z.input<typeof decideApprovalRequestSchema>;

/** `POST /v1/companies/:slug/goals/:goal/sign-off`: the Board approves or rejects an audited goal. */
export const signOffGoalRequestSchema = z.strictObject({
  approved: z.boolean(),
  note: z.string().trim().max(2000).default(''),
});
export type SignOffGoalRequest = z.input<typeof signOffGoalRequestSchema>;

/** `POST /v1/companies/:slug/work/:item/cancel`: the Board cancels a goal, initiative or task. */
export const cancelWorkRequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(1000),
});
export type CancelWorkRequest = z.infer<typeof cancelWorkRequestSchema>;

/** Someone who acts on work: `board`, `system` or an agent, with a name to show. */
export interface ActorRef {
  id: string;
  /** `board`, `system` or `@handle`. */
  name: string;
}

export interface AuditInfo {
  by: ActorRef;
  verdict: AuditVerdict;
  notes: string;
  at: string;
}

export interface SignOffInfo {
  approved: boolean;
  note: string;
  at: string;
}

export interface CancellationInfo {
  /** The item that was cancelled; its open children were cancelled with it. */
  item: string;
  by: ActorRef;
  reason: string;
  at: string;
}

/** `GET /v1/companies/:slug/goals`. */
export interface GoalSummary {
  id: string;
  title: string;
  status: GoalStatus;
  priority: WorkPriority;
  signOffRequired: boolean;
  /** The CEO when the goal was set. */
  owner: ActorRef | null;
  initiatives: number;
  tasks: number;
  tasksDone: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /v1/companies/:slug/goals/:goal`, where `goal` is an id or a unique prefix of one. */
export interface GoalDetail extends GoalSummary {
  outcome: string;
  dod: string[];
  /** Who audits the goal once its initiatives are finished. */
  auditor: ActorRef | null;
  audits: AuditInfo[];
  signOffs: SignOffInfo[];
  cancellation: CancellationInfo | null;
  initiativeList: InitiativeTree[];
}

export interface InitiativeSummary {
  id: string;
  goal: string;
  title: string;
  status: InitiativeStatus;
  owner: ActorRef;
  tasks: number;
  tasksDone: number;
  createdAt: string;
  updatedAt: string;
}

export interface InitiativeTree extends InitiativeSummary {
  taskList: TaskSummary[];
}

/** `GET /v1/companies/:slug/initiatives/:initiative`. */
export interface InitiativeDetail extends InitiativeTree {
  goalTitle: string;
  scope: string;
  dod: string[];
  createdBy: ActorRef;
  auditor: ActorRef | null;
  audits: AuditInfo[];
  cancellation: CancellationInfo | null;
}

export interface EscalationInfo {
  to: ActorRef;
  level: number;
  reason: EscalationReason;
  at: string;
  /** Raised since anyone last worked on the task. */
  current: boolean;
}

/** `GET /v1/companies/:slug/tasks?assignee&status`: open tasks unless `status` says otherwise. */
export interface TaskSummary {
  id: string;
  initiative: string;
  goal: string;
  title: string;
  status: TaskStatus;
  assignee: ActorRef;
  kinds: string[];
  /** The gates it must pass: departments, or `acceptance`. */
  gates: string[];
  /** The latest submission's round; 0 before the first. */
  round: number;
  due: string | null;
  lastActivityAt: string;
  /** It has missed a heartbeat since anyone last worked on it. */
  stalled: boolean;
  /** Whom it was last escalated to since anyone last worked on it. */
  escalatedTo: ActorRef | null;
  createdAt: string;
  updatedAt: string;
}

/** `GET /v1/companies/:slug/tasks/:task`. */
export interface TaskDetail extends TaskSummary {
  goalTitle: string;
  initiativeTitle: string;
  description: string;
  dod: string[];
  createdBy: ActorRef;
  /** Rounds in which changes were requested. */
  changesRequested: number;
  /** Each gate's reviewer and its verdict in the current round, if any. */
  reviewers: { gate: string; reviewer: ActorRef | null; verdict: ReviewVerdict | null }[];
  updates: { status: 'in_progress' | 'blocked' | null; note: string; at: string }[];
  submissions: { round: number; summary: string; result: string; at: string }[];
  reviews: {
    round: number;
    gate: string;
    reviewer: ActorRef;
    verdict: ReviewVerdict;
    findings: string[];
    at: string;
  }[];
  escalations: EscalationInfo[];
  cancellation: CancellationInfo | null;
}

/** What a cancellation did: the item named and every open child cancelled with it. */
export interface CancelResult {
  item: string;
  kind: WorkItemKind;
  cancelled: string[];
}

/** `POST /v1/companies/:slug/wiki`: the Board publishes a new page (ADR-0026). */
export const createPageRequestSchema = z.strictObject({
  title: pageFieldSchemas.title,
  kind: pageFieldSchemas.kind,
  body: pageFieldSchemas.body,
  department: pageFieldSchemas.department.default(null),
  acl: pageFieldSchemas.acl.default(null),
  sources: pageFieldSchemas.sources.default([]),
  resolves: pageFieldSchemas.resolves.default([]),
});
export type CreatePageRequest = z.input<typeof createPageRequestSchema>;

/**
 * `PATCH /v1/companies/:slug/wiki/:page`: the Board writes a new revision. `base` is the revision
 * it read; fields left out keep their current values. A page's path and kind never change.
 */
export const revisePageRequestSchema = z.strictObject({
  base: z.string().regex(EVENT_ID_REGEX, 'Expected the revision you read'),
  title: pageFieldSchemas.title.optional(),
  body: pageFieldSchemas.body.optional(),
  department: pageFieldSchemas.department.optional(),
  acl: pageFieldSchemas.acl.optional(),
  sources: pageFieldSchemas.sources.optional(),
  resolves: pageFieldSchemas.resolves.optional(),
});
export type RevisePageRequest = z.input<typeof revisePageRequestSchema>;

/** `POST /v1/companies/:slug/wiki/:page/archive`. */
export const archivePageRequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(1000),
});
export type ArchivePageRequest = z.infer<typeof archivePageRequestSchema>;

/**
 * `POST /v1/companies/:slug/wiki/:page/review`: the page is current, or superseded by another
 * (an id, prefix or path), on the revision read (the current one if left out).
 */
export const reviewPageRequestSchema = z
  .strictObject({
    verdict: z.enum(PAGE_REVIEW_VERDICTS),
    revision: z.string().regex(EVENT_ID_REGEX, 'Expected the revision you read').optional(),
    supersededBy: z.string().trim().min(1).max(300).optional(),
    note: z.string().trim().max(2000).default(''),
  })
  .refine((r) => (r.verdict === 'superseded') === (r.supersededBy !== undefined), {
    message: 'A superseded page names the page that supersedes it, and only then',
    path: ['supersededBy'],
  });
export type ReviewPageRequest = z.input<typeof reviewPageRequestSchema>;

/** `POST /v1/companies/:slug/knowledge/candidates/reject`: candidates by id or prefix. */
export const rejectCandidatesRequestSchema = z.strictObject({
  candidates: z.array(z.string().trim().min(1).max(300)).min(1).max(CURATION_BATCH_MAX),
  reason: z.string().trim().min(1).max(1000),
});
export type RejectCandidatesRequest = z.infer<typeof rejectCandidatesRequestSchema>;

/** `GET /v1/companies/:slug/wiki`. */
export interface PageSummary {
  id: string;
  /** Where the page lives in the company repo: `wiki/<folder>/<slug>.md`. */
  path: string;
  title: string;
  kind: PageKind;
  department: string | null;
  status: PageStatus;
  version: number;
  /** Whether an ACL limits who may read it. */
  restricted: boolean;
  updatedAt: string;
}

export interface RevisionInfo {
  version: number;
  /** The entry that wrote it. */
  revision: string;
  by: ActorRef;
  at: string;
}

export interface PageDetail extends PageSummary {
  acl: PageAcl | null;
  body: string;
  /** The current revision: name it as `base` to revise the page. */
  revision: string;
  supersededBy: string | null;
  /** Candidates its revisions promoted, and the refs they drew on. */
  candidates: string[];
  sources: string[];
  revisions: RevisionInfo[];
  createdBy: ActorRef;
  createdAt: string;
  reviewedAt: string;
}

/** `GET /v1/companies/:slug/knowledge/candidates`: proposed pages and answered questions. */
export interface CandidateInfo {
  id: string;
  source: 'proposal' | 'question';
  status: 'pending' | 'promoted' | 'rejected';
  proposedBy: ActorRef;
  /** The page it would change, or null for a new page. */
  page: string | null;
  title: string;
  kind: PageKind;
  department: string | null;
  acl: PageAcl | null;
  body: string;
  sources: string[];
  /** When the curator was asked to review it, if it has been. */
  requestedAt: string | null;
  resolution: { by: ActorRef; page: string | null; reason: string | null; at: string } | null;
  at: string;
}

/** `GET /v1/companies/:slug/questions`: open questions unless `status` says otherwise. */
export interface QuestionSummary {
  id: string;
  asker: ActorRef;
  /** Whom it was asked of: `@handle`, `#department` or `experts`. */
  to: string;
  status: 'open' | 'answered';
  /** Its first line. */
  title: string;
  /** Who has it now: whom it was last passed on to, else whom it was routed to; none once answered. */
  waitingOn: ActorRef[];
  /** It reached the Board's queue: nobody else could take it, or it was passed on that far. */
  board: boolean;
  /** 1, or one more than the question it was asked while answering. */
  depth: number;
  escalations: number;
  askedAt: string;
  updatedAt: string;
}

/** `GET /v1/companies/:slug/questions/:question`, by id or a unique prefix of one. */
export interface QuestionDetail extends QuestionSummary {
  body: string;
  routedTo: ActorRef[];
  /** What the knowledge base returned for it when it was asked. */
  kbHits: string[];
  inReplyTo: string | null;
  escalationList: { to: ActorRef; level: number; at: string }[];
  answer: { by: ActorRef; body: string; citations: string[]; at: string } | null;
}

/** `POST /v1/companies/:slug/questions/:question/answer`: the Board answers a question. */
export const answerQuestionRequestSchema = z.strictObject({
  body: z.string().trim().min(1).max(ANSWER_BODY_MAX),
  /** Refs it relies on: ids, unique prefixes or page paths. */
  citations: z.array(z.string().trim().min(1).max(300)).max(REFS_MAX).default([]),
});
export type AnswerQuestionRequest = z.input<typeof answerQuestionRequestSchema>;

export const SEARCH_RESULTS_DEFAULT = 10;
export const SEARCH_RESULTS_MAX = 50;
export const SEARCH_QUERY_MAX = 500;

/** One knowledge search result (ADR-0026). */
export interface SearchHitInfo {
  /** What to cite or open: a page (with `#section`), a question, a work item or a message id. */
  ref: string;
  source: 'wiki' | 'question' | 'work' | 'message';
  title: string;
  snippet: string;
  score: number;
  /** A stale or superseded page, ranked lower. */
  stale: boolean;
  updatedAt: string;
}

/** `GET /v1/companies/:slug/knowledge/search?q=…`. */
export interface SearchResults {
  query: string;
  /** Whose view was searched: the Board's, or the agent named with `as`. */
  viewer: ActorRef;
  hits: SearchHitInfo[];
}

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

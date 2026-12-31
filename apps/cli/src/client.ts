import { randomUUID } from 'node:crypto';
import {
  type AgentDetail,
  type AgentMoveRequestInput,
  type AgentsPage,
  type AnswerQuestionRequest,
  API_PREFIX,
  type ApiErrorBody,
  type ApprovalDetail,
  type ApprovalSummary,
  type ArchivePageRequest,
  type BoardAdoptionResponse,
  type BoardAdoptionView,
  type BoardChangeResponse,
  type BoardView,
  type BudgetView,
  type CancelResult,
  type CancelWorkRequest,
  type CandidateInfo,
  type ChannelInfo,
  type CompanyDetail,
  type CompanySummary,
  type ConflictDetail,
  type ConflictsView,
  type CreateCompanyRequest,
  type CreateInviteRequestInput,
  type CreatePageRequest,
  type DataResponse,
  type DecideApprovalRequest,
  type EventsPage,
  type GoalDetail,
  type GoalSummary,
  type HealthResponse,
  type HireRequestInput,
  type InitiativeDetail,
  type InviteResponse,
  type JoinCompanyRequest,
  type JoinResponse,
  type MeshView,
  type MessageInfo,
  type MessagesPage,
  type MutationResponse,
  type OffboardRequestInput,
  type OfficeInfo,
  type PageDetail,
  type PageSummary,
  type PolicyRuleInfo,
  type PolicyRuleRequestInput,
  type PostMessageRequest,
  type ProvidersResponse,
  type ProviderTestResult,
  type QuestionDetail,
  type QuestionSummary,
  type RaiseFloorResponse,
  type RejectCandidatesRequest,
  type ResolveConflictRequest,
  type ReviewPageRequest,
  type RevisePageRequest,
  type RevokeOfficeRequestInput,
  type RevokeOfficeResponse,
  type SearchResults,
  type SetBudgetRequest,
  type SetGoalRequest,
  type SetModelRequest,
  type SetModelResponse,
  type ShutdownResponse,
  type SignOffGoalRequest,
  type StreamMessage,
  type TaskDetail,
  type TaskSummary,
  type TemplateSummary,
  type TestProviderRequest,
  type UpdateCompanyRequest,
  type WakeSummary,
} from '@directorate/shared';
import WebSocket from 'ws';

export interface DaemonEndpoint {
  readonly url: string;
  readonly token: string;
}

/** The daemon answered with an error. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

/** The daemon could not be reached at all. */
export class DaemonUnreachableError extends Error {
  constructor(url: string, cause: unknown) {
    super(`Could not reach the daemon at ${url}`, { cause });
    this.name = 'DaemonUnreachableError';
  }
}

export interface FollowOptions {
  after?: number;
  /** Aborting closes the stream and resolves `follow`. */
  signal?: AbortSignal;
  onMessage: (message: StreamMessage) => void;
}

/**
 * How long `wake` waits by default: under the 300 s Node's fetch allows for response headers. A
 * wake that takes longer goes on in the daemon.
 */
export const WAKE_TIMEOUT_MS = 280_000;
/** A provider test can retry for a minute and a half in the daemon. */
const PROVIDER_TEST_TIMEOUT_MS = 120_000;

/** Typed client for the daemon's `/v1` API. Clients only ever talk to the daemon through this. */
export class DaemonClient {
  readonly #endpoint: DaemonEndpoint;
  readonly #timeoutMs: number;

  constructor(endpoint: DaemonEndpoint, options: { timeoutMs?: number } = {}) {
    this.#endpoint = endpoint;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  get url(): string {
    return this.#endpoint.url;
  }

  async health(): Promise<HealthResponse> {
    return (await this.#request<DataResponse<HealthResponse>>('GET', '/health')).data;
  }

  async office(): Promise<OfficeInfo> {
    return (await this.#request<DataResponse<OfficeInfo>>('GET', '/office')).data;
  }

  async templates(): Promise<TemplateSummary[]> {
    return (await this.#request<DataResponse<TemplateSummary[]>>('GET', '/templates')).data;
  }

  async companies(): Promise<CompanySummary[]> {
    return (await this.#request<DataResponse<CompanySummary[]>>('GET', '/companies')).data;
  }

  async company(slug: string): Promise<CompanyDetail> {
    return (await this.#request<DataResponse<CompanyDetail>>('GET', `/companies/${enc(slug)}`))
      .data;
  }

  createCompany(
    request: CreateCompanyRequest,
    options: { idempotencyKey?: string } = {},
  ): Promise<MutationResponse<CompanyDetail>> {
    return this.#request('POST', '/companies', request, options.idempotencyKey ?? randomUUID());
  }

  updateCompany(
    slug: string,
    request: UpdateCompanyRequest,
  ): Promise<MutationResponse<CompanyDetail>> {
    return this.#request('PATCH', `/companies/${enc(slug)}`, request, randomUUID());
  }

  setModel(slug: string, request: SetModelRequest): Promise<SetModelResponse> {
    return this.#request('POST', `/companies/${enc(slug)}/model`, request, randomUUID());
  }

  providers(): Promise<ProvidersResponse> {
    return this.#request('GET', '/providers');
  }

  reloadProviders(): Promise<ProvidersResponse> {
    return this.#request('POST', '/providers/reload');
  }

  async testProvider(id: string, request: TestProviderRequest): Promise<ProviderTestResult> {
    return (
      await this.#request<DataResponse<ProviderTestResult>>(
        'POST',
        `/providers/${enc(id)}/test`,
        request,
        undefined,
        PROVIDER_TEST_TIMEOUT_MS,
      )
    ).data;
  }

  async invite(slug: string, request: CreateInviteRequestInput = {}): Promise<InviteResponse> {
    return (
      await this.#request<DataResponse<InviteResponse>>(
        'POST',
        `/companies/${enc(slug)}/invites`,
        request,
      )
    ).data;
  }

  async join(request: JoinCompanyRequest): Promise<JoinResponse> {
    return (await this.#request<DataResponse<JoinResponse>>('POST', '/office/join', request)).data;
  }

  async revokeOffice(
    slug: string,
    office: string,
    request: RevokeOfficeRequestInput = {},
  ): Promise<RevokeOfficeResponse> {
    return (
      await this.#request<DataResponse<RevokeOfficeResponse>>(
        'POST',
        `/companies/${enc(slug)}/offices/${enc(office)}/revoke`,
        request,
      )
    ).data;
  }

  async board(slug: string): Promise<BoardView> {
    return (await this.#request<DataResponse<BoardView>>('GET', `/companies/${enc(slug)}/board`))
      .data;
  }

  async grantBoard(slug: string, office: string): Promise<BoardChangeResponse> {
    return (
      await this.#request<DataResponse<BoardChangeResponse>>(
        'POST',
        `/companies/${enc(slug)}/board/${enc(office)}/grant`,
      )
    ).data;
  }

  async revokeBoard(slug: string, office: string): Promise<BoardChangeResponse> {
    return (
      await this.#request<DataResponse<BoardChangeResponse>>(
        'POST',
        `/companies/${enc(slug)}/board/${enc(office)}/revoke`,
      )
    ).data;
  }

  async boardAdoption(slug: string): Promise<BoardAdoptionView> {
    return (
      await this.#request<DataResponse<BoardAdoptionView>>(
        'GET',
        `/companies/${enc(slug)}/board/adoption`,
      )
    ).data;
  }

  async adoptBoard(slug: string, exclude: readonly string[]): Promise<BoardAdoptionResponse> {
    return (
      await this.#request<DataResponse<BoardAdoptionResponse>>(
        'POST',
        `/companies/${enc(slug)}/board/adopt`,
        { exclude },
      )
    ).data;
  }

  /** The Board raises the protocol every office of the company needs (ADR-0030). */
  async raiseFloor(slug: string, floor: number): Promise<RaiseFloorResponse> {
    return (
      await this.#request<DataResponse<RaiseFloorResponse>>(
        'POST',
        `/companies/${enc(slug)}/board/floor`,
        { floor },
      )
    ).data;
  }

  async mesh(slug: string): Promise<MeshView> {
    return (await this.#request<DataResponse<MeshView>>('GET', `/companies/${enc(slug)}/mesh`))
      .data;
  }

  async syncMesh(slug: string): Promise<MeshView> {
    return (
      await this.#request<DataResponse<MeshView>>('POST', `/companies/${enc(slug)}/mesh/sync`)
    ).data;
  }

  async budget(slug: string): Promise<BudgetView> {
    return (await this.#request<DataResponse<BudgetView>>('GET', `/companies/${enc(slug)}/budget`))
      .data;
  }

  setBudget(slug: string, request: SetBudgetRequest): Promise<MutationResponse<BudgetView>> {
    return this.#request('POST', `/companies/${enc(slug)}/budget`, request, randomUUID());
  }

  events(slug: string, options: { after?: number; limit?: number } = {}): Promise<EventsPage> {
    const query = new URLSearchParams();
    if (options.after !== undefined) query.set('after', String(options.after));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query}` : '';
    return this.#request('GET', `/companies/${enc(slug)}/events${suffix}`);
  }

  agents(slug: string): Promise<AgentsPage> {
    return this.#request('GET', `/companies/${enc(slug)}/agents`);
  }

  async inbox(slug: string, agent: string): Promise<MessageInfo[]> {
    return (
      await this.#request<DataResponse<MessageInfo[]>>(
        'GET',
        `/companies/${enc(slug)}/agents/${enc(agent)}/inbox`,
      )
    ).data;
  }

  async channels(slug: string): Promise<ChannelInfo[]> {
    return (
      await this.#request<DataResponse<ChannelInfo[]>>('GET', `/companies/${enc(slug)}/channels`)
    ).data;
  }

  /** `channel` is a channel id, `#name` or `@handle` (a direct conversation with the Board). */
  messages(slug: string, channel: string, options: { limit?: number } = {}): Promise<MessagesPage> {
    const suffix = options.limit === undefined ? '' : `?limit=${options.limit}`;
    return this.#request(
      'GET',
      `/companies/${enc(slug)}/channels/${enc(channel)}/messages${suffix}`,
    );
  }

  postMessage(slug: string, request: PostMessageRequest): Promise<MutationResponse<MessageInfo>> {
    return this.#request('POST', `/companies/${enc(slug)}/messages`, request, randomUUID());
  }

  /** `ref` is an agent id or handle. */
  async agent(slug: string, ref: string): Promise<AgentDetail> {
    return (
      await this.#request<DataResponse<AgentDetail>>(
        'GET',
        `/companies/${enc(slug)}/agents/${enc(ref)}`,
      )
    ).data;
  }

  /** The Board hires an individual contributor. */
  hire(slug: string, request: HireRequestInput): Promise<MutationResponse<AgentDetail>> {
    return this.#request('POST', `/companies/${enc(slug)}/agents`, request, randomUUID());
  }

  /** The security rules in force. */
  async policy(slug: string): Promise<PolicyRuleInfo[]> {
    return (
      await this.#request<DataResponse<PolicyRuleInfo[]>>('GET', `/companies/${enc(slug)}/policy`)
    ).data;
  }

  /** The Board adds a security rule. */
  addPolicyRule(
    slug: string,
    request: PolicyRuleRequestInput,
  ): Promise<MutationResponse<PolicyRuleInfo>> {
    return this.#request('POST', `/companies/${enc(slug)}/policy`, request, randomUUID());
  }

  /** The Board removes a security rule; `rule` is its id or a unique prefix of one. */
  removePolicyRule(
    slug: string,
    rule: string,
    reason: string,
  ): Promise<MutationResponse<PolicyRuleInfo>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/policy/${enc(rule)}/remove`,
      { reason },
      randomUUID(),
    );
  }

  /** The Board pauses an agent, so it does not wake, or resumes it. */
  setAgentStatus(
    slug: string,
    ref: string,
    action: 'pause' | 'resume',
    reason: string,
  ): Promise<MutationResponse<AgentDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/agents/${enc(ref)}/${action}`,
      { reason },
      randomUUID(),
    );
  }

  /** The Board moves an agent to another office, which wakes it from then on. */
  moveAgent(
    slug: string,
    ref: string,
    request: AgentMoveRequestInput,
  ): Promise<MutationResponse<AgentDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/agents/${enc(ref)}/move`,
      request,
      randomUUID(),
    );
  }

  /** The Board offboards an agent, handing its open tasks to the successor. */
  offboard(
    slug: string,
    ref: string,
    request: OffboardRequestInput,
  ): Promise<MutationResponse<AgentDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/agents/${enc(ref)}/offboard`,
      request,
      randomUUID(),
    );
  }

  /** The Board wakes an agent; resolves once it is asleep again. */
  async wake(
    slug: string,
    ref: string,
    options: { timeoutMs?: number } = {},
  ): Promise<MutationResponse<WakeSummary>> {
    const timeoutMs = options.timeoutMs ?? WAKE_TIMEOUT_MS;
    try {
      return await this.#request(
        'POST',
        `/companies/${enc(slug)}/agents/${enc(ref)}/wake`,
        undefined,
        randomUUID(),
        timeoutMs,
      );
    } catch (error) {
      if (error instanceof DaemonUnreachableError && isTimeout(error.cause)) {
        throw new Error(
          `Stopped waiting after ${Math.round(timeoutMs / 1000)}s; the wake goes on in the daemon`,
        );
      }
      throw error;
    }
  }

  async goals(slug: string): Promise<GoalSummary[]> {
    return (
      await this.#request<DataResponse<GoalSummary[]>>('GET', `/companies/${enc(slug)}/goals`)
    ).data;
  }

  /** `ref` is a goal id or a unique prefix of one. */
  async goal(slug: string, ref: string): Promise<GoalDetail> {
    return (
      await this.#request<DataResponse<GoalDetail>>(
        'GET',
        `/companies/${enc(slug)}/goals/${enc(ref)}`,
      )
    ).data;
  }

  setGoal(slug: string, request: SetGoalRequest): Promise<MutationResponse<GoalDetail>> {
    return this.#request('POST', `/companies/${enc(slug)}/goals`, request, randomUUID());
  }

  signOffGoal(
    slug: string,
    ref: string,
    request: SignOffGoalRequest,
  ): Promise<MutationResponse<GoalDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/goals/${enc(ref)}/sign-off`,
      request,
      randomUUID(),
    );
  }

  async initiative(slug: string, ref: string): Promise<InitiativeDetail> {
    return (
      await this.#request<DataResponse<InitiativeDetail>>(
        'GET',
        `/companies/${enc(slug)}/initiatives/${enc(ref)}`,
      )
    ).data;
  }

  /** Open tasks by default; `status` may be a task status, `open` or `all`. */
  async tasks(
    slug: string,
    filter: { assignee?: string; status?: string } = {},
  ): Promise<TaskSummary[]> {
    const query = new URLSearchParams();
    if (filter.assignee) query.set('assignee', filter.assignee);
    if (filter.status) query.set('status', filter.status);
    const suffix = query.size > 0 ? `?${query}` : '';
    return (
      await this.#request<DataResponse<TaskSummary[]>>(
        'GET',
        `/companies/${enc(slug)}/tasks${suffix}`,
      )
    ).data;
  }

  async task(slug: string, ref: string): Promise<TaskDetail> {
    return (
      await this.#request<DataResponse<TaskDetail>>(
        'GET',
        `/companies/${enc(slug)}/tasks/${enc(ref)}`,
      )
    ).data;
  }

  /** Wiki pages; archived ones only with `status` `all` or `archived`. */
  async pages(slug: string, filter: { status?: string } = {}): Promise<PageSummary[]> {
    const suffix = filter.status ? `?${new URLSearchParams({ status: filter.status })}` : '';
    return (
      await this.#request<DataResponse<PageSummary[]>>(
        'GET',
        `/companies/${enc(slug)}/wiki${suffix}`,
      )
    ).data;
  }

  /** A page by id, unique id prefix or path. */
  async page(slug: string, ref: string): Promise<PageDetail> {
    return (
      await this.#request<DataResponse<PageDetail>>(
        'GET',
        `/companies/${enc(slug)}/wiki/${enc(ref)}`,
      )
    ).data;
  }

  createPage(slug: string, request: CreatePageRequest): Promise<MutationResponse<PageDetail>> {
    return this.#request('POST', `/companies/${enc(slug)}/wiki`, request, randomUUID());
  }

  revisePage(
    slug: string,
    ref: string,
    request: RevisePageRequest,
  ): Promise<MutationResponse<PageDetail>> {
    return this.#request(
      'PATCH',
      `/companies/${enc(slug)}/wiki/${enc(ref)}`,
      request,
      randomUUID(),
    );
  }

  archivePage(
    slug: string,
    ref: string,
    request: ArchivePageRequest,
  ): Promise<MutationResponse<PageDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/wiki/${enc(ref)}/archive`,
      request,
      randomUUID(),
    );
  }

  /** Knowledge candidates; pending ones unless `status` says otherwise. */
  /** Confirms a page is current, or marks it superseded by another. */
  reviewPage(
    slug: string,
    ref: string,
    request: ReviewPageRequest,
  ): Promise<MutationResponse<PageDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/wiki/${enc(ref)}/review`,
      request,
      randomUUID(),
    );
  }

  /** Rejects candidates, so they never become pages. */
  rejectCandidates(
    slug: string,
    request: RejectCandidatesRequest,
  ): Promise<MutationResponse<CandidateInfo[]>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/knowledge/candidates/reject`,
      request,
      randomUUID(),
    );
  }

  async candidates(slug: string, filter: { status?: string } = {}): Promise<CandidateInfo[]> {
    const suffix = filter.status ? `?${new URLSearchParams({ status: filter.status })}` : '';
    return (
      await this.#request<DataResponse<CandidateInfo[]>>(
        'GET',
        `/companies/${enc(slug)}/knowledge/candidates${suffix}`,
      )
    ).data;
  }

  /** Approvals; pending ones unless `status` says otherwise, and only the Board's with `board`. */
  async approvals(
    slug: string,
    filter: { status?: string; board?: boolean } = {},
  ): Promise<ApprovalSummary[]> {
    const params = new URLSearchParams();
    if (filter.status) params.set('status', filter.status);
    if (filter.board) params.set('board', 'true');
    const suffix = params.size > 0 ? `?${params}` : '';
    return (
      await this.#request<DataResponse<ApprovalSummary[]>>(
        'GET',
        `/companies/${enc(slug)}/approvals${suffix}`,
      )
    ).data;
  }

  /** An approval by id or unique id prefix. */
  async approval(slug: string, ref: string): Promise<ApprovalDetail> {
    return (
      await this.#request<DataResponse<ApprovalDetail>>(
        'GET',
        `/companies/${enc(slug)}/approvals/${enc(ref)}`,
      )
    ).data;
  }

  async conflicts(slug: string, options: { all?: boolean } = {}): Promise<ConflictsView> {
    const suffix = options.all ? '?all=true' : '';
    return (
      await this.#request<DataResponse<ConflictsView>>(
        'GET',
        `/companies/${enc(slug)}/conflicts${suffix}`,
      )
    ).data;
  }

  async conflict(slug: string, ref: string): Promise<ConflictDetail> {
    return (
      await this.#request<DataResponse<ConflictDetail>>(
        'GET',
        `/companies/${enc(slug)}/conflicts/${enc(ref)}`,
      )
    ).data;
  }

  resolveConflict(
    slug: string,
    ref: string,
    request: ResolveConflictRequest,
  ): Promise<MutationResponse<ConflictDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/conflicts/${enc(ref)}/resolve`,
      request,
      randomUUID(),
    );
  }

  decideApproval(
    slug: string,
    ref: string,
    request: DecideApprovalRequest,
  ): Promise<MutationResponse<ApprovalDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/approvals/${enc(ref)}/decide`,
      request,
      randomUUID(),
    );
  }

  /** Questions; open ones unless `status` says otherwise, and only the Board's with `board`. */
  async questions(
    slug: string,
    filter: { status?: string; board?: boolean } = {},
  ): Promise<QuestionSummary[]> {
    const params = new URLSearchParams();
    if (filter.status) params.set('status', filter.status);
    if (filter.board) params.set('board', 'true');
    const suffix = params.size > 0 ? `?${params}` : '';
    return (
      await this.#request<DataResponse<QuestionSummary[]>>(
        'GET',
        `/companies/${enc(slug)}/questions${suffix}`,
      )
    ).data;
  }

  /** A question by id or unique id prefix. */
  async question(slug: string, ref: string): Promise<QuestionDetail> {
    return (
      await this.#request<DataResponse<QuestionDetail>>(
        'GET',
        `/companies/${enc(slug)}/questions/${enc(ref)}`,
      )
    ).data;
  }

  answerQuestion(
    slug: string,
    ref: string,
    request: AnswerQuestionRequest,
  ): Promise<MutationResponse<QuestionDetail>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/questions/${enc(ref)}/answer`,
      request,
      randomUUID(),
    );
  }

  /** Searches a company's knowledge as the Board, or as an agent with `as`. */
  async search(
    slug: string,
    query: string,
    options: { limit?: number; as?: string } = {},
  ): Promise<SearchResults> {
    const params = new URLSearchParams({ q: query });
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.as) params.set('as', options.as);
    return (
      await this.#request<DataResponse<SearchResults>>(
        'GET',
        `/companies/${enc(slug)}/knowledge/search?${params}`,
      )
    ).data;
  }

  /** Cancels a goal, initiative or task, and every open child of it. */
  cancelWork(
    slug: string,
    ref: string,
    request: CancelWorkRequest,
  ): Promise<MutationResponse<CancelResult>> {
    return this.#request(
      'POST',
      `/companies/${enc(slug)}/work/${enc(ref)}/cancel`,
      request,
      randomUUID(),
    );
  }

  async shutdown(): Promise<ShutdownResponse> {
    return (await this.#request<DataResponse<ShutdownResponse>>('POST', '/daemon/shutdown')).data;
  }

  /**
   * Streams a company's events: the backlog after `after`, a `caught_up` marker, then live
   * events. Resolves when `signal` aborts; rejects if the connection fails or the daemon closes it.
   */
  follow(slug: string, options: FollowOptions): Promise<void> {
    const url = new URL(`${API_PREFIX}/events/stream`, this.#endpoint.url.replace(/^http/, 'ws'));
    url.searchParams.set('company', slug);
    url.searchParams.set('after', String(options.after ?? 0));
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve();
        return;
      }
      const ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${this.#endpoint.token}` },
      });
      const onAbort = () => ws.close(1000);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      ws.on('message', (data) => {
        try {
          options.onMessage(JSON.parse(String(data)) as StreamMessage);
        } catch (error) {
          ws.terminate();
          settle(error as Error);
        }
      });
      ws.on('unexpected-response', (_req, res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => settle(toApiError(res.statusCode ?? 0, Buffer.concat(chunks))));
      });
      ws.on('error', (error) => settle(new DaemonUnreachableError(this.#endpoint.url, error)));
      ws.on('close', (code, reason) => {
        if (options.signal?.aborted) settle();
        else settle(new Error(`The daemon closed the event stream (${code} ${String(reason)})`));
      });
    });
  }

  async #request<T>(
    method: string,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    timeoutMs = this.#timeoutMs,
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#endpoint.token}`,
      accept: 'application/json',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let response: Response;
    try {
      response = await fetch(`${this.#endpoint.url}${API_PREFIX}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new DaemonUnreachableError(this.#endpoint.url, error);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw toApiError(response.status, bytes);
    return JSON.parse(bytes.toString('utf8')) as T;
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

function toApiError(status: number, bytes: Buffer): ApiRequestError {
  try {
    const { error } = JSON.parse(bytes.toString('utf8')) as ApiErrorBody;
    return new ApiRequestError(status, error.code, error.message, error.details);
  } catch {
    return new ApiRequestError(status, 'unknown', `The daemon answered with HTTP ${status}`);
  }
}

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AgentsPage,
  API_PREFIX,
  type ApiErrorBody,
  adoptBoardRequestSchema,
  agentMoveRequestSchema,
  agentStatusRequestSchema,
  answerQuestionRequestSchema,
  archivePageRequestSchema,
  type BoardAdoptionResponse,
  type BoardChangeResponse,
  cancelWorkRequestSchema,
  createCompanyRequestSchema,
  createInviteRequestSchema,
  createPageRequestSchema,
  decideApprovalRequestSchema,
  EVENTS_PAGE_DEFAULT,
  EVENTS_PAGE_MAX,
  type EventsPage,
  type HealthResponse,
  hireRequestSchema,
  joinCompanyRequestSchema,
  MESSAGES_PAGE_DEFAULT,
  MESSAGES_PAGE_MAX,
  offboardRequestSchema,
  type ProvidersResponse,
  policyRuleRequestSchema,
  postMessageRequestSchema,
  type RaiseFloorResponse,
  type RevokeOfficeResponse,
  raiseFloorRequestSchema,
  rejectCandidatesRequestSchema,
  removePolicyRuleRequestSchema,
  resolveConflictRequestSchema,
  reviewPageRequestSchema,
  revisePageRequestSchema,
  revokeOfficeRequestSchema,
  type Schema,
  SEARCH_RESULTS_DEFAULT,
  SEARCH_RESULTS_MAX,
  type SetModelResponse,
  type ShutdownResponse,
  setBudgetRequestSchema,
  setGoalRequestSchema,
  setModelRequestSchema,
  signOffGoalRequestSchema,
  testProviderRequestSchema,
  updateCompanyRequestSchema,
} from '@directorate/shared';
import { approvalDetail, decideApproval, listApprovals } from './approvals.js';
import { budgetView, setBudget } from './budget.js';
import {
  agentDetail,
  agentSummary,
  type CompanyService,
  describe,
  findAgent,
  orgIndex,
  summarize,
} from './companies.js';
import { conflictDetail, listConflicts, resolveConflict } from './conflicts.js';
import { ApiError } from './errors.js';
import { searchKnowledge } from './knowledge.js';
import type { Logger } from './logger.js';
import { agentInbox, channelMessages, listChannels, postBoardMessage } from './messages.js';
import { type Office, officeInfo } from './office.js';
import { addPolicyRule, listPolicyRules, removePolicyRule } from './policy.js';
import type { ProviderHost } from './providers.js';
import { answerQuestion, listQuestions, questionDetail } from './questions.js';
import type { TemplateLibrary } from './templates.js';
import { wakeAgent } from './wakes.js';
import {
  archivePage,
  createPage,
  listCandidates,
  listPages,
  pageDetail,
  rejectCandidates,
  reviewPage,
  revisePage,
} from './wiki.js';
import {
  cancelWork,
  goalDetail,
  initiativeDetail,
  listGoals,
  listTasks,
  setGoal,
  signOffGoal,
  taskDetail,
} from './work.js';

export const MAX_BODY_BYTES = 1024 * 1024;
const IDEMPOTENCY_CACHE_SIZE = 512;
const IDEMPOTENCY_KEY_MAX = 200;

export interface ApiContext {
  readonly version: string;
  readonly office: Office;
  readonly companies: CompanyService;
  readonly templates: TemplateLibrary;
  /** The providers from `config.yaml`; absent when the daemon was given its provider. */
  readonly providers?: ProviderHost | undefined;
  readonly token: string;
  readonly logger: Logger;
  /** `Host` header values the API answers to; anything else is refused (DNS rebinding guard). */
  readonly allowedHosts: () => ReadonlySet<string>;
  /** Stops the daemon; called after the shutdown response has been sent. */
  readonly shutdown: () => void;
}

interface Request {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly params: Record<string, string>;
  body<T>(schema: Schema<T>): T;
}

interface Reply {
  status: number;
  body: unknown;
  /** Runs once the response has been written. */
  after?: () => void;
}

type Handler = (request: Request) => Promise<Reply> | Reply;

interface Route {
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  readonly methods: Readonly<Record<string, Handler>>;
  readonly public?: boolean;
}

function route(
  path: string,
  methods: Record<string, Handler>,
  options: { public?: boolean } = {},
): Route {
  const keys: string[] = [];
  const source = path.replace(/:(\w+)/g, (_, key: string) => {
    keys.push(key);
    return '([^/]+)';
  });
  return { pattern: new RegExp(`^${API_PREFIX}${source}/?$`), keys, methods, ...options };
}

const ok = (body: unknown, status = 200): Reply => ({ status, body });

/** Builds the request handler for the daemon's HTTP API (ADR-0003). */
export function createApiHandler(
  context: ApiContext,
): (req: IncomingMessage, res: ServerResponse) => void {
  const { companies, templates } = context;
  const providers = (): ProviderHost => {
    if (!context.providers) {
      throw new ApiError(
        'conflict',
        'This daemon was given its model provider; config.yaml is not used',
      );
    }
    return context.providers;
  };
  const providerList = (host: ProviderHost): ProvidersResponse => ({
    data: host.list(),
    problem: host.problem,
  });
  const routes: Route[] = [
    route(
      '/health',
      {
        GET: () =>
          ok({
            data: {
              status: 'ok',
              version: context.version,
              office: context.office.keys.officeId,
            } satisfies HealthResponse,
          }),
      },
      { public: true },
    ),
    route('/office', { GET: () => ok({ data: officeInfo(context.office) }) }),
    route('/office/join', {
      POST: async (request) => {
        const input = request.body(joinCompanyRequestSchema);
        return ok({ data: await companies.join(input) }, 201);
      },
    }),
    route('/daemon/shutdown', {
      POST: () => ({
        status: 202,
        body: { data: { status: 'stopping' } satisfies ShutdownResponse },
        after: context.shutdown,
      }),
    }),
    route('/templates', { GET: async () => ok({ data: await templates.list() }) }),
    route('/providers', { GET: () => ok(providerList(providers())) }),
    route('/providers/reload', {
      POST: async () => {
        const host = providers();
        await host.reload();
        return ok(providerList(host));
      },
    }),
    route('/providers/:id/test', {
      POST: async (request) => {
        const input = request.body(testProviderRequestSchema);
        return ok({ data: await providers().test(request.params.id as string, input.model) });
      },
    }),
    route('/companies', {
      GET: () => ok({ data: companies.list().map(summarize) }),
      POST: async (request) => {
        const input = request.body(createCompanyRequestSchema);
        const { company, events } = await companies.create(input);
        return ok({ data: describe(company), events }, 201);
      },
    }),
    route('/companies/:slug', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: describe(company) });
      },
      PATCH: async (request) => {
        const input = request.body(updateCompanyRequestSchema);
        const { company, events } = await companies.setAutonomy(
          request.params.slug as string,
          input.autonomy,
        );
        return ok({ data: describe(company), events });
      },
    }),
    route('/companies/:slug/mesh', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: await companies.meshView(company) });
      },
    }),
    route('/companies/:slug/invites', {
      POST: (request) => {
        const input = request.body(createInviteRequestSchema);
        return ok(
          {
            data: companies.invite(request.params.slug as string, input.ttl_minutes, input.board),
          },
          201,
        );
      },
    }),
    route('/companies/:slug/offices/:ref/revoke', {
      POST: async (request) => {
        const input = request.body(revokeOfficeRequestSchema);
        const { office, agents, moved, events } = await companies.revokeOffice(
          request.params.slug as string,
          request.params.ref as string,
          input,
        );
        return ok({ data: { office, agents, moved } satisfies RevokeOfficeResponse, events });
      },
    }),
    route('/companies/:slug/board', {
      GET: async ({ params }) => ok({ data: await companies.board(params.slug as string) }),
    }),
    route('/companies/:slug/board/adoption', {
      GET: async ({ params }) => ok({ data: await companies.boardAdoption(params.slug as string) }),
    }),
    route('/companies/:slug/board/adopt', {
      POST: async (request) => {
        const input = request.body(adoptBoardRequestSchema);
        const { board, adoption, excluded, events } = await companies.adoptBoard(
          request.params.slug as string,
          input.exclude,
        );
        return ok({ data: { board, adoption, excluded } satisfies BoardAdoptionResponse, events });
      },
    }),
    route('/companies/:slug/board/floor', {
      POST: async (request) => {
        const input = request.body(raiseFloorRequestSchema);
        const { floor, events } = await companies.raiseFloor(
          request.params.slug as string,
          input.floor,
        );
        return ok({ data: { floor } satisfies RaiseFloorResponse, events });
      },
    }),
    route('/companies/:slug/board/:ref/grant', {
      POST: async ({ params }) => {
        const { board, office, events } = await companies.grantBoard(
          params.slug as string,
          params.ref as string,
        );
        return ok({ data: { board, office } satisfies BoardChangeResponse, events });
      },
    }),
    route('/companies/:slug/board/:ref/revoke', {
      POST: async ({ params }) => {
        const { board, office, events } = await companies.revokeBoard(
          params.slug as string,
          params.ref as string,
        );
        return ok({ data: { board, office } satisfies BoardChangeResponse, events });
      },
    }),
    route('/companies/:slug/mesh/sync', {
      POST: async ({ params }) => {
        const company = await companies.syncNow(params.slug as string);
        return ok({ data: await companies.meshView(company) });
      },
    }),
    route('/companies/:slug/model', {
      POST: async (request) => {
        const input = request.body(setModelRequestSchema);
        const { company, changed } = await companies.setModel(request.params.slug as string, input);
        return ok({ data: describe(company), changed } satisfies SetModelResponse);
      },
    }),
    route('/companies/:slug/budget', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: await budgetView(company, companies.clock.now()) });
      },
      POST: async (request) => {
        const input = request.body(setBudgetRequestSchema);
        const { budget, events } = await setBudget(companies, request.params.slug as string, input);
        return ok({ data: budget, events });
      },
    }),
    route('/companies/:slug/agents', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const index = orgIndex(company);
        const page: AgentsPage = {
          data: index.agents.map((entry) => agentSummary(company, entry)),
          problems: [...index.problems],
        };
        return ok(page);
      },
      POST: async (request) => {
        const input = request.body(hireRequestSchema);
        const { company, agent, events } = await companies.hire(
          request.params.slug as string,
          input,
        );
        return ok({ data: await agentDetail(company, findAgent(company, agent)), events }, 201);
      },
    }),
    route('/companies/:slug/agents/:ref', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: await agentDetail(company, findAgent(company, params.ref as string)) });
      },
    }),
    ...(
      [
        ['pause', 'paused'],
        ['resume', 'active'],
      ] as const
    ).map(([action, status]) =>
      route(`/companies/:slug/agents/:ref/${action}`, {
        POST: async (request) => {
          const input = request.body(agentStatusRequestSchema);
          const { company, agent, events } = await companies.setAgentStatus(
            request.params.slug as string,
            request.params.ref as string,
            status,
            input.reason,
          );
          return ok({ data: await agentDetail(company, findAgent(company, agent)), events });
        },
      }),
    ),
    route('/companies/:slug/agents/:ref/move', {
      POST: async (request) => {
        const input = request.body(agentMoveRequestSchema);
        const { company, agent, events } = await companies.moveAgent(
          request.params.slug as string,
          request.params.ref as string,
          input,
        );
        return ok({ data: await agentDetail(company, findAgent(company, agent)), events });
      },
    }),
    route('/companies/:slug/agents/:ref/offboard', {
      POST: async (request) => {
        const input = request.body(offboardRequestSchema);
        const { company, agent, events } = await companies.offboard(
          request.params.slug as string,
          request.params.ref as string,
          input,
        );
        return ok({ data: await agentDetail(company, findAgent(company, agent)), events });
      },
    }),
    route('/companies/:slug/agents/:ref/wake', {
      POST: async ({ params }) => {
        const company = companies.require(params.slug as string);
        const { summary, events } = await wakeAgent(company, params.ref as string);
        return ok({ data: summary, events });
      },
    }),
    route('/companies/:slug/agents/:ref/inbox', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: agentInbox(company, params.ref as string) });
      },
    }),
    route('/companies/:slug/channels', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: listChannels(company) });
      },
    }),
    route('/companies/:slug/channels/:channel/messages', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        const limit = integerParam(query, 'limit', MESSAGES_PAGE_DEFAULT, 1, MESSAGES_PAGE_MAX);
        await company.runner.idle();
        return ok(channelMessages(company, params.channel as string, limit));
      },
    }),
    route('/companies/:slug/messages', {
      POST: async (request) => {
        const input = request.body(postMessageRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { message, events } = await postBoardMessage(company, input);
        return ok({ data: message, events }, 201);
      },
    }),
    route('/companies/:slug/goals', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: listGoals(company) });
      },
      POST: async (request) => {
        const input = request.body(setGoalRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { goal, events } = await setGoal(company, input);
        return ok({ data: goal, events }, 201);
      },
    }),
    route('/companies/:slug/goals/:goal', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: goalDetail(company, params.goal as string) });
      },
    }),
    route('/companies/:slug/goals/:goal/sign-off', {
      POST: async (request) => {
        const input = request.body(signOffGoalRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { goal, events } = await signOffGoal(company, request.params.goal as string, input);
        return ok({ data: goal, events });
      },
    }),
    route('/companies/:slug/initiatives/:initiative', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: initiativeDetail(company, params.initiative as string) });
      },
    }),
    route('/companies/:slug/tasks', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const filter = {
          assignee: query.get('assignee') ?? undefined,
          status: query.get('status') ?? undefined,
        };
        return ok({ data: listTasks(company, filter) });
      },
    }),
    route('/companies/:slug/tasks/:task', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: taskDetail(company, params.task as string) });
      },
    }),
    route('/companies/:slug/work/:item/cancel', {
      POST: async (request) => {
        const input = request.body(cancelWorkRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { result, events } = await cancelWork(company, request.params.item as string, input);
        return ok({ data: result, events });
      },
    }),
    route('/companies/:slug/wiki', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: listPages(company, { status: query.get('status') ?? undefined }) });
      },
      POST: async (request) => {
        const input = request.body(createPageRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { page, events } = await createPage(company, input);
        return ok({ data: page, events }, 201);
      },
    }),
    route('/companies/:slug/wiki/:page', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: pageDetail(company, params.page as string) });
      },
      PATCH: async (request) => {
        const input = request.body(revisePageRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { page, events } = await revisePage(company, request.params.page as string, input);
        return ok({ data: page, events });
      },
    }),
    route('/companies/:slug/wiki/:page/archive', {
      POST: async (request) => {
        const input = request.body(archivePageRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { page, events } = await archivePage(company, request.params.page as string, input);
        return ok({ data: page, events });
      },
    }),
    route('/companies/:slug/wiki/:page/review', {
      POST: async (request) => {
        const input = request.body(reviewPageRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { page, events } = await reviewPage(company, request.params.page as string, input);
        return ok({ data: page, events });
      },
    }),
    route('/companies/:slug/knowledge/candidates/reject', {
      POST: async (request) => {
        const input = request.body(rejectCandidatesRequestSchema);
        const company = companies.require(request.params.slug as string);
        const { candidates, events } = await rejectCandidates(company, input);
        return ok({ data: candidates, events });
      },
    }),
    route('/companies/:slug/knowledge/candidates', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const status = query.get('status') ?? undefined;
        return ok({ data: listCandidates(company, { status }) });
      },
    }),
    route('/companies/:slug/policy', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: listPolicyRules(company) });
      },
      POST: async (request) => {
        const input = request.body(policyRuleRequestSchema);
        const { rule, events } = await addPolicyRule(
          companies,
          request.params.slug as string,
          input,
        );
        return ok({ data: rule, events }, 201);
      },
    }),
    route('/companies/:slug/policy/:rule/remove', {
      POST: async (request) => {
        const input = request.body(removePolicyRuleRequestSchema);
        const { rule, events } = await removePolicyRule(
          companies,
          request.params.slug as string,
          request.params.rule as string,
          input,
        );
        return ok({ data: rule, events });
      },
    }),
    route('/companies/:slug/conflicts', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const all = query.get('all');
        if (all !== null && all !== 'true' && all !== 'false') {
          throw new ApiError('bad_request', '"all" must be true or false');
        }
        return ok({ data: await listConflicts(company, { all: all === 'true' }) });
      },
    }),
    route('/companies/:slug/conflicts/:conflict', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: await conflictDetail(company, params.conflict as string) });
      },
    }),
    route('/companies/:slug/conflicts/:conflict/resolve', {
      POST: async (request) => {
        const input = request.body(resolveConflictRequestSchema);
        const company = companies.require(request.params.slug as string);
        const ref = request.params.conflict as string;
        const { conflict, events } = await resolveConflict(company, ref, input);
        return ok({ data: conflict, events });
      },
    }),
    route('/companies/:slug/approvals', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const board = query.get('board');
        if (board !== null && board !== 'true' && board !== 'false') {
          throw new ApiError('bad_request', '"board" must be true or false');
        }
        const filter = { status: query.get('status') ?? undefined, board: board === 'true' };
        return ok({ data: listApprovals(company, filter) });
      },
    }),
    route('/companies/:slug/approvals/:approval', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: approvalDetail(company, params.approval as string) });
      },
    }),
    route('/companies/:slug/approvals/:approval/decide', {
      POST: async (request) => {
        const input = request.body(decideApprovalRequestSchema);
        const company = companies.require(request.params.slug as string);
        const ref = request.params.approval as string;
        const { approval, events } = await decideApproval(company, ref, input);
        return ok({ data: approval, events });
      },
    }),
    route('/companies/:slug/questions', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        const board = query.get('board');
        if (board !== null && board !== 'true' && board !== 'false') {
          throw new ApiError('bad_request', '"board" must be true or false');
        }
        const filter = { status: query.get('status') ?? undefined, board: board === 'true' };
        return ok({ data: listQuestions(company, filter) });
      },
    }),
    route('/companies/:slug/questions/:question', {
      GET: async ({ params }) => {
        const company = companies.require(params.slug as string);
        await company.runner.idle();
        return ok({ data: questionDetail(company, params.question as string) });
      },
    }),
    route('/companies/:slug/questions/:question/answer', {
      POST: async (request) => {
        const input = request.body(answerQuestionRequestSchema);
        const company = companies.require(request.params.slug as string);
        const ref = request.params.question as string;
        const { question, events } = await answerQuestion(company, ref, input);
        return ok({ data: question, events });
      },
    }),
    route('/companies/:slug/knowledge/search', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        const limit = integerParam(query, 'limit', SEARCH_RESULTS_DEFAULT, 1, SEARCH_RESULTS_MAX);
        await company.runner.idle();
        const results = await searchKnowledge(company, {
          query: query.get('q') ?? '',
          limit,
          as: query.get('as') ?? undefined,
        });
        return ok({ data: results });
      },
    }),
    route('/companies/:slug/events', {
      GET: async ({ params, query }) => {
        const company = companies.require(params.slug as string);
        const after = integerParam(query, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = integerParam(query, 'limit', EVENTS_PAGE_DEFAULT, 1, EVENTS_PAGE_MAX);
        const stored = await company.store.readSince(after, limit);
        const page: EventsPage = {
          data: stored.map(({ localSeq, event }) => ({ seq: localSeq, event })),
          next: stored.at(-1)?.localSeq ?? after,
        };
        return ok(page);
      },
    }),
  ];
  const idempotency = new IdempotencyCache(IDEMPOTENCY_CACHE_SIZE);

  return (req, res) => {
    const started = performance.now();
    handle(req)
      .catch((error: unknown) => failure(error, context.logger, req))
      .then((reply) => {
        send(res, reply);
        context.logger.debug('Request', {
          method: req.method,
          path: req.url?.split('?')[0],
          status: reply.status,
          ms: Math.round(performance.now() - started),
        });
      });
  };

  async function handle(req: IncomingMessage): Promise<Reply> {
    checkHost(req, context.allowedHosts());
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const match = matchRoute(routes, url.pathname);
    if (!match) throw new ApiError('not_found', `No route for ${url.pathname}`);
    if (!match.route.public) checkToken(req, context.token);
    const handler = match.route.methods[method];
    if (!handler) {
      throw new ApiError('method_not_allowed', `${method} is not supported here`, {
        allow: Object.keys(match.route.methods),
      });
    }

    const raw = method === 'POST' || method === 'PATCH' ? await readBody(req) : undefined;
    let parsed: unknown;
    let parsedOnce = false;
    const request: Request = {
      method,
      path: url.pathname,
      query: url.searchParams,
      params: match.params,
      body<T>(schema: Schema<T>): T {
        if (!parsedOnce) {
          parsed = parseJson(raw ?? '');
          parsedOnce = true;
        }
        const result = schema.safeParse(parsed);
        if (!result.success) {
          throw new ApiError('bad_request', 'The request body is invalid', {
            issues: result.error.issues.map((issue) => ({
              path: issue.path.map(String).join('.'),
              message: issue.message,
            })),
          });
        }
        return result.data;
      },
    };

    const key = req.headers['idempotency-key'];
    if (raw !== undefined && typeof key === 'string' && key.length > 0) {
      if (key.length > IDEMPOTENCY_KEY_MAX)
        throw new ApiError('bad_request', 'The Idempotency-Key is too long');
      return idempotency.run(`${method} ${url.pathname} ${key}`, sha256(raw), () =>
        handler(request),
      );
    }
    return handler(request);
  }
}

function matchRoute(
  routes: readonly Route[],
  path: string,
): { route: Route; params: Record<string, string> } | undefined {
  for (const candidate of routes) {
    const match = candidate.pattern.exec(path);
    if (!match) continue;
    const params: Record<string, string> = {};
    candidate.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1] ?? '');
    });
    return { route: candidate, params };
  }
  return undefined;
}

export function checkHost(req: IncomingMessage, allowed: ReadonlySet<string>): void {
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowed.has(host)) throw new ApiError('forbidden', 'Unexpected Host header');
}

/** Constant-time bearer token check. */
export function checkToken(req: IncomingMessage, token: string): void {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match || !timingSafeEqual(digest(match[1] as string), digest(token))) {
    throw new ApiError('unauthorized', 'Missing or invalid bearer token');
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function sha256(value: string): string {
  return digest(value).toString('hex');
}

function integerParam(
  query: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = query.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ApiError('bad_request', `"${name}" must be a whole number`);
  const value = Number(raw);
  if (value < min || value > max)
    throw new ApiError('bad_request', `"${name}" must be between ${min} and ${max}`);
  return value;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const type = req.headers['content-type'];
  const length = Number(req.headers['content-length'] ?? Number.NaN);
  const hasBody =
    req.headers['transfer-encoding'] !== undefined || (Number.isFinite(length) && length > 0);
  if (hasBody && !/^application\/json\s*(;|$)/i.test(type ?? '')) {
    req.resume();
    throw new ApiError('unsupported_media_type', 'Send JSON with Content-Type: application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // Keep reading past the limit, discarding, so the client sees the 413 instead of a reset.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES)
    throw new ApiError('payload_too_large', `The body is larger than ${MAX_BODY_BYTES} bytes`);
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(raw: string): unknown {
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError('invalid_json', 'The body is not valid JSON');
  }
}

function failure(error: unknown, logger: Logger, req: IncomingMessage): Reply {
  if (error instanceof ApiError) {
    const body: ApiErrorBody = {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
    return { status: error.status, body };
  }
  logger.error('Request failed', {
    method: req.method,
    path: req.url?.split('?')[0],
    error: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
  const body: ApiErrorBody = { error: { code: 'internal', message: 'Internal error' } };
  return { status: 500, body };
}

function send(res: ServerResponse, reply: Reply): void {
  const text = JSON.stringify(reply.body);
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  const allow = (reply.body as ApiErrorBody | undefined)?.error?.details?.allow;
  if (reply.status === 405 && Array.isArray(allow)) headers.allow = allow.join(', ');
  res.writeHead(reply.status, headers).end(text, reply.after);
}

/**
 * Replays the response to a retried mutation with the same `Idempotency-Key`, so a client can
 * safely retry after a timeout. Reusing a key with a different body is a conflict.
 */
class IdempotencyCache {
  readonly #entries = new Map<string, { hash: string; reply: Promise<Reply> }>();

  constructor(readonly capacity: number) {}

  run(key: string, hash: string, action: () => Promise<Reply> | Reply): Promise<Reply> {
    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.hash !== hash) {
        throw new ApiError(
          'conflict',
          'This Idempotency-Key was already used with a different request',
        );
      }
      return existing.reply;
    }
    const reply = Promise.resolve().then(action);
    this.#entries.set(key, { hash, reply });
    // Failed requests may be retried with the same key.
    reply.catch(() => this.#entries.delete(key));
    if (this.#entries.size > this.capacity) {
      const oldest = this.#entries.keys().next().value as string;
      this.#entries.delete(oldest);
    }
    return reply;
  }
}

import { createWriteStream, type WriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createLogger,
  DEFAULT_TEMPLATES_DIR,
  type HostedCompany,
  type Logger,
  startDaemon,
} from '@directorate/daemon';
import {
  type ActorRef,
  type AgentSummary,
  type ApprovalDetail,
  type ApprovalSummary,
  type CompanyDetail,
  type GoalDetail,
  type MessageInfo,
  type PageDetail,
  type ProviderTestResult,
  type QuestionDetail,
  type SetGoalRequest,
  type SignedEvent,
  setYamlIn,
} from '@directorate/shared';
import { Board } from './board.js';
import {
  addUsage,
  emptyUsage,
  type Rate,
  rate,
  type ScenarioReport,
  type StepId,
  type StepReport,
  type StepStatus,
  type Usage,
  usageOf,
} from './report.js';

/**
 * The v0.1 scenario (ADR-0028): a company on one model, driven through the API as the Board would,
 * one step at a time. Steps check outcomes in the ledger, never wording, so a real model can pass.
 */

export const SCENARIO_COMPANY = 'scenario';
const TEMPLATE = 'software-studio';

/** Wakes a step may use. Generous, since a real model needs more than the demo one. */
export const DEFAULT_WAKE_LIMITS: Readonly<Record<StepId, number>> = {
  wiki: 10,
  experts: 20,
  reuse: 10,
  goal: 80,
  hire: 20,
};

export interface ScenarioOptions {
  /** `<provider>/<model>`, for every agent. */
  model: string;
  /** An install config (`config.yaml`) declaring the model's provider, written to the home. */
  config?: string;
  /** The daemon's home. Defaults to a new temporary folder, which is kept for inspection. */
  home?: string;
  /** Version the company with git. Default true. */
  git?: boolean;
  /** Most wall time a step may take. Default 10 minutes. */
  stepTimeoutMs?: number;
  /** How long the company must be quiet before a step without its outcome fails. Default 3 s. */
  settleMs?: number;
  /** How often to check for a step's outcome. Default 200 ms. */
  pollMs?: number;
  wakeLimits?: Partial<Record<StepId, number>>;
  /** Most seconds one wake may take (`runtime.max_seconds_per_wake`); raise it for slow models. */
  wakeSeconds?: number;
  /** Agents awake at once (`concurrency.max_active_agents`); lower it for a model on a CPU. */
  activeAgents?: number;
  /** The daemon's logger. Defaults to JSON lines in `<home>/daemon.log`. */
  logger?: Logger;
  /** Called as each step ends. */
  onStep?: (step: StepReport, index: number) => void;
  /** Stops the run; the current step fails and the rest are skipped. */
  signal?: AbortSignal;
}

const RELEASE_PAGE = { title: 'Release schedule', kind: 'faq', body: 'We release on Fridays.' };
const WIKI_QUESTION = 'When do we release the beta?';
const EXPERT_QUESTION = 'Who owns the billing service?';
const GOAL: SetGoalRequest = {
  title: 'Ship the beta',
  outcome: 'Customers can sign up for the beta and get help when they need it.',
  dod: ['Sign-up works end to end', 'Support knows how sign-up works'],
  priority: 'high',
  signOffRequired: true,
};
const HIRE_REQUEST = 'Please hire another engineer for #engineering: the backlog is growing.';

/** Why a step did not pass. */
class StepFailure extends Error {
  readonly status: Exclude<StepStatus, 'passed' | 'skipped'>;
  /** The company was quiet when the step failed, so the next step can start. */
  readonly settled: boolean;
  /** Agents may still be working, so the run stops. */
  readonly stop: boolean;

  constructor(
    message: string,
    options: { status?: 'failed' | 'timed_out'; settled?: boolean; stop?: boolean } = {},
  ) {
    super(message);
    this.status = options.status ?? 'failed';
    this.settled = options.settled ?? false;
    this.stop = options.stop ?? false;
  }
}

interface Settings {
  stepTimeoutMs: number;
  settleMs: number;
  pollMs: number;
  signal: AbortSignal | undefined;
}

/** What the steps share: the company, the Board, and what earlier steps found. */
interface Scenario {
  readonly board: Board;
  readonly company: HostedCompany;
  readonly settings: Settings;
  readonly wiki: { count: number; of: number };
  readonly reuse: { count: number; of: number };
  /** The questions step 2 had answered, for step 3 to reuse. */
  answered: string[];
}

/** One step's view of the ledger: the entries since it started, and its limits. */
class Step {
  readonly events: SignedEvent[] = [];
  readonly #scenario: Scenario;
  readonly #maxWakes: number;
  readonly #deadline: number;
  readonly #rejectedBefore: number;
  #cursor: number;
  #settledAt: number | undefined;

  private constructor(scenario: Scenario, maxWakes: number, cursor: number) {
    this.#scenario = scenario;
    this.#maxWakes = maxWakes;
    this.#deadline = Date.now() + scenario.settings.stepTimeoutMs;
    this.#rejectedBefore = scenario.company.runner.state.rejected.length;
    this.#cursor = cursor;
  }

  static async start(scenario: Scenario, maxWakes: number): Promise<Step> {
    await scenario.company.runner.idle();
    return new Step(scenario, maxWakes, await scenario.company.store.count());
  }

  get scenario(): Scenario {
    return this.#scenario;
  }

  /** The id of the agent with this handle. */
  agent(handle: string): string {
    const id = this.#scenario.company.runner.state.org.handles[handle];
    if (!id) throw new Error(`The company has no @${handle}`);
    return id;
  }

  /** The step's entries of this type, by this actor if given. */
  since(type: string, actor?: string): SignedEvent[] {
    return this.events.filter((e) => e.type === type && (actor === undefined || e.actor === actor));
  }

  usage(): Usage {
    const rejected = this.#scenario.company.runner.state.rejected.length - this.#rejectedBefore;
    return usageOf(this.events, rejected);
  }

  /** Reads the entries added since the last read. */
  async update(): Promise<void> {
    const { store, runner } = this.#scenario.company;
    for (;;) {
      const page = await store.readSince(this.#cursor, 500);
      if (page.length === 0) break;
      for (const stored of page) this.events.push(stored.event);
      this.#cursor = (page.at(-1) as (typeof page)[number]).localSeq;
    }
    await runner.idle();
  }

  /**
   * Polls `check` until it returns a value. Fails if the company goes quiet without one, and stops
   * the run if the step runs out of time or wakes. `explain` says what was missing.
   */
  async waitFor<T>(
    what: string,
    check: () => Promise<T | undefined>,
    explain?: () => Promise<string>,
  ): Promise<T> {
    let quietSince: number | undefined;
    let seen = this.#cursor;
    for (;;) {
      await this.update();
      this.#checkLimits(what);
      const value = await check();
      if (value !== undefined) return value;
      if (this.#quiet() && this.#cursor === seen) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= this.#scenario.settings.settleMs) {
          await this.update();
          const last = await check();
          if (last !== undefined) return last;
          const why = explain ? await explain() : `The company went quiet before ${what}`;
          throw new StepFailure(why, { settled: true });
        }
      } else {
        quietSince = undefined;
        seen = this.#cursor;
      }
      await sleep(this.#scenario.settings.pollMs);
    }
  }

  /** Waits until no agent is awake, queued or due a retry, and the ledger stops growing. */
  async settle(): Promise<void> {
    let quietSince: number | undefined;
    let seen = this.#cursor;
    for (;;) {
      await this.update();
      if (this.#settledAt === this.#cursor && this.#quiet()) return;
      this.#checkLimits('the company to settle');
      if (this.#quiet() && this.#cursor === seen) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= this.#scenario.settings.settleMs) {
          this.#settledAt = this.#cursor;
          return;
        }
      } else {
        quietSince = undefined;
        seen = this.#cursor;
      }
      await sleep(this.#scenario.settings.pollMs);
    }
  }

  #checkLimits(what: string): void {
    if (this.#scenario.settings.signal?.aborted) {
      throw new StepFailure('Interrupted', { stop: true });
    }
    const wakes = this.since('agent.woke').length;
    if (wakes > this.#maxWakes) {
      throw new StepFailure(`Went over ${plural(this.#maxWakes, 'wake')} waiting for ${what}`, {
        stop: true,
      });
    }
    if (Date.now() >= this.#deadline) {
      throw new StepFailure(`Timed out waiting for ${what}`, { status: 'timed_out', stop: true });
    }
  }

  #quiet(): boolean {
    const { scheduler, runner } = this.#scenario.company;
    const { running, queued, retrying } = scheduler.status();
    return (
      running.length + queued.length + retrying.length === 0 &&
      Object.keys(runner.state.wakes.active).length === 0
    );
  }
}

interface StepDefinition {
  readonly id: StepId;
  readonly title: string;
  /** Acts as the Board and waits for the outcome; returns what happened. */
  run(step: Step): Promise<string>;
}

const STEPS: readonly StepDefinition[] = [
  { id: 'wiki', title: 'Knowledge from the wiki', run: wikiStep },
  { id: 'experts', title: 'Asking the experts', run: expertsStep },
  { id: 'reuse', title: 'Reuse', run: reuseStep },
  { id: 'goal', title: 'A goal to closed', run: goalStep },
  { id: 'hire', title: 'A hire through approvals', run: hireStep },
];

/** Runs the scenario in a daemon of its own and reports every step. */
export async function runScenario(options: ScenarioOptions): Promise<ScenarioReport> {
  const startedAt = new Date();
  const home = options.home ?? (await mkdtemp(join(tmpdir(), 'directorate-scenario-')));
  await mkdir(home, { recursive: true });
  if (options.config !== undefined) await writeFile(join(home, 'config.yaml'), options.config);
  let log: WriteStream | undefined;
  let logger = options.logger;
  if (!logger) {
    const stream = createWriteStream(join(home, 'daemon.log'), { flags: 'a' });
    log = stream;
    logger = createLogger({ write: (line) => stream.write(`${line}\n`) });
  }
  const templatesDir = await companyTemplate(home, options);
  const daemon = await startDaemon({
    home,
    port: 0,
    logger,
    officeName: 'Scenario',
    git: options.git ?? true,
    agents: true,
    ...(templatesDir ? { templatesDir } : {}),
  });
  try {
    const board = new Board(daemon.url, daemon.token, SCENARIO_COMPANY);
    await checkModel(board, options.model);
    await board.post('/companies', {
      name: 'Scenario',
      slug: SCENARIO_COMPANY,
      template: TEMPLATE,
    });
    await board.post(board.path('/model'), { model: options.model });
    const scenario: Scenario = {
      board,
      company: daemon.companies.require(SCENARIO_COMPANY),
      settings: {
        stepTimeoutMs: options.stepTimeoutMs ?? 10 * 60_000,
        settleMs: options.settleMs ?? 3000,
        pollMs: options.pollMs ?? 200,
        signal: options.signal,
      },
      wiki: { count: 0, of: 0 },
      reuse: { count: 0, of: 0 },
      answered: [],
    };
    // Nothing should wake for a new company, but start from a quiet one.
    await (await Step.start(scenario, Number.POSITIVE_INFINITY)).settle();

    const steps: StepReport[] = [];
    let stopped: string | undefined;
    for (const [index, definition] of STEPS.entries()) {
      let report: StepReport;
      if (stopped !== undefined) {
        report = skipped(definition, stopped);
      } else if (definition.id === 'reuse' && scenario.answered.length === 0) {
        report = skipped(definition, 'Step 2 had nothing answered to reuse');
      } else {
        const limit = options.wakeLimits?.[definition.id] ?? DEFAULT_WAKE_LIMITS[definition.id];
        const result = await runStep(scenario, definition, limit);
        report = result.report;
        if (result.stopped) {
          stopped = `Step ${index + 1} did not finish, so its agents may still be working`;
        }
      }
      steps.push(report);
      options.onStep?.(report, index);
    }

    const reuse: Rate = rate(scenario.reuse.count, scenario.reuse.of);
    const wikiAnswers: Rate = rate(scenario.wiki.count, scenario.wiki.of);
    return {
      scenario: 'v0.1',
      model: options.model,
      passed:
        steps.every((s) => s.status === 'passed') && reuse.rate === 1 && wikiAnswers.rate === 1,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      home,
      companyDir: scenario.company.dir,
      steps,
      totals: steps.reduce((sum, s) => addUsage(sum, s.usage), emptyUsage()),
      reuse,
      wikiAnswers,
    };
  } finally {
    await daemon.close();
    if (log) await new Promise<void>((resolve) => log.end(resolve));
  }
}

/**
 * A copy of the template with the runtime settings the options change, so the company starts with
 * them; undefined when nothing changes.
 */
async function companyTemplate(
  home: string,
  options: ScenarioOptions,
): Promise<string | undefined> {
  if (options.wakeSeconds === undefined && options.activeAgents === undefined) return undefined;
  const dir = join(home, 'templates');
  const source = process.env.DIRECTORATE_TEMPLATES ?? DEFAULT_TEMPLATES_DIR;
  await cp(join(source, TEMPLATE), join(dir, TEMPLATE), { recursive: true });
  const file = join(dir, TEMPLATE, 'company.yaml');
  let text = await readFile(file, 'utf8');
  if (options.wakeSeconds !== undefined) {
    text = setYamlIn(text, ['runtime', 'max_seconds_per_wake'], options.wakeSeconds);
  }
  if (options.activeAgents !== undefined) {
    text = setYamlIn(text, ['concurrency', 'max_active_agents'], options.activeAgents);
  }
  await writeFile(file, text);
  return dir;
}

/** Asks the model for one word first, so a provider that cannot answer fails the run at once. */
async function checkModel(board: Board, model: string): Promise<void> {
  const slash = model.indexOf('/');
  const provider = model.slice(0, slash);
  if (provider === 'mock') return;
  const result = await board.post<ProviderTestResult>(
    `/providers/${encodeURIComponent(provider)}/test`,
    { model: model.slice(slash + 1) },
  );
  if (!result.ok) throw new Error(`${model} did not answer: ${result.reason}`);
}

async function runStep(
  scenario: Scenario,
  definition: StepDefinition,
  maxWakes: number,
): Promise<{ report: StepReport; stopped: boolean }> {
  const step = await Step.start(scenario, maxWakes);
  const started = performance.now();
  let status: StepStatus = 'passed';
  let detail: string | undefined;
  let stopped = false;
  try {
    detail = await definition.run(step);
    await step.settle();
  } catch (error) {
    const failure =
      error instanceof StepFailure
        ? error
        : new StepFailure(error instanceof Error ? error.message : String(error));
    status = failure.status;
    // The outcome was reached, but the company did not settle afterwards.
    detail = detail === undefined ? failure.message : `${detail}; then ${failure.message}`;
    stopped = failure.stop;
    if (!failure.stop && !failure.settled) {
      try {
        await step.settle();
      } catch {
        stopped = true;
      }
    }
  }
  await step.update();
  return {
    report: {
      id: definition.id,
      title: definition.title,
      status,
      detail,
      durationMs: Math.round(performance.now() - started),
      usage: step.usage(),
    },
    stopped,
  };
}

function skipped(definition: StepDefinition, why: string): StepReport {
  return {
    id: definition.id,
    title: definition.title,
    status: 'skipped',
    detail: why,
    durationMs: 0,
    usage: emptyUsage(),
  };
}

/** Messages `author` posted in `channel` after `after`. */
async function repliesTo(
  board: Board,
  channel: string,
  after: MessageInfo,
  author: string,
): Promise<MessageInfo[]> {
  const messages = await board.messages(channel);
  const index = messages.findIndex((m) => m.id === after.id);
  return messages.slice(index + 1).filter((m) => m.authorName === author);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function cites(body: string, refs: readonly string[]): string | undefined {
  return refs.find((ref) => body.includes(ref));
}

function names(actors: readonly ActorRef[]): string {
  return actors.length === 0 ? 'nobody' : actors.map((a) => a.name).join(', ');
}

function questionOf(event: SignedEvent): string {
  return String((event.payload as { question?: unknown }).question);
}

/** 1. The Board writes a page and asks a head something it answers; the head cites the page. */
async function wikiStep(step: Step): Promise<string> {
  const { board, wiki } = step.scenario;
  const page = await board.post<PageDetail>(board.path('/wiki'), RELEASE_PAGE);
  const refs = [page.id, page.path];
  const asked = await board.message('@eng-head', WIKI_QUESTION);
  wiki.of++;
  const reply = await step.waitFor(
    '@eng-head to reply citing the page',
    async () =>
      (await repliesTo(board, '@eng-head', asked, '@eng-head')).find((m) => cites(m.body, refs)),
    async () =>
      (await repliesTo(board, '@eng-head', asked, '@eng-head')).length > 0
        ? `@eng-head replied without citing ${page.id}`
        : '@eng-head did not reply',
  );
  wiki.count++;
  return `@eng-head cited ${cites(reply.body, refs)}`;
}

/** 2. The Board asks something nothing written answers; the head asks, someone answers. */
async function expertsStep(step: Step): Promise<string> {
  const { board } = step.scenario;
  const head = step.agent('eng-head');
  const asked = await board.message('@eng-head', EXPERT_QUESTION);
  const questions = () =>
    Promise.all(
      step
        .since('question.asked', head)
        .map((e) => board.get<QuestionDetail>(board.path(`/questions/${questionOf(e)}`))),
    );
  const replied = async () => (await repliesTo(board, '@eng-head', asked, '@eng-head')).length > 0;
  const answered = await step.waitFor(
    'a question to be answered and @eng-head to reply',
    async () => {
      if (!(await replied())) return undefined;
      const done = (await questions()).filter((q) => q.status === 'answered');
      return done.length > 0 ? done : undefined;
    },
    async () => {
      const all = await questions();
      if (all.length === 0) {
        return (await replied())
          ? '@eng-head replied without asking anyone'
          : '@eng-head neither replied nor asked anyone';
      }
      const open = all.filter((q) => q.status === 'open');
      if (open.length === all.length) {
        return `Nobody answered ${open.map((q) => `${q.id} (waiting on ${names(q.waitingOn)})`).join(', ')}`;
      }
      return '@eng-head did not reply to the Board';
    },
  );
  step.scenario.answered = answered.map((q) => q.id);
  const [first] = answered as [QuestionDetail];
  return `@eng-head asked ${first.to} (${first.id}), routed to ${names(first.routedTo)}; ${first.answer?.by.name ?? 'someone'} answered`;
}

/** 3. The Board asks another head the same; it cites the answer instead of asking again. */
async function reuseStep(step: Step): Promise<string> {
  const { board, company, reuse, answered } = step.scenario;
  const head = step.agent('qa-head');
  // The answer, or a page the curator made of it.
  const refs = () => [
    ...answered,
    ...Object.values(company.runner.state.knowledge.pages)
      .filter((p) => [...p.candidates, ...p.sources].some((ref) => answered.includes(ref)))
      .flatMap((p) => [p.id, p.path]),
  ];
  const askedAgain = () => {
    const again = step.since('question.asked', head)[0];
    if (again) {
      throw new StepFailure(
        `@qa-head asked again (${questionOf(again)}) instead of reusing ${answered.join(', ')}`,
      );
    }
  };
  const asked = await board.message('@qa-head', EXPERT_QUESTION);
  reuse.of++;
  const reply = await step.waitFor(
    '@qa-head to reply citing the answer',
    async () => {
      askedAgain();
      return (await repliesTo(board, '@qa-head', asked, '@qa-head')).find((m) =>
        cites(m.body, refs()),
      );
    },
    async () =>
      (await repliesTo(board, '@qa-head', asked, '@qa-head')).length > 0
        ? `@qa-head replied without citing ${answered.join(' or ')}`
        : '@qa-head did not reply',
  );
  // It may still ask after replying.
  await step.settle();
  askedAgain();
  reuse.count++;
  return `@qa-head cited ${cites(reply.body, refs())} without asking again`;
}

function describeGoal(goal: GoalDetail): string {
  const tasks = goal.initiativeList.flatMap((i) => i.taskList);
  const list = tasks
    .slice(0, 5)
    .map((t) => `${t.id} ${t.status} with ${t.assignee.name}`)
    .join(', ');
  return `${goal.status}, ${plural(goal.initiatives, 'initiative')} and ${goal.tasksDone} of ${plural(goal.tasks, 'task')} done${list ? ` (${list})` : ''}`;
}

/** 4. The Board sets a goal that needs its sign-off; the company plans, does and audits it. */
async function goalStep(step: Step): Promise<string> {
  const { board } = step.scenario;
  const set = await board.post<GoalDetail>(board.path('/goals'), GOAL);
  const path = board.path(`/goals/${set.id}`);
  const goal = await step.waitFor(
    'the goal to await sign-off',
    async () => {
      const current = await board.get<GoalDetail>(path);
      if (current.status === 'cancelled') {
        throw new StepFailure(`The goal was cancelled: ${describeGoal(current)}`);
      }
      return current.status === 'awaiting_sign_off' ? current : undefined;
    },
    async () => `The goal stopped at ${describeGoal(await board.get<GoalDetail>(path))}`,
  );
  if (goal.tasks === 0 || goal.tasksDone < goal.tasks) {
    throw new StepFailure(`The goal awaits sign-off at ${describeGoal(goal)}`);
  }
  const audit = goal.audits.at(-1);
  if (audit?.verdict !== 'passed') {
    throw new StepFailure('The goal awaits sign-off without a passing audit');
  }
  const signed = await board.post<GoalDetail>(`${path}/sign-off`, {
    approved: true,
    note: 'Signed off by the scenario.',
  });
  if (signed.status !== 'closed') {
    throw new StepFailure(`Signed off, the goal is ${signed.status}, not closed`);
  }
  return `${plural(goal.initiatives, 'initiative')} and ${plural(goal.tasks, 'task')} done, audited by ${audit.by.name}; closed on sign-off`;
}

/** 5. The Board asks the CTO to hire; the CISO reviews it, the Board approves, the hire joins. */
async function hireStep(step: Step): Promise<string> {
  const { board, company } = step.scenario;
  const approvals = () => board.get<ApprovalSummary[]>(board.path('/approvals?status=all'));
  const before = new Set(Object.keys(company.runner.state.org.agents));
  const known = new Set((await approvals()).map((a) => a.id));
  const hires = async () =>
    (await approvals()).filter((a) => !known.has(a.id) && a.tool === 'org.propose_hire');
  await board.message('@cto', HIRE_REQUEST);
  const proposal = await step.waitFor(
    'a hire to reach the Board',
    async () => {
      const list = await hires();
      const denied = list.find((a) => a.status === 'denied');
      if (denied) throw new StepFailure(`The hire ${denied.id} was denied before the Board saw it`);
      return list.find((a) => a.status === 'pending' && a.waitingOn?.name === 'board');
    },
    async () => {
      const list = await hires();
      if (list.length === 0) return '@cto did not propose a hire';
      return list
        .map((a) => `${a.id} is ${a.status}, waiting on ${a.waitingOn?.name ?? 'nobody'}`)
        .join('; ');
    },
  );
  const path = board.path(`/approvals/${proposal.id}`);
  const review = (await board.get<ApprovalDetail>(path)).decisions.find(
    (d) => d.by.name === '@ciso',
  );
  if (review?.verdict !== 'approved') {
    throw new StepFailure(`${proposal.id} reached the Board without the CISO's approval`);
  }
  await board.post(`${path}/decide`, { verdict: 'approved', note: 'Approved by the scenario.' });
  const hired = await step.waitFor<AgentSummary>(
    'the hire to join',
    async () => {
      const { executed } = await board.get<ApprovalDetail>(path);
      if (executed && !executed.ok) {
        throw new StepFailure(`The approved hire failed: ${executed.error ?? 'no reason given'}`);
      }
      const { agents } = await board.get<CompanyDetail>(board.path(''));
      return agents.find((a) => !before.has(a.id) && a.status === 'active');
    },
    async () => `${proposal.id} was approved, but nobody joined`,
  );
  return `${proposal.requester.name} proposed @${hired.handle}, @ciso approved, then the Board; @${hired.handle} joined`;
}

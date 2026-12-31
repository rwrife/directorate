import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ParseArgsConfig, parseArgs } from 'node:util';
import {
  AUTONOMY_LEVELS,
  type Autonomy,
  type EventRecord,
  INSTALL_CONFIG_FILE,
  type InstallConfig,
  MODEL_TIERS,
  type ModelTier,
  PAGE_KINDS,
  PAGE_STATUSES,
  type PageKind,
  POLICY_EFFECTS,
  type PolicyEffect,
  type ProviderInfo,
  type ProvidersResponse,
  parseInstallConfig,
  SEARCH_RESULTS_DEFAULT,
  SEARCH_RESULTS_MAX,
  setYamlIn,
  WORK_PRIORITIES,
  type WorkPriority,
} from '@directorate/shared';
import { ApiRequestError, type DaemonClient, DaemonUnreachableError } from './client.js';
import {
  DaemonNotRunningError,
  discover,
  isAlive,
  readDaemonInfo,
  resolveHome,
} from './discovery.js';
import {
  adoptionLines,
  agentCard,
  agentRows,
  approvalCard,
  approvalRows,
  boardLines,
  budgetRows,
  CONFLICT_ID_PREFIX,
  candidateRows,
  channelRows,
  companyCard,
  companyRows,
  conflictCard,
  conflictRows,
  eventLine,
  fields,
  goalCard,
  goalRows,
  initiativeCard,
  MESSAGE_ID_PREFIX,
  meshLines,
  messageLines,
  orgProblems,
  pageCard,
  pageRows,
  policyRows,
  questionCard,
  questionRows,
  searchLines,
  table,
  taskCard,
  taskRows,
  wakeLines,
} from './format.js';
import { type SpawnDaemon, spawnDaemon } from './spawn.js';
import { VERSION } from './version.js';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: NodeJS.ProcessEnv;
  /** Ends long-running commands (`events --follow`, a foreground daemon) cleanly. */
  signal?: AbortSignal;
  spawnDaemon?: SpawnDaemon;
  /** How long `daemon start --detach` and `daemon stop` wait. */
  waitMs?: number;
}

type Options = NonNullable<ParseArgsConfig['options']>;
type Values = Record<string, string | boolean | undefined>;

interface Context {
  readonly args: string[];
  readonly values: Values;
  readonly home: string;
  readonly json: boolean;
  readonly io: CliIo;
  out(text: string): void;
  print(data: unknown): void;
}

interface Command {
  readonly name: readonly string[];
  readonly args: readonly string[];
  readonly summary: string;
  readonly options?: Options;
  readonly optionHelp?: readonly (readonly [string, string])[];
  run(context: Context): Promise<number>;
}

class UsageError extends Error {
  constructor(
    message: string,
    readonly command?: Command,
  ) {
    super(message);
    this.name = 'UsageError';
  }
}

const GLOBAL_OPTIONS: Options = {
  home: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const GLOBAL_HELP = [
  ['--home <dir>', 'Directorate home (default: $DIRECTORATE_HOME or ~/.directorate)'],
  ['--json', 'Print machine-readable JSON'],
  ['-h, --help', 'Show help'],
  ['-v, --version', 'Print the version'],
] as const;

const COMMANDS: readonly Command[] = [
  {
    name: ['daemon', 'start'],
    args: [],
    summary: 'Start the daemon for this office',
    options: {
      detach: { type: 'boolean', short: 'd' },
      port: { type: 'string' },
      'office-name': { type: 'string' },
      templates: { type: 'string' },
      'no-git': { type: 'boolean' },
      'no-agents': { type: 'boolean' },
      'log-level': { type: 'string' },
    },
    optionHelp: [
      ['-d, --detach', 'Run in the background and log to <home>/daemon.log'],
      ['--port <port>', 'Port to listen on (default 7357; 0 picks a free port)'],
      ['--office-name <name>', 'Name for this office when it is first created'],
      ['--templates <dir>', 'Folder of company templates'],
      ['--no-git', 'Do not version company repos with git'],
      ['--no-agents', 'Do not wake agents for messages; `agent wake` still works'],
      ['--log-level <level>', 'debug, info, warn or error'],
    ],
    run: daemonStart,
  },
  {
    name: ['daemon', 'status'],
    args: [],
    summary: 'Show whether the daemon is running',
    run: daemonStatus,
  },
  {
    name: ['daemon', 'stop'],
    args: [],
    summary: 'Stop the daemon',
    run: daemonStop,
  },
  {
    name: ['office'],
    args: [],
    summary: "Show this office's identity",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const office = await client.office();
      if (ctx.json) ctx.print(office);
      else
        ctx.out(
          fields(
            [
              ['id', office.id],
              ['name', office.name],
              ['public key', office.publicKey],
            ],
            '',
          ),
        );
      return 0;
    },
  },
  {
    name: ['office', 'list'],
    args: ['<slug>'],
    summary: "List a company's offices and how this office syncs with each",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const mesh = await client.mesh(ctx.args[0] as string);
      if (ctx.json) ctx.print(mesh);
      else ctx.out(meshLines(mesh));
      return 0;
    },
  },
  {
    name: ['office', 'invite'],
    args: ['<slug>'],
    summary: 'Make a code that adds another machine to a company',
    options: { ttl: { type: 'string' }, board: { type: 'boolean' } },
    optionHelp: [
      ['--ttl <minutes>', 'How long the code works, 1-1440 (default 15)'],
      ['--board', 'Let the new office act for the Board too'],
    ],
    run: async (ctx) => {
      const ttl = integerOption(ctx.values.ttl, 'ttl', undefined);
      const { client } = await discover(ctx.home);
      const invite = await client.invite(ctx.args[0] as string, {
        ...(ttl === undefined ? {} : { ttl_minutes: ttl }),
        ...(ctx.values.board === true ? { board: true } : {}),
      });
      if (ctx.json) ctx.print(invite);
      else
        ctx.out(
          [
            `Invite to ${invite.company} from ${invite.office.name} (${invite.office.id}), for one machine until ${invite.expiresAt}.`,
            ...(invite.board ? ['The new office will be able to act for the Board.'] : []),
            'On the new machine, with its daemon running, run:',
            '',
            `  directorate office join ${invite.code}`,
            '',
            'Anyone with the code can join the company until it is used, so pass it on privately.',
          ].join('\n'),
        );
      return 0;
    },
  },
  {
    name: ['office', 'join'],
    args: ['<code>'],
    summary: 'Join a company with a code from one of its offices',
    options: { slug: { type: 'string' } },
    optionHelp: [['--slug <slug>', 'Host the company under this slug instead of its own']],
    run: async (ctx) => {
      const slug = typeof ctx.values.slug === 'string' ? ctx.values.slug : undefined;
      const { client } = await discover(ctx.home);
      const joined = await client.join({ code: ctx.args[0] as string, ...(slug ? { slug } : {}) });
      if (ctx.json) ctx.print(joined);
      else
        ctx.out(
          [
            `Joined ${joined.company.name} (${joined.company.slug}) through ${joined.through.name} (${joined.through.id}).`,
            `This office is ${joined.office.name} (${joined.office.id}); its agents work from their home offices until you move them here.`,
            joined.board
              ? 'It can act for the Board.'
              : `It cannot act for the Board until an office that can runs: directorate board grant ${joined.company.slug} ${joined.office.id}`,
          ].join('\n'),
        );
      return 0;
    },
  },
  {
    name: ['office', 'revoke'],
    args: ['<slug>', '<office>'],
    summary: "Stop trusting one of a company's offices, such as a lost machine",
    options: { reason: { type: 'string' } },
    optionHelp: [['--reason <text>', 'Why, for the record']],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const reason = typeof ctx.values.reason === 'string' ? ctx.values.reason : undefined;
      const { client } = await discover(ctx.home);
      const revoked = await client.revokeOffice(slug, ref, reason ? { reason } : {});
      if (ctx.json) ctx.print(revoked);
      else {
        const lines = [
          `Revoked ${revoked.office.name} (${revoked.office.id}). Offices refuse its requests and its new entries once they hear of it.`,
        ];
        for (const { agent, office } of revoked.moved) {
          lines.push(`The Overseer moved @${agent} to ${office}.`);
        }
        if (revoked.agents.length > 0) {
          lines.push(
            `No office wakes ${revoked.agents.map((h) => `@${h}`).join(', ')} until you move them: directorate agent move ${slug} <agent> <office>`,
          );
        }
        ctx.out(lines.join('\n'));
      }
      return 0;
    },
  },
  {
    name: ['office', 'sync'],
    args: ['<slug>'],
    summary: 'Sync a company with every office this one can reach, now',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const mesh = await client.syncMesh(ctx.args[0] as string);
      if (ctx.json) ctx.print(mesh);
      else ctx.out(meshLines(mesh));
      return 0;
    },
  },
  {
    name: ['board', 'list'],
    args: ['<slug>'],
    summary: 'List the offices that can act for the Board',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const board = await client.board(ctx.args[0] as string);
      if (ctx.json) ctx.print(board);
      else ctx.out(boardLines(board));
      return 0;
    },
  },
  {
    name: ['board', 'grant'],
    args: ['<slug>', '<office>'],
    summary: 'Let another office of a company act for the Board',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const granted = await client.grantBoard(slug, ref);
      if (ctx.json) ctx.print(granted);
      else
        ctx.out(
          `${granted.office.name} (${granted.office.id}) can act for the Board once it hears of it.`,
        );
      return 0;
    },
  },
  {
    name: ['board', 'revoke'],
    args: ['<slug>', '<office>'],
    summary: 'Stop an office acting for the Board; it stays in the company',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const revoked = await client.revokeBoard(slug, ref);
      if (ctx.json) ctx.print(revoked);
      else
        ctx.out(
          `${revoked.office.name} (${revoked.office.id}) can no longer act for the Board. Offices refuse its Board entries once they hear of it.`,
        );
      return 0;
    },
  },
  {
    name: ['board', 'adopt'],
    args: ['<slug>'],
    summary:
      'Let a company made before Board keys adopt them, at the office that founded it; lists its unsigned Board decisions first',
    options: { exclude: { type: 'string', multiple: true }, confirm: { type: 'boolean' } },
    optionHelp: [
      [
        '--exclude <id>',
        'A decision the Board did not make, which stops counting; repeat for more',
      ],
      ['--confirm', 'Adopt Board keys; without it, only lists the decisions'],
    ],
    run: async (ctx) => {
      const slug = ctx.args[0] as string;
      const exclude =
        ((ctx.values as Record<string, unknown>).exclude as string[] | undefined) ?? [];
      const { client } = await discover(ctx.home);
      if (ctx.values.confirm !== true) {
        const view = await client.boardAdoption(slug);
        if (ctx.json) ctx.print(view);
        else ctx.out(adoptionLines(view, slug, exclude));
        return 0;
      }
      const adopted = await client.adoptBoard(slug, exclude);
      if (ctx.json) ctx.print(adopted);
      else
        ctx.out(
          [
            `This office can act for the Board of ${slug} now${adopted.excluded.length > 0 ? `; ${adopted.excluded.length === 1 ? '1 excluded decision no longer counts' : `${adopted.excluded.length} excluded decisions no longer count`}` : ''}.`,
            `Let other offices act for it with: directorate board grant ${slug} <office>`,
          ].join('\n'),
        );
      return 0;
    },
  },
  {
    name: ['board', 'floor'],
    args: ['<slug>', '<protocol>'],
    summary:
      'Raise the Directorate protocol every office of a company needs, once all of them speak it',
    run: async (ctx) => {
      const [slug, protocol] = ctx.args as [string, string];
      if (!/^[1-9]\d*$/.test(protocol)) {
        throw new UsageError('<protocol> must be a whole number, such as 3');
      }
      const { client } = await discover(ctx.home);
      const raised = await client.raiseFloor(slug, Number(protocol));
      if (ctx.json) ctx.print(raised);
      else
        ctx.out(
          `${slug} needs Directorate protocol ${raised.floor} now. An office that has not said it speaks it only reads the company until it is upgraded.`,
        );
      return 0;
    },
  },
  {
    name: ['templates', 'list'],
    args: [],
    summary: 'List company templates',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const templates = await client.templates();
      if (ctx.json) ctx.print(templates);
      else
        ctx.out(
          table(
            ['id', 'version', 'name', 'description'],
            templates.map((t) => [t.id, t.version, t.name, firstSentence(t.description)]),
          ),
        );
      return 0;
    },
  },
  {
    name: ['provider', 'add'],
    args: ['<id>'],
    summary: 'Add a model provider to config.yaml, or change one',
    options: {
      'base-url': { type: 'string' },
      'api-key-env': { type: 'string' },
      'requests-per-minute': { type: 'string' },
    },
    optionHelp: [
      ['<id>', 'Names the provider in models, such as openai in openai/gpt-4.1-mini'],
      ['--base-url <url>', 'Its OpenAI-compatible API up to the version (required)'],
      ['--api-key-env <VAR>', 'The environment variable the daemon reads its API key from'],
      ['--requests-per-minute <n>', 'Space requests out to stay under its rate limit'],
    ],
    run: providerAdd,
  },
  {
    name: ['provider', 'list'],
    args: [],
    summary: 'List the model providers',
    run: providerList,
  },
  {
    name: ['provider', 'remove'],
    args: ['<id>'],
    summary: 'Remove a model provider from config.yaml',
    run: providerRemove,
  },
  {
    name: ['provider', 'test'],
    args: ['<id>'],
    summary: "Send one short request to a provider's model through the daemon",
    options: { model: { type: 'string' } },
    optionHelp: [['--model <model>', 'The model without the provider id (required)']],
    run: providerTest,
  },
  {
    name: ['company', 'create'],
    args: ['<name>'],
    summary: 'Create a company from a template',
    options: { slug: { type: 'string' }, template: { type: 'string' } },
    optionHelp: [
      ['--slug <slug>', 'Short name used in paths and commands (default: from the name)'],
      ['--template <id>', 'Template to start from (default: software-studio)'],
    ],
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const { slug, template } = ctx.values as { slug?: string; template?: string };
      const { data } = await client.createCompany({
        name: ctx.args[0] as string,
        ...(slug ? { slug } : {}),
        ...(template ? { template } : {}),
      });
      if (ctx.json) ctx.print(data);
      else
        ctx.out(
          [
            `Created ${data.name} (${data.slug})`,
            fields([
              ['id', data.id],
              ['template', data.template ?? '(none)'],
              ['autonomy', data.autonomy],
              ['org', `${data.agents.length} agents in ${data.departments.length} departments`],
            ]),
          ].join('\n'),
        );
      return 0;
    },
  },
  {
    name: ['company', 'list'],
    args: [],
    summary: 'List companies',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const companies = await client.companies();
      if (ctx.json) ctx.print(companies);
      else if (companies.length === 0)
        ctx.out('No companies yet. Create one with: directorate company create <name>');
      else ctx.out(companyRows(companies));
      return 0;
    },
  },
  {
    name: ['company', 'show'],
    args: ['<slug>'],
    summary: 'Show a company, its departments and agents',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const company = await client.company(ctx.args[0] as string);
      if (ctx.json) ctx.print(company);
      else ctx.out(companyCard(company));
      return 0;
    },
  },
  {
    name: ['company', 'autonomy'],
    args: ['<slug>', '<level>'],
    summary: `Set how much agents may do without asking (${AUTONOMY_LEVELS.join(', ')})`,
    run: async (ctx) => {
      const [slug, level] = ctx.args as [string, string];
      if (!(AUTONOMY_LEVELS as readonly string[]).includes(level)) {
        throw new UsageError(`Autonomy must be one of: ${AUTONOMY_LEVELS.join(', ')}`);
      }
      const { client } = await discover(ctx.home);
      const { data, events } = await client.updateCompany(slug, { autonomy: level as Autonomy });
      if (ctx.json) ctx.print(data);
      else
        ctx.out(
          events.length > 0
            ? `${data.name} autonomy is now ${data.autonomy}`
            : `${data.name} autonomy was already ${data.autonomy}`,
        );
      return 0;
    },
  },
  {
    name: ['company', 'model'],
    args: ['<slug>', '<model>'],
    summary: 'Set the model agents use, as <provider>/<model>',
    options: { tier: { type: 'string' }, agent: { type: 'string' } },
    optionHelp: [
      ['--tier <tier>', `Only this tier's agents (${MODEL_TIERS.join(', ')})`],
      ['--agent <handle>', 'Only this agent'],
    ],
    run: companyModel,
  },
  {
    name: ['budget', 'show'],
    args: ['<slug>'],
    summary: "Show a company's token caps and this month's spend",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const budget = await client.budget(ctx.args[0] as string);
      if (ctx.json) ctx.print(budget);
      else ctx.out(budgetRows(budget));
      return 0;
    },
  },
  {
    name: ['budget', 'set'],
    args: ['<slug>', '<scope>', '<tokens>'],
    summary:
      'Cap the tokens a scope may spend a month (a goal: in total), or remove the cap with "none"',
    options: { 'warn-at': { type: 'string' }, 'pause-at': { type: 'string' } },
    optionHelp: [
      ['<scope>', 'company, #department, @agent or a goal id'],
      ['<tokens>', 'A number such as 500000, 500k or 5m, or none'],
      ['--warn-at <share>', 'Company only: warn at this share of every cap (default 0.8)'],
      ['--pause-at <share>', 'Company only: pause work at this share of every cap (default 1)'],
    ],
    run: async (ctx) => {
      const [slug, scope, amount] = ctx.args as [string, string, string];
      const tokens = tokenAmount(amount);
      const warnAt = shareOption(ctx.values['warn-at'], 'warn-at');
      const pauseAt = shareOption(ctx.values['pause-at'], 'pause-at');
      const { client } = await discover(ctx.home);
      const { data, events } = await client.setBudget(slug, {
        scope,
        tokens,
        ...(warnAt !== undefined ? { warnAt } : {}),
        ...(pauseAt !== undefined ? { pauseAt } : {}),
      });
      if (ctx.json) ctx.print(data);
      else {
        const what = tokens === null ? 'no cap' : `a cap of ${tokens.toLocaleString('en-US')}`;
        ctx.out(events.length > 0 ? `${scope} now has ${what}` : `${scope} already had ${what}`);
      }
      return 0;
    },
  },
  {
    name: ['policy', 'list'],
    args: ['<slug>'],
    summary: 'List the security rules in force',
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const rules = await client.policy(ctx.args[0] as string);
      if (ctx.json) ctx.print(rules);
      else if (rules.length === 0)
        ctx.out('No security rules: the autonomy level alone governs calls');
      else ctx.out(policyRows(rules));
      return 0;
    },
  },
  {
    name: ['policy', 'add'],
    args: ['<slug>'],
    summary: 'Add a security rule: deny tools, or send their calls to the CISO or you first',
    options: {
      effect: { type: 'string' },
      tool: { type: 'string', multiple: true },
      department: { type: 'string' },
      agent: { type: 'string' },
      reason: { type: 'string' },
    },
    optionHelp: [
      ['--effect <effect>', `${POLICY_EFFECTS.join(', ')} (required)`],
      ['--tool <name>', 'A tool it covers; repeat for more (at least one)'],
      ['--department <id>', 'Only calls by this department'],
      ['--agent <agent>', 'Only calls by this agent'],
      ['--reason <text>', 'Why; agents it refuses are told (required)'],
    ],
    run: async (ctx) => {
      const effect = ctx.values.effect as string | undefined;
      if (!effect || !(POLICY_EFFECTS as readonly string[]).includes(effect)) {
        throw new UsageError(`--effect must be one of: ${POLICY_EFFECTS.join(', ')}`);
      }
      const tools = ((ctx.values as Record<string, unknown>).tool as string[] | undefined) ?? [];
      if (tools.length === 0) throw new UsageError('Give at least one --tool');
      const reason = ctx.values.reason as string | undefined;
      if (!reason) throw new UsageError('--reason is required');
      const department = ctx.values.department as string | undefined;
      const agent = ctx.values.agent as string | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.addPolicyRule(ctx.args[0] as string, {
        effect: effect as PolicyEffect,
        tools,
        reason,
        ...(department ? { department } : {}),
        ...(agent ? { agent } : {}),
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Added ${data.id}: ${data.description}`);
      return 0;
    },
  },
  {
    name: ['policy', 'remove'],
    args: ['<slug>', '<rule>'],
    summary: 'Remove a security rule',
    options: { reason: { type: 'string' } },
    optionHelp: [['--reason <text>', 'Why it is no longer needed (required)']],
    run: async (ctx) => {
      const [slug, rule] = ctx.args as [string, string];
      const reason = ctx.values.reason as string | undefined;
      if (!reason) throw new UsageError('--reason is required');
      const { client } = await discover(ctx.home);
      const { data } = await client.removePolicyRule(slug, rule, reason);
      if (ctx.json) ctx.print(data);
      else ctx.out(`Removed ${data.id}: ${data.description}`);
      return 0;
    },
  },
  {
    name: ['approval', 'list'],
    args: ['<slug>'],
    summary: "List a company's approvals: pending ones by default",
    options: { status: { type: 'string' }, board: { type: 'boolean' } },
    optionHelp: [
      ['--status <status>', 'pending (the default), approved, denied or all'],
      ['--board', 'Only those waiting for the Board'],
    ],
    run: async (ctx) => {
      const status = ctx.values.status as string | undefined;
      const board = ctx.values.board === true;
      const { client } = await discover(ctx.home);
      const approvals = await client.approvals(ctx.args[0] as string, {
        ...(status ? { status } : {}),
        ...(board ? { board } : {}),
      });
      if (ctx.json) ctx.print(approvals);
      else if (approvals.length === 0)
        ctx.out(
          board
            ? 'No approvals are waiting for the Board'
            : status && status !== 'pending'
              ? 'No approvals'
              : 'No pending approvals',
        );
      else ctx.out(approvalRows(approvals));
      return 0;
    },
  },
  {
    name: ['approval', 'show'],
    args: ['<slug>', '<approval>'],
    summary: 'Show an approval: what was asked, who decided and how it went',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const approval = await client.approval(slug, ref);
      if (ctx.json) ctx.print(approval);
      else ctx.out(approvalCard(approval));
      return 0;
    },
  },
  ...(['approve', 'deny'] as const).map(
    (verb): Command => ({
      name: ['approval', verb],
      args: ['<slug>', '<approval>'],
      summary:
        verb === 'approve'
          ? 'Approve as the Board, at any step: an action then runs, and its agent is told'
          : 'Deny as the Board, at any step; its agent is told',
      options: { note: { type: 'string' } },
      optionHelp: [['--note <text>', 'Why, for the agent that asked']],
      run: async (ctx) => {
        const [slug, ref] = ctx.args as [string, string];
        const note = ctx.values.note as string | undefined;
        const { client } = await discover(ctx.home);
        const { data } = await client.decideApproval(slug, ref, {
          verdict: verb === 'approve' ? 'approved' : 'denied',
          ...(note ? { note } : {}),
        });
        if (ctx.json) ctx.print(data);
        else
          ctx.out(
            `${verb === 'approve' ? 'Approved' : 'Denied'} ${data.id}; ${data.requester.name} will be told`,
          );
        return 0;
      },
    }),
  ),
  {
    name: ['conflict', 'list'],
    args: ['<slug>'],
    summary: 'List changes that lost to another and wait to be resolved',
    options: { all: { type: 'boolean' } },
    optionHelp: [['--all', 'Include the resolved ones']],
    run: async (ctx) => {
      const slug = ctx.args[0] as string;
      const all = ctx.values.all === true;
      const { client } = await discover(ctx.home);
      const view = await client.conflicts(slug, all ? { all } : {});
      if (ctx.json) ctx.print(view);
      else if (view.conflicts.length === 0) ctx.out(all ? 'No conflicts' : 'No open conflicts');
      else
        ctx.out(
          [
            conflictRows(view.conflicts),
            '',
            `An owner has ${view.escalateMinutes} minutes before a conflict waits for you too. Look at one with: directorate conflict show ${slug} <id>`,
          ].join('\n'),
        );
      return 0;
    },
  },
  {
    name: ['conflict', 'show'],
    args: ['<slug>', '<conflict>'],
    summary: 'Show a conflict: both sides, what each changed, and how to resolve it',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const conflict = await client.conflict(slug, ref);
      if (ctx.json) ctx.print(conflict);
      else ctx.out(conflictCard(conflict, slug));
      return 0;
    },
  },
  {
    name: ['conflict', 'resolve'],
    args: ['<slug>', '<conflict>'],
    summary: 'Resolve a conflict as the Board',
    options: {
      against: { type: 'string' },
      keep: { type: 'string' },
      file: { type: 'string' },
      reason: { type: 'string' },
    },
    optionHelp: [
      ['--against <hash>', 'What is there now, as conflict show printed it'],
      ['--keep <side>', 'current keeps what is there; proposed takes the change that lost'],
      ['--file <path>', 'Or write the text of this file, the two put together'],
      ['--reason <text>', 'Why, for the record'],
    ],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { against, keep, file, reason } = ctx.values;
      if (typeof against !== 'string') {
        throw new UsageError('Give --against with the hash conflict show printed');
      }
      if (typeof reason !== 'string' || !reason.trim())
        throw new UsageError('Say why with --reason');
      if ((keep === undefined) === (file === undefined)) {
        throw new UsageError('Give --keep current|proposed, or --file <path>');
      }
      if (keep !== undefined && keep !== 'current' && keep !== 'proposed') {
        throw new UsageError('--keep is current or proposed');
      }
      const content = typeof file === 'string' ? await readFile(file, 'utf8') : undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.resolveConflict(slug, ref, {
        against,
        keep: content === undefined ? (keep as 'current' | 'proposed') : 'merged',
        ...(content === undefined ? {} : { content }),
        reason,
      });
      if (ctx.json) ctx.print(data);
      else {
        const did = {
          current: 'kept what was there',
          proposed: 'took the change that lost',
          merged: 'wrote the merged text',
        }[data.resolution?.keep ?? 'current'];
        ctx.out(`Resolved ${data.id.slice(0, CONFLICT_ID_PREFIX)} on ${data.path}: ${did}.`);
      }
      return 0;
    },
  },
  {
    name: ['agent', 'list'],
    args: ['<slug>'],
    summary: "List a company's agents",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const page = await client.agents(ctx.args[0] as string);
      if (ctx.json) ctx.print(page);
      else {
        ctx.out(page.data.length > 0 ? agentRows(page.data) : 'No agents');
        if (page.problems.length > 0) ctx.out(`\n${orgProblems(page.problems)}`);
      }
      return 0;
    },
  },
  {
    name: ['agent', 'show'],
    args: ['<slug>', '<agent>'],
    summary: 'Show an agent by handle or id',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const agent = await client.agent(slug, ref);
      if (ctx.json) ctx.print(agent);
      else ctx.out(agentCard(agent));
      return 0;
    },
  },
  {
    name: ['agent', 'hire'],
    args: ['<slug>', '<handle>'],
    summary: 'Hire an individual contributor into a department',
    options: {
      name: { type: 'string' },
      department: { type: 'string' },
      reason: { type: 'string' },
      like: { type: 'string' },
      role: { type: 'string' },
      tool: { type: 'string', multiple: true },
      skill: { type: 'string', multiple: true },
      persona: { type: 'string' },
      file: { type: 'string' },
      model: { type: 'string' },
    },
    optionHelp: [
      ['--name <name>', 'Their display name (required)'],
      ['--department <id>', 'The department they join (required)'],
      ['--reason <text>', 'Why the company needs them (required)'],
      ['--like <agent>', 'An individual contributor whose role, tools, skills and persona to copy'],
      ['--role <role>', 'Or, for a new role: its name'],
      ['--tool <name>', 'For a new role: a tool they may use; repeat for more'],
      ['--skill <skill>', 'A skill; repeat for more (added to those copied with --like)'],
      ['--persona <text>', 'For a new role: who they are; with --like, notes added to it'],
      ['--file <path>', 'Read the persona from a file'],
      ['--model <provider/model>', 'Their model (default: copied with --like, else by tier)'],
    ],
    run: async (ctx) => {
      const [slug, handle] = ctx.args as [string, string];
      const value = (key: string) => ctx.values[key] as string | undefined;
      const list = (key: string) =>
        (ctx.values as Record<string, unknown>)[key] as string[] | undefined;
      for (const key of ['name', 'department', 'reason']) {
        if (!value(key)) throw new UsageError(`--${key} is required`);
      }
      const persona = value('persona');
      const file = value('file');
      if (persona !== undefined && file !== undefined) {
        throw new UsageError('Give --persona or --file, not both');
      }
      const text = file === undefined ? persona : await readFile(file, 'utf8');
      const like = value('like');
      const role = value('role');
      const tools = list('tool');
      const skills = list('skill');
      const model = value('model');
      const { client } = await discover(ctx.home);
      const { data } = await client.hire(slug, {
        handle,
        name: value('name') as string,
        department: value('department') as string,
        reason: value('reason') as string,
        ...(like ? { like } : {}),
        ...(role ? { role } : {}),
        ...(tools ? { tools } : {}),
        ...(skills ? { skills } : {}),
        ...(text ? { persona: text } : {}),
        ...(model ? { model } : {}),
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Hired @${data.handle} into #${data.department}\n\n${agentCard(data)}`);
      return 0;
    },
  },
  ...(['pause', 'resume'] as const).map(
    (action): Command => ({
      name: ['agent', action],
      args: ['<slug>', '<agent>'],
      summary:
        action === 'pause'
          ? 'Pause an agent: it does not wake until you resume it'
          : 'Resume a paused agent, which wakes for what is waiting',
      options: { reason: { type: 'string' } },
      optionHelp: [['--reason <text>', 'Why, for the record']],
      run: async (ctx) => {
        const [slug, ref] = ctx.args as [string, string];
        const { client } = await discover(ctx.home);
        const reason = (ctx.values.reason as string | undefined) ?? '';
        const { data } = await client.setAgentStatus(slug, ref, action, reason);
        if (ctx.json) ctx.print(data);
        else ctx.out(`@${data.handle} is ${data.status}`);
        return 0;
      },
    }),
  ),
  {
    name: ['agent', 'move'],
    args: ['<slug>', '<agent>', '<office>'],
    summary: 'Move an agent to another office, which wakes it from now on',
    options: { force: { type: 'boolean' } },
    optionHelp: [
      [
        '--force',
        'Move it even if the office cannot host it, or its office has not synced with this one lately',
      ],
    ],
    run: async (ctx) => {
      const [slug, ref, office] = ctx.args as [string, string, string];
      const { client } = await discover(ctx.home);
      const force = ctx.values.force === true;
      const { data } = await client.moveAgent(slug, ref, { office, ...(force ? { force } : {}) });
      if (ctx.json) ctx.print(data);
      else ctx.out(`@${data.handle} now works from ${data.homeOfficeName}`);
      return 0;
    },
  },
  {
    name: ['agent', 'offboard'],
    args: ['<slug>', '<agent>'],
    summary: 'Offboard an agent, handing its open tasks to a successor',
    options: {
      handoff: { type: 'string' },
      file: { type: 'string' },
      successor: { type: 'string' },
    },
    optionHelp: [
      ['--handoff <text>', 'What the successor needs to know (required)'],
      ['--file <path>', 'Or read the handoff note from a file'],
      ['--successor <agent>', 'Who takes over its work: its manager (default) or a colleague'],
    ],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const handoff = ctx.values.handoff as string | undefined;
      const file = ctx.values.file as string | undefined;
      if (handoff !== undefined && file !== undefined) {
        throw new UsageError('Give --handoff or --file, not both');
      }
      const note = file === undefined ? handoff : await readFile(file, 'utf8');
      if (!note?.trim()) throw new UsageError('Give a handoff note with --handoff or --file');
      const successor = ctx.values.successor as string | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.offboard(slug, ref, {
        handoff: note,
        ...(successor ? { successor } : {}),
      });
      if (ctx.json) ctx.print(data);
      else {
        const to = data.statusChange?.successor?.name ?? 'its successor';
        ctx.out(`Offboarded @${data.handle}; its open tasks went to ${to}`);
      }
      return 0;
    },
  },
  {
    name: ['agent', 'wake'],
    args: ['<slug>', '<agent>'],
    summary: 'Wake an agent to check its messages, and wait until it is done',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const { data } = await client.wake(slug, ref);
      if (ctx.json) ctx.print(data);
      else ctx.out(wakeLines(data));
      return data.outcome === 'failed' ? 1 : 0;
    },
  },
  {
    name: ['agent', 'inbox'],
    args: ['<slug>', '<agent>'],
    summary: "Show an agent's unread messages",
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const messages = await client.inbox(slug, ref);
      if (ctx.json) ctx.print(messages);
      else
        ctx.out(
          messages.length > 0 ? messageLines(messages, { channel: true }) : 'No unread messages',
        );
      return 0;
    },
  },
  {
    name: ['channel', 'list'],
    args: ['<slug>'],
    summary: "List a company's channels",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const channels = await client.channels(ctx.args[0] as string);
      if (ctx.json) ctx.print(channels);
      else ctx.out(channelRows(channels));
      return 0;
    },
  },
  {
    name: ['message', 'post'],
    args: ['<slug>', '<to>', '<body>'],
    summary: 'Post as the Board to a handle, #company, #<department> or a channel id',
    options: { 'reply-to': { type: 'string' } },
    optionHelp: [['--reply-to <id>', 'Answer a message (its id, or the first 8+ characters)']],
    run: async (ctx) => {
      const [slug, to, body] = ctx.args as [string, string, string];
      const replyTo = ctx.values['reply-to'] as string | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.postMessage(slug, {
        to,
        body,
        ...(replyTo ? { replyTo } : {}),
      });
      if (ctx.json) ctx.print(data);
      else {
        const mentions = data.mentions.map((m) => `@${m.handle}`).join(', ');
        ctx.out(
          `Posted ${data.id.slice(0, MESSAGE_ID_PREFIX)} to ${data.channelName}${mentions ? ` (mentions ${mentions})` : ''}`,
        );
      }
      return 0;
    },
  },
  {
    name: ['messages'],
    args: ['<slug>', '<channel>'],
    summary: 'Read a channel: a handle (your DMs with it), #company, #<department> or a channel id',
    options: { limit: { type: 'string' } },
    optionHelp: [['--limit <n>', 'How many of the latest messages, 1-500 (default 50)']],
    run: async (ctx) => {
      const [slug, channel] = ctx.args as [string, string];
      const limit = integerOption(ctx.values.limit, 'limit', undefined);
      const { client } = await discover(ctx.home);
      const page = await client.messages(slug, channel, limit === undefined ? {} : { limit });
      if (ctx.json) ctx.print(page);
      else if (page.data.length === 0) ctx.out(`No messages in ${page.channel.name}`);
      else {
        if (page.total > page.data.length) {
          ctx.out(`(${page.total - page.data.length} earlier messages; use --limit to see more)`);
        }
        ctx.out(messageLines(page.data));
      }
      return 0;
    },
  },
  {
    name: ['goal', 'set'],
    args: ['<slug>', '<title>'],
    summary: 'Set a goal for the CEO to plan and the company to deliver',
    options: {
      outcome: { type: 'string' },
      dod: { type: 'string', multiple: true },
      priority: { type: 'string' },
      'sign-off': { type: 'boolean' },
    },
    optionHelp: [
      ['--outcome <text>', 'What success looks like (required)'],
      ['--dod <criterion>', 'A checkable criterion of done; repeat for more (at least one)'],
      ['--priority <level>', `${WORK_PRIORITIES.join(', ')} (default normal)`],
      ['--sign-off', 'Require your sign-off before the goal closes'],
    ],
    run: async (ctx) => {
      const [slug, title] = ctx.args as [string, string];
      const values = ctx.values as Record<string, unknown>;
      const outcome = values.outcome as string | undefined;
      const dod = (values.dod as string[] | undefined) ?? [];
      const priority = values.priority as string | undefined;
      if (!outcome) throw new UsageError('--outcome is required');
      if (dod.length === 0) throw new UsageError('Give at least one --dod criterion');
      if (priority !== undefined && !(WORK_PRIORITIES as readonly string[]).includes(priority)) {
        throw new UsageError(`--priority must be one of: ${WORK_PRIORITIES.join(', ')}`);
      }
      const { client } = await discover(ctx.home);
      const { data } = await client.setGoal(slug, {
        title,
        outcome,
        dod,
        ...(priority ? { priority: priority as WorkPriority } : {}),
        signOffRequired: values['sign-off'] === true,
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Set goal ${data.id} for ${data.owner?.name ?? 'the company'}: ${data.title}`);
      return 0;
    },
  },
  {
    name: ['goal', 'list'],
    args: ['<slug>'],
    summary: "List a company's goals, open ones first",
    run: async (ctx) => {
      const { client } = await discover(ctx.home);
      const goals = await client.goals(ctx.args[0] as string);
      if (ctx.json) ctx.print(goals);
      else if (goals.length === 0)
        ctx.out(
          'No goals yet. Set one with: directorate goal set <slug> <title> --outcome <text> --dod <criterion>',
        );
      else ctx.out(goalRows(goals));
      return 0;
    },
  },
  {
    name: ['goal', 'show'],
    args: ['<slug>', '<goal>'],
    summary: 'Show a goal with its initiatives and tasks (by id or a unique prefix)',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const goal = await client.goal(slug, ref);
      if (ctx.json) ctx.print(goal);
      else ctx.out(goalCard(goal));
      return 0;
    },
  },
  {
    name: ['goal', 'sign-off'],
    args: ['<slug>', '<goal>'],
    summary: 'Approve an audited goal that awaits your sign-off, or reject it',
    options: { reject: { type: 'boolean' }, note: { type: 'string' } },
    optionHelp: [
      ['--reject', 'Send the goal back to the CEO instead of closing it'],
      ['--note <text>', 'Why, for the record'],
    ],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const note = ctx.values.note as string | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.signOffGoal(slug, ref, {
        approved: ctx.values.reject !== true,
        ...(note ? { note } : {}),
      });
      if (ctx.json) ctx.print(data);
      else
        ctx.out(
          data.status === 'closed'
            ? `Approved: ${data.title} is closed`
            : `Rejected: ${data.title} is ${data.status} again`,
        );
      return 0;
    },
  },
  {
    name: ['initiative', 'show'],
    args: ['<slug>', '<initiative>'],
    summary: 'Show an initiative and its tasks',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const initiative = await client.initiative(slug, ref);
      if (ctx.json) ctx.print(initiative);
      else ctx.out(initiativeCard(initiative));
      return 0;
    },
  },
  {
    name: ['task', 'list'],
    args: ['<slug>'],
    summary: 'List open tasks',
    options: { assignee: { type: 'string' }, status: { type: 'string' } },
    optionHelp: [
      ['--assignee <agent>', 'Only tasks assigned to this handle or agent id'],
      ['--status <status>', 'A task status, open (the default) or all'],
    ],
    run: async (ctx) => {
      const [slug] = ctx.args as [string];
      const assignee = ctx.values.assignee as string | undefined;
      const status = ctx.values.status as string | undefined;
      const { client } = await discover(ctx.home);
      const tasks = await client.tasks(slug, {
        ...(assignee ? { assignee } : {}),
        ...(status ? { status } : {}),
      });
      if (ctx.json) ctx.print(tasks);
      else if (tasks.length === 0)
        ctx.out(status && status !== 'open' ? 'No tasks' : 'No open tasks');
      else ctx.out(taskRows(tasks));
      return 0;
    },
  },
  {
    name: ['task', 'show'],
    args: ['<slug>', '<task>'],
    summary: 'Show a task with its result, reviews and escalations',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const task = await client.task(slug, ref);
      if (ctx.json) ctx.print(task);
      else ctx.out(taskCard(task));
      return 0;
    },
  },
  {
    name: ['work', 'cancel'],
    args: ['<slug>', '<item>', '<reason>'],
    summary: 'Cancel a goal, initiative or task, and everything still open under it',
    run: async (ctx) => {
      const [slug, ref, reason] = ctx.args as [string, string, string];
      const { client } = await discover(ctx.home);
      const { data } = await client.cancelWork(slug, ref, { reason });
      if (ctx.json) ctx.print(data);
      else {
        const others = data.cancelled.length - 1;
        ctx.out(
          `Cancelled ${data.kind} ${data.item}${others > 0 ? ` and ${others} open item${others === 1 ? '' : 's'} under it` : ''}`,
        );
      }
      return 0;
    },
  },
  {
    name: ['wiki', 'list'],
    args: ['<slug>'],
    summary: "List a company's wiki pages",
    options: { status: { type: 'string' } },
    optionHelp: [
      ['--status <status>', `current (the default), all, or one of: ${PAGE_STATUSES.join(', ')}`],
    ],
    run: async (ctx) => {
      const status = ctx.values.status as string | undefined;
      const { client } = await discover(ctx.home);
      const pages = await client.pages(ctx.args[0] as string, status ? { status } : {});
      if (ctx.json) ctx.print(pages);
      else if (pages.length === 0)
        ctx.out(
          'No pages yet. Write one with: directorate wiki write <slug> <title> --kind <kind> --file <path>',
        );
      else ctx.out(pageRows(pages));
      return 0;
    },
  },
  {
    name: ['wiki', 'show'],
    args: ['<slug>', '<page>'],
    summary: 'Show a wiki page by id, id prefix or path',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const page = await client.page(slug, ref);
      if (ctx.json) ctx.print(page);
      else ctx.out(pageCard(page));
      return 0;
    },
  },
  {
    name: ['wiki', 'write'],
    args: ['<slug>', '<title>'],
    summary: 'Publish a new wiki page as the Board',
    options: {
      kind: { type: 'string' },
      file: { type: 'string' },
      body: { type: 'string' },
      department: { type: 'string' },
      reader: { type: 'string', multiple: true },
      source: { type: 'string', multiple: true },
    },
    optionHelp: [
      ['--kind <kind>', `${PAGE_KINDS.join(', ')} (required)`],
      ['--file <path>', 'Read the Markdown body from a file'],
      ['--body <text>', 'Or give the body inline'],
      ['--department <id>', 'The department it belongs to'],
      ['--reader <who>', 'Only @handle, #department or directors may read it; repeat for more'],
      ['--source <ref>', 'A page, question, work item or message it draws on; repeat for more'],
    ],
    run: async (ctx) => {
      const [slug, title] = ctx.args as [string, string];
      const kind = ctx.values.kind as string | undefined;
      if (!kind || !(PAGE_KINDS as readonly string[]).includes(kind)) {
        throw new UsageError(`--kind must be one of: ${PAGE_KINDS.join(', ')}`);
      }
      const body = (await pageBody(ctx)) ?? '';
      if (!body) throw new UsageError('Give the page body with --file <path> or --body <text>');
      const department = ctx.values.department as string | undefined;
      const readers = (ctx.values as Record<string, unknown>).reader as string[] | undefined;
      const sources = (ctx.values as Record<string, unknown>).source as string[] | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.createPage(slug, {
        title,
        kind: kind as PageKind,
        body,
        ...(department ? { department } : {}),
        ...(readers ? { acl: { read: readers } } : {}),
        ...(sources ? { sources } : {}),
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Published ${data.path} (${data.id})`);
      return 0;
    },
  },
  {
    name: ['wiki', 'edit'],
    args: ['<slug>', '<page>'],
    summary: 'Write a new revision of a wiki page as the Board',
    options: {
      file: { type: 'string' },
      body: { type: 'string' },
      title: { type: 'string' },
      department: { type: 'string' },
      reader: { type: 'string', multiple: true },
      public: { type: 'boolean' },
      source: { type: 'string', multiple: true },
    },
    optionHelp: [
      ['--file <path>', 'Read the new body from a file'],
      ['--body <text>', 'Or give it inline'],
      ['--title <title>', 'A new title'],
      ['--department <id>', 'Move it to a department, or "none"'],
      ['--reader <who>', 'Replace who may read it; repeat for more'],
      ['--public', 'Open it to the whole company'],
      ['--source <ref>', 'A page, question, work item or message it draws on; repeat for more'],
    ],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const values = ctx.values as Record<string, unknown>;
      const readers = values.reader as string[] | undefined;
      const sources = values.source as string[] | undefined;
      const department = values.department as string | undefined;
      const title = values.title as string | undefined;
      if (readers && values.public === true) {
        throw new UsageError('Give --reader or --public, not both');
      }
      const body = await pageBody(ctx);
      const { client } = await discover(ctx.home);
      // Name the revision just read, so a change made meanwhile is not overwritten.
      const page = await client.page(slug, ref);
      const { data } = await client.revisePage(slug, page.id, {
        base: page.revision,
        ...(body === undefined ? {} : { body }),
        ...(title ? { title } : {}),
        ...(department ? { department: department === 'none' ? null : department } : {}),
        ...(readers ? { acl: { read: readers } } : values.public === true ? { acl: null } : {}),
        ...(sources ? { sources } : {}),
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Updated ${data.path} to version ${data.version}`);
      return 0;
    },
  },
  {
    name: ['wiki', 'archive'],
    args: ['<slug>', '<page>', '<reason>'],
    summary: 'Archive a wiki page: it leaves search and the wiki folder but stays in the history',
    run: async (ctx) => {
      const [slug, ref, reason] = ctx.args as [string, string, string];
      const { client } = await discover(ctx.home);
      const { data } = await client.archivePage(slug, ref, { reason });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Archived ${data.path}`);
      return 0;
    },
  },
  {
    name: ['wiki', 'review'],
    args: ['<slug>', '<page>'],
    summary: 'Confirm a wiki page is current, clearing a stale mark, or mark it superseded',
    options: { 'superseded-by': { type: 'string' }, note: { type: 'string' } },
    optionHelp: [
      ['--superseded-by <page>', 'The page that replaces it: an id, id prefix or path'],
      ['--note <text>', 'What you checked'],
    ],
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const values = ctx.values as Record<string, unknown>;
      const by = values['superseded-by'] as string | undefined;
      const note = values.note as string | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.reviewPage(slug, ref, {
        verdict: by ? 'superseded' : 'current',
        ...(by ? { supersededBy: by } : {}),
        ...(note ? { note } : {}),
      });
      if (ctx.json) ctx.print(data);
      else if (data.supersededBy) {
        const replacement = await client.page(slug, data.supersededBy);
        ctx.out(`Marked ${data.path} superseded by ${replacement.path}`);
      } else ctx.out(`Confirmed ${data.path} is current`);
      return 0;
    },
  },
  {
    name: ['wiki', 'reject'],
    args: ['<slug>', '<candidate>', '<reason>'],
    summary: 'Reject a knowledge candidate, so it never becomes a page',
    run: async (ctx) => {
      const [slug, candidate, reason] = ctx.args as [string, string, string];
      const { client } = await discover(ctx.home);
      const { data } = await client.rejectCandidates(slug, { candidates: [candidate], reason });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Rejected ${data.map((c) => c.id).join(', ')}`);
      return 0;
    },
  },
  {
    name: ['wiki', 'candidates'],
    args: ['<slug>'],
    summary: 'List knowledge candidates: proposed pages and answered questions',
    options: { status: { type: 'string' } },
    optionHelp: [['--status <status>', 'pending (the default), promoted, rejected or all']],
    run: async (ctx) => {
      const status = ctx.values.status as string | undefined;
      const { client } = await discover(ctx.home);
      const candidates = await client.candidates(ctx.args[0] as string, status ? { status } : {});
      if (ctx.json) ctx.print(candidates);
      else if (candidates.length === 0)
        ctx.out(status && status !== 'pending' ? 'No candidates' : 'No pending candidates');
      else ctx.out(candidateRows(candidates));
      return 0;
    },
  },
  {
    name: ['question', 'list'],
    args: ['<slug>'],
    summary: "List a company's questions: open ones by default",
    options: { status: { type: 'string' }, board: { type: 'boolean' } },
    optionHelp: [
      ['--status <status>', 'open (the default), answered or all'],
      [
        '--board',
        "Only the Board's queue: questions nobody else could take, or nobody answered in time",
      ],
    ],
    run: async (ctx) => {
      const status = ctx.values.status as string | undefined;
      const board = ctx.values.board === true;
      const { client } = await discover(ctx.home);
      const questions = await client.questions(ctx.args[0] as string, {
        ...(status ? { status } : {}),
        ...(board ? { board } : {}),
      });
      if (ctx.json) ctx.print(questions);
      else if (questions.length === 0)
        ctx.out(
          board
            ? 'No questions are waiting for the Board'
            : status && status !== 'open'
              ? 'No questions'
              : 'No open questions',
        );
      else ctx.out(questionRows(questions));
      return 0;
    },
  },
  {
    name: ['question', 'show'],
    args: ['<slug>', '<question>'],
    summary: 'Show a question and its answer, by id or id prefix',
    run: async (ctx) => {
      const [slug, ref] = ctx.args as [string, string];
      const { client } = await discover(ctx.home);
      const question = await client.question(slug, ref);
      if (ctx.json) ctx.print(question);
      else ctx.out(questionCard(question));
      return 0;
    },
  },
  {
    name: ['question', 'answer'],
    args: ['<slug>', '<question>', '<answer>'],
    summary: 'Answer a question as the Board; its asker is woken with the answer',
    options: { cite: { type: 'string', multiple: true } },
    optionHelp: [
      ['--cite <ref>', 'A page, question, work item or message it relies on; repeat for more'],
    ],
    run: async (ctx) => {
      const [slug, ref, body] = ctx.args as [string, string, string];
      const citations = (ctx.values as Record<string, unknown>).cite as string[] | undefined;
      const { client } = await discover(ctx.home);
      const { data } = await client.answerQuestion(slug, ref, {
        body,
        ...(citations ? { citations } : {}),
      });
      if (ctx.json) ctx.print(data);
      else ctx.out(`Answered ${data.id}; ${data.asker.name} will be told`);
      return 0;
    },
  },
  {
    name: ['search'],
    args: ['<slug>', '<query>'],
    summary: "Search a company's wiki, answered questions, work and recent messages",
    options: { limit: { type: 'string' }, as: { type: 'string' } },
    optionHelp: [
      [
        '--limit <n>',
        `Results to show, 1-${SEARCH_RESULTS_MAX} (default ${SEARCH_RESULTS_DEFAULT})`,
      ],
      ['--as <agent>', 'Search only what this agent may see'],
    ],
    run: async (ctx) => {
      const [slug, query] = ctx.args as [string, string];
      const limit = integerOption(ctx.values.limit, 'limit', undefined);
      const as = ctx.values.as as string | undefined;
      const { client } = await discover(ctx.home);
      const results = await client.search(slug, query, {
        ...(limit === undefined ? {} : { limit }),
        ...(as ? { as } : {}),
      });
      const viewer = results.viewer.id === 'board' ? '' : ` that ${results.viewer.name} may see`;
      if (ctx.json) ctx.print(results);
      else if (results.hits.length === 0) ctx.out(`Nothing found for "${results.query}"${viewer}`);
      else ctx.out(searchLines(results));
      return 0;
    },
  },
  {
    name: ['events'],
    args: ['<slug>'],
    summary: "Print a company's event log",
    options: {
      after: { type: 'string' },
      limit: { type: 'string' },
      follow: { type: 'boolean', short: 'f' },
    },
    optionHelp: [
      ['--after <seq>', 'Start after this position (default 0)'],
      ['--limit <n>', 'Events per page, 1-500 (default 100)'],
      ['-f, --follow', 'Keep streaming new events until interrupted'],
    ],
    run: events,
  },
];

const GROUPS = new Set(COMMANDS.filter((c) => c.name.length > 1).map((c) => c.name[0]));

/** Runs the CLI. Returns the process exit code: 0 success, 1 failure, 2 usage error. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const err = (text: string) => io.stderr(`${text}\n`);
  let command: Command | undefined;
  try {
    const loose = parseArgs({
      args: [...argv],
      options: allOptions(),
      allowPositionals: true,
      strict: false,
    });
    if (loose.values.version) {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    const words = loose.positionals[0] === 'help' ? loose.positionals.slice(1) : loose.positionals;
    command = findCommand(words);
    if (!command) {
      if (words.length === 0 || loose.positionals[0] === 'help' || loose.values.help) {
        io.stdout(`${usage(words[0])}\n`);
        return 0;
      }
      throw new UsageError(
        GROUPS.has(words[0] as string) && words.length === 1
          ? `Missing a ${words[0]} command`
          : `Unknown command: ${words.join(' ')}`,
      );
    }
    if (loose.values.help || loose.positionals[0] === 'help') {
      io.stdout(`${commandHelp(command)}\n`);
      return 0;
    }

    const parsed = parseArgs({
      args: [...argv],
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: true,
      strict: true,
    });
    const args = parsed.positionals.slice(command.name.length);
    if (args.length !== command.args.length) {
      throw new UsageError(
        args.length < command.args.length
          ? `Missing ${command.args.slice(args.length).join(' ')}`
          : `Unexpected argument: ${args[command.args.length]}`,
        command,
      );
    }
    const values = parsed.values as Values;
    const json = values.json === true;
    const context: Context = {
      args,
      values,
      home: resolveHome(values.home as string | undefined, io.env),
      json,
      io,
      out: (text) => io.stdout(`${text}\n`),
      print: (data) => io.stdout(`${JSON.stringify(data, null, 2)}\n`),
    };
    return await command.run(context);
  } catch (error) {
    if (error instanceof UsageError) {
      err(`error: ${error.message}`);
      err(
        error.command || command
          ? `\n${commandHelp((error.command ?? command) as Command)}`
          : `\n${usage()}`,
      );
      return 2;
    }
    if (isParseArgsError(error)) {
      err(`error: ${(error as Error).message}`);
      if (command) err(`\n${commandHelp(command)}`);
      return 2;
    }
    if (error instanceof ApiRequestError) {
      err(`error: ${error.message}`);
      const issues = error.details?.issues;
      if (Array.isArray(issues)) {
        for (const issue of issues as { path: string; message: string }[]) {
          err(`  ${issue.path || '(body)'}: ${issue.message}`);
        }
      }
      return 1;
    }
    if (error instanceof DaemonNotRunningError || error instanceof DaemonUnreachableError) {
      err(`error: ${error.message}`);
      return 1;
    }
    err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function daemonStart(ctx: Context): Promise<number> {
  const running = await runningDaemon(ctx.home);
  if (running) {
    if (ctx.json) ctx.print({ running: true, started: false, ...running });
    else ctx.out(`The daemon is already running at ${running.url} (pid ${running.pid})`);
    return 0;
  }
  const v = ctx.values as Record<string, string | undefined>;
  if (v['log-level'] && !['debug', 'info', 'warn', 'error'].includes(v['log-level'])) {
    throw new UsageError('--log-level must be debug, info, warn or error');
  }
  const args = ['--home', ctx.home];
  for (const name of ['port', 'office-name', 'templates', 'log-level']) {
    if (v[name] !== undefined) args.push(`--${name}`, v[name] as string);
  }
  if (ctx.values['no-git']) args.push('--no-git');
  if (ctx.values['no-agents']) args.push('--no-agents');
  const spawn = ctx.io.spawnDaemon ?? spawnDaemon;

  if (!ctx.values.detach) {
    const child = spawn(args, { detached: false });
    const code = await child.exited;
    return code ?? 1;
  }

  const logFile = join(ctx.home, 'daemon.log');
  await mkdir(ctx.home, { recursive: true, mode: 0o700 });
  const child = spawn(args, { detached: true, logFile });
  child.unref();
  let exitCode: number | null | undefined;
  void child.exited.then((code) => {
    exitCode = code;
  });
  const started = await waitFor(async () => {
    if (exitCode !== undefined) return 'exited';
    const info = await readDaemonInfo(ctx.home);
    if (!info || info.pid !== child.pid) return undefined;
    return (await healthy(ctx.home)) ? info : undefined;
  }, ctx.io.waitMs ?? 15_000);
  if (started === undefined || started === 'exited') {
    ctx.io.stderr(
      `error: the daemon ${started === 'exited' ? `exited (code ${exitCode})` : 'did not start in time'}; see ${logFile}\n`,
    );
    return 1;
  }
  if (ctx.json)
    ctx.print({
      running: true,
      started: true,
      pid: started.pid,
      url: started.url,
      office: started.office,
    });
  else ctx.out(`Daemon started at ${started.url} (pid ${started.pid}); logging to ${logFile}`);
  return 0;
}

async function daemonStatus(ctx: Context): Promise<number> {
  const info = await readDaemonInfo(ctx.home);
  if (!info || !isAlive(info.pid)) {
    if (ctx.json) ctx.print({ running: false });
    else ctx.out('The daemon is not running');
    return 1;
  }
  const { client } = await discover(ctx.home);
  let health: Awaited<ReturnType<DaemonClient['health']>>;
  try {
    health = await client.health();
  } catch {
    if (ctx.json) ctx.print({ running: true, responding: false, pid: info.pid, url: info.url });
    else ctx.out(`The daemon (pid ${info.pid}) is not responding at ${info.url}`);
    return 1;
  }
  if (ctx.json) {
    ctx.print({
      running: true,
      responding: true,
      pid: info.pid,
      url: info.url,
      office: health.office,
      version: health.version,
      startedAt: info.startedAt,
    });
  } else {
    ctx.out(
      [
        `The daemon is running at ${info.url}`,
        fields([
          ['pid', String(info.pid)],
          ['office', health.office],
          ['version', health.version],
          ['started', info.startedAt],
        ]),
      ].join('\n'),
    );
  }
  return 0;
}

async function daemonStop(ctx: Context): Promise<number> {
  const info = await readDaemonInfo(ctx.home);
  if (!info || !isAlive(info.pid)) {
    if (ctx.json) ctx.print({ running: false, stopped: false });
    else ctx.out('The daemon is not running');
    return 0;
  }
  const { client } = await discover(ctx.home);
  await client.shutdown();
  const stopped = await waitFor(async () => {
    const current = await readDaemonInfo(ctx.home);
    return current?.token !== info.token || !isAlive(info.pid) ? true : undefined;
  }, ctx.io.waitMs ?? 15_000);
  if (!stopped) {
    ctx.io.stderr(`error: the daemon (pid ${info.pid}) did not stop in time\n`);
    return 1;
  }
  if (ctx.json) ctx.print({ running: false, stopped: true });
  else ctx.out('Daemon stopped');
  return 0;
}

async function events(ctx: Context): Promise<number> {
  const slug = ctx.args[0] as string;
  const after = integerOption(ctx.values.after, 'after', 0) ?? 0;
  const limit = integerOption(ctx.values.limit, 'limit', undefined);
  const { client } = await discover(ctx.home);
  const print = (records: readonly EventRecord[]) => {
    for (const record of records) ctx.out(ctx.json ? JSON.stringify(record) : eventLine(record));
  };

  if (!ctx.values.follow) {
    const page = await client.events(slug, { after, ...(limit === undefined ? {} : { limit }) });
    if (ctx.json) ctx.print(page);
    else if (page.data.length === 0) ctx.out('No events');
    else {
      print(page.data);
      if (limit !== undefined && page.data.length === limit) {
        ctx.out(`(more: --after ${page.next})`);
      }
    }
    return 0;
  }

  // Make sure the company exists so a typo fails fast with a clear message.
  await client.company(slug);
  await client.follow(slug, {
    after,
    ...(ctx.io.signal ? { signal: ctx.io.signal } : {}),
    onMessage: (message) => {
      if (message.type === 'events') print(message.events);
      else if (message.type === 'error') throw new Error(message.error.message);
    },
  });
  return 0;
}

/** `config.yaml` in the home: its text, and what it says. */
async function readInstallConfig(
  home: string,
): Promise<{ path: string; text: string; config: InstallConfig }> {
  const path = join(home, INSTALL_CONFIG_FILE);
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const parsed = parseInstallConfig(text);
  if (!parsed.ok) throw new Error(`${path} is invalid: ${parsed.reason}. Fix it first.`);
  return { path, text: text.trim() === '' ? 'schema: 1\n' : text, config: parsed.value };
}

async function writeInstallConfig(home: string, path: string, text: string): Promise<void> {
  const parsed = parseInstallConfig(text);
  if (!parsed.ok) throw new Error(parsed.reason);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(path, text);
}

/** Asks a running daemon to load `config.yaml` again; undefined if none is running. */
async function reloadProviders(home: string): Promise<ProvidersResponse | undefined> {
  if (!(await runningDaemon(home))) return undefined;
  const { client } = await discover(home);
  return client.reloadProviders();
}

/** What the daemon says after a change to `config.yaml`. */
function reloadLines(
  reloaded: ProvidersResponse | undefined,
  id: string,
  keyEnv?: string,
): string[] {
  if (!reloaded) {
    return [
      'The daemon loads it when it starts.',
      ...(keyEnv ? [`Set ${keyEnv} in the environment you start the daemon from.`] : []),
    ];
  }
  if (reloaded.problem) return [`The daemon could not load the file: ${reloaded.problem}`];
  const info = reloaded.data.find((p) => p.id === id);
  if (info && !info.keySet) {
    return [
      `The daemon loaded it, but ${info.apiKeyEnv} is not set in its environment: set it and restart the daemon.`,
    ];
  }
  return [info ? 'The daemon loaded it.' : 'The daemon has dropped it.'];
}

async function providerAdd(ctx: Context): Promise<number> {
  const id = ctx.args[0] as string;
  const v = ctx.values as {
    'base-url'?: string;
    'api-key-env'?: string;
    'requests-per-minute'?: string;
  };
  if (!v['base-url']) throw new UsageError('Missing --base-url <url>');
  const rpm = integerOption(v['requests-per-minute'], 'requests-per-minute', undefined);
  const entry = {
    kind: 'openai-compatible',
    base_url: v['base-url'],
    ...(v['api-key-env'] ? { api_key_env: v['api-key-env'] } : {}),
    ...(rpm !== undefined ? { requests_per_minute: rpm } : {}),
  };
  const { path, text, config } = await readInstallConfig(ctx.home);
  const existed = config.providers[id] !== undefined;
  try {
    await writeInstallConfig(ctx.home, path, setYamlIn(text, ['providers', id], entry));
  } catch (error) {
    throw new Error(`Cannot add provider "${id}": ${(error as Error).message}`);
  }
  const reloaded = await reloadProviders(ctx.home);
  if (ctx.json) {
    ctx.print({ id, ...entry, added: !existed, daemon: reloaded ?? null });
    return 0;
  }
  ctx.out(
    [
      `${existed ? 'Updated' : 'Added'} provider ${id} (${entry.base_url}) in ${path}`,
      ...reloadLines(reloaded, id, entry.api_key_env),
      `Try it with: directorate provider test ${id} --model <model>`,
    ].join('\n'),
  );
  return 0;
}

async function providerList(ctx: Context): Promise<number> {
  let providers: ProviderInfo[];
  let note: string | null = null;
  if (await runningDaemon(ctx.home)) {
    const { client } = await discover(ctx.home);
    const listed = await client.providers();
    providers = listed.data;
    if (listed.problem)
      note = `The daemon could not load config.yaml as it is now: ${listed.problem}`;
  } else {
    const { config } = await readInstallConfig(ctx.home);
    providers = [
      {
        id: 'mock',
        kind: 'built-in',
        baseUrl: null,
        apiKeyEnv: null,
        keySet: true,
        requestsPerMinute: null,
      },
      ...Object.entries(config.providers).map(([id, p]) => ({
        id,
        kind: p.kind,
        baseUrl: p.base_url,
        apiKeyEnv: p.api_key_env ?? null,
        keySet: !p.api_key_env || Boolean(ctx.io.env[p.api_key_env]?.trim()),
        requestsPerMinute: p.requests_per_minute ?? null,
      })),
    ];
    note = 'The daemon is not running: this is config.yaml, with keys checked in this shell.';
  }
  if (ctx.json) {
    ctx.print(providers);
    return 0;
  }
  const rows = providers.map((p) => [
    p.id,
    p.kind,
    p.baseUrl ?? '(offline demo)',
    p.apiKeyEnv ? `${p.apiKeyEnv} (${p.keySet ? 'set' : 'not set'})` : '-',
    p.requestsPerMinute === null ? '-' : String(p.requestsPerMinute),
  ]);
  ctx.out(
    [
      table(['id', 'kind', 'base url', 'api key', 'per minute'], rows),
      ...(note ? ['', note] : []),
    ].join('\n'),
  );
  return 0;
}

async function providerRemove(ctx: Context): Promise<number> {
  const id = ctx.args[0] as string;
  const { path, text, config } = await readInstallConfig(ctx.home);
  if (config.providers[id] === undefined) {
    throw new Error(
      id === 'mock' ? 'The mock provider is built in' : `There is no provider "${id}" in ${path}`,
    );
  }
  const last = Object.keys(config.providers).length === 1;
  await writeInstallConfig(
    ctx.home,
    path,
    setYamlIn(text, last ? ['providers'] : ['providers', id], undefined),
  );
  const reloaded = await reloadProviders(ctx.home);
  if (ctx.json) ctx.print({ id, removed: true, daemon: reloaded ?? null });
  else
    ctx.out(
      [
        `Removed provider ${id} from ${path}`,
        ...(reloaded ? reloadLines(reloaded, id) : []),
        'Agents whose model it served fail their wakes until they get another model.',
      ].join('\n'),
    );
  return 0;
}

async function providerTest(ctx: Context): Promise<number> {
  const id = ctx.args[0] as string;
  const model = ctx.values.model as string | undefined;
  if (!model) throw new UsageError('Missing --model <model>');
  const { client } = await discover(ctx.home);
  const result = await client.testProvider(id, { model });
  if (ctx.json) ctx.print(result);
  else if (result.ok) {
    const retried = result.attempts > 1 ? `, after ${result.attempts} attempts` : '';
    ctx.out(
      [
        `${result.model} answered in ${result.latencyMs.toLocaleString('en-US')} ms${retried}: ${JSON.stringify(result.answer)}`,
        `It used ${result.inputTokens} input and ${result.outputTokens} output tokens.`,
      ].join('\n'),
    );
  } else ctx.io.stderr(`error: ${result.model} failed: ${result.reason}\n`);
  return result.ok ? 0 : 1;
}

async function companyModel(ctx: Context): Promise<number> {
  const [slug, model] = ctx.args as [string, string];
  const { tier, agent } = ctx.values as { tier?: string; agent?: string };
  if (tier !== undefined && !(MODEL_TIERS as readonly string[]).includes(tier)) {
    throw new UsageError(`--tier must be one of: ${MODEL_TIERS.join(', ')}`);
  }
  if (tier !== undefined && agent !== undefined)
    throw new UsageError('Give --tier or --agent, not both');
  const { client } = await discover(ctx.home);
  const { data, changed } = await client.setModel(slug, {
    model,
    ...(tier ? { tier: tier as ModelTier } : {}),
    ...(agent ? { agent } : {}),
  });
  if (ctx.json) {
    ctx.print({ ...data, changed });
    return 0;
  }
  const handle = agent?.replace(/^@/, '');
  const subject = agent
    ? `@${data.agents.find((a) => a.handle === handle || a.id === agent)?.handle ?? handle}`
    : tier
      ? `The ${tier}`
      : `${data.name}'s agents`;
  const verb = agent
    ? changed
      ? 'now uses'
      : 'already used'
    : changed
      ? 'now use'
      : 'already used';
  const lines = [`${subject} ${verb} ${model}`];
  if (!agent) {
    const own = data.agents.filter((a) => a.status !== 'archived' && a.model !== model);
    if (own.length > 0 && !tier) {
      lines.push(
        `Keeping their own model: ${own.map((a) => `@${a.handle} (${a.model})`).join(', ')}`,
      );
    }
  }
  ctx.out(lines.join('\n'));
  return 0;
}

async function runningDaemon(home: string) {
  const info = await readDaemonInfo(home);
  if (!info || !isAlive(info.pid) || !(await healthy(home))) return undefined;
  return { pid: info.pid, url: info.url, office: info.office };
}

async function healthy(home: string): Promise<boolean> {
  try {
    const { client } = await discover(home);
    await client.health();
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A page body from `--file` or `--body`, if either was given. */
async function pageBody(ctx: Context): Promise<string | undefined> {
  const body = ctx.values.body as string | undefined;
  const file = ctx.values.file as string | undefined;
  if (body !== undefined && file !== undefined) {
    throw new UsageError('Give --body or --file, not both');
  }
  return file === undefined ? body : readFile(file, 'utf8');
}

/** A token amount such as 500000, 500k or 5m, or `none` for no cap. */
function tokenAmount(value: string): number | null {
  if (value === 'none') return null;
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(value.replaceAll(',', '').replaceAll('_', ''));
  const scale = { '': 1, k: 1_000, m: 1_000_000 }[(match?.[2] ?? '').toLowerCase()] ?? 1;
  const tokens = match ? Math.round(Number(match[1]) * scale) : Number.NaN;
  if (!Number.isSafeInteger(tokens) || tokens < 1) {
    throw new UsageError('Tokens must be a positive number such as 500000, 500k or 5m, or none');
  }
  return tokens;
}

/** A share of a cap, between 0 and 1, or a percentage such as 80%. */
function shareOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  const share = text.endsWith('%') ? Number(text.slice(0, -1)) / 100 : Number(text);
  if (!Number.isFinite(share) || share <= 0 || share > 1) {
    throw new UsageError(`--${name} must be a share such as 0.8 or 80%`);
  }
  return share;
}

function integerOption(
  value: unknown,
  name: string,
  fallback: number | undefined,
): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new UsageError(`--${name} must be a whole number`);
  }
  return Number(value);
}

function findCommand(words: readonly string[]): Command | undefined {
  return COMMANDS.filter((c) => c.name.every((part, i) => words[i] === part)).sort(
    (a, b) => b.name.length - a.name.length,
  )[0];
}

function allOptions(): Options {
  return Object.assign({}, GLOBAL_OPTIONS, ...COMMANDS.map((c) => c.options ?? {}));
}

function isParseArgsError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS');
}

function firstSentence(text: string): string {
  const match = /^.*?[.!?](?=\s|$)/.exec(text);
  return match ? match[0] : text;
}

function usage(group?: string): string {
  const shown = COMMANDS.filter((c) => !group || !GROUPS.has(group) || c.name[0] === group);
  return [
    'Usage: directorate <command> [options]',
    '',
    'Commands:',
    fields(
      shown.map((c) => [[...c.name, ...c.args].join(' '), c.summary]),
      '  ',
    ),
    '',
    'Global options:',
    fields(GLOBAL_HELP),
    '',
    'Run "directorate <command> --help" for details.',
  ].join('\n');
}

function commandHelp(command: Command): string {
  const lines = [
    `Usage: directorate ${[...command.name, ...command.args].join(' ')} [options]`,
    '',
    command.summary,
  ];
  if (command.optionHelp?.length) lines.push('', 'Options:', fields(command.optionHelp));
  lines.push('', 'Global options:', fields(GLOBAL_HELP));
  return lines.join('\n');
}

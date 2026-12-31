import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, fileContent } from '@directorate/core';
import { type RunningDaemon, silentLogger, startDaemon } from '@directorate/daemon';
import {
  type AgentDetail,
  type AgentsPage,
  type CompanyDetail,
  EVENT_TYPES,
  type EventsPage,
  type GoalDetail,
  type JsonValue,
  MESH_PROTOCOL,
  type MessageInfo,
  newId,
} from '@directorate/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CliIo, run } from './cli.js';
import { DaemonClient } from './client.js';
import { adoptionLines, agentCard, budgetRows, meshLines } from './format.js';
import type { SpawnDaemon } from './spawn.js';

let home: string;
let daemon: RunningDaemon | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'directorate-cli-'));
});

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  await rm(home, { recursive: true, force: true });
});

async function startInProcess(): Promise<RunningDaemon> {
  daemon = await startDaemon({
    home,
    port: 0,
    logger: silentLogger,
    officeName: 'Test Office',
    git: false,
    agents: false,
  });
  return daemon;
}

interface Run {
  code: Promise<number>;
  stdout: () => string;
  stderr: () => string;
}

function start(args: string[], io: Partial<CliIo> = {}): Run {
  let stdout = '';
  let stderr = '';
  const code = run([...args, '--home', home], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: {},
    ...io,
  });
  return { code, stdout: () => stdout, stderr: () => stderr };
}

async function cli(args: string[], io: Partial<CliIo> = {}) {
  const r = start(args, io);
  return { code: await r.code, stdout: r.stdout(), stderr: r.stderr() };
}

async function eventually(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('usage', () => {
  it('prints help and the version', async () => {
    const help = await cli([]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage: directorate <command>');
    expect(help.stdout).toContain('company create <name>');

    const command = await cli(['company', 'create', '--help']);
    expect(command.stdout).toContain('Usage: directorate company create <name> [options]');
    expect(command.stdout).toContain('--template <id>');

    expect((await cli(['help', 'events'])).stdout).toContain('--follow');
    expect((await cli(['--version'])).stdout).toBe('0.0.0\n');
  });

  it('rejects unknown commands, options and missing arguments with exit code 2', async () => {
    const unknown = await cli(['frobnicate']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('Unknown command: frobnicate');
    expect((await cli(['company'])).stderr).toContain('Missing a company command');
    expect((await cli(['company', 'create'])).stderr).toContain('Missing <name>');
    expect((await cli(['company', 'list', 'extra'])).stderr).toContain(
      'Unexpected argument: extra',
    );
    const option = await cli(['company', 'list', '--bogus']);
    expect(option.code).toBe(2);
    expect(option.stderr).toContain("Unknown option '--bogus'");
    expect((await cli(['company', 'autonomy', 'acme', 'reckless'])).code).toBe(2);
  });

  it('explains how to start the daemon when it is not running', async () => {
    const result = await cli(['company', 'list']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('directorate daemon start');
  });
});

describe('daemon commands', () => {
  it('reports status', async () => {
    expect(await cli(['daemon', 'status'])).toMatchObject({
      code: 1,
      stdout: 'The daemon is not running\n',
    });
    const running = await startInProcess();
    const status = await cli(['daemon', 'status']);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`The daemon is running at ${running.url}`);
    const json = JSON.parse((await cli(['daemon', 'status', '--json'])).stdout) as Record<
      string,
      unknown
    >;
    expect(json).toMatchObject({
      running: true,
      responding: true,
      office: running.office.keys.officeId,
    });
  });

  it('stops a running daemon through the API', async () => {
    const running = await startInProcess();
    const stopped = await cli(['daemon', 'stop']);
    expect(stopped).toMatchObject({ code: 0, stdout: 'Daemon stopped\n' });
    await running.closed;
    expect((await cli(['daemon', 'stop'])).stdout).toBe('The daemon is not running\n');
  });

  it('starts a detached daemon and waits until it answers', async () => {
    await rm(home, { recursive: true, force: true });
    const spawned: { args: readonly string[]; detached: boolean; logFile?: string }[] = [];
    const spawnDaemon: SpawnDaemon = (args, options) => {
      spawned.push({ args, ...options });
      // The log file goes in the home, so it must exist before the daemon starts.
      expect(existsSync(home)).toBe(true);
      // Stands in for the child process: the in-process daemon writes daemon.json with our pid.
      void startInProcess();
      return { pid: process.pid, exited: new Promise(() => {}), unref() {} };
    };
    const result = await cli(
      ['daemon', 'start', '--detach', '--port', '0', '--office-name', 'HQ'],
      {
        spawnDaemon,
      },
    );
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Daemon started at http:\/\/127\.0\.0\.1:\d+ \(pid \d+\)/);
    expect(spawned).toEqual([
      {
        args: ['--home', home, '--port', '0', '--office-name', 'HQ'],
        detached: true,
        logFile: join(home, 'daemon.log'),
      },
    ]);

    const again = await cli(['daemon', 'start', '--detach'], { spawnDaemon });
    expect(again.stdout).toContain('already running');
    expect(spawned).toHaveLength(1);
  });

  it('reports a daemon that exits during startup', async () => {
    const spawnDaemon: SpawnDaemon = () => ({ pid: 1, exited: Promise.resolve(3), unref() {} });
    const result = await cli(['daemon', 'start', '--detach'], { spawnDaemon, waitMs: 1000 });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('exited (code 3)');
  });

  it('runs a foreground daemon until it exits', async () => {
    const spawned: { args: readonly string[]; detached: boolean }[] = [];
    const spawnDaemon: SpawnDaemon = (args, options) => {
      spawned.push({ args, detached: options.detached });
      return { pid: 1, exited: Promise.resolve(0), unref() {} };
    };
    expect((await cli(['daemon', 'start', '--no-agents'], { spawnDaemon })).code).toBe(0);
    expect(spawned).toEqual([{ args: ['--home', home, '--no-agents'], detached: false }]);
  });
});

describe('provider commands', () => {
  const config = () => readFile(join(home, 'config.yaml'), 'utf8');

  it('adds, lists and removes providers in config.yaml without a daemon', async () => {
    const empty = await cli(['provider', 'list']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toMatch(/^mock\s+built-in\s+\(offline demo\)\s+-\s+-$/m);
    expect(empty.stdout).toContain('The daemon is not running');

    const added = await cli([
      'provider',
      'add',
      'local',
      '--base-url',
      'http://127.0.0.1:11434/v1',
      '--api-key-env',
      'TEST_LOCAL_KEY',
      '--requests-per-minute',
      '30',
    ]);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain('Added provider local (http://127.0.0.1:11434/v1) in ');
    expect(added.stdout).toContain(
      'Set TEST_LOCAL_KEY in the environment you start the daemon from',
    );
    expect(await config()).toBe(
      'schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:11434/v1\n    api_key_env: TEST_LOCAL_KEY\n    requests_per_minute: 30\n',
    );
    expect((await cli(['provider', 'list'])).stdout).toMatch(
      /^local\s+openai-compatible\s+http:\/\/127\.0\.0\.1:11434\/v1\s+TEST_LOCAL_KEY \(not set\)\s+30$/m,
    );
    expect((await cli(['provider', 'list'], { env: { TEST_LOCAL_KEY: 'sk-1' } })).stdout).toContain(
      'TEST_LOCAL_KEY (set)',
    );

    // Comments and other providers are kept; adding again updates.
    await writeFile(join(home, 'config.yaml'), `# My providers\n${await config()}`);
    const updated = await cli([
      'provider',
      'add',
      'local',
      '--base-url',
      'http://127.0.0.1:1234/v1',
    ]);
    expect(updated.stdout).toContain('Updated provider local');
    await cli(['provider', 'add', 'other', '--base-url', 'https://api.example.test/v1']);
    expect(await config()).toBe(
      '# My providers\nschema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:1234/v1\n  other:\n    kind: openai-compatible\n    base_url: https://api.example.test/v1\n',
    );

    const builtIn = await cli(['provider', 'add', 'mock', '--base-url', 'http://x.test/v1']);
    expect(builtIn).toMatchObject({ code: 1 });
    expect(builtIn.stderr).toContain(
      'Cannot add provider "mock": providers.mock: This provider is built in',
    );
    expect((await cli(['provider', 'add', 'x', '--base-url', 'ftp://x.test'])).stderr).toContain(
      'Expected an http or https URL',
    );
    expect((await cli(['provider', 'add', 'x'])).code).toBe(2);
    expect(
      (
        await cli([
          'provider',
          'add',
          'x',
          '--base-url',
          'http://x.test',
          '--requests-per-minute',
          'lots',
        ])
      ).code,
    ).toBe(2);

    expect((await cli(['provider', 'remove', 'other'])).stdout).toContain('Removed provider other');
    await cli(['provider', 'remove', 'local']);
    expect(await config()).toBe('# My providers\nschema: 1\n');
    const missing = await cli(['provider', 'remove', 'local']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('There is no provider "local"');
  });

  it('has the daemon reload providers, tests them, and sets company models', async () => {
    await startInProcess();
    const added = await cli([
      'provider',
      'add',
      'local',
      '--base-url',
      'http://127.0.0.1:9/v1',
      '--api-key-env',
      'TEST_LOCAL_KEY_UNSET',
    ]);
    expect(added.stdout).toContain(
      'The daemon loaded it, but TEST_LOCAL_KEY_UNSET is not set in its environment',
    );
    const listed = await cli(['provider', 'list']);
    expect(listed.stdout).toMatch(
      /^local\s+openai-compatible\s+\S+\s+TEST_LOCAL_KEY_UNSET \(not set\)/m,
    );
    expect(listed.stdout).not.toContain('not running');

    const tested = await cli(['provider', 'test', 'mock', '--model', 'scripted']);
    expect(tested.code).toBe(0);
    expect(tested.stdout).toMatch(/^mock\/scripted answered in [\d,]+ ms: ".+"$/m);
    const failed = await cli(['provider', 'test', 'local', '--model', 'tiny']);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toBe(
      "error: local/tiny failed: TEST_LOCAL_KEY_UNSET is not set in the daemon's environment; set it and restart the daemon\n",
    );
    expect((await cli(['provider', 'test', 'local'])).code).toBe(2);

    await cli(['company', 'create', 'Acme']);
    expect((await cli(['company', 'model', 'acme', 'local/tiny'])).stdout).toBe(
      "Acme's agents now use local/tiny\n",
    );
    expect(
      (await cli(['company', 'model', 'acme', 'mock/scripted', '--agent', 'ceo'])).stdout,
    ).toBe('@ceo now uses mock/scripted\n');
    expect((await cli(['company', 'model', 'acme', 'local/tiny'])).stdout).toBe(
      "Acme's agents already used local/tiny\nKeeping their own model: @ceo (mock/scripted)\n",
    );
    expect(
      (await cli(['company', 'model', 'acme', 'mock/scripted', '--tier', 'heads'])).stdout,
    ).toBe('The heads now use mock/scripted\n');
    expect((await cli(['company', 'model', 'acme', 'x/y', '--tier', 'interns'])).code).toBe(2);
    const unknown = await cli(['company', 'model', 'acme', 'nope/x']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('This daemon has no provider "nope"');

    expect((await cli(['provider', 'remove', 'local'])).stdout).toContain(
      'The daemon has dropped it.',
    );
  });
});

describe('company commands', () => {
  beforeEach(async () => {
    await startInProcess();
  });

  it('creates, lists and shows companies', async () => {
    expect((await cli(['company', 'list'])).stdout).toContain('No companies yet');

    const created = await cli(['company', 'create', 'Acme Studio']);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain('Created Acme Studio (acme-studio)');
    expect(created.stdout).toContain('12 agents in 6 departments');

    const list = await cli(['company', 'list']);
    expect(list.stdout.split('\n')[0]).toMatch(/^SLUG\s+NAME\s+AUTONOMY\s+OFFICES\s+EVENTS$/);
    expect(list.stdout).toMatch(/acme-studio\s+Acme Studio\s+balanced\s+1\s+48$/m);

    const show = await cli(['company', 'show', 'acme-studio']);
    expect(show.stdout).toContain('Acme Studio (acme-studio)');
    expect(show.stdout).toContain('Test Office (ofc_');
    expect(show.stdout).toMatch(/^\s+engineering\s+Engineering\s+\S+\s+\S+\s+(yes|no)$/m);
    expect(show.stdout).toMatch(/ceo\s+.+\s+1\s+-\s+board\s+/);

    const json = JSON.parse(
      (await cli(['company', 'show', 'acme-studio', '--json'])).stdout,
    ) as CompanyDetail;
    expect(json.agents).toHaveLength(12);
  });

  it('passes slug and template through and reports API errors', async () => {
    const created = JSON.parse(
      (
        await cli([
          'company',
          'create',
          'Acme',
          '--slug',
          'acme-two',
          '--template',
          'software-studio',
          '--json',
        ])
      ).stdout,
    ) as CompanyDetail;
    expect(created.slug).toBe('acme-two');

    const duplicate = await cli(['company', 'create', 'Acme', '--slug', 'acme-two']);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain('already exists');

    const invalid = await cli(['company', 'create', 'Acme', '--slug', 'Not Valid']);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain('slug: Use lowercase letters');

    const missing = await cli(['company', 'show', 'nope']);
    expect(missing).toMatchObject({ code: 1, stderr: 'error: No company "nope"\n' });
  });

  it('changes autonomy', async () => {
    await cli(['company', 'create', 'Acme']);
    expect((await cli(['company', 'autonomy', 'acme', 'supervised'])).stdout).toBe(
      'Acme autonomy is now supervised\n',
    );
    expect((await cli(['company', 'autonomy', 'acme', 'supervised'])).stdout).toBe(
      'Acme autonomy was already supervised\n',
    );
  });

  it('shows and sets budgets', async () => {
    await cli(['company', 'create', 'Acme']);
    const shown = await cli(['budget', 'show', 'acme']);
    expect(shown.stdout).toMatch(/^Budget for \d{4}-\d{2}: warn at 80% of a cap, pause at 100%$/m);
    expect(shown.stdout).toMatch(/^SCOPE\s+PERIOD\s+SPENT\s+CAP\s+USED\s+STATUS$/m);
    expect(shown.stdout).toMatch(/^Acme\s+\d{4}-\d{2}\s+0\s+5,000,000\s+0%\s+ok$/m);
    expect(shown.stdout).toMatch(/^#engineering\s+\d{4}-\d{2}\s+0\s+-\s+-\s+-$/m);

    expect((await cli(['budget', 'set', 'acme', '#engineering', '250k'])).stdout).toBe(
      '#engineering now has a cap of 250,000\n',
    );
    expect((await cli(['budget', 'set', 'acme', '#engineering', '250000'])).stdout).toBe(
      '#engineering already had a cap of 250,000\n',
    );
    expect((await cli(['budget', 'show', 'acme'])).stdout).toMatch(
      /^#engineering\s+\S+\s+0\s+250,000\s+0%\s+ok$/m,
    );
    expect((await cli(['budget', 'set', 'acme', '#engineering', 'none'])).stdout).toBe(
      '#engineering now has no cap\n',
    );
    const company = await cli(['budget', 'set', 'acme', 'company', '1.5m', '--warn-at', '50%']);
    expect(company.stdout).toBe('company now has a cap of 1,500,000\n');
    expect((await cli(['budget', 'show', 'acme'])).stdout).toContain('warn at 50% of a cap');

    expect((await cli(['budget', 'set', 'acme', 'company', 'lots'])).code).toBe(2);
    expect((await cli(['budget', 'set', 'acme', 'company', '1m', '--pause-at', '2'])).code).toBe(2);
    const refused = await cli(['budget', 'set', 'acme', '#engineering', '1', '--warn-at', '0.5']);
    expect(refused).toMatchObject({ code: 1 });
    expect(refused.stderr).toContain("set on the company's budget");
  });

  it("shows what each office spent, and this office's share while others are apart", () => {
    const row = {
      period: '2026-01',
      status: 'ok' as const,
      byOffice: [] as { office: string; name: string; spent: number }[],
      apart: null,
    };
    const lines = budgetRows({
      period: '2026-01',
      warnAt: 0.8,
      pauseAt: 1,
      scopes: [
        {
          ...row,
          scope: 'company',
          name: 'Acme',
          cap: 10_000,
          spent: 4000,
          byOffice: [
            { office: 'ofc_a', name: 'Desk', spent: 3000 },
            { office: 'ofc_b', name: 'Laptop', spent: 1000 },
          ],
          apart: { from: ['Laptop'], group: ['Desk'], share: 6000, spent: 3000, left: 3000 },
        },
        {
          ...row,
          scope: 'department:eng',
          name: '#eng',
          cap: null,
          spent: 1500,
          byOffice: [
            { office: 'ofc_a', name: 'Desk', spent: 1000 },
            { office: 'ofc_b', name: 'Laptop', spent: 500 },
          ],
        },
        { ...row, scope: 'agent:agt_1', name: '@dev', cap: 2000, spent: 300 },
      ],
    });
    expect(lines).toContain('Spent by office:\n  Acme: Desk 3,000, Laptop 1,000\n');
    expect(lines).not.toMatch(/#eng: /);
    expect(lines).toMatch(/^SCOPE\s+APART FROM\s+SHARE\s+SPENT\s+LEFT$/m);
    expect(lines).toMatch(/^Acme\s+Laptop\s+6,000\s+3,000\s+3,000$/m);
    expect(lines).not.toMatch(/^@dev\s+Laptop/m);

    const together = budgetRows({
      period: '2026-01',
      warnAt: 0.8,
      pauseAt: 1,
      scopes: [{ ...row, scope: 'company', name: 'Acme', cap: 10_000, spent: 0 }],
    });
    expect(together).not.toContain('Spent by office');
    expect(together).not.toContain('APART FROM');
  });

  it('lists templates and the office', async () => {
    const templates = await cli(['templates', 'list']);
    expect(templates.stdout).toMatch(
      /software-studio\s+0\.1\.0\s+Software Studio\s+A product studio/,
    );
    const office = await cli(['office', '--json']);
    expect(JSON.parse(office.stdout)).toMatchObject({ name: 'Test Office' });
  });

  it("lists a company's offices and syncs it", async () => {
    await cli(['company', 'create', 'Acme']);
    const list = await cli(['office', 'list', 'acme']);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(
      /^The mesh listener is off; syncs every 30s with offices it can reach\n/,
    );
    const p = MESH_PROTOCOL;
    expect(list.stdout).toMatch(
      new RegExp(`^Offices need Directorate protocol ${p}; this one speaks ${p}$`, 'm'),
    );
    expect(list.stdout).toMatch(
      /^NAME\s+ID\s+STATUS\s+PROTOCOL\s+AGENTS\s+LAST HEARD\s+LAST SYNC\s+REACHED AT$/m,
    );
    expect(list.stdout).toMatch(
      new RegExp(`^Test Office\\s+ofc_\\w+\\s+this office\\s+${p}\\s+12\\s+-\\s+-\\s+-$`, 'm'),
    );
    expect(list.stdout).toMatch(
      new RegExp(`^ {2}Test Office: ${process.platform}/${process.arch}; serves mock`, 'm'),
    );
    // Every office speaks the floor already; the Board raises it once they speak a newer one.
    expect(await cli(['board', 'floor', 'acme', String(p)])).toMatchObject({
      code: 1,
      stderr: `error: The company already needs protocol ${p}\n`,
    });
    expect(await cli(['board', 'floor', 'acme', String(p + 1)])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        new RegExp(
          `^error: Not every office speaks protocol ${p + 1} yet: Test Office \\(speaks ${p}\\)\\.`,
        ),
      ),
    });
    expect(await cli(['board', 'floor', 'acme', 'next'])).toMatchObject({ code: 2 });
    const synced = await cli(['office', 'sync', 'acme', '--json']);
    expect(JSON.parse(synced.stdout)).toMatchObject({ listening: null, relay: null });
    expect(list.stdout).not.toContain('relay');
    expect(await cli(['office', 'list', 'nope'])).toMatchObject({ code: 1 });
    // Pairing needs the mesh listener, which this daemon does not run.
    expect(await cli(['office', 'invite', 'acme'])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/^error: The mesh listener is off/),
    });
    expect(await cli(['office', 'invite', 'acme', '--ttl', 'soon'])).toMatchObject({ code: 2 });
    expect(await cli(['office', 'join', 'hello'])).toMatchObject({
      code: 1,
      stderr: 'error: This is not an invite code; they start with directorate-invite-\n',
    });
    expect(await cli(['office', 'revoke', 'acme', 'test office'])).toMatchObject({
      code: 1,
      stderr:
        'error: An office cannot revoke itself; revoke it from another office of the company\n',
    });
    expect(await cli(['office', 'revoke', 'acme', 'laptop'])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/^error: There is no enrolled office "laptop"/),
    });
  });

  it('lists the offices that can act for the Board, and keeps the last one', async () => {
    await cli(['company', 'create', 'Acme']);
    const list = await cli(['board', 'list', 'acme']);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^OFFICE\s+ID\s+STATUS\s+BOARD KEY$/m);
    expect(list.stdout).toMatch(/^Test Office \(this office\)\s+ofc_\w+\s+enrolled\s+\S{43}$/m);
    const json = JSON.parse((await cli(['board', 'list', 'acme', '--json'])).stdout);
    expect(json).toMatchObject({ keyed: true, refusal: null, waiting: [] });
    expect(await cli(['board', 'grant', 'acme', 'test office'])).toMatchObject({
      code: 1,
      stderr: 'error: Test Office can already act for the Board\n',
    });
    expect(await cli(['board', 'revoke', 'acme', 'test office'])).toMatchObject({
      code: 1,
      stderr:
        'error: Test Office is the only office that can act for the Board; grant another first\n',
    });
    expect(await cli(['board', 'grant', 'acme', 'laptop'])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/^error: There is no enrolled office "laptop"/),
    });
    expect(await cli(['board', 'adopt', 'acme'])).toMatchObject({
      code: 0,
      stdout: 'The company already has Board keys\n',
    });
    expect(await cli(['board', 'adopt', 'acme', '--confirm'])).toMatchObject({
      code: 1,
      stderr: 'error: The company already has Board keys\n',
    });
  });

  it("lists a company's unsigned Board decisions before it adopts Board keys", () => {
    const decision = (id: string, type: string) => ({
      id,
      type,
      actor: 'board',
      subject: null,
      at: '2026-01-02T03:04:05.000Z',
    });
    const lines = adoptionLines(
      {
        adopted: null,
        refusal: null,
        offices: [
          {
            office: 'ofc_a',
            name: 'Desk',
            self: true,
            count: 1,
            decisions: [decision('evt_1', 'office.enrolled')],
          },
          {
            office: 'ofc_b',
            name: 'Laptop',
            self: false,
            count: 3,
            decisions: [decision('evt_2', 'autonomy.changed'), decision('evt_3', 'file.written')],
          },
        ],
      },
      'acme',
      ['evt_2'],
    );
    expect(lines).toMatch(/^Desk \(this office\): 1 decision$/m);
    expect(lines).toMatch(/^Laptop: 3 decisions$/m);
    expect(lines).toMatch(
      /^evt_2 \(excluded\)\s+autonomy\.changed\s+board\s+-\s+2026-01-02 03:04$/m,
    );
    expect(lines).toMatch(/^and 1 more decision$/m);
    expect(lines).toContain(
      'Excluding 1 decision.\nTo adopt Board keys here: directorate board adopt acme --exclude evt_2 --confirm',
    );
  });

  it('shows an office below the protocol floor as read-only and behind, and what each can do', () => {
    const office = {
      status: 'enrolled',
      addresses: [],
      agents: 0,
      forkedAt: null,
      address: null,
      lastSynced: null,
      lastAttempt: null,
      lastError: null,
      nextAttempt: null,
      failures: 0,
      pulled: 0,
      pushed: 0,
      lastHeard: null,
      away: false,
    };
    const lines = meshLines({
      listening: null,
      advertised: [],
      syncSeconds: 30,
      protocol: 2,
      floor: 3,
      readOnly: 'This company needs Directorate protocol 3; upgrade this office',
      awayMinutes: 60,
      fallbackMinutes: 30,
      overseer: 'ofc_b',
      isolated: false,
      stranded: [],
      offices: [
        {
          ...office,
          id: 'ofc_a',
          name: 'Desk',
          self: true,
          protocol: 2,
          behind: true,
          capabilities: {
            os: 'linux',
            arch: 'x64',
            providers: ['mock', 'ollama'],
            tools: ['git', 'docker'],
            labels: { gpu: 'rtx-4090', location: 'home-lan' },
          },
        },
        {
          ...office,
          id: 'ofc_b',
          name: 'Laptop',
          self: false,
          protocol: 3,
          behind: false,
          capabilities: null,
          lastHeard: '2026-01-02T03:04:00.000Z',
        },
        {
          ...office,
          id: 'ofc_c',
          name: 'Server',
          self: false,
          protocol: 3,
          behind: false,
          capabilities: null,
          lastHeard: '2026-01-01T09:30:00.000Z',
          away: true,
        },
      ],
      relay: null,
      deferred: 0,
      conflicts: { open: 0, waitingForBoard: 0 },
      definitionProblem: null,
    });
    expect(lines).toMatch(/^Offices need Directorate protocol 3; this one speaks 2$/m);
    expect(lines).toContain(
      'This company needs Directorate protocol 3; upgrade this office. Until then it syncs, but writes nothing.',
    );
    expect(lines).toMatch(
      /^NAME\s+ID\s+STATUS\s+PROTOCOL\s+AGENTS\s+LAST HEARD\s+LAST SYNC\s+REACHED AT$/m,
    );
    expect(lines).toMatch(/^Desk\s+ofc_a\s+this office, behind\s+2\s+0\s+-\s+-\s+-$/m);
    expect(lines).toMatch(
      /^Laptop\s+ofc_b\s+enrolled\s+3\s+0\s+2026-01-02 03:04\s+never\s+no address yet$/m,
    );
    expect(lines).toMatch(/^Server\s+ofc_c\s+enrolled, away\s+3\s+0\s+2026-01-01 09:30\s+never\s/m);
    expect(lines).toContain('Server is away: no office has heard from it in 60 minutes.');
    expect(lines).toContain(
      [
        'What each office can do',
        '  Desk: linux/x64; serves mock, ollama; has git, docker; labelled gpu: rtx-4090, location: home-lan',
        '  Laptop: has not said',
        '  Server: has not said',
      ].join('\n'),
    );
    expect(lines).not.toContain('Agents that cannot work where they are');
  });

  it('lists agents that cannot work where they are, and what the Overseer will do', () => {
    const office = {
      status: 'enrolled',
      addresses: [],
      protocol: 3,
      capabilities: null,
      agents: 1,
      behind: false,
      forkedAt: null,
      address: null,
      lastSynced: null,
      lastAttempt: null,
      lastError: null,
      nextAttempt: null,
      failures: 0,
      pulled: 0,
      pushed: 0,
      lastHeard: null,
      away: false,
    };
    const agent = {
      agent: 'agt_1',
      office: 'ofc_b',
      officeName: 'Laptop',
      reason: 'away' as const,
      reasons: [],
      reportedAt: null,
      pinned: false,
      eligible: ['Desk'],
      moveTo: { office: 'ofc_a', name: 'Desk', reason: 'Desk can host it' },
      movesAt: null,
    };
    const mesh = {
      listening: null,
      advertised: [],
      syncSeconds: 30,
      protocol: 3,
      floor: 3,
      readOnly: null,
      awayMinutes: 60,
      fallbackMinutes: 30,
      overseer: 'ofc_a',
      isolated: false,
      offices: [
        { ...office, id: 'ofc_a', name: 'Desk', self: true },
        { ...office, id: 'ofc_b', name: 'Laptop', self: false, away: true },
      ],
      relay: null,
      deferred: 0,
      conflicts: { open: 0, waitingForBoard: 0 },
      definitionProblem: null,
    };
    const lines = meshLines({
      ...mesh,
      stranded: [
        { ...agent, handle: 'cto' },
        {
          ...agent,
          handle: 'cfo',
          reportedAt: '2026-01-02T03:04:00.000Z',
          movesAt: '2026-01-02T03:34:00.000Z',
        },
        { ...agent, handle: 'ios', pinned: true, moveTo: null },
        { ...agent, handle: 'ml', eligible: [], moveTo: null },
        { ...agent, handle: 'ops', officeName: 'Old', reason: 'retired', movesAt: 'now' },
        {
          ...agent,
          handle: 'qa',
          officeName: 'Server',
          reason: 'ineligible',
          reasons: ['Server does not serve ollama'],
        },
      ],
    });
    expect(lines).toContain(
      [
        'Agents that cannot work where they are (the Overseer acts at this office)',
        '  @cto: Laptop is away. The Overseer reports Laptop, then moves it to Desk 30 minutes later, unless the CEO or the Board moves it first.',
        '  @cfo: Laptop is away (reported 2026-01-02 03:04). The Overseer moves it to Desk at 2026-01-02 03:34, unless the CEO or the Board moves it first.',
        '  @ios: Laptop is away. It is pinned, so the Overseer leaves it there.',
        '  @ml: Laptop is away. No office can host it.',
        '  @ops: Old was retired. The Overseer moves it to Desk.',
        '  @qa: Server cannot host it: Server does not serve ollama. Desk can; move it there or fix Server.',
      ].join('\n'),
    );

    const alone = meshLines({
      ...mesh,
      isolated: true,
      stranded: [{ ...agent, handle: 'cto', reportedAt: '2026-01-02T03:04:00.000Z' }],
    });
    expect(alone).toContain(
      'This office hears from no other, so it cannot tell whether they went away or it did. Its Overseer reports them away but moves none of their agents.',
    );
    expect(alone).toContain(
      '  @cto: Laptop is away (reported 2026-01-02 03:04). Desk can host it.',
    );
    expect(alone).not.toContain('relay');
  });

  it('shows how it syncs through the relay, and what each office has there', () => {
    const mesh = {
      listening: null,
      advertised: [],
      syncSeconds: 30,
      protocol: 4,
      floor: 4,
      readOnly: null,
      awayMinutes: 60,
      fallbackMinutes: 30,
      overseer: null,
      isolated: true,
      stranded: [],
      offices: [],
      deferred: 0,
      conflicts: { open: 0, waitingForBoard: 0 },
      definitionProblem: null,
    };
    const relay = {
      url: 'git@github.com:me/acme-relay.git',
      lastSynced: '2026-01-02T03:04:00.000Z',
      lastAttempt: '2026-01-02T03:04:00.000Z',
      lastError: null,
      nextAttempt: '2026-01-02T03:04:30.000Z',
      failures: 0,
      took: 12,
      pushed: 40,
      lastRound: { took: 1, pushed: 3 },
      dropped: 0,
      lastCompacted: null,
      skipped: 0,
      suspect: 0,
      offices: [
        {
          id: 'ofc_a',
          name: 'Desk',
          self: true,
          bundles: 4,
          newest: '2026-01-02T03:04:00.000Z',
          stateAt: '2026-01-02T03:04:00.000Z',
        },
        { id: 'ofc_b', name: 'Laptop', self: false, bundles: 2, newest: null, stateAt: null },
      ],
    };
    const lines = meshLines({ ...mesh, relay });
    expect(lines).toContain(
      'Syncs through the relay at git@github.com:me/acme-relay.git, last at 2026-01-02 03:04; its last round took 1 entry and pushed 3 entries',
    );
    expect(lines).toMatch(/^ON THE RELAY\s+BUNDLES\s+NEWEST BUNDLE\s+STATE WRITTEN$/m);
    expect(lines).toMatch(/^Desk \(this office\)\s+4\s+2026-01-02 03:04\s+2026-01-02 03:04$/m);
    expect(lines).toMatch(/^Laptop\s+2\s+-\s+-$/m);
    expect(lines).not.toContain('skipped');
    expect(lines).not.toContain('Dropped');
    expect(
      meshLines({
        ...mesh,
        relay: { ...relay, dropped: 32, lastCompacted: '2026-01-02T03:00:00.000Z' },
      }),
    ).toContain(
      "Dropped 32 bundles every office had taken from this office's ref, last at 2026-01-02 03:00",
    );

    const failing = meshLines({
      ...mesh,
      relay: {
        ...relay,
        lastError: 'fatal: Could not read from remote repository.',
        failures: 3,
        nextAttempt: '2026-01-02T03:10:00.000Z',
        skipped: 2,
        suspect: 1,
        offices: [],
      },
    });
    expect(failing).toContain(
      [
        'Cannot sync through the relay at git@github.com:me/acme-relay.git: fatal: Could not read from remote repository.',
        '  3 rounds failed in a row; last synced at 2026-01-02 03:04, trying again at 2026-01-02 03:10',
        "2 files on the relay were skipped, 1 of them as maybe forged or tampered with; the daemon's log says which.",
      ].join('\n'),
    );
    expect(failing).not.toContain('ON THE RELAY');
    const fresh = meshLines({
      ...mesh,
      relay: { ...relay, lastSynced: null, lastRound: null, skipped: 1, offices: [] },
    });
    expect(fresh).toContain(
      [
        'Syncs through the relay at git@github.com:me/acme-relay.git; it has not synced yet',
        "1 file on the relay was skipped; the daemon's log says why.",
      ].join('\n'),
    );
  });
});

describe('agent commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('lists agents and shows one by handle or id', async () => {
    const list = await cli(['agent', 'list', 'acme']);
    expect(list.code).toBe(0);
    const lines = list.stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^HANDLE\s+NAME\s+TIER\s+DEPARTMENT\s+REPORTS TO\s+STATUS\s+MODEL$/);
    expect(lines).toHaveLength(13);
    expect(lines[1]).toMatch(/^ceo\s+.+\s+1\s+-\s+board\s+active\s+mock\/scripted$/);

    const show = await cli(['agent', 'show', 'acme', '@ceo']);
    expect(show.code).toBe(0);
    expect(show.stdout).toMatch(/^.+ \(@ceo\)$/m);
    expect(show.stdout).toMatch(/^\s+tier\s+1 \(director\)$/m);
    expect(show.stdout).toMatch(/^\s+home office\s+Test Office \(ofc_\w+\)$/m);
    expect(show.stdout).toMatch(/^\s+tools\s+.*org\.propose_hire/m);
    expect(show.stdout).toMatch(/^\s+file\s+agents\/ceo\.md$/m);
    expect(show.stdout).toMatch(/^\s+hired\s+from the template \([0-9a-f]{12}\)$/m);
    expect(show.stdout).toMatch(/^\s+activity\s+never woken$/m);
    expect(show.stdout).toMatch(/^\s+can work at\s+Test Office$/m);
    expect(show.stdout).not.toMatch(/^\s+(placement|not at)\s/m);

    const agents = JSON.parse(
      (await cli(['agent', 'list', 'acme', '--json'])).stdout,
    ) as AgentsPage;
    const id = agents.data.find((a) => a.handle === 'ceo')?.id as string;
    const byId = JSON.parse(
      (await cli(['agent', 'show', 'acme', id, '--json'])).stdout,
    ) as AgentDetail;
    expect(byId).toMatchObject({ id, handle: 'ceo', source: 'template' });

    // Where an agent with a placement block may work, and why not elsewhere.
    const card = agentCard({
      ...byId,
      placement: {
        requires: { os: 'linux', tools: ['docker'], labels: { gpu: 'rtx-4090' } },
        prefers: { labels: { location: 'lab' } },
        pin: 'Desk',
      },
      offices: [
        { id: 'ofc_a', name: 'Desk', eligible: true, reasons: [] },
        {
          id: 'ofc_b',
          name: 'Laptop',
          eligible: false,
          reasons: ['@ceo is pinned to Desk', 'Laptop is away'],
        },
        { id: 'ofc_c', name: 'Old', eligible: false, reasons: ['Old has not said what it can do'] },
      ],
    });
    expect(card).toMatch(
      /^\s+placement\s+pinned to Desk; requires linux, docker, gpu: rtx-4090; prefers location: lab$/m,
    );
    expect(card).toMatch(/^\s+can work at\s+Desk$/m);
    expect(card).toMatch(/^\s+not at\s+Laptop: @ceo is pinned to Desk; Laptop is away$/m);
    expect(card).toMatch(/^\s+not at\s+Old: Old has not said what it can do$/m);
    expect(agentCard({ ...byId, offices: [] })).toMatch(/^\s+can work at\s+no office$/m);
  });

  it('wakes an agent and shows what it did', async () => {
    await cli(['message', 'post', 'acme', '@ceo', 'Status?']);
    const woke = await cli(['agent', 'wake', 'acme', '@ceo']);
    expect(woke.stderr).toBe('');
    expect(woke.code).toBe(0);
    expect(woke.stdout).toMatch(
      /^@ceo woke and went back to sleep \(done\): 2 model calls, [\d,]+ tokens, read 1 message\.$/m,
    );
    expect(woke.stdout).toMatch(/@ceo \+ board\s+@ceo\s+This is ceo, answering with the offline/);

    const show = await cli(['agent', 'show', 'acme', 'ceo']);
    expect(show.stdout).toMatch(
      /^\s+activity\s+1 wake, 2 model calls, [\d,]+ tokens; last woke \S+ \S+ \(completed\)$/m,
    );
    expect((await cli(['agent', 'list', 'acme'])).stdout).toMatch(/^ceo\s.+\sactive\s/m);
    expect(await cli(['agent', 'wake', 'acme', 'ghost'])).toMatchObject({
      code: 1,
      stderr: 'error: No agent "ghost" in acme\n',
    });
  });

  it('reports unknown agents and companies', async () => {
    expect(await cli(['agent', 'show', 'acme', 'nobody'])).toMatchObject({
      code: 1,
      stderr: 'error: No agent "nobody" in acme\n',
    });
    expect((await cli(['agent', 'list', 'nope'])).code).toBe(1);
    expect((await cli(['agent', 'show', 'acme'])).code).toBe(2);
  });

  it('pauses, resumes and offboards agents', async () => {
    const paused = await cli([
      'agent',
      'pause',
      'acme',
      '@software-engineer',
      '--reason',
      'On leave.',
    ]);
    expect(paused).toMatchObject({ code: 0, stdout: '@software-engineer is paused\n' });
    expect((await cli(['agent', 'show', 'acme', 'software-engineer'])).stdout).toMatch(
      /^\s+paused\s+\S+ \S+: On leave\.$/m,
    );
    expect(await cli(['agent', 'pause', 'acme', 'software-engineer'])).toMatchObject({
      code: 1,
      stderr: 'error: @software-engineer is already paused\n',
    });
    expect((await cli(['agent', 'resume', 'acme', 'software-engineer'])).stdout).toBe(
      '@software-engineer is active\n',
    );
    // Moving needs another enrolled office; this company has only its founder.
    expect(await cli(['agent', 'move', 'acme', 'software-engineer', 'laptop'])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        /^error: There is no enrolled office "laptop"\. The offices are Test Office \(ofc_\w+\)\.\n$/,
      ),
    });
    expect(await cli(['agent', 'move', 'acme', 'software-engineer', 'test office'])).toMatchObject({
      code: 1,
      stderr: 'error: @software-engineer already works from that office\n',
    });

    expect(await cli(['agent', 'offboard', 'acme', 'software-engineer'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Give a handoff note with --handoff or --file'),
    });
    const offboarded = await cli([
      'agent',
      'offboard',
      'acme',
      'software-engineer',
      '--handoff',
      'See the notes.',
    ]);
    expect(offboarded).toMatchObject({
      code: 0,
      stdout: 'Offboarded @software-engineer; its open tasks went to @eng-head\n',
    });
    const agents = JSON.parse(
      (await cli(['agent', 'list', 'acme', '--json'])).stdout,
    ) as AgentsPage;
    const gone = agents.data.find((a) => a.handle === 'software-engineer');
    expect(gone?.status).toBe('archived');
    expect((await cli(['agent', 'show', 'acme', gone?.id as string])).stdout).toMatch(
      /^\s+offboarded\s+\S+ \S+, work handed to @eng-head: See the notes\.$/m,
    );
    expect(
      await cli(['agent', 'offboard', 'acme', 'eng-head', '--handoff', 'Notes.']),
    ).toMatchObject({
      code: 1,
      stderr: 'error: @eng-head heads #engineering, so it cannot be offboarded yet\n',
    });
  });

  it('hires an agent like a colleague or for a new role, and reports refused hires', async () => {
    const hired = await cli([
      'agent',
      'hire',
      'acme',
      '@engineer-2',
      '--name',
      'Second Engineer',
      '--department',
      '#engineering',
      '--reason',
      'The backlog is growing.',
      '--like',
      '@software-engineer',
    ]);
    expect(hired.stderr).toBe('');
    expect(hired.code).toBe(0);
    expect(hired.stdout).toMatch(/^Hired @engineer-2 into #engineering$/m);
    expect(hired.stdout).toMatch(/^\s+hired\s+by the Board \([0-9a-f]{12}\)$/m);
    expect(hired.stdout).toMatch(/^\s+why\s+The backlog is growing\.$/m);
    expect(hired.stdout).toMatch(/^\s+buddy\s+@software-engineer$/m);
    expect(hired.stdout).toMatch(/^\s+file\s+agents\/engineer-2\.md$/m);

    const persona = join(home, 'writer.md');
    await writeFile(persona, 'You write the docs.\n');
    const writer = JSON.parse(
      (
        await cli([
          'agent',
          'hire',
          'acme',
          'writer',
          '--name',
          'Wren Writer',
          '--department',
          'documentation',
          '--reason',
          'The docs lag behind.',
          '--role',
          'technical-writer',
          '--tool',
          'message.send',
          '--tool',
          'wiki.search',
          '--file',
          persona,
          '--json',
        ])
      ).stdout,
    ) as AgentDetail;
    expect(writer).toMatchObject({
      handle: 'writer',
      role: 'technical-writer',
      reportsTo: 'docs-head',
      tools: ['message.send', 'wiki.search'],
      persona: 'You write the docs.',
      hirer: { name: 'board' },
    });

    expect(await cli(['agent', 'hire', 'acme', 'writer-2', '--name', 'W'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--department is required'),
    });
    const base = ['--name', 'W', '--department', 'documentation', '--reason', 'R.'];
    expect(
      await cli(['agent', 'hire', 'acme', 'writer', ...base, '--like', 'software-engineer']),
    ).toMatchObject({ code: 1, stderr: 'error: The handle @writer is already taken\n' });
    expect(
      (await cli(['agent', 'hire', 'acme', 'writer-2', ...base, '--role', 'technical-writer']))
        .code,
    ).toBe(1);
  });
});

describe('messaging commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('posts, lists channels, reads them and shows inboxes', async () => {
    const posted = await cli(['message', 'post', 'acme', '#company', 'Hello @cto and @ceo']);
    expect(posted.code).toBe(0);
    expect(posted.stdout).toMatch(/^Posted [0-9a-f]{10} to #company \(mentions @cto, @ceo\)\n$/);

    const dm = JSON.parse(
      (await cli(['message', 'post', 'acme', '@ceo', 'Line one\nLine two', '--json'])).stdout,
    ) as MessageInfo;
    const reply = await cli([
      'message',
      'post',
      'acme',
      '@ceo',
      'And another thing',
      '--reply-to',
      dm.id.slice(0, 10),
    ]);
    expect(reply.stdout).toContain('to @ceo + board');

    const channels = await cli(['channel', 'list', 'acme']);
    expect(channels.stdout.split('\n')[0]).toMatch(/^CHANNEL\s+MESSAGES\s+LAST MESSAGE\s+ID$/);
    expect(channels.stdout).toMatch(/^#company\s+1\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+company$/m);
    expect(channels.stdout).toMatch(/^#engineering\s+0\s+-\s+dept:engineering$/m);
    expect(channels.stdout).toMatch(/^@ceo \+ board\s+2\s+/m);

    const read = await cli(['messages', 'acme', '@ceo']);
    const lines = read.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^[0-9a-f]{10} {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}board {2}Line one$/);
    // Continuation lines line up under the body.
    expect(lines[1]?.indexOf('Line two')).toBe(lines[0]?.indexOf('Line one'));
    expect(lines[2]).toMatch(/board {2}And another thing$/);

    const latest = await cli(['messages', 'acme', '@ceo', '--limit', '1']);
    expect(latest.stdout).toMatch(
      /^\(1 earlier messages; use --limit to see more\)\n.*And another thing\n$/,
    );
    expect((await cli(['messages', 'acme', '#qa'])).stdout).toBe('No messages in #qa\n');

    const inbox = await cli(['agent', 'inbox', 'acme', 'ceo']);
    expect(inbox.stdout).toMatch(
      /^[0-9a-f]{10}\s+\S+ \S+\s+#company\s+board\s+Hello @cto and @ceo$/m,
    );
    expect(inbox.stdout).toMatch(/@ceo \+ board\s+board\s+And another thing$/m);
    expect((await cli(['agent', 'inbox', 'acme', 'research-head'])).stdout).toMatch(/#company/);
  });

  it('reports refused messages and bad channels', async () => {
    expect(await cli(['message', 'post', 'acme', '@ghost', 'Hi'])).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/^error: There is no agent @ghost\. The agents are @ceo, /),
    });
    expect((await cli(['message', 'post', 'acme', '#company', 'Hi @nobody'])).stderr).toMatch(
      /^error: Unknown mention: @nobody\. The agents are @ceo, /,
    );
    expect((await cli(['messages', 'acme', '#nope'])).code).toBe(1);
    expect((await cli(['messages', 'acme', '#company', '--limit', 'x'])).code).toBe(2);
    expect((await cli(['message', 'post', 'acme', '#company'])).code).toBe(2);
  });
});

describe('work commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  /** Plans an initiative with one task under a goal, as the CEO and the engineering head would. */
  async function plan(goal: string) {
    const company = (daemon as RunningDaemon).companies.require('acme');
    await company.runner.idle();
    const agent = (handle: string) => company.runner.state.org.handles[handle] as `agt_${string}`;
    const write = async (handle: string, type: string, payload: { [key: string]: JsonValue }) => {
      await company.ledger.append({ type, actor: agent(handle), payload });
      await company.runner.idle();
    };
    const initiative = newId('ini');
    const task = newId('tsk');
    await write('ceo', EVENT_TYPES.initiativeCreated, {
      initiative,
      goal,
      title: 'Sign-up flow',
      scope: 'The sign-up page and API.',
      dod: ['Page and API exist'],
      owner: agent('eng-head'),
    });
    await write('eng-head', EVENT_TYPES.taskCreated, {
      task,
      initiative,
      title: 'Build the sign-up API',
      description: 'POST /signup.',
      dod: ['Returns 201'],
      assignee: agent('software-engineer'),
      kinds: ['code'],
      gates: ['qa'],
      due: null,
    });
    await write('software-engineer', EVENT_TYPES.taskSubmitted, {
      task,
      round: 1,
      summary: 'Built it.',
      result: 'POST /signup returns 201.',
    });
    expect(company.runner.state.rejected).toEqual([]);
    return { initiative, task };
  }

  it('sets goals and shows the work tree, tasks and their results', async () => {
    const set = await cli([
      'goal',
      'set',
      'acme',
      'Ship the beta',
      '--outcome',
      'Customers can sign up.',
      '--dod',
      'Sign-up works',
      '--dod',
      'Docs exist',
      '--priority',
      'high',
      '--sign-off',
    ]);
    expect(set.code).toBe(0);
    const goal = /^Set goal (gol_\w+) for @ceo: Ship the beta\n$/.exec(set.stdout)?.[1] as string;
    expect(goal).toBeDefined();

    expect((await cli(['goal', 'list', 'acme'])).stdout).toMatch(
      new RegExp(
        `^${goal}\\s+planned\\s+high\\s+0 initiatives, 0/0 tasks done\\s+Ship the beta$`,
        'm',
      ),
    );
    const { initiative, task } = await plan(goal);

    const shown = await cli(['goal', 'show', 'acme', goal.slice(0, 20)]);
    expect(shown.stdout).toContain(`Ship the beta (${goal})`);
    expect(shown.stdout).toMatch(/^ {2}sign-off\s+required$/m);
    expect(shown.stdout).toContain('  - Docs exist');
    expect(shown.stdout).toContain(
      `  ${initiative}  active  Sign-up flow (@eng-head, 0/1 tasks done)`,
    );
    expect(shown.stdout).toMatch(
      new RegExp(
        `^ {4}${task}\\s+in_review\\s+@software-engineer\\s+qa\\s+Build the sign-up API$`,
        'm',
      ),
    );
    const json = JSON.parse(
      (await cli(['goal', 'show', 'acme', goal, '--json'])).stdout,
    ) as GoalDetail;
    expect(json.initiativeList[0]?.taskList[0]?.id).toBe(task);

    const tasks = await cli(['task', 'list', 'acme', '--assignee', 'software-engineer']);
    expect(tasks.stdout.split('\n')[0]).toMatch(/^ID\s+STATUS\s+ASSIGNEE\s+GATES\s+TITLE$/);
    expect(tasks.stdout).toContain(task);
    expect((await cli(['task', 'list', 'acme', '--assignee', 'cto'])).stdout).toBe(
      'No open tasks\n',
    );
    expect((await cli(['task', 'list', 'acme', '--status', 'done'])).stdout).toBe('No tasks\n');

    const card = (await cli(['task', 'show', 'acme', task])).stdout;
    expect(card).toContain(`Build the sign-up API (${task})`);
    expect(card).toMatch(
      /^Gates \(round 1\)\n {2}GATE\s+REVIEWER\s+VERDICT\n {2}qa\s+@qa-head\s+pending$/m,
    );
    expect(card).toMatch(
      /^Result \(round 1, .+\)\n {2}Built it\.\n\n {2}POST \/signup returns 201\.$/m,
    );

    const ini = (await cli(['initiative', 'show', 'acme', initiative])).stdout;
    expect(ini).toContain(`Sign-up flow (${initiative})`);
    expect(ini).toMatch(/^ {2}auditor\s+@cto$/m);
  });

  it('cancels work and reports what the rules refuse', async () => {
    expect((await cli(['goal', 'set', 'acme', 'T', '--dod', 'D'])).code).toBe(2);
    expect((await cli(['goal', 'set', 'acme', 'T', '--outcome', 'O'])).code).toBe(2);
    expect(
      (await cli(['goal', 'set', 'acme', 'T', '--outcome', 'O', '--dod', 'D', '--priority', 'now']))
        .code,
    ).toBe(2);
    expect((await cli(['goal', 'list', 'acme'])).stdout).toMatch(/^No goals yet/);

    const set = await cli(['goal', 'set', 'acme', 'T', '--outcome', 'O', '--dod', 'D', '--json']);
    const goal = (JSON.parse(set.stdout) as GoalDetail).id;
    const { task } = await plan(goal);
    expect(await cli(['goal', 'sign-off', 'acme', goal])).toMatchObject({
      code: 1,
      stderr: 'error: The goal is active, not awaiting sign-off\n',
    });
    expect((await cli(['work', 'cancel', 'acme', task, 'Not needed.'])).stdout).toBe(
      `Cancelled task ${task}\n`,
    );
    expect((await cli(['work', 'cancel', 'acme', goal, 'Change of plans.'])).stdout).toBe(
      `Cancelled goal ${goal} and 1 open item under it\n`,
    );
    const card = (await cli(['task', 'show', 'acme', task])).stdout;
    expect(card).toMatch(/^Cancelled by board .+: Not needed\.$/m);
    expect((await cli(['goal', 'list', 'acme'])).stdout).toMatch(/\s+cancelled\s+/);
  });
});

describe('wiki commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('writes, shows, edits, lists and archives pages', async () => {
    const file = join(home, 'schedule.md');
    await writeFile(file, '# Release schedule\n\nWe release on Fridays.\n');
    const written = await cli([
      'wiki',
      'write',
      'acme',
      'Release schedule',
      '--kind',
      'faq',
      '--file',
      file,
    ]);
    expect(written).toMatchObject({ code: 0, stderr: '' });
    expect(written.stdout).toMatch(/^Published wiki\/faq\/release-schedule\.md \(pag_\w+\)\n$/);

    const shown = await cli(['wiki', 'show', 'acme', 'wiki/faq/release-schedule.md']);
    expect(shown.stdout).toMatch(/^Release schedule \(pag_\w+\)\n/);
    expect(shown.stdout).toMatch(/^ {2}readers\s+everyone$/m);
    expect(shown.stdout).toMatch(/^ {2}updated\s+\S+ \S+ by board$/m);
    expect(shown.stdout).toContain('\n\n# Release schedule\n\nWe release on Fridays.');

    const edited = await cli([
      'wiki',
      'edit',
      'acme',
      'wiki/faq/release-schedule.md',
      '--body',
      'Fridays at noon.',
      '--reader',
      '#engineering',
    ]);
    expect(edited.stdout).toBe('Updated wiki/faq/release-schedule.md to version 2\n');
    const page = JSON.parse(
      (await cli(['wiki', 'show', 'acme', 'wiki/faq/release-schedule.md', '--json'])).stdout,
    ) as { acl: unknown; body: string; id: string };
    expect(page).toMatchObject({ acl: { read: ['#engineering'] }, body: 'Fridays at noon.' });
    await cli(['wiki', 'edit', 'acme', page.id, '--public']);

    const listed = await cli(['wiki', 'list', 'acme']);
    expect(listed.stdout.split('\n')[0]).toMatch(/^PATH\s+STATUS\s+VERSION\s+TITLE$/);
    expect(listed.stdout).toMatch(
      /^wiki\/faq\/release-schedule\.md\s+published\s+3\s+Release schedule$/m,
    );
    expect((await cli(['wiki', 'candidates', 'acme'])).stdout).toBe('No pending candidates\n');

    expect((await cli(['wiki', 'archive', 'acme', page.id, 'Out of date.'])).stdout).toBe(
      'Archived wiki/faq/release-schedule.md\n',
    );
    expect((await cli(['wiki', 'list', 'acme'])).stdout).toMatch(/^No pages yet/);
    expect((await cli(['wiki', 'list', 'acme', '--status', 'all'])).stdout).toMatch(/archived/);
  });

  it('reports bad options and refused changes', async () => {
    const write = (...args: string[]) => cli(['wiki', 'write', 'acme', 'Title', ...args]);
    expect((await write('--body', 'x')).code).toBe(2);
    expect((await write('--kind', 'faq')).code).toBe(2);
    expect((await write('--kind', 'faq', '--body', 'x', '--file', 'y')).code).toBe(2);
    expect(await write('--kind', 'faq', '--body', 'x', '--department', 'sales')).toMatchObject({
      code: 1,
      stderr: 'error: There is no department "sales"\n',
    });
    await write('--kind', 'faq', '--body', 'x');
    const ref = 'wiki/faq/title.md';
    expect((await cli(['wiki', 'edit', 'acme', ref, '--reader', '@ceo', '--public'])).code).toBe(2);
    expect((await cli(['wiki', 'edit', 'acme', ref])).stderr).toBe('error: Nothing to change\n');
    expect((await cli(['wiki', 'show', 'acme', 'wiki/faq/none.md'])).code).toBe(1);
  });

  it('reviews pages and rejects candidates', async () => {
    const write = (title: string) =>
      cli(['wiki', 'write', 'acme', title, '--kind', 'faq', '--body', `${title}.`]);
    await write('Release days');
    await write('Release schedule');
    expect(
      (await cli(['wiki', 'review', 'acme', 'wiki/faq/release-schedule.md', '--note', 'Checked.']))
        .stdout,
    ).toBe('Confirmed wiki/faq/release-schedule.md is current\n');
    const superseded = await cli([
      'wiki',
      'review',
      'acme',
      'wiki/faq/release-days.md',
      '--superseded-by',
      'wiki/faq/release-schedule.md',
    ]);
    expect(superseded.stdout).toBe(
      'Marked wiki/faq/release-days.md superseded by wiki/faq/release-schedule.md\n',
    );
    expect((await cli(['wiki', 'list', 'acme'])).stdout).toMatch(
      /^wiki\/faq\/release-days\.md\s+superseded\s/m,
    );

    const company = (daemon as RunningDaemon).companies.require('acme');
    const candidate = newId('kcd');
    await company.ledger.append({
      type: EVENT_TYPES.knowledgeCandidateProposed,
      actor: company.runner.state.org.handles['software-engineer'] as `agt_${string}`,
      payload: {
        candidate,
        page: null,
        base: null,
        title: 'When we release',
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Fridays.',
        sources: [],
      },
    });
    await company.runner.idle();
    expect((await cli(['wiki', 'reject', 'acme', candidate, 'Covered already.'])).stdout).toBe(
      `Rejected ${candidate}\n`,
    );
    expect((await cli(['wiki', 'candidates', 'acme', '--status', 'rejected'])).stdout).toContain(
      candidate,
    );
    expect(await cli(['wiki', 'reject', 'acme', candidate, 'Again.'])).toMatchObject({
      code: 1,
      stderr: `error: Candidate ${candidate} is rejected\n`,
    });
    expect((await cli(['wiki', 'review', 'acme', 'wiki/faq/none.md'])).code).toBe(1);
  });
});

describe('question commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  /** Asks a question as an agent would, routed to `routedTo`. */
  async function ask(
    handle: string,
    body: string,
    routedTo: (handles: Record<string, string>) => string,
  ) {
    const company = (daemon as RunningDaemon).companies.require('acme');
    await company.runner.idle();
    const question = newId('qst');
    await company.ledger.append({
      type: EVENT_TYPES.questionAsked,
      actor: company.runner.state.org.handles[handle] as `agt_${string}`,
      payload: {
        question,
        body,
        to: { kind: 'experts' },
        kbHits: [],
        depth: 1,
        inReplyTo: null,
        routedTo: [routedTo(company.runner.state.org.handles)],
      },
    });
    await company.runner.idle();
    expect(company.runner.state.rejected).toEqual([]);
    return question;
  }

  it("lists questions, shows one, and answers those in the Board's queue", async () => {
    expect((await cli(['question', 'list', 'acme'])).stdout).toBe('No open questions\n');
    const held = await ask(
      'software-engineer',
      'Who owns the sign-up API?',
      (h) => h['eng-head'] as string,
    );
    const queued = await ask('ceo', 'What does a hotfix cost us?', () => 'board');

    const listed = await cli(['question', 'list', 'acme']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toMatch(
      new RegExp(`^${held}\\s+open\\s+@software-engineer\\s+experts\\s+@eng-head\\s+Who owns`, 'm'),
    );
    expect(listed.stdout).toMatch(
      new RegExp(`^${queued}\\s+open\\s+@ceo\\s+experts\\s+board\\s`, 'm'),
    );
    const board = await cli(['question', 'list', 'acme', '--board']);
    expect(board.stdout).toContain(queued);
    expect(board.stdout).not.toContain(held);

    const shown = await cli(['question', 'show', 'acme', queued]);
    expect(shown.stdout).toMatch(new RegExp(`^Question ${queued}\n`));
    expect(shown.stdout).toMatch(/waiting on\s+board/);
    expect(shown.stdout).toContain('\nWhat does a hotfix cost us?\n');

    const answered = await cli(['question', 'answer', 'acme', queued, 'About a day.']);
    expect(answered.stdout).toBe(`Answered ${queued}; @ceo will be told\n`);
    expect((await cli(['question', 'show', 'acme', queued])).stdout).toMatch(
      /\nAnswered by board at [^\n]+\n\nAbout a day\.\n$/,
    );
    expect((await cli(['question', 'list', 'acme', '--board'])).stdout).toBe(
      'No questions are waiting for the Board\n',
    );
    expect((await cli(['question', 'list', 'acme', '--status', 'answered'])).stdout).toMatch(
      new RegExp(`^${queued}\\s+answered\\s+@ceo\\s+experts\\s+-\\s`, 'm'),
    );
    expect(
      JSON.parse((await cli(['question', 'list', 'acme', '--status', 'all', '--json'])).stdout),
    ).toHaveLength(2);
  });

  it('reports questions it cannot find or answer', async () => {
    const queued = await ask('ceo', 'What does a hotfix cost us?', () => 'board');
    const cited = await cli(['question', 'answer', 'acme', queued, 'A day.', '--cite', 'tsk_none']);
    expect(cited.code).toBe(1);
    expect(cited.stderr).toMatch(/^error: /);
    await cli(['question', 'answer', 'acme', queued, 'A day.']);
    expect((await cli(['question', 'answer', 'acme', queued, 'Again.'])).stderr).toBe(
      'error: The question is already answered\n',
    );
    expect((await cli(['question', 'show', 'acme', 'qst_nothing'])).code).toBe(1);
    expect((await cli(['question', 'list', 'acme', '--status', 'bogus'])).code).toBe(1);
    expect((await cli(['question', 'answer', 'acme', queued])).code).toBe(2);
  });
});

describe('approval commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  /** Asks the Board for a decision as an agent would. */
  async function request(handle: string, summary: string) {
    const company = (daemon as RunningDaemon).companies.require('acme');
    await company.runner.idle();
    const approval = newId('apr');
    await company.ledger.append({
      type: EVENT_TYPES.approvalRequested,
      actor: company.runner.state.org.handles[handle] as `agt_${string}`,
      payload: {
        approval,
        tool: null,
        arguments: null,
        class: null,
        summary,
        reason: 'The build takes ten minutes.',
        reviewers: ['board'],
        rule: 'decision',
      },
    });
    await company.runner.idle();
    expect(company.runner.state.rejected).toEqual([]);
    return approval;
  }

  it('lists the approvals waiting for the Board, shows one and decides them', async () => {
    expect((await cli(['approval', 'list', 'acme'])).stdout).toBe('No pending approvals\n');
    const migrate = await request('cto', 'May we spend a week on the build?');
    const hire = await request('eng-head', 'May I hire a second engineer?');

    const listed = await cli(['approval', 'list', 'acme', '--board']);
    expect(listed.stdout).toMatch(/^ID\s+STATUS\s+FROM\s+ACTION\s+WAITING ON\s+SUMMARY$/m);
    expect(listed.stdout).toMatch(
      new RegExp(`^${migrate}\\s+pending\\s+@cto\\s+decision\\s+board\\s+May we spend`, 'm'),
    );
    expect((await cli(['company', 'show', 'acme'])).stdout).toMatch(
      /approvals\s+2 waiting for you/,
    );

    const shown = await cli(['approval', 'show', 'acme', migrate.slice(0, 22)]);
    expect(shown.stdout).toMatch(new RegExp(`^Approval ${migrate}\n`));
    expect(shown.stdout).toMatch(/action\s+a decision/);
    expect(shown.stdout).toMatch(/waiting on\s+board/);
    expect(shown.stdout).toContain(
      '\nMay we spend a week on the build?\n\nThe build takes ten minutes.',
    );

    expect(
      (await cli(['approval', 'approve', 'acme', migrate, '--note', 'One week.'])).stdout,
    ).toBe(`Approved ${migrate}; @cto will be told\n`);
    expect((await cli(['approval', 'show', 'acme', migrate])).stdout).toMatch(
      /\nApproved by board at [^\n]+\n {2}One week\.\n$/,
    );
    expect((await cli(['approval', 'deny', 'acme', hire])).stdout).toBe(
      `Denied ${hire}; @eng-head will be told\n`,
    );
    expect((await cli(['approval', 'list', 'acme'])).stdout).toBe('No pending approvals\n');
    expect((await cli(['approval', 'list', 'acme', '--status', 'denied'])).stdout).toContain(hire);
    const again = await cli(['approval', 'deny', 'acme', migrate]);
    expect(again).toMatchObject({ code: 1, stderr: 'error: The approval was already approved\n' });
    expect((await cli(['approval', 'show', 'acme', 'apr_none'])).code).toBe(1);
  });
});

describe('conflict commands', () => {
  const STANDARDS = 'departments/engineering/standards.md';

  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  /** Two changes to the first line of Engineering's standards; the second loses. */
  async function collide(): Promise<{ id: string; ours: string; theirs: string }> {
    const company = (daemon as RunningDaemon).companies.require('acme');
    await company.runner.idle();
    const original = fileContent(company.runner.state.files, STANDARDS) as string;
    const ours = original.replace(/^.*$/m, '# Our standards');
    const theirs = original.replace(/^.*$/m, '# Their standards');
    const write = (content: string) => ({
      type: EVENT_TYPES.fileWritten,
      actor: 'board' as const,
      payload: { path: STANDARDS, content, base: contentHash(original), resolves: [] },
    });
    await company.ledger.append(write(ours));
    const [lost] = await company.ledger.append(write(theirs));
    await company.runner.idle();
    expect(company.runner.state.files.conflicts).toHaveLength(1);
    return { id: lost?.id as string, ours, theirs };
  }

  it('lists conflicts, shows one with both sides and resolves it as the Board', async () => {
    expect((await cli(['conflict', 'list', 'acme'])).stdout).toBe('No open conflicts\n');
    const { id, ours, theirs } = await collide();
    const short = id.slice(0, 12);

    const listed = await cli(['conflict', 'list', 'acme']);
    expect(listed.stdout).toMatch(/^ID\s+PATH\s+STATUS\s+LOST\s+SINCE\s+REASON$/m);
    expect(listed.stdout).toMatch(
      new RegExp(`^${short}\\s+${STANDARDS}\\s+@eng-head resolves it\\s+board at Test Office`, 'm'),
    );
    expect(listed.stdout).toContain(
      'An owner has 1440 minutes before a conflict waits for you too.',
    );
    expect((await cli(['company', 'show', 'acme'])).stdout).toMatch(
      /conflicts\s+1 open, 0 waiting for you: directorate conflict list acme/,
    );

    const shown = await cli(['conflict', 'show', 'acme', short]);
    const present = contentHash(ours).slice(0, 12);
    expect(shown.stdout).toMatch(new RegExp(`^Conflict ${short} on ${STANDARDS}\n`));
    expect(shown.stdout).toMatch(/status\s+@eng-head resolves it/);
    expect(shown.stdout).toMatch(new RegExp(`present\\s+${present}`));
    expect(shown.stdout).toContain('  + # Our standards');
    expect(shown.stdout).toContain('  + # Their standards');
    expect(shown.stdout).toContain(
      `directorate conflict resolve acme ${short} --against ${present} --keep current|proposed --reason <why>`,
    );

    const usage = await cli([
      'conflict',
      'resolve',
      'acme',
      short,
      '--against',
      present,
      '--reason',
      'x',
    ]);
    expect(usage).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Give --keep current|proposed, or --file <path>'),
    });
    const stale = await cli([
      'conflict',
      'resolve',
      'acme',
      short,
      '--against',
      contentHash(theirs).slice(0, 12),
      '--keep',
      'current',
      '--reason',
      'x',
    ]);
    expect(stale).toMatchObject({
      code: 1,
      stderr: `error: ${STANDARDS} changed since you looked at it; run conflict show again\n`,
    });

    const merged = join(home, 'merged.md');
    await writeFile(merged, theirs.replace('# Their standards', '# Our standards, and theirs'));
    expect(
      (
        await cli([
          'conflict',
          'resolve',
          'acme',
          short,
          '--against',
          present,
          '--file',
          merged,
          '--reason',
          'Both say it',
        ])
      ).stdout,
    ).toBe(`Resolved ${short} on ${STANDARDS}: wrote the merged text.\n`);
    const company = (daemon as RunningDaemon).companies.require('acme');
    expect(await readFile(join(company.dir, ...STANDARDS.split('/')), 'utf8')).toBe(
      await readFile(merged, 'utf8'),
    );
    expect((await cli(['conflict', 'list', 'acme'])).stdout).toBe('No open conflicts\n');
    expect((await cli(['conflict', 'list', 'acme', '--all'])).stdout).toContain('resolved');
    expect((await cli(['conflict', 'show', 'acme', short])).stdout).toMatch(
      /\nThe Board wrote merged text at [^\n]+:\n {2}Both say it\n$/,
    );
  });
});

describe('policy commands', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('adds, lists and removes security rules', async () => {
    expect((await cli(['policy', 'list', 'acme'])).stdout).toBe(
      'No security rules: the autonomy level alone governs calls\n',
    );
    const added = await cli([
      'policy',
      'add',
      'acme',
      '--effect',
      'review',
      '--tool',
      'wiki.write',
      '--tool',
      'web.fetch',
      '--department',
      'engineering',
      '--reason',
      'Check it.',
    ]);
    const rule = /^Added (pol_\w+): /.exec(added.stdout)?.[1] as string;
    expect(added.stdout).toBe(
      `Added ${rule}: anyone in #engineering needs the CISO's review to use wiki.write, web.fetch\n`,
    );
    const listed = await cli(['policy', 'list', 'acme']);
    expect(listed.stdout).toMatch(/^ID\s+EFFECT\s+TOOLS\s+APPLIES TO\s+REASON$/m);
    expect(listed.stdout).toMatch(
      new RegExp(`^${rule}\\s+review\\s+wiki.write, web.fetch\\s+#engineering\\s+Check it.$`, 'm'),
    );
    expect(
      await cli(['policy', 'add', 'acme', '--effect', 'allow', '--tool', 'x.y', '--reason', 'r']),
    ).toMatchObject({ code: 2 });
    expect(await cli(['policy', 'add', 'acme', '--effect', 'deny', '--reason', 'r'])).toMatchObject(
      { code: 2 },
    );
    expect(
      await cli([
        'policy',
        'add',
        'acme',
        '--effect',
        'deny',
        '--tool',
        'x.y',
        '--agent',
        '@ghost',
        '--reason',
        'r',
      ]),
    ).toMatchObject({ code: 1, stderr: 'error: There is no agent @ghost\n' });

    expect(await cli(['policy', 'remove', 'acme', rule])).toMatchObject({ code: 2 });
    expect((await cli(['policy', 'remove', 'acme', rule, '--reason', 'Done.'])).stdout).toBe(
      `Removed ${rule}: anyone in #engineering needs the CISO's review to use wiki.write, web.fetch\n`,
    );
    expect((await cli(['policy', 'list', 'acme', '--json'])).stdout).toBe('[]\n');
  });
});

describe('search', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('searches as the Board or as an agent, and reports bad requests', async () => {
    await cli(['message', 'post', 'acme', '#company', 'Releases happen on Fridays.']);
    await cli(['message', 'post', 'acme', '#qa', 'Release testing starts Thursday.']);

    const found = await cli(['search', 'acme', 'release']);
    expect(found.code).toBe(0);
    const blocks = found.stdout.trimEnd().split('\n\n');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatch(
      /^the Board in #\w+\n {2}message · [0-9a-f]{64} · score [\d.]+\n {2}Release/,
    );

    const engineer = await cli(['search', 'acme', 'release', '--as', 'software-engineer']);
    expect(engineer.stdout).toContain('Releases happen on Fridays.');
    expect(engineer.stdout).not.toContain('Thursday');
    expect(
      (await cli(['search', 'acme', 'release', '--as', 'software-engineer', '--json'])).stdout,
    ).toContain('"name": "@software-engineer"');
    expect((await cli(['search', 'acme', 'payroll', '--as', 'cfo'])).stdout).toBe(
      'Nothing found for "payroll" that @cfo may see\n',
    );
    expect((await cli(['search', 'acme', 'payroll'])).stdout).toBe('Nothing found for "payroll"\n');

    expect((await cli(['search', 'acme', 'release', '--limit', 'x'])).code).toBe(2);
    expect((await cli(['search', 'acme', 'release', '--as', 'ghost'])).code).toBe(1);
    expect((await cli(['search', 'acme'])).code).toBe(2);
  });
});

describe('events', () => {
  beforeEach(async () => {
    await startInProcess();
    await cli(['company', 'create', 'Acme']);
  });

  it('prints the log and pages through it', async () => {
    await cli(['company', 'autonomy', 'acme', 'autonomous']);
    const all = await cli(['events', 'acme']);
    const lines = all.stdout.trimEnd().split('\n');
    // company.created, this office's advertisement, the protocol floor, 6 departments, 12 hires,
    // the budget and 26 company files, then the autonomy change.
    expect(lines).toHaveLength(49);
    expect(lines[0]).toMatch(
      /^\s+1 {2}\d{4}-\d\d-\d\dT.+Z {2}company\.created\s+board\s+\{"name":"Acme"/,
    );
    expect(lines[1]).toMatch(/office\.advertised\s+system\s+\{"office":"ofc_/);
    expect(lines[2]).toMatch(
      new RegExp(`protocol\\.raised\\s+board\\s+\\{"floor":${MESH_PROTOCOL}\\}`),
    );
    expect(lines[3]).toMatch(/department\.config_loaded\s+board\s+\{"department":/);
    expect(lines[21]).toMatch(/budget\.set\s+board\s+\{"scope":"company"/);
    expect(lines[22]).toMatch(/file\.written\s+system\s+\{"path":"agents\//);
    expect(lines[48]).toMatch(/autonomy\.changed\s+board\s+\{"autonomy":"autonomous"\}/);

    expect((await cli(['events', 'acme', '--limit', '1'])).stdout).toContain('(more: --after 1)');
    const page = JSON.parse(
      (await cli(['events', 'acme', '--after', '48', '--json'])).stdout,
    ) as EventsPage;
    expect(page.data.map((r) => r.seq)).toEqual([49]);
    expect((await cli(['events', 'acme', '--after', 'x'])).code).toBe(2);
  });

  it('follows new events until interrupted', async () => {
    const controller = new AbortController();
    const follow = start(['events', 'acme', '--follow'], { signal: controller.signal });
    await eventually(() => follow.stdout().includes('company.created'), 'the backlog');

    const client = new DaemonClient({
      url: (daemon as RunningDaemon).url,
      token: (daemon as RunningDaemon).token,
    });
    await client.updateCompany('acme', { autonomy: 'supervised' });
    await eventually(() => follow.stdout().includes('autonomy.changed'), 'the live event');

    controller.abort();
    expect(await follow.code).toBe(0);
    expect(follow.stderr()).toBe('');
  });

  it('fails fast when following an unknown company', async () => {
    const result = await cli(['events', 'nope', '--follow']);
    expect(result).toMatchObject({ code: 1, stderr: 'error: No company "nope"\n' });
  });
});

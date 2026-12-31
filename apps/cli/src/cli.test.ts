import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RunningDaemon, silentLogger, startDaemon } from '@directorate/daemon';
import type {
  AgentDetail,
  AgentsPage,
  CompanyDetail,
  EventsPage,
  MessageInfo,
} from '@directorate/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CliIo, run } from './cli.js';
import { DaemonClient } from './client.js';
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
    expect(list.stdout).toMatch(/acme-studio\s+Acme Studio\s+balanced\s+1\s+19$/m);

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

  it('lists templates and the office', async () => {
    const templates = await cli(['templates', 'list']);
    expect(templates.stdout).toMatch(
      /software-studio\s+0\.1\.0\s+Software Studio\s+A product studio/,
    );
    const office = await cli(['office', '--json']);
    expect(JSON.parse(office.stdout)).toMatchObject({ name: 'Test Office' });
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
    expect(show.stdout).toMatch(/^\s+home office\s+ofc_/m);
    expect(show.stdout).toMatch(/^\s+tools\s+.*org\.propose_hire/m);
    expect(show.stdout).toMatch(/^\s+file\s+agents\/ceo\.md$/m);
    expect(show.stdout).toMatch(/^\s+hired\s+from the template \([0-9a-f]{12}\)$/m);
    expect(show.stdout).toMatch(/^\s+activity\s+never woken$/m);

    const agents = JSON.parse(
      (await cli(['agent', 'list', 'acme', '--json'])).stdout,
    ) as AgentsPage;
    const id = agents.data.find((a) => a.handle === 'ceo')?.id as string;
    const byId = JSON.parse(
      (await cli(['agent', 'show', 'acme', id, '--json'])).stdout,
    ) as AgentDetail;
    expect(byId).toMatchObject({ id, handle: 'ceo', source: 'template' });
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
      stderr: 'error: There is no agent @ghost\n',
    });
    expect((await cli(['message', 'post', 'acme', '#company', 'Hi @nobody'])).stderr).toBe(
      'error: Unknown mention: @nobody\n',
    );
    expect((await cli(['messages', 'acme', '#nope'])).code).toBe(1);
    expect((await cli(['messages', 'acme', '#company', '--limit', 'x'])).code).toBe(2);
    expect((await cli(['message', 'post', 'acme', '#company'])).code).toBe(2);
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
    // company.created, 6 departments and 12 hires, then the autonomy change.
    expect(lines).toHaveLength(20);
    expect(lines[0]).toMatch(
      /^\s+1 {2}\d{4}-\d\d-\d\dT.+Z {2}company\.created\s+board\s+\{"name":"Acme"/,
    );
    expect(lines[1]).toMatch(/department\.config_loaded\s+board\s+\{"department":/);
    expect(lines[19]).toMatch(/autonomy\.changed\s+board\s+\{"autonomy":"autonomous"\}/);

    expect((await cli(['events', 'acme', '--limit', '1'])).stdout).toContain('(more: --after 1)');
    const page = JSON.parse(
      (await cli(['events', 'acme', '--after', '19', '--json'])).stdout,
    ) as EventsPage;
    expect(page.data.map((r) => r.seq)).toEqual([20]);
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

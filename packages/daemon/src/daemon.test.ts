import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foundCompany, instantiateTemplate, systemClock } from '@directorate/core';
import { chatCompletion, functionCall, startFakeChatServer } from '@directorate/providers/testing';
import type {
  AgentDetail,
  AgentsPage,
  ApiErrorBody,
  ChannelInfo,
  CompanyDetail,
  CompanySummary,
  DataResponse,
  EventsPage,
  MessageInfo,
  MessagesPage,
  MutationResponse,
  StreamMessage,
  WakeSummary,
} from '@directorate/shared';
import { SqliteEventStore } from '@directorate/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { writeCompanyRepo } from './companies.js';
import {
  DaemonAlreadyRunningError,
  type RunningDaemon,
  readDaemonInfo,
  startDaemon,
} from './daemon.js';
import { silentLogger } from './logger.js';
import { loadOrCreateOffice } from './office.js';
import { companyPaths, homePaths } from './paths.js';
import { createModelRouter } from './providers.js';
import { DEFAULT_TEMPLATES_DIR, readTree } from './templates.js';

let home: string;
const daemons: RunningDaemon[] = [];
/** Entries a new software-studio company starts with: genesis, 6 departments and 12 hires. */
const FOUNDING_EVENTS = 19;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'directorate-daemon-'));
});

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.close()));
  await rm(home, { recursive: true, force: true });
});

/**
 * Git is off unless a test is about versioning: spawning git is slow, especially on Windows.
 * Agents only wake when the Board wakes them, unless a test is about them answering by themselves.
 */
async function start(options: { git?: boolean; agents?: boolean } = {}): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    home,
    port: 0,
    logger: silentLogger,
    officeName: 'Test Office',
    git: false,
    agents: false,
    ...options,
  });
  daemons.push(daemon);
  return daemon;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

async function stop(daemon: RunningDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.close();
}

interface ApiResult<T> {
  status: number;
  headers: Headers;
  body: T;
}

async function api<T = unknown>(
  daemon: RunningDaemon,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    token?: string | null;
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.token !== null) headers.authorization = `Bearer ${init.token ?? daemon.token}`;
  if (init.body !== undefined && !headers['content-type'])
    headers['content-type'] = 'application/json';
  const response = await fetch(`${daemon.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined
      ? {}
      : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as T };
}

function createCompany(daemon: RunningDaemon, body: unknown, headers: Record<string, string> = {}) {
  return api<MutationResponse<CompanyDetail>>(daemon, '/v1/companies', {
    method: 'POST',
    body,
    headers,
  });
}

/** Opens the event stream and collects messages until `done` returns true. */
function stream(daemon: RunningDaemon, query: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`${daemon.url.replace('http', 'ws')}/v1/events/stream?${query}`, {
    headers: { authorization: `Bearer ${daemon.token}`, ...headers },
  });
  const messages: StreamMessage[] = [];
  const waiters: (() => void)[] = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(String(data)) as StreamMessage);
    for (const wake of waiters.splice(0)) wake();
  });
  const until = (done: (messages: StreamMessage[]) => boolean) =>
    new Promise<StreamMessage[]>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out; got ${JSON.stringify(messages)}`)),
        5000,
      );
      const check = () => {
        if (done(messages)) {
          clearTimeout(timer);
          resolve(messages);
        } else {
          waiters.push(check);
        }
      };
      check();
    });
  return { ws, messages, until };
}

describe('office identity', () => {
  it('is created once and reused', async () => {
    const paths = homePaths(home);
    const clock = { now: () => 0 };
    const first = await loadOrCreateOffice(paths, { name: 'Laptop', clock });
    const second = await loadOrCreateOffice(paths, { name: 'Ignored', clock });
    expect(second.keys.officeId).toBe(first.keys.officeId);
    expect(second.name).toBe('Laptop');
    if (process.platform !== 'win32')
      expect((await stat(paths.officeKey)).mode & 0o777).toBe(0o600);
  });

  it('refuses an office.json that does not match the key', async () => {
    const paths = homePaths(home);
    await loadOrCreateOffice(paths, { clock: { now: () => 0 } });
    const info = JSON.parse(await readFile(paths.officeInfo, 'utf8')) as Record<string, unknown>;
    await writeFile(paths.officeInfo, JSON.stringify({ ...info, id: 'ofc_SOMEONEELSE' }));
    await expect(loadOrCreateOffice(paths, { clock: { now: () => 0 } })).rejects.toThrow(
      /belongs to/,
    );
  });
});

describe('daemon lifecycle', () => {
  it('advertises itself in daemon.json while running and refuses a second daemon', async () => {
    const daemon = await start();
    const info = await readDaemonInfo(daemon.paths.daemonInfo);
    expect(info).toMatchObject({ pid: process.pid, url: daemon.url, token: daemon.token });
    expect(info?.office).toBe(daemon.office.keys.officeId);
    await expect(startDaemon({ home, port: 0, logger: silentLogger })).rejects.toBeInstanceOf(
      DaemonAlreadyRunningError,
    );
    await stop(daemon);
    expect(await readDaemonInfo(daemon.paths.daemonInfo)).toBeUndefined();
  });

  it('replaces daemon.json left behind by a process that is gone', async () => {
    await writeFile(
      homePaths(home).daemonInfo,
      JSON.stringify({
        pid: 2_147_483_000,
        url: 'http://127.0.0.1:1',
        token: 'x'.repeat(43),
        office: 'ofc_X',
        version: '0.0.0',
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const daemon = await start();
    expect((await readDaemonInfo(daemon.paths.daemonInfo))?.token).toBe(daemon.token);
  });

  it('stops when asked through the API', async () => {
    const daemon = await start();
    const unauthorized = await api(daemon, '/v1/daemon/shutdown', { method: 'POST', token: null });
    expect(unauthorized.status).toBe(401);
    const stopping = await api(daemon, '/v1/daemon/shutdown', { method: 'POST' });
    expect(stopping.status).toBe(202);
    expect(stopping.body).toEqual({ data: { status: 'stopping' } });
    await daemon.closed;
    expect(await readDaemonInfo(daemon.paths.daemonInfo)).toBeUndefined();
  });

  it('only listens on loopback', async () => {
    await expect(
      startDaemon({ home, host: '0.0.0.0', port: 0, logger: silentLogger }),
    ).rejects.toThrow(/loopback/);
  });

  it('keeps companies, events and its office across restarts', async () => {
    const first = await start();
    await createCompany(first, { name: 'Acme Studio' });
    await api(first, '/v1/companies/acme-studio', {
      method: 'PATCH',
      body: { autonomy: 'autonomous' },
    });
    await stop(first);

    const second = await start();
    expect(second.office.keys.officeId).toBe(first.office.keys.officeId);
    const list = await api<DataResponse<CompanySummary[]>>(second, '/v1/companies');
    expect(list.body.data).toEqual([
      expect.objectContaining({
        slug: 'acme-studio',
        autonomy: 'autonomous',
        events: FOUNDING_EVENTS + 1,
        offices: 1,
      }),
    ]);
    const created = await createCompany(second, { name: 'Next' });
    expect(created.status).toBe(201);
  });

  it('skips company folders it cannot open', async () => {
    await mkdir(join(homePaths(home).companiesDir, 'broken'), { recursive: true });
    await writeFile(join(homePaths(home).companiesDir, 'broken', 'company.yaml'), 'schema: 1\n');
    const daemon = await start();
    expect((await api<DataResponse<CompanySummary[]>>(daemon, '/v1/companies')).body.data).toEqual(
      [],
    );
  });
});

describe('HTTP API', () => {
  it('answers health without a token, but nothing else', async () => {
    const daemon = await start();
    const health = await api(daemon, '/v1/health', { token: null });
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      data: { status: 'ok', version: '0.0.0', office: daemon.office.keys.officeId },
    });
    expect(health.headers.get('cache-control')).toBe('no-store');

    for (const token of [null, 'wrong']) {
      const denied = await api<ApiErrorBody>(daemon, '/v1/companies', { token });
      expect(denied.status).toBe(401);
      expect(denied.body.error.code).toBe('unauthorized');
    }
  });

  it('refuses requests addressed to another host', async () => {
    const daemon = await start();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      httpRequest(
        {
          host: '127.0.0.1',
          port: daemon.port,
          path: '/v1/health',
          headers: { host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
  });

  it('describes the office and lists templates', async () => {
    const daemon = await start();
    const office = await api(daemon, '/v1/office');
    expect(office.body).toEqual({
      data: {
        id: daemon.office.keys.officeId,
        name: 'Test Office',
        publicKey: daemon.office.keys.publicKey,
      },
    });
    const templates = await api<DataResponse<{ id: string }[]>>(daemon, '/v1/templates');
    expect(templates.body.data.map((t) => t.id)).toContain('software-studio');
  });

  it('creates a company repo and founds its ledger', async () => {
    const daemon = await start();
    const created = await createCompany(daemon, { name: 'Acme Studio' });
    expect(created.status).toBe(201);
    const company = created.body.data;
    expect(company).toMatchObject({
      slug: 'acme-studio',
      name: 'Acme Studio',
      template: 'software-studio',
      autonomy: 'balanced',
      offices: 1,
      events: FOUNDING_EVENTS,
      foundingOffice: daemon.office.keys.officeId,
      rejected: 0,
      orgProblems: [],
    });
    expect(company.id).toMatch(/^cmp_/);
    expect(company.departments).toHaveLength(6);
    expect(company.agents).toHaveLength(12);
    expect(company.agents.every((a) => a.id.startsWith('agt_'))).toBe(true);
    expect(
      company.agents.every(
        (a) => a.status === 'active' && a.homeOffice === daemon.office.keys.officeId,
      ),
    ).toBe(true);
    // Directors first, then department heads, then everyone else.
    expect(company.agents.map((a) => a.tier)).toEqual(
      [...company.agents.map((a) => a.tier)].sort(),
    );
    expect(company.officeList).toEqual([
      { id: daemon.office.keys.officeId, name: 'Test Office', status: 'enrolled' },
    ]);
    expect(created.body.events.map((e) => e.type)).toEqual([
      'company.created',
      ...Array(6).fill('department.config_loaded'),
      ...Array(12).fill('agent.hired'),
    ]);
    const genesis = created.body.events[0]?.id;
    expect(created.body.events.slice(1).every((e) => e.causationId === genesis)).toBe(true);

    const dir = join(homePaths(home).companiesDir, 'acme-studio');
    const yaml = await readFile(join(dir, 'company.yaml'), 'utf8');
    expect(yaml).toContain('name: Acme Studio');
    expect(yaml).toContain('slug: acme-studio');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toContain('.directorate/');
    await expect(stat(join(dir, '.directorate', 'state.db'))).resolves.toBeTruthy();
    await expect(stat(join(dir, 'template.yaml'))).rejects.toThrow();

    const list = await api<DataResponse<CompanySummary[]>>(daemon, '/v1/companies');
    expect(list.body.data.map((c) => c.slug)).toEqual(['acme-studio']);
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme-studio');
    expect(detail.body.data).toEqual(company);
  });

  it('rejects bad company requests with a stable error shape', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });

    const duplicate = await createCompany(daemon, { name: 'Other', slug: 'acme' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ error: { code: 'conflict' } });

    const template = await createCompany(daemon, { name: 'X', template: 'no-such-template' });
    expect(template.status).toBe(404);

    const invalid = await createCompany(daemon, { name: '', extra: true });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({
      error: { code: 'bad_request', details: { issues: expect.any(Array) } },
    });

    const unnamed = await createCompany(daemon, { name: '!!!' });
    expect(unnamed.status).toBe(400);

    const json = await createCompany(daemon, '{"name":');
    expect(json.body).toMatchObject({ error: { code: 'invalid_json' } });

    const media = await createCompany(daemon, 'name=x', { 'content-type': 'text/plain' });
    expect(media.status).toBe(415);

    const big = await createCompany(daemon, { name: 'x'.repeat(1024 * 1024 + 1) });
    expect(big.status).toBe(413);

    const method = await api(daemon, '/v1/companies', { method: 'DELETE' });
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('GET, POST');

    expect((await api(daemon, '/v1/companies/nope')).status).toBe(404);
    expect((await api(daemon, '/v1/nothing-here')).status).toBe(404);
    expect((await api<DataResponse<unknown[]>>(daemon, '/v1/companies')).body.data).toHaveLength(1);
  });

  it('replays a retried creation with the same Idempotency-Key', async () => {
    const daemon = await start();
    const headers = { 'idempotency-key': 'create-acme-1' };
    const first = await createCompany(daemon, { name: 'Acme' }, headers);
    const retry = await createCompany(daemon, { name: 'Acme' }, headers);
    expect(retry.status).toBe(201);
    expect(retry.body.data.id).toBe(first.body.data.id);
    const misuse = await createCompany(daemon, { name: 'Different' }, headers);
    expect(misuse.status).toBe(409);
  });

  it('records autonomy changes as Board events and mirrors them to company.yaml', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const changed = await api<MutationResponse<CompanyDetail>>(daemon, '/v1/companies/acme', {
      method: 'PATCH',
      body: { autonomy: 'supervised' },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.data.autonomy).toBe('supervised');
    expect(changed.body.events).toEqual([
      expect.objectContaining({
        type: 'autonomy.changed',
        actor: 'board',
        payload: { autonomy: 'supervised' },
      }),
    ]);
    const yaml = await readFile(join(homePaths(home).companiesDir, 'acme', 'company.yaml'), 'utf8');
    expect(yaml).toMatch(/^autonomy: supervised$/m);

    const unchanged = await api<MutationResponse<CompanyDetail>>(daemon, '/v1/companies/acme', {
      method: 'PATCH',
      body: { autonomy: 'supervised' },
    });
    expect(unchanged.body.events).toEqual([]);
    const invalid = await api(daemon, '/v1/companies/acme', {
      method: 'PATCH',
      body: { autonomy: 'reckless' },
    });
    expect(invalid.status).toBe(400);
  });

  it('pages through a company event log', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    for (const autonomy of ['supervised', 'autonomous', 'balanced']) {
      await api(daemon, '/v1/companies/acme', { method: 'PATCH', body: { autonomy } });
    }
    const first = await api<EventsPage>(daemon, '/v1/companies/acme/events?limit=3');
    expect(first.body.data.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(first.body.data[0]?.event.type).toBe('company.created');
    const rest = await api<EventsPage>(
      daemon,
      `/v1/companies/acme/events?after=${first.body.next}`,
    );
    const total = FOUNDING_EVENTS + 3;
    expect(rest.body.data.map((r) => r.seq)).toEqual(
      Array.from({ length: total - 3 }, (_, i) => i + 4),
    );
    expect(rest.body.data.at(-1)?.event.type).toBe('autonomy.changed');
    const empty = await api<EventsPage>(
      daemon,
      `/v1/companies/acme/events?after=${rest.body.next}`,
    );
    expect(empty.body).toEqual({ data: [], next: total });
    expect((await api(daemon, '/v1/companies/acme/events?limit=0')).status).toBe(400);
    expect((await api(daemon, '/v1/companies/acme/events?after=-1')).status).toBe(400);
  });
});

describe('org', () => {
  it('lists the hired agents and shows one by handle or id', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const list = await api<AgentsPage>(daemon, '/v1/companies/acme/agents');
    expect(list.status).toBe(200);
    expect(list.body.problems).toEqual([]);
    expect(list.body.data).toHaveLength(12);
    const ceo = list.body.data.find((a) => a.handle === 'ceo');
    expect(ceo).toMatchObject({
      tier: 1,
      department: null,
      reportsTo: 'board',
      status: 'active',
      homeOffice: daemon.office.keys.officeId,
    });

    const byHandle = await api<DataResponse<AgentDetail>>(daemon, '/v1/companies/acme/agents/ceo');
    expect(byHandle.body.data).toMatchObject({
      ...ceo,
      source: 'template',
      definitionPath: 'agents/ceo.md',
    });
    expect(byHandle.body.data.tools).toContain('org.propose_hire');
    expect(byHandle.body.data.persona.length).toBeGreaterThan(0);
    expect(byHandle.body.data.hiredBy).toMatch(/^[0-9a-f]{64}$/);
    const byId = await api<DataResponse<AgentDetail>>(
      daemon,
      `/v1/companies/acme/agents/${ceo?.id}`,
    );
    expect(byId.body.data).toEqual(byHandle.body.data);
    const byMention = await api<DataResponse<AgentDetail>>(
      daemon,
      '/v1/companies/acme/agents/%40ceo',
    );
    expect(byMention.body.data.id).toBe(ceo?.id);

    const missing = await api<ApiErrorBody>(daemon, '/v1/companies/acme/agents/nobody');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');
    expect((await api(daemon, '/v1/companies/nope/agents')).status).toBe(404);
  });

  it('reports agent files that disagree with the ledger', async () => {
    const first = await start();
    await createCompany(first, { name: 'Acme' });
    await stop(first);
    const path = join(homePaths(home).companiesDir, 'acme', 'agents', 'software-engineer.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace(/^role: .*$/m, 'role: engineer'));

    const daemon = await start();
    const list = await api<AgentsPage>(daemon, '/v1/companies/acme/agents');
    expect(list.body.problems).toEqual([
      expect.objectContaining({
        kind: 'mismatch',
        handle: 'software-engineer',
        message: expect.stringContaining('role'),
      }),
    ]);
    // The ledger wins.
    expect(list.body.data.find((a) => a.handle === 'software-engineer')?.role).toBe(
      'software-engineer',
    );
  });

  it('records the org of a company created before org records, once', async () => {
    const paths = homePaths(home);
    const office = await loadOrCreateOffice(paths, { name: 'Test Office', clock: systemClock });
    const instance = instantiateTemplate(
      await readTree(join(DEFAULT_TEMPLATES_DIR, 'software-studio')),
      { name: 'Old Co', slug: 'old-co' },
    );
    if (!instance.ok) throw new Error('template invalid');
    const dirs = companyPaths(paths.companiesDir, 'old-co');
    await writeCompanyRepo(dirs.dir, instance.value.files);
    await mkdir(dirs.stateDir, { recursive: true });
    const store = SqliteEventStore.open(dirs.database);
    await foundCompany({
      keys: office.keys,
      store,
      clock: systemClock,
      name: 'Old Co',
      slug: 'old-co',
      officeName: office.name,
      template: 'software-studio',
    });
    await store.close();

    const daemon = await start();
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/old-co');
    expect(detail.body.data).toMatchObject({
      events: FOUNDING_EVENTS,
      rejected: 0,
      orgProblems: [],
    });
    expect(detail.body.data.agents).toHaveLength(12);
    await stop(daemon);

    const again = await start();
    const reopened = await api<DataResponse<CompanyDetail>>(again, '/v1/companies/old-co');
    expect(reopened.body.data.events).toBe(FOUNDING_EVENTS);
  });
});

describe('messaging', () => {
  const post = (daemon: RunningDaemon, body: unknown) =>
    api<MutationResponse<MessageInfo>>(daemon, '/v1/companies/acme/messages', {
      method: 'POST',
      body,
    });

  it('lets the Board post, and lists channels and their messages', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const welcome = await post(daemon, { to: '#company', body: 'Welcome aboard, @ceo and @cto.' });
    expect(welcome.status).toBe(201);
    expect(welcome.body.data).toMatchObject({
      channel: 'company',
      author: 'board',
      authorName: 'board',
      hops: 0,
      replyTo: null,
      mentions: [{ handle: 'ceo' }, { handle: 'cto' }],
      office: daemon.office.keys.officeId,
    });
    expect(welcome.body.events).toEqual([
      expect.objectContaining({ type: 'message.posted', actor: 'board', subject: 'company' }),
    ]);
    expect(welcome.body.events[0]?.id).toBe(welcome.body.data.id);

    const dm = await post(daemon, { to: '@ceo', body: 'Can we talk about the roadmap?' });
    expect(dm.body.data.channel).toMatch(/^dm:agt_\w+:board$/);
    const reply = await post(daemon, {
      to: '@ceo',
      body: 'Following up.',
      replyTo: dm.body.data.id.slice(0, 10),
    });
    expect(reply.body.data.replyTo).toBe(dm.body.data.id);
    await post(daemon, { to: '#engineering', body: 'Ship it.' });

    const channels = await api<DataResponse<ChannelInfo[]>>(daemon, '/v1/companies/acme/channels');
    expect(channels.body.data.map((c) => c.name)).toEqual([
      '#company',
      '#design-ux',
      '#documentation',
      '#engineering',
      '#qa',
      '#research',
      '#security',
      '@ceo + board',
    ]);
    expect(channels.body.data[0]).toMatchObject({ kind: 'company', messages: 1 });
    expect(channels.body.data[1]).toMatchObject({ messages: 0, lastMessageAt: null });
    expect(channels.body.data[7]).toMatchObject({ kind: 'dm', messages: 2 });

    const byHandle = await api<MessagesPage>(daemon, '/v1/companies/acme/channels/%40ceo/messages');
    expect(byHandle.body.data.map((m) => m.body)).toEqual([
      'Can we talk about the roadmap?',
      'Following up.',
    ]);
    expect(byHandle.body).toMatchObject({ total: 2, channel: { kind: 'dm' } });
    const byId = await api<MessagesPage>(
      daemon,
      `/v1/companies/acme/channels/${encodeURIComponent(dm.body.data.channel)}/messages?limit=1`,
    );
    expect(byId.body.data.map((m) => m.body)).toEqual(['Following up.']);
    expect(byId.body.total).toBe(2);
    const byName = await api<MessagesPage>(
      daemon,
      '/v1/companies/acme/channels/%23engineering/messages',
    );
    expect(byName.body.data.map((m) => m.body)).toEqual(['Ship it.']);
  });

  it('refuses messages that break the rules', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const cases: [unknown, string][] = [
      [{ to: '#company', body: 'Hi @ghost' }, 'Unknown mention: @ghost'],
      [{ to: '@ghost', body: 'Hi' }, 'There is no agent @ghost'],
      [{ to: '#sales', body: 'Hi' }, 'There is no department "sales"'],
      [{ to: 'board', body: 'Hi' }, 'You cannot message yourself'],
      [{ to: '#company', body: '   ' }, 'body'],
      [{ to: '#company', body: 'Hi', replyTo: 'abcdef12' }, 'No message abcdef12 in #company'],
    ];
    for (const [body, message] of cases) {
      const result = await api<ApiErrorBody>(daemon, '/v1/companies/acme/messages', {
        method: 'POST',
        body,
      });
      expect(result.status, JSON.stringify(body)).toBe(400);
      expect(result.body.error.message).toContain(message);
    }
    expect((await post(daemon, { to: '#company', body: 'x'.repeat(8001) })).status).toBe(400);
    expect((await api(daemon, '/v1/companies/acme/channels/%23sales/messages')).status).toBe(404);
    expect(
      (await api(daemon, '/v1/companies/acme/channels/%23company/messages?limit=0')).status,
    ).toBe(400);
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.body.data).toMatchObject({ events: FOUNDING_EVENTS, rejected: 0 });
  });

  it("shows an agent's unread messages", async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    await post(daemon, { to: '#company', body: 'All hands at noon.' });
    await post(daemon, { to: '#engineering', body: 'Code freeze Friday.' });
    await post(daemon, { to: '#design-ux', body: 'New palette.' });
    await post(daemon, { to: '@ceo', body: 'Ask @software-engineer about the freeze.' });
    await post(daemon, { to: '@software-engineer', body: 'Welcome!' });

    const inbox = await api<DataResponse<MessageInfo[]>>(
      daemon,
      '/v1/companies/acme/agents/software-engineer/inbox',
    );
    expect(inbox.body.data.map((m) => m.body)).toEqual([
      'All hands at noon.',
      'Code freeze Friday.',
      'Ask @software-engineer about the freeze.',
      'Welcome!',
    ]);
    // The CTO sponsors Engineering and Design/UX.
    const cto = await api<DataResponse<MessageInfo[]>>(
      daemon,
      '/v1/companies/acme/agents/cto/inbox',
    );
    expect(cto.body.data.map((m) => m.body)).toEqual([
      'All hands at noon.',
      'Code freeze Friday.',
      'New palette.',
    ]);
    expect((await api(daemon, '/v1/companies/acme/agents/ghost/inbox')).status).toBe(404);
  });
});

describe('agents at work', () => {
  const post = (daemon: RunningDaemon, body: unknown) =>
    api<MutationResponse<MessageInfo>>(daemon, '/v1/companies/acme/messages', {
      method: 'POST',
      body,
    });
  const messages = async (daemon: RunningDaemon, channel: string) =>
    (
      await api<MessagesPage>(
        daemon,
        `/v1/companies/acme/channels/${encodeURIComponent(channel)}/messages`,
      )
    ).body.data;

  it('wakes an agent for the Board and reports what it did', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    await post(daemon, { to: '@ceo', body: 'How is it going?' });
    const before = await api<DataResponse<AgentDetail>>(daemon, '/v1/companies/acme/agents/ceo');
    expect(before.body.data).toMatchObject({
      awake: false,
      activity: { wakes: 0, modelCalls: 0, lastWokeAt: null, lastOutcome: null },
    });

    const woke = await api<MutationResponse<WakeSummary>>(
      daemon,
      '/v1/companies/acme/agents/ceo/wake',
      { method: 'POST' },
    );
    expect(woke.status).toBe(200);
    expect(woke.body.data).toMatchObject({
      handle: 'ceo',
      outcome: 'completed',
      limit: null,
      error: null,
      modelCalls: 2,
      read: 1,
      posted: [
        {
          channelName: '@ceo + board',
          authorName: '@ceo',
          hops: 1,
          body: expect.stringContaining('offline demo model'),
        },
      ],
    });
    expect(woke.body.events.map((e) => e.type)).toEqual([
      'agent.woke',
      'model.called',
      'message.posted',
      'tool.called',
      'model.called',
      'agent.slept',
    ]);

    const after = await api<DataResponse<AgentDetail>>(daemon, '/v1/companies/acme/agents/ceo');
    expect(after.body.data).toMatchObject({
      awake: false,
      activity: { wakes: 1, modelCalls: 2, lastOutcome: 'completed' },
    });
    expect(after.body.data.activity.lastWokeAt).toMatch(/^\d{4}-/);
    const inbox = await api<DataResponse<MessageInfo[]>>(
      daemon,
      '/v1/companies/acme/agents/ceo/inbox',
    );
    expect(inbox.body.data).toEqual([]);
    const ghost = await api(daemon, '/v1/companies/acme/agents/ghost/wake', { method: 'POST' });
    expect(ghost.status).toBe(404);
  });

  it('answers direct messages and mentions by itself when agents are on', async () => {
    const daemon = await start({ agents: true });
    await createCompany(daemon, { name: 'Acme' });
    await post(daemon, { to: '@ceo', body: 'Hello?' });
    const question = await post(daemon, { to: '#engineering', body: '@eng-head status?' });
    await daemon.companies.require('acme').scheduler.idle();

    expect((await messages(daemon, '@ceo')).map((m) => m.authorName)).toEqual(['board', '@ceo']);
    const engineering = await messages(daemon, '#engineering');
    expect(engineering.map((m) => [m.authorName, m.replyTo])).toEqual([
      ['board', null],
      ['@eng-head', question.body.data.id],
    ]);
    // Replies mention no one, so nobody else woke.
    const cto = await api<DataResponse<AgentDetail>>(daemon, '/v1/companies/acme/agents/cto');
    expect(cto.body.data.activity.wakes).toBe(0);
  });
});

describe('model providers', () => {
  it('runs agents on a provider configured in config.yaml', async () => {
    const fake = await startFakeChatServer();
    try {
      await writeFile(
        join(home, 'config.yaml'),
        `schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: ${fake.url}\n`,
      );
      const first = await start();
      await createCompany(first, { name: 'Acme' });
      await stop(first);
      // Point the company at the local model, as the Board would by editing company.yaml.
      const file = join(home, 'companies', 'acme', 'company.yaml');
      await writeFile(
        file,
        (await readFile(file, 'utf8')).replaceAll('mock/scripted', 'local/tiny'),
      );
      const daemon = await start();

      fake.reply(
        {
          body: chatCompletion({
            tool_calls: [
              functionCall('message_send', { to: 'board', body: 'Ready when you are.' }),
            ],
          }),
        },
        { body: chatCompletion({ content: 'Done.' }) },
      );
      const woke = await api<MutationResponse<WakeSummary>>(
        daemon,
        '/v1/companies/acme/agents/ceo/wake',
        { method: 'POST' },
      );
      expect(woke.body.data).toMatchObject({
        outcome: 'completed',
        modelCalls: 2,
        inputTokens: 240,
        outputTokens: 24,
        posted: [{ authorName: '@ceo', body: 'Ready when you are.' }],
      });
      expect(fake.requests.map((r) => r.body.model)).toEqual(['tiny', 'tiny']);
      expect(JSON.stringify(fake.requests[0]?.body.tools)).toContain('"name":"message_send"');
    } finally {
      await fake.close();
    }
  });

  it('refuses to start with an invalid config.yaml', async () => {
    await writeFile(join(home, 'config.yaml'), 'schema: 1\nproviders:\n  mock:\n    kind: x\n');
    await expect(start()).rejects.toThrow(/config\.yaml is invalid: providers\.mock\.kind: /);
  });

  it('reads API keys from the environment and warns when one is missing', () => {
    const warnings: unknown[] = [];
    const logger = { ...silentLogger, warn: (...args: unknown[]) => warnings.push(args) };
    const router = createModelRouter(
      {
        schema: 1,
        providers: {
          openai: {
            kind: 'openai-compatible',
            base_url: 'https://api.openai.com/v1',
            api_key_env: 'TEST_OPENAI_KEY',
          },
          ollama: { kind: 'openai-compatible', base_url: 'http://127.0.0.1:11434/v1' },
        },
      },
      { logger, env: {} },
    );
    expect(router.providers).toEqual(['mock', 'openai', 'ollama']);
    expect(warnings).toEqual([
      [
        'A model provider has no API key: its environment variable is not set',
        { provider: 'openai', env: 'TEST_OPENAI_KEY' },
      ],
    ]);
    warnings.length = 0;
    createModelRouter(
      {
        schema: 1,
        providers: {
          openai: { kind: 'openai-compatible', base_url: 'https://x.test/v1', api_key_env: 'K' },
        },
      },
      { logger, env: { K: 'sk-1' } },
    );
    expect(warnings).toEqual([]);
  });
});

describe('company repo versioning', () => {
  it('commits the new company and every Board change, citing the event', async () => {
    const daemon = await start({ git: true });
    const created = await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    expect(git(dir, 'log', '--format=%an%x09%cn%x09%s')).toBe(
      'Board\tDirectorate (Test Office)\tCreate Acme from the software-studio template',
    );
    expect(git(dir, 'log', '-1', '--format=%(trailers:key=Directorate-Event,valueonly)')).toBe(
      created.body.events[0]?.id,
    );
    expect(git(dir, 'ls-files')).not.toContain('.directorate');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(created.body.data.repo).toEqual({ path: dir, head: git(dir, 'rev-parse', 'HEAD') });

    const changed = await api<MutationResponse<CompanyDetail>>(daemon, '/v1/companies/acme', {
      method: 'PATCH',
      body: { autonomy: 'supervised' },
    });
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('Set autonomy to supervised');
    expect(git(dir, 'log', '-1', '--format=%(trailers:key=Directorate-Event,valueonly)')).toBe(
      changed.body.events[0]?.id,
    );
    expect(git(dir, 'show', '--format=', '--name-only', 'HEAD')).toBe('company.yaml');
    expect(changed.body.data.repo.head).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  it('adopts unversioned companies and records outside edits when it starts', async () => {
    const unversioned = await start({ git: false });
    const created = await createCompany(unversioned, { name: 'Acme' });
    expect(created.body.data.repo.head).toBeNull();
    await stop(unversioned);
    const dir = join(homePaths(home).companiesDir, 'acme');
    await expect(stat(join(dir, '.git'))).rejects.toThrow();

    await stop(await start({ git: true }));
    expect(git(dir, 'log', '--format=%an%x09%s')).toBe('Board\tStart versioning company files');

    await writeFile(join(dir, 'charter.md'), '# Charter\n\nEdited by hand.\n');
    const daemon = await start({ git: true });
    expect(git(dir, 'log', '--format=%s')).toBe(
      'Record edits made outside Directorate\nStart versioning company files',
    );
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.body.data.repo.head).toBe(git(dir, 'rev-parse', 'HEAD'));
  });
});

describe('event stream', () => {
  it('sends the backlog, then caught_up, then live events', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const client = stream(daemon, 'company=acme&after=0');
    await client.until((m) => m.some((x) => x.type === 'caught_up'));
    expect(client.messages[0]).toMatchObject({ type: 'events', company: 'acme' });
    const backlog = client.messages[0] as Extract<StreamMessage, { type: 'events' }>;
    expect(backlog.events.map((r) => r.seq)).toEqual(
      Array.from({ length: FOUNDING_EVENTS }, (_, i) => i + 1),
    );
    expect(client.messages[1]).toEqual({
      type: 'caught_up',
      company: 'acme',
      seq: FOUNDING_EVENTS,
    });

    await api(daemon, '/v1/companies/acme', { method: 'PATCH', body: { autonomy: 'autonomous' } });
    const all = await client.until((m) => m.length >= 3);
    expect(all[2]).toMatchObject({
      type: 'events',
      events: [
        {
          seq: FOUNDING_EVENTS + 1,
          event: { type: 'autonomy.changed', payload: { autonomy: 'autonomous' } },
        },
      ],
    });
    client.ws.close();
  });

  it('resumes after a cursor', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    await api(daemon, '/v1/companies/acme', { method: 'PATCH', body: { autonomy: 'autonomous' } });
    const client = stream(daemon, `company=acme&after=${FOUNDING_EVENTS}`);
    const messages = await client.until((m) => m.some((x) => x.type === 'caught_up'));
    const last = FOUNDING_EVENTS + 1;
    expect(messages).toEqual([
      expect.objectContaining({ type: 'events', events: [expect.objectContaining({ seq: last })] }),
      { type: 'caught_up', company: 'acme', seq: last },
    ]);
    client.ws.close();
  });

  it('refuses upgrades without a token, from other origins or for unknown companies', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const statusOf = (query: string, headers: Record<string, string>) =>
      new Promise<number | undefined>((resolve) => {
        const ws = new WebSocket(`${daemon.url.replace('http', 'ws')}/v1/events/stream?${query}`, {
          headers,
        });
        ws.on('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode);
        });
        ws.on('open', () => {
          ws.close();
          resolve(101);
        });
        ws.on('error', () => {});
      });
    const auth = { authorization: `Bearer ${daemon.token}` };
    expect(await statusOf('company=acme', {})).toBe(401);
    expect(await statusOf('company=acme', { ...auth, origin: 'https://evil.example' })).toBe(403);
    expect(await statusOf('company=nope', auth)).toBe(404);
    expect(await statusOf('company=acme&after=x', auth)).toBe(400);
    expect(await statusOf('company=acme', { ...auth, origin: daemon.url })).toBe(101);
  });
});

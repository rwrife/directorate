import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildJoinRequest,
  type Clock,
  createInvite,
  decodeHlc,
  decodePairingCode,
  foundCompany,
  generateBoxKeys,
  instantiateTemplate,
  MemoryEventStore,
  openCompany,
  Presence,
  syncWith,
  systemClock,
} from '@directorate/core';
import { testOfficeKeys } from '@directorate/core/testing';
import {
  chatCompletion,
  type FakeChatRequest,
  functionCall,
  startFakeChatServer,
} from '@directorate/providers/testing';
import {
  type AgentDetail,
  type AgentsPage,
  type ApiErrorBody,
  type ApprovalDetail,
  type ApprovalSummary,
  type BoardAdoptionResponse,
  type BoardAdoptionView,
  type BoardChangeResponse,
  type BoardView,
  type BudgetView,
  type CancelResult,
  type CandidateInfo,
  type ChannelInfo,
  type CompanyDetail,
  type CompanySummary,
  type ConflictDetail,
  type ConflictsView,
  type DataResponse,
  EVENT_TYPES,
  EVENTS_PAGE_MAX,
  type EventsPage,
  type GoalDetail,
  type GoalSummary,
  type InitiativeDetail,
  type InviteResponse,
  type JoinResponse,
  type JsonValue,
  MESH_PROTOCOL,
  type MeshConfig,
  type MeshView,
  type MessageInfo,
  type MessagesPage,
  type MutationResponse,
  newId,
  type OfficeCapabilities,
  type PageDetail,
  type PageSummary,
  type PolicyRuleInfo,
  type ProvidersResponse,
  type ProviderTestResult,
  type QuestionDetail,
  type QuestionSummary,
  type RaiseFloorResponse,
  type RevokeOfficeResponse,
  type SearchResults,
  type SetModelResponse,
  type SignedEvent,
  type StreamMessage,
  type TaskDetail,
  type TaskSummary,
  type WakeSummary,
} from '@directorate/shared';
import { SqliteEventStore, SqliteVectorStore } from '@directorate/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { readCompanyRepo, writeCompanyRepo } from './companies.js';
import {
  DaemonAlreadyRunningError,
  type RunningDaemon,
  readDaemonInfo,
  startDaemon,
} from './daemon.js';
import { canonicalize, ownedValues } from './files-mirror.js';
import { type Logger, silentLogger } from './logger.js';
import { fetchOfficeInfo, httpMeshPeer, MeshRequestError, requestToJoin } from './mesh-client.js';
import { createMeshHandler, type MeshCompany } from './mesh-server.js';
import { loadOrCreateOffice } from './office.js';
import { companyPaths, homePaths } from './paths.js';
import { createModelRouter } from './providers.js';
import { DEFAULT_TEMPLATES_DIR, readTree } from './templates.js';
import { parsePageFile } from './wiki-mirror.js';

let home: string;
const daemons: RunningDaemon[] = [];
/** The software-studio template's files, each recorded when a company is created (ADR-0029). */
const COMPANY_FILES = 26;
/**
 * company.created, this office's advertisement and the protocol floor (ADR-0030), 6 departments,
 * 12 hires, the budget and the company's files.
 */
const FOUNDING_EVENTS = 22 + COMPANY_FILES;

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
async function start(
  options: {
    git?: boolean;
    agents?: boolean;
    logger?: Logger;
    configCheckMs?: number;
    mesh?: MeshConfig;
    clock?: Clock;
  } = {},
): Promise<RunningDaemon> {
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
    expect(second.boxKeys.publicKey).toBe(first.boxKeys.publicKey);
    expect(second.name).toBe('Laptop');
    if (process.platform !== 'win32') {
      for (const path of [paths.officeKey, paths.boxKey]) {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
      }
    }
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

describe('company keys', () => {
  it('are made when a company is founded, kept across restarts, and made for older companies', async () => {
    let daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const id = daemon.companies.require('acme').id;
    const path = join(homePaths(home).companyKeysDir, `${id}.key`);
    const made = daemon.companies.require('acme').companyKey;
    expect(made?.secret).toHaveLength(32);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);

    await stop(daemon);
    daemon = await start();
    expect(daemon.companies.require('acme').companyKey).toEqual(made);

    // A company founded before keys existed gets one from its founding office when it opens.
    await stop(daemon);
    await rm(path);
    daemon = await start();
    const remade = daemon.companies.require('acme').companyKey;
    expect(remade?.secret).toHaveLength(32);
    expect(remade).not.toEqual(made);
    // A key that cannot be read stops this office inviting others, not working on the company.
    await writeFile(path, '{"epoch":1,"secret":"short"}');
    await stop(daemon);
    const logged: string[] = [];
    daemon = await start({ logger: { ...silentLogger, error: (message) => logged.push(message) } });
    expect(daemon.companies.require('acme').companyKey).toBeNull();
    expect(logged).toEqual([
      'The company key cannot be read, so this office cannot invite offices to it',
    ]);
  });
});

describe('the mesh', () => {
  const listening = (more: Partial<MeshConfig> = {}): MeshConfig => ({
    listen: '127.0.0.1:0',
    peers: [],
    sync_seconds: 30,
    relays: {},
    ...more,
  });
  const advertisements = async (daemon: RunningDaemon) =>
    (await daemon.companies.require('acme').store.readSince(0, 10_000)).filter(
      (stored) => stored.event.type === EVENT_TYPES.officeAdvertised,
    );

  it('advertises what this office can do, and again when config.yaml changes it', async () => {
    const config = join(home, 'config.yaml');
    await writeFile(
      config,
      'schema: 1\noffice:\n  labels:\n    location: home-lan\n    gpu: rtx-4090\n    vram: 24\n',
    );
    const daemon = await start({ configCheckMs: 20 });
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const desk = daemon.office.keys.officeId;
    const capabilities = () => company.runner.state.offices[desk]?.capabilities;
    expect(capabilities()).toEqual({
      os: process.platform,
      arch: process.arch,
      providers: ['mock'],
      tools: expect.any(Array),
      labels: { gpu: 'rtx-4090', location: 'home-lan', vram: '24' },
    });
    expect(Object.keys(capabilities()?.labels ?? {})).toEqual(['gpu', 'location', 'vram']);
    expect(await advertisements(daemon)).toHaveLength(1);

    // A new provider and new labels are advertised once the daemon notices the file changed.
    await writeFile(
      config,
      'schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:9/v1\noffice:\n  labels:\n    location: lab\n',
    );
    await vi.waitFor(
      () =>
        expect(capabilities()).toMatchObject({
          providers: ['local', 'mock'],
          labels: { location: 'lab' },
        }),
      { timeout: 5000 },
    );
    expect(await advertisements(daemon)).toHaveLength(2);
    const view = (await api<DataResponse<MeshView>>(daemon, '/v1/companies/acme/mesh')).body.data;
    expect(view.offices.find((o) => o.self)?.capabilities).toEqual(capabilities());

    // Nothing it advertises changed, so it does not advertise again.
    await writeFile(
      config,
      'schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:9/v1\n    requests_per_minute: 60\noffice:\n  labels:\n    location: lab\n',
    );
    await vi.waitFor(
      async () =>
        expect(
          (await api<ProvidersResponse>(daemon, '/v1/providers')).body.data[1]?.requestsPerMinute,
        ).toBe(60),
      { timeout: 5000 },
    );
    await daemon.companies.advertiseAll();
    expect(await advertisements(daemon)).toHaveLength(2);
  });

  it('hears from an office in the entries it wrote, also after it starts again', async () => {
    let daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const laptop = testOfficeKeys(2);
    await company.ledger.append({
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    const view = async () =>
      (await api<DataResponse<MeshView>>(daemon, '/v1/companies/acme/mesh')).body.data.offices.find(
        (o) => o.name === 'Laptop',
      );
    expect(await view()).toMatchObject({ lastHeard: null, away: true });

    // The laptop writes an entry, which shows it was there then.
    const joined = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: systemClock,
      company: company.id,
      bootstrap: [{ office: daemon.office.keys.officeId, publicKey: daemon.office.keys.publicKey }],
    });
    await joined.ledger.ingest(await company.store.readOrdered(null, 10_000));
    const [entry] = await joined.ledger.append({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, addresses: [], protocol: MESH_PROTOCOL },
    });
    if (!entry) throw new Error('nothing written');
    await company.ledger.ingest([entry]);
    const written = new Date(decodeHlc(entry.hlc).wall).toISOString();
    expect(await view()).toMatchObject({ lastHeard: written, away: false });

    // Its entries are still there when the company opens again, and show the same.
    await stop(daemon);
    daemon = await start();
    expect(await view()).toMatchObject({ lastHeard: written, away: false });
  });

  it('reports an office that went away and moves its agents when the fallback’s time has passed', async () => {
    let offset = 0;
    const clock: Clock = { now: () => Date.now() + offset };
    const daemon = await start({ clock });
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const desk = daemon.office.keys.officeId;
    // The desk acts for the Overseer while it has the lowest id of the offices it hears from.
    const keys = Array.from({ length: 40 }, (_, i) => testOfficeKeys(i + 2));
    const laptop = keys[0] as (typeof keys)[number];
    const server = keys.slice(1).find((k) => k.officeId > desk) as (typeof keys)[number];
    const office = async (k: typeof laptop, name: string) => {
      await company.ledger.append({
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        subject: k.officeId,
        payload: { office: k.officeId, publicKey: k.publicKey, name },
      });
      const joined = await openCompany({
        keys: k,
        store: new MemoryEventStore(),
        clock,
        company: company.id,
        bootstrap: [{ office: desk, publicKey: daemon.office.keys.publicKey }],
      });
      // Writes, as the office, that it is there and what it can do.
      return async () => {
        await joined.ledger.ingest(await company.store.readOrdered(null, 10_000));
        const written = await joined.ledger.append({
          type: EVENT_TYPES.officeAdvertised,
          actor: 'system',
          subject: k.officeId,
          payload: {
            office: k.officeId,
            addresses: [],
            protocol: MESH_PROTOCOL,
            capabilities: { os: 'linux', arch: 'x64', providers: ['mock'], tools: [], labels: {} },
          },
        });
        await company.ledger.ingest(written);
        await company.runner.idle();
        return decodeHlc(written[0]?.hlc as string).wall;
      };
    };
    const atLaptop = await office(laptop, 'Laptop');
    const atServer = await office(server, 'Server');
    const lastHeard = await atLaptop();
    await atServer();
    const cto = company.runner.state.org.handles.cto as string;
    await company.ledger.append({
      type: EVENT_TYPES.agentRehomed,
      actor: 'board',
      subject: cto,
      payload: { agent: cto, office: laptop.officeId },
    });
    expect(await daemon.companies.oversee('acme')).toEqual([]);

    // Two hours later the laptop has not been heard from, and the server has.
    offset += 2 * 3_600_000;
    await atServer();
    const [report] = await daemon.companies.oversee('acme');
    expect(report).toMatchObject({
      type: EVENT_TYPES.officeAway,
      actor: 'overseer',
      office: desk,
      payload: { office: laptop.officeId, lastHeard, reason: 'away' },
    });
    const view = async () =>
      (await api<DataResponse<MeshView>>(daemon, '/v1/companies/acme/mesh')).body.data;
    const reportedAt = new Date(report?.ts as number).toISOString();
    expect(await view()).toMatchObject({
      fallbackMinutes: 30,
      overseer: desk,
      isolated: false,
      stranded: [
        {
          agent: cto,
          handle: 'cto',
          officeName: 'Laptop',
          reason: 'away',
          reportedAt,
          pinned: false,
          moveTo: { office: server.officeId, name: 'Server' },
          movesAt: new Date((report?.ts as number) + 30 * 60_000).toISOString(),
        },
      ],
    });
    expect(await daemon.companies.oversee('acme')).toEqual([]);

    // When nobody else moves it, the Overseer does.
    offset += 30 * 60_000;
    await atServer();
    const [moved] = await daemon.companies.oversee('acme');
    expect(moved).toMatchObject({
      type: EVENT_TYPES.agentRehomed,
      actor: 'overseer',
      payload: {
        agent: cto,
        office: server.officeId,
        from: laptop.officeId,
        away: report?.id,
        reason: 'Laptop is away; Server can host @cto; 0 other agents work there',
      },
    });
    expect(company.runner.state.org.agents[cto]?.homeOffice).toBe(server.officeId);
    expect(company.runner.state.rejected).toEqual([]);
    expect((await view()).stranded).toEqual([]);
  });

  it('syncs a company with another office over sealed messages, and only with enrolled offices', async () => {
    const daemon = await start({ mesh: listening() });
    expect(daemon.meshUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(daemon.meshAddresses).toEqual([daemon.meshUrl]);
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const desk = daemon.office.keys;
    expect(company.runner.state.offices[desk.officeId]).toMatchObject({
      addresses: [daemon.meshUrl],
      protocol: MESH_PROTOCOL,
      capabilities: { os: process.platform, arch: process.arch, providers: ['mock'], labels: {} },
    });
    const url = daemon.meshUrl as string;
    expect(await fetchOfficeInfo(url)).toMatchObject({
      office: desk.officeId,
      protocol: MESH_PROTOCOL,
      boxKey: daemon.office.boxKeys.publicKey,
    });
    // The Board's API is not served to other offices.
    expect((await fetch(`${url}/v1/companies`)).status).toBe(404);

    const laptop = testOfficeKeys(2);
    await company.ledger.append({
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    const joined = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: systemClock,
      company: company.id,
      bootstrap: [{ office: desk.officeId, publicKey: desk.publicKey }],
    });
    const deskKey = (office: string) => (office === desk.officeId ? desk.publicKey : undefined);
    const peerFor = (
      keys = laptop,
      { id = company.id, boxKeys = new Map<string, string>(), publicKeyFor = deskKey } = {},
    ) =>
      httpMeshPeer({
        url,
        company: id,
        office: desk.officeId,
        keys,
        publicKeyFor,
        boxKeys,
        clock: systemClock,
      });

    const pulled = await syncWith(joined.ledger, peerFor());
    expect(pulled.stopped).toBeNull();
    expect(pulled.pulled.accepted).toBe(await company.store.count());
    expect(pulled.pulled.rejected).toEqual([]);

    // What the laptop records reaches this office on the next sync.
    await joined.ledger.append({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: laptop.officeId,
      payload: {
        office: laptop.officeId,
        addresses: ['http://laptop.local:7420'],
        protocol: MESH_PROTOCOL,
      },
    });
    const pushed = await syncWith(joined.ledger, peerFor());
    expect(pushed.pushed).toMatchObject({ accepted: 1, rejected: [] });
    await company.runner.idle();
    expect(company.runner.state.offices[laptop.officeId]).toMatchObject({
      addresses: ['http://laptop.local:7420'],
      protocol: MESH_PROTOCOL,
      capabilities: null,
    });
    expect(company.runner.state.rejected).toEqual([]);

    const refusal = (peer: ReturnType<typeof peerFor>) =>
      peer.frontier().then(
        () => null,
        (error: unknown) => {
          if (!(error instanceof MeshRequestError)) throw error;
          return { status: error.status, security: error.security, message: error.message };
        },
      );
    // Sealed to a box key that is not the desk's, as one it replaced: refused, and asked for again.
    const stale = new Map([[desk.officeId, generateBoxKeys().publicKey]]);
    expect(await refusal(peerFor(laptop, { boxKeys: stale }))).toMatchObject({
      status: 403,
      security: true,
    });
    expect(stale.has(desk.officeId)).toBe(false);
    expect(await refusal(peerFor(laptop, { boxKeys: stale }))).toBeNull();
    expect(stale.get(desk.officeId)).toBe(daemon.office.boxKeys.publicKey);
    // A box key the desk's office key did not sign is not used.
    expect(await refusal(peerFor(laptop, { publicKeyFor: () => laptop.publicKey }))).toEqual({
      status: null,
      security: true,
      message: `${url} sent a box key that ${desk.officeId} did not sign`,
    });
    // From an office it never enrolled, or for a company it does not sync.
    expect(await refusal(peerFor(testOfficeKeys(3)))).toMatchObject({
      status: 403,
      security: true,
    });
    expect(await refusal(peerFor(laptop, { id: 'cmp_01ARYZ6S410000000000000000' }))).toMatchObject({
      status: 404,
      security: false,
    });
  });

  it('syncs by itself with the offices it can reach, and waits longer for those it cannot', async () => {
    // The laptop: an office in this process, behind a mesh listener of its own.
    const laptop = testOfficeKeys(2);
    let served: MeshCompany | undefined;
    const server = createServer(
      createMeshHandler({
        keys: laptop,
        box: generateBoxKeys(),
        clock: systemClock,
        logger: silentLogger,
        company: (id) => (served?.id === id ? served : undefined),
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const laptopUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const daemon = await start({ mesh: listening({ peers: [laptopUrl], sync_seconds: 5 }) });
      await createCompany(daemon, { name: 'Acme' });
      const company = daemon.companies.require('acme');
      const desk = daemon.office.keys;
      const joined = await openCompany({
        keys: laptop,
        store: new MemoryEventStore(),
        clock: systemClock,
        company: company.id,
        bootstrap: [{ office: desk.officeId, publicKey: desk.publicKey }],
      });
      const keysOf = new Map([
        [desk.officeId, desk.publicKey],
        [laptop.officeId, laptop.publicKey],
      ]);
      served = {
        id: company.id,
        slug: 'acme',
        ledger: joined.ledger,
        publicKeyFor: (office) => keysOf.get(office),
        presence: new Presence(laptop.officeId),
      };
      const mesh = async () =>
        (await api<DataResponse<MeshView>>(daemon, '/v1/companies/acme/mesh')).body.data;
      const laptopView = (view: MeshView) => view.offices.find((o) => o.id === laptop.officeId);

      // Enrolling the laptop is a new entry, so the desk gives it the company within seconds,
      // finding it through mesh.peers since the laptop has not said where it is yet.
      await company.ledger.append({
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        subject: laptop.officeId,
        payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
      });
      await vi.waitFor(
        () =>
          expect(joined.ledger.frontier().get(desk.officeId)?.officeSeq).toBe(
            company.ledger.frontier().get(desk.officeId)?.officeSeq,
          ),
        { timeout: 10_000, interval: 50 },
      );

      // The laptop heard from a server two hours ago, which the desk cannot reach; offices it does
      // not know are not passed on.
      const third = testOfficeKeys(3);
      await company.ledger.append({
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        subject: third.officeId,
        payload: { office: third.officeId, publicKey: third.publicKey, name: 'Server' },
      });
      const twoHoursAgo = Date.now() - 2 * 3_600_000;
      served.presence.merge(
        [
          { observer: laptop.officeId, subject: third.officeId, at: twoHoursAgo },
          { observer: laptop.officeId, subject: testOfficeKeys(4).officeId, at: Date.now() },
        ],
        Date.now(),
      );
      const before = Date.now();

      // What the laptop records comes back with the next round, which `office sync` runs now.
      await joined.ledger.append({
        type: EVENT_TYPES.officeAdvertised,
        actor: 'system',
        subject: laptop.officeId,
        payload: { office: laptop.officeId, addresses: [laptopUrl], protocol: MESH_PROTOCOL },
      });
      const synced = await api<DataResponse<MeshView>>(daemon, '/v1/companies/acme/mesh/sync', {
        method: 'POST',
      });
      expect(synced.status).toBe(200);
      const view = synced.body.data;
      expect(view).toMatchObject({
        listening: daemon.meshUrl,
        advertised: [daemon.meshUrl],
        syncSeconds: 5,
        deferred: 0,
        conflicts: { open: 0, waitingForBoard: 0 },
      });
      expect(view.offices.find((o) => o.self)).toMatchObject({
        id: desk.officeId,
        name: 'Test Office',
        addresses: [daemon.meshUrl],
        agents: 12,
      });
      expect(laptopView(view)).toMatchObject({
        name: 'Laptop',
        status: 'enrolled',
        self: false,
        addresses: [laptopUrl],
        address: laptopUrl,
        agents: 0,
        lastError: null,
        failures: 0,
        pulled: 1,
      });
      expect(laptopView(view)?.pushed).toBe((await company.store.count()) - 1);
      expect(company.lastSynced.get(laptop.officeId)).toBeGreaterThan(0);
      expect(company.runner.state.rejected).toEqual([]);

      // Each heard from the other as they synced, and they exchanged what they heard.
      expect(Date.parse(laptopView(view)?.lastHeard as string)).toBeGreaterThanOrEqual(before);
      expect(laptopView(view)?.away).toBe(false);
      expect(view.offices.find((o) => o.name === 'Server')).toMatchObject({
        lastHeard: new Date(twoHoursAgo).toISOString(),
        away: true,
      });
      expect(view.awayMinutes).toBe(60);
      expect(view.offices.find((o) => o.self)).toMatchObject({ lastHeard: null, away: false });
      expect(company.presence.observations().map((o) => o.subject)).not.toContain(
        testOfficeKeys(4).officeId,
      );
      expect(served.presence.lastHeard(desk.officeId, Date.now())).toBeGreaterThanOrEqual(before);
      expect(served.presence.observations()).toContainEqual({
        observer: desk.officeId,
        subject: laptop.officeId,
        at: expect.any(Number),
      });

      // An office that cannot be reached is tried again later, waiting longer each time.
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await api(daemon, '/v1/companies/acme/mesh/sync', { method: 'POST' });
      await api(daemon, '/v1/companies/acme/mesh/sync', { method: 'POST' });
      const down = laptopView(await mesh());
      expect(down).toMatchObject({ failures: 2, address: laptopUrl });
      expect(down?.lastError).toMatch(/^Could not reach http:\/\/127\.0\.0\.1:\d+: /);
      expect(
        Date.parse(down?.nextAttempt as string) - Date.parse(down?.lastAttempt as string),
      ).toBeGreaterThanOrEqual(10_000);
    } finally {
      server.close();
    }
  });

  it('pairs a new office with a code, which then hosts the company and syncs it both ways', async () => {
    const desk = await start({ mesh: listening() });
    await createCompany(desk, { name: 'Acme' });
    const laptop = await startDaemon({
      home: join(home, 'laptop'),
      port: 0,
      logger: silentLogger,
      officeName: 'Laptop',
      git: false,
      agents: false,
      mesh: listening(),
    });
    daemons.push(laptop);
    const deskId = desk.office.keys.officeId;
    const laptopId = laptop.office.keys.officeId;

    const invited = await api<DataResponse<InviteResponse>>(desk, '/v1/companies/acme/invites', {
      method: 'POST',
      body: {},
    });
    expect(invited.status).toBe(201);
    expect(invited.body.data).toMatchObject({
      company: 'acme',
      office: { id: deskId, name: 'Test Office' },
      addresses: [desk.meshUrl],
      board: false,
    });
    const code = invited.body.data.code;
    const joinWith = (body: unknown) =>
      api<DataResponse<JoinResponse> & ApiErrorBody>(laptop, '/v1/office/join', {
        method: 'POST',
        body,
      });
    expect((await joinWith({ code: 'directorate-invite-nope' })).status).toBe(400);

    const joined = await joinWith({ code });
    expect(joined.status).toBe(201);
    const deskCompany = desk.companies.require('acme');
    expect(joined.body.data).toMatchObject({
      through: { id: deskId, name: 'Test Office' },
      office: { id: laptopId, name: 'Laptop' },
      company: {
        slug: 'acme',
        id: deskCompany.id,
        definitionProblem: null,
        conflicts: { open: 0, waitingForBoard: 0 },
      },
      board: false,
    });
    expect(joined.body.data.company.boardRefusal).toContain('cannot act for the Board');
    const copy = laptop.companies.require('acme');
    expect(copy.companyKey).toEqual(deskCompany.companyKey);
    expect(copy.definition.departments).toHaveLength(6);
    expect(joined.body.data.company.agents).toHaveLength(12);
    expect(joined.body.data.company.agents.every((a) => a.homeOffice === deskId)).toBe(true);
    // The files come from the ledger, so the laptop records no edits of its own.
    const deskFiles = await readCompanyRepo(deskCompany.dir);
    const laptopFiles = await readCompanyRepo(copy.dir);
    for (const path of ['charter.md', 'departments/engineering/department.yaml', 'agents/ceo.md']) {
      expect(laptopFiles.get(path)).toBe(deskFiles.get(path));
    }
    // company.yaml holds the same text, with the values the ledger owns written by each office.
    const yaml = (files: Map<string, string>) => files.get('company.yaml') ?? '';
    expect(canonicalize(yaml(laptopFiles))).toBe(canonicalize(yaml(deskFiles)));
    expect(ownedValues(yaml(laptopFiles))).toEqual(ownedValues(yaml(deskFiles)));
    const fileEvents = (await copy.store.readSince(0, 10_000)).filter(
      (s) => s.event.office === laptopId && s.event.type.startsWith('file.'),
    );
    expect(fileEvents).toEqual([]);

    // The laptop acts for the Board only once an office that can grants it (ADR-0030).
    const post = () =>
      api<ApiErrorBody>(laptop, '/v1/companies/acme/messages', {
        method: 'POST',
        body: { to: '#company', body: 'Hello from the laptop' },
      });
    const refused = await post();
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(
      `This office cannot act for the Board; grant it with \`directorate board grant acme ${laptopId}\` at an office that can`,
    );
    const laptopInvite = await api<ApiErrorBody>(laptop, '/v1/companies/acme/invites', {
      method: 'POST',
      body: {},
    });
    expect(laptopInvite.status).toBe(403);
    // The desk hears the laptop's Board key, which the laptop advertised, and grants it.
    await api(laptop, '/v1/companies/acme/mesh/sync', { method: 'POST' });
    const granted = await api<DataResponse<BoardChangeResponse>>(
      desk,
      '/v1/companies/acme/board/Laptop/grant',
      { method: 'POST' },
    );
    expect(granted.status).toBe(200);
    expect(granted.body.data.office).toEqual({ id: laptopId, name: 'Laptop' });
    expect(granted.body.data.board.devices.map((d) => [d.officeName, d.status, d.self])).toEqual([
      ['Test Office', 'enrolled', true],
      ['Laptop', 'enrolled', false],
    ]);
    const again = await api<ApiErrorBody>(desk, '/v1/companies/acme/board/Laptop/grant', {
      method: 'POST',
    });
    expect(again.body.error.message).toBe('Laptop can already act for the Board');
    await api(laptop, '/v1/companies/acme/mesh/sync', { method: 'POST' });
    const board = await api<DataResponse<BoardView>>(laptop, '/v1/companies/acme/board');
    expect(board.body.data).toMatchObject({ keyed: true, refusal: null, waiting: [] });

    // Both ways: the desk hears where the laptop is, and of the Board's message posted there.
    expect((await post()).status).toBe(201);
    await vi.waitFor(
      async () => {
        const messages = await api<MessagesPage>(
          desk,
          '/v1/companies/acme/channels/%23company/messages',
        );
        expect(messages.body.data.map((m) => m.body)).toContain('Hello from the laptop');
      },
      { timeout: 10_000, interval: 100 },
    );
    const mesh = (await api<DataResponse<MeshView>>(desk, '/v1/companies/acme/mesh')).body.data;
    expect(mesh.offices.find((o) => o.id === laptopId)).toMatchObject({
      name: 'Laptop',
      status: 'enrolled',
      addresses: [laptop.meshUrl],
    });
    expect(deskCompany.runner.state.rejected).toEqual([]);
    expect(copy.runner.state.rejected).toEqual([]);

    // The invite is spent: the laptop has the company, and nobody else may use it.
    expect((await joinWith({ code })).body.error.message).toBe(
      'This office already has the company, as "acme"',
    );
    const invite = decodePairingCode(code);
    if (!invite.ok) throw new Error(invite.reason);
    const refusal = (
      keys: ReturnType<typeof testOfficeKeys>,
      made = invite.value,
      protocol = MESH_PROTOCOL,
    ) =>
      requestToJoin(
        made,
        buildJoinRequest(made, keys, { name: 'Server', addresses: [], protocol }),
      ).then(
        () => null,
        (error: MeshRequestError) => [error.status, error.message],
      );
    expect(await refusal(testOfficeKeys(3))).toEqual([
      403,
      'The invite was already used by another office',
    ]);
    const unknown = createInvite({
      company: deskCompany.id,
      office: deskId,
      addresses: [desk.meshUrl as string],
    });
    expect(await refusal(testOfficeKeys(3), unknown)).toEqual([
      404,
      'The invite is unknown or has expired; make a new one',
    ]);
    // The company was founded with this protocol as its floor, so an older office cannot join.
    const fresh = decodePairingCode(
      (
        await api<DataResponse<InviteResponse>>(desk, '/v1/companies/acme/invites', {
          method: 'POST',
          body: {},
        })
      ).body.data.code,
    );
    if (!fresh.ok) throw new Error(fresh.reason);
    expect(await refusal(testOfficeKeys(3), fresh.value, MESH_PROTOCOL - 1)).toEqual([
      403,
      `This company needs Directorate protocol ${MESH_PROTOCOL}; upgrade this office`,
    ]);
  });

  it('pairs an office without a listener of its own, which syncs by reaching out', async () => {
    const desk = await start({ mesh: listening() });
    await createCompany(desk, { name: 'Acme' });
    const laptop = await startDaemon({
      home: join(home, 'laptop'),
      port: 0,
      logger: silentLogger,
      officeName: 'Laptop',
      git: false,
      agents: false,
    });
    daemons.push(laptop);
    expect(laptop.meshUrl).toBeNull();
    const invited = await api<DataResponse<InviteResponse>>(desk, '/v1/companies/acme/invites', {
      method: 'POST',
      body: { ttl_minutes: 5, board: true },
    });
    expect(invited.body.data.board).toBe(true);
    const joined = await api<DataResponse<JoinResponse>>(laptop, '/v1/office/join', {
      method: 'POST',
      body: { code: invited.body.data.code, slug: 'acme-co' },
    });
    expect(joined.status).toBe(201);
    // The invite enrolled the laptop's Board key with it, so it acts for the Board at once.
    expect(joined.body.data.board).toBe(true);
    const channel = (daemon: RunningDaemon, slug: string) =>
      api<MessagesPage>(daemon, `/v1/companies/${slug}/channels/%23company/messages`).then((r) =>
        r.body.data.map((m) => m.body),
      );

    // The laptop pushes its own entries to the desk...
    await api(laptop, '/v1/companies/acme-co/messages', {
      method: 'POST',
      body: { to: '#company', body: 'From the laptop' },
    });
    await vi.waitFor(async () => expect(await channel(desk, 'acme')).toContain('From the laptop'), {
      timeout: 10_000,
      interval: 100,
    });
    // ...and pulls the desk's, which cannot reach it, when it syncs.
    await api(desk, '/v1/companies/acme/messages', {
      method: 'POST',
      body: { to: '#company', body: 'From the desk' },
    });
    expect((await api(laptop, '/v1/companies/acme-co/mesh/sync', { method: 'POST' })).status).toBe(
      200,
    );
    expect(await channel(laptop, 'acme-co')).toContain('From the desk');
    const mesh = (await api<DataResponse<MeshView>>(desk, '/v1/companies/acme/mesh')).body.data;
    expect(mesh.offices.find((o) => o.id === laptop.office.keys.officeId)).toMatchObject({
      name: 'Laptop',
      addresses: [],
    });
  });

  it('revokes an office, which can no longer sync or join, and the Overseer moves its agents', async () => {
    const desk = await start({ mesh: listening() });
    await createCompany(desk, { name: 'Acme' });
    const laptop = await startDaemon({
      home: join(home, 'laptop'),
      port: 0,
      logger: silentLogger,
      officeName: 'Laptop',
      git: false,
      agents: false,
    });
    daemons.push(laptop);
    const deskId = desk.office.keys.officeId;
    const laptopId = laptop.office.keys.officeId;
    const invite = async () => {
      const made = await api<DataResponse<InviteResponse>>(desk, '/v1/companies/acme/invites', {
        method: 'POST',
        body: {},
      });
      return made.body.data.code;
    };
    const joined = await api(laptop, '/v1/office/join', {
      method: 'POST',
      body: { code: await invite() },
    });
    expect(joined.status).toBe(201);
    const move = (office: string) =>
      api(desk, '/v1/companies/acme/agents/cfo/move', { method: 'POST', body: { office } });
    expect((await move('Laptop')).status).toBe(200);

    const revoke = (ref: string, body: unknown = {}) =>
      api<DataResponse<RevokeOfficeResponse> & ApiErrorBody & { events: SignedEvent[] }>(
        desk,
        `/v1/companies/acme/offices/${encodeURIComponent(ref)}/revoke`,
        { method: 'POST', body },
      );
    expect((await revoke('Test Office')).body.error.message).toBe(
      'An office cannot revoke itself; revoke it from another office of the company',
    );
    const revoked = await revoke('laptop', { reason: 'Left on a train' });
    expect(revoked.status).toBe(200);
    // The laptop's agents move at once to an office that can host them: here, the desk.
    expect(revoked.body.data).toEqual({
      office: { id: laptopId, name: 'Laptop', status: 'revoked' },
      agents: [],
      moved: [{ agent: 'cfo', office: 'Test Office' }],
    });
    expect(revoked.body.events[0]?.payload).toEqual({
      office: laptopId,
      reason: 'Left on a train',
    });
    expect((await revoke(laptopId)).status).toBe(404);

    const company = desk.companies.require('acme');
    const cfo = company.runner.state.org.handles.cfo as string;
    expect(company.runner.state.org.agents[cfo]?.homeOffice).toBe(deskId);
    expect(revoked.body.events).toHaveLength(1);
    const mesh = (await api<DataResponse<MeshView>>(desk, '/v1/companies/acme/mesh')).body.data;
    expect(mesh.offices.find((o) => o.id === laptopId)).toMatchObject({
      status: 'revoked',
      agents: 0,
    });

    // The laptop is refused when it syncs, and cannot join again with a new code.
    const synced = await api<DataResponse<MeshView>>(laptop, '/v1/companies/acme/mesh/sync', {
      method: 'POST',
    });
    expect(synced.body.data.offices.find((o) => o.id === deskId)?.lastError).toMatch(
      /is not an enrolled office/,
    );
    const code = decodePairingCode(await invite());
    if (!code.ok) throw new Error(code.reason);
    const request = buildJoinRequest(code.value, laptop.office.keys, {
      name: 'Laptop',
      addresses: [],
      protocol: MESH_PROTOCOL,
    });
    await expect(requestToJoin(code.value, request)).rejects.toMatchObject({
      status: 403,
      message: 'That office was revoked; it cannot join again',
    });
  });

  it('advertises where it listens once, and again only when that changes', async () => {
    let daemon = await start({ mesh: listening({ advertise: ['http://desk.example:7420'] }) });
    await createCompany(daemon, { name: 'Acme' });
    expect(await advertisements(daemon)).toHaveLength(1);
    await stop(daemon);
    daemon = await start({ mesh: listening({ advertise: ['http://desk.example:7420'] }) });
    expect(await advertisements(daemon)).toHaveLength(1);
    await stop(daemon);
    daemon = await start({ mesh: listening({ advertise: ['https://desk.example'] }) });
    expect(await advertisements(daemon)).toHaveLength(2);
    const self = daemon.companies.require('acme').runner.state.offices[daemon.office.keys.officeId];
    expect(self?.addresses).toEqual(['https://desk.example']);
    // Without a mesh, it keeps the addresses it advertised.
    await stop(daemon);
    daemon = await start();
    expect(daemon.meshUrl).toBeNull();
    expect(await advertisements(daemon)).toHaveLength(2);
  });

  it('founds a company on its protocol, raises the floor once every office speaks it, and reads only below it', async () => {
    // A company made before the protocol floor.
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

    let daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const mesh = async (slug: string) =>
      (await api<DataResponse<MeshView>>(daemon, `/v1/companies/${slug}/mesh`)).body.data;
    const raise = (slug: string, floor: number) =>
      api<MutationResponse<RaiseFloorResponse>>(daemon, `/v1/companies/${slug}/board/floor`, {
        method: 'POST',
        body: { floor },
      });
    const refused = async (path: string, init: { method: string; body?: unknown }) => {
      const response = await api<ApiErrorBody>(daemon, path, init);
      return [response.status, response.body.error.message];
    };

    // A new company needs the protocol it was founded with.
    expect(await mesh('acme')).toMatchObject({
      protocol: MESH_PROTOCOL,
      floor: MESH_PROTOCOL,
      readOnly: null,
      offices: [{ self: true, protocol: MESH_PROTOCOL, behind: false }],
    });
    const floor = (n: number) => ({ method: 'POST', body: { floor: n } });
    expect(await refused('/v1/companies/acme/board/floor', floor(MESH_PROTOCOL))).toEqual([
      409,
      `The company already needs protocol ${MESH_PROTOCOL}`,
    ]);
    expect(await refused('/v1/companies/acme/board/floor', floor(MESH_PROTOCOL + 1))).toEqual([
      409,
      `Not every office speaks protocol ${MESH_PROTOCOL + 1} yet: Test Office (speaks ${MESH_PROTOCOL}). Upgrade them and let them sync, or revoke or retire the ones that are gone`,
    ]);

    // One made before the floor has none until the Board raises it.
    expect((await mesh('old-co')).floor).toBeNull();
    const raised = await raise('old-co', MESH_PROTOCOL);
    expect(raised.status).toBe(200);
    expect(raised.body.data).toEqual({ floor: MESH_PROTOCOL });
    expect(raised.body.events.map((e) => e.type)).toEqual(['protocol.raised']);
    expect((await mesh('old-co')).floor).toBe(MESH_PROTOCOL);

    // A floor above this office's protocol, as a newer office would raise, makes it read-only.
    const company = daemon.companies.require('acme');
    await company.ledger.append({
      type: EVENT_TYPES.protocolRaised,
      actor: 'board',
      payload: { floor: MESH_PROTOCOL + 1 },
    });
    await company.runner.idle();
    const needs = `This company needs Directorate protocol ${MESH_PROTOCOL + 1}; upgrade this office`;
    const readOnly = async () => {
      expect(await mesh('acme')).toMatchObject({
        floor: MESH_PROTOCOL + 1,
        readOnly: needs,
        offices: [{ self: true, behind: true }],
      });
      const message = { method: 'POST', body: { to: '#company', body: 'Hello' } };
      expect(await refused('/v1/companies/acme/messages', message)).toEqual([403, needs]);
      const autonomy = { method: 'PATCH', body: { autonomy: 'supervised' } };
      expect(await refused('/v1/companies/acme', autonomy)).toEqual([403, needs]);
      expect(await refused('/v1/companies/acme/agents/ceo/wake', { method: 'POST' })).toEqual([
        409,
        needs,
      ]);
      const board = await api<DataResponse<BoardView>>(daemon, '/v1/companies/acme/board');
      expect(board.body.data.refusal).toBe(needs);
      // Nor does Directorate write anything of its own but what this office speaks.
      const hosted = daemon.companies.require('acme');
      await expect(
        hosted.ledger.append({ type: EVENT_TYPES.agentWoke, actor: 'system', payload: {} }),
      ).rejects.toThrow(needs);
      expect(hosted.runner.state.rejected).toEqual([]);
    };
    await readOnly();
    // It stays so when it starts again, and writes nothing on the way.
    const count = await company.store.count();
    await stop(daemon);
    daemon = await start();
    await readOnly();
    expect(await daemon.companies.require('acme').store.count()).toBe(count);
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
      'office.advertised',
      'protocol.raised',
      ...Array(6).fill('department.config_loaded'),
      ...Array(12).fill('agent.hired'),
      'budget.set',
      ...Array(COMPANY_FILES).fill('file.written'),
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

  it('records the org of a company created before org records and Board keys, once', async () => {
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
    // Only its founder was ever in it, so it adopts Board keys too (ADR-0030), and it records no
    // protocol floor, which the Board raises.
    expect(detail.body.data).toMatchObject({
      events: FOUNDING_EVENTS,
      rejected: 0,
      orgProblems: [],
      boardRefusal: null,
    });
    expect(detail.body.data.agents).toHaveLength(12);
    const board = await api<DataResponse<BoardView>>(daemon, '/v1/companies/old-co/board');
    expect(board.body.data).toMatchObject({
      keyed: true,
      devices: [{ office: office.keys.officeId, self: true, status: 'enrolled' }],
    });
    await stop(daemon);

    const again = await start();
    const reopened = await api<DataResponse<CompanyDetail>>(again, '/v1/companies/old-co');
    expect(reopened.body.data.events).toBe(FOUNDING_EVENTS);
  });

  it('adopts Board keys for a company made before them, without the decisions the Board excludes', async () => {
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
    const founded = await foundCompany({
      keys: office.keys,
      store,
      clock: systemClock,
      name: 'Old Co',
      slug: 'old-co',
      officeName: office.name,
      template: 'software-studio',
    });
    // A laptop joined, and recorded a Board decision of its own.
    const laptop = testOfficeKeys(2);
    await founded.ledger.append({
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    const joined = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: systemClock,
      company: founded.company,
      bootstrap: [{ office: office.keys.officeId, publicKey: office.keys.publicKey }],
    });
    await joined.ledger.ingest(await store.readOrdered(null, 1000));
    const [decided] = await joined.ledger.append({
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'autonomous' },
    });
    if (!decided) throw new Error('nothing recorded');
    await founded.ledger.ingest([decided]);
    await store.close();

    const daemon = await start();
    const refusal =
      'This company was made before Board keys; adopt them with `directorate board adopt old-co`';
    const before = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/old-co');
    expect(before.body.data).toMatchObject({ autonomy: 'autonomous', boardRefusal: refusal });
    const refused = await api<ApiErrorBody>(daemon, '/v1/companies/old-co', {
      method: 'PATCH',
      body: { autonomy: 'supervised' },
    });
    expect([refused.status, refused.body.error.message]).toEqual([403, refusal]);

    const preview = await api<DataResponse<BoardAdoptionView>>(
      daemon,
      '/v1/companies/old-co/board/adoption',
    );
    expect(preview.body.data).toMatchObject({ adopted: null, refusal: null });
    const [self, other] = preview.body.data.offices;
    expect(self).toMatchObject({ name: 'Test Office', self: true });
    expect(self?.decisions.map((d) => d.type)).toContain('office.enrolled');
    expect(other).toMatchObject({
      name: 'Laptop',
      self: false,
      count: 1,
      decisions: [{ id: decided.id, type: 'autonomy.changed', actor: 'board' }],
    });

    const adopt = (exclude: string[]) =>
      api<MutationResponse<BoardAdoptionResponse>>(daemon, '/v1/companies/old-co/board/adopt', {
        method: 'POST',
        body: { exclude },
      });
    const founding = await adopt([founded.genesis.id]);
    expect(founding.status).toBe(400);
    const adopted = await adopt([decided.id]);
    expect(adopted.status).toBe(200);
    expect(adopted.body.data).toMatchObject({
      excluded: [decided.id],
      board: { keyed: true, refusal: null, devices: [{ self: true, status: 'enrolled' }] },
    });
    // The org waited for this office to act for the Board too.
    const after = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/old-co');
    expect(after.body.data).toMatchObject({
      autonomy: 'balanced',
      boardRefusal: null,
      rejected: 1,
    });
    expect(after.body.data.agents).toHaveLength(12);
    const changed = await api(daemon, '/v1/companies/old-co', {
      method: 'PATCH',
      body: { autonomy: 'supervised' },
    });
    expect(changed.status).toBe(200);
    const twice = await adopt([]);
    expect(twice.status).toBe(409);
  });
});

describe('approvals', () => {
  it("lists the Board's queue, shows an approval and records the Board's decision", async () => {
    const infos: unknown[][] = [];
    const logger = { ...silentLogger, info: (...args: unknown[]) => infos.push(args) };
    const daemon = await start({ logger });
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    await company.runner.idle();
    const cto = company.runner.state.org.handles.cto as `agt_${string}`;
    const approval = newId('apr');
    await company.ledger.append({
      type: EVENT_TYPES.approvalRequested,
      actor: cto,
      payload: {
        approval,
        tool: null,
        arguments: null,
        class: null,
        summary: 'May we adopt Rust for the build tools?',
        reason: 'They are slow.',
        reviewers: ['board'],
        rule: 'decision',
      },
    });
    await vi.waitFor(() =>
      expect(infos.filter(([m]) => m === 'Approval waiting for the Board')).toEqual([
        [
          'Approval waiting for the Board',
          {
            slug: 'acme',
            approval,
            from: 'cto',
            summary: 'May we adopt Rust for the build tools?',
          },
        ],
      ]),
    );

    const queue = async (query = '') =>
      api<DataResponse<ApprovalSummary[]>>(daemon, `/v1/companies/acme/approvals${query}`);
    expect((await queue()).body.data).toEqual([
      expect.objectContaining({
        id: approval,
        status: 'pending',
        requester: { id: cto, name: '@cto' },
        tool: null,
        rule: 'decision',
        waitingOn: { id: 'board', name: 'board' },
        decidedAt: null,
      }),
    ]);
    expect((await queue('?board=true')).body.data).toHaveLength(1);
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.body.data.approvalsWaiting).toBe(1);
    const shown = await api<DataResponse<ApprovalDetail>>(
      daemon,
      `/v1/companies/acme/approvals/${approval.slice(4, 14)}`,
    );
    expect(shown.body.data).toMatchObject({
      id: approval,
      reason: 'They are slow.',
      arguments: null,
      reviewers: [{ id: 'board', name: 'board' }],
      decisions: [],
      executed: null,
    });

    const decide = (body: unknown) =>
      api<MutationResponse<ApprovalDetail>>(
        daemon,
        `/v1/companies/acme/approvals/${approval}/decide`,
        {
          method: 'POST',
          body,
        },
      );
    expect((await decide({ verdict: 'maybe' })).status).toBe(400);
    const decided = await decide({ verdict: 'approved', note: 'Try it on one tool first.' });
    expect(decided.status).toBe(200);
    expect(decided.body.data).toMatchObject({
      status: 'approved',
      waitingOn: null,
      decisions: [
        {
          by: { id: 'board', name: 'board' },
          verdict: 'approved',
          note: 'Try it on one tool first.',
        },
      ],
    });
    expect(decided.body.events).toEqual([
      expect.objectContaining({ type: 'approval.decided', actor: 'board' }),
    ]);
    expect(company.runner.state.governance.notices[cto]).toMatchObject([
      { item: approval, reason: 'approval_decided' },
    ]);
    expect((await decide({ verdict: 'denied' })).status).toBe(409);
    expect((await api(daemon, '/v1/companies/acme/approvals/apr_nope')).status).toBe(404);
    expect((await queue()).body.data).toEqual([]);
    expect((await queue('?status=all')).body.data).toHaveLength(1);
    expect((await queue('?status=open')).status).toBe(400);
  });

  it('runs an approved action as the agent that asked, once the Board approves it', async () => {
    const infos: unknown[][] = [];
    const logger = { ...silentLogger, info: (...args: unknown[]) => infos.push(args) };
    const daemon = await start({ logger });
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const goal = (
      await api<MutationResponse<GoalDetail>>(daemon, '/v1/companies/acme/goals', {
        method: 'POST',
        body: { title: 'Ship the beta', outcome: 'People use it.', dod: ['It is live'] },
      })
    ).body.data.id;
    await company.runner.idle();
    const ceo = company.runner.state.org.handles.ceo as `agt_${string}`;
    const approval = newId('apr');
    await company.ledger.append({
      type: EVENT_TYPES.approvalRequested,
      actor: ceo,
      payload: {
        approval,
        tool: 'goal.plan',
        arguments: {
          goal,
          initiatives: [
            { title: 'Build sign-up', scope: 'The form.', dod: ['It works'], owner: 'eng-head' },
          ],
        },
        class: 'plan',
        summary: 'Plan "Ship the beta" into 1 initiative for @eng-head',
        reason: '',
        reviewers: ['board'],
        rule: 'autonomy:supervised',
      },
    });
    await company.runner.idle();
    const decided = await api<MutationResponse<ApprovalDetail>>(
      daemon,
      `/v1/companies/acme/approvals/${approval}/decide`,
      { method: 'POST', body: { verdict: 'approved' } },
    );
    expect(decided.status).toBe(200);
    await company.scheduler.idle();
    await company.runner.idle();

    const shown = await api<DataResponse<ApprovalDetail>>(
      daemon,
      `/v1/companies/acme/approvals/${approval}`,
    );
    expect(shown.body.data.executed).toMatchObject({ ok: true, error: null });
    const detail = await api<DataResponse<GoalDetail>>(daemon, `/v1/companies/acme/goals/${goal}`);
    expect(detail.body.data.initiatives).toBe(1);
    await vi.waitFor(() =>
      expect(infos.filter(([m]) => m === 'Approved action ran')).toEqual([
        ['Approved action ran', { slug: 'acme', approval }],
      ]),
    );
  });
});

describe('budgets', () => {
  const budget = async (daemon: RunningDaemon) =>
    (await api<DataResponse<BudgetView>>(daemon, '/v1/companies/acme/budget')).body.data;
  const setBudget = (daemon: RunningDaemon, body: unknown) =>
    api<MutationResponse<BudgetView>>(daemon, '/v1/companies/acme/budget', {
      method: 'POST',
      body,
    });

  it("shows the company's caps and spend, and records the Board's caps", async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const founded = await budget(daemon);
    expect(founded).toMatchObject({
      period: new Date().toISOString().slice(0, 7),
      warnAt: 0.8,
      pauseAt: 1,
    });
    expect(founded.scopes[0]).toEqual({
      scope: 'company',
      name: 'Acme',
      period: founded.period,
      cap: 5_000_000,
      spent: 0,
      status: 'ok',
      byOffice: [],
      apart: null,
    });
    expect(founded.scopes.map((s) => s.name)).toEqual([
      'Acme',
      '#design-ux',
      '#documentation',
      '#engineering',
      '#qa',
      '#research',
      '#security',
    ]);

    await api(daemon, '/v1/companies/acme/agents/eng-head/wake', { method: 'POST' });
    const spent = await budget(daemon);
    const used = spent.scopes.find((s) => s.name === '@eng-head')?.spent ?? 0;
    expect(used).toBeGreaterThan(0);
    expect(spent.scopes.find((s) => s.name === '#engineering')?.spent).toBe(used);
    expect(spent.scopes[0]?.spent).toBe(used);
    expect(spent.scopes[0]?.byOffice).toEqual([
      { office: expect.stringMatching(/^ofc_/), name: expect.any(String), spent: used },
    ]);

    const capped = await setBudget(daemon, { scope: '#engineering', tokens: 100_000 });
    expect(capped.status).toBe(200);
    expect(capped.body.events).toEqual([
      expect.objectContaining({
        type: 'budget.set',
        actor: 'board',
        payload: {
          scope: 'department:engineering',
          tokens: 100_000,
          warnAt: null,
          pauseAt: null,
          approval: null,
        },
      }),
    ]);
    expect(capped.body.data.scopes.find((s) => s.name === '#engineering')).toMatchObject({
      cap: 100_000,
      status: 'ok',
    });
    expect(
      (await setBudget(daemon, { scope: '#engineering', tokens: 100_000 })).body.events,
    ).toEqual([]);
    expect((await setBudget(daemon, { scope: '@ceo', tokens: null })).body.events).toEqual([]);
    expect(
      (await setBudget(daemon, { scope: '#engineering', tokens: 1, warnAt: 0.5 })).status,
    ).toBe(400);
    expect((await setBudget(daemon, { scope: '#sales', tokens: 1 })).status).toBe(404);
    expect((await setBudget(daemon, { scope: 'company', tokens: 0 })).status).toBe(400);

    const company = await setBudget(daemon, { scope: 'company', tokens: 2_000_000, warnAt: 0.5 });
    expect(company.body.data).toMatchObject({ warnAt: 0.5, pauseAt: 1 });
    const yaml = await readFile(join(homePaths(home).companiesDir, 'acme', 'company.yaml'), 'utf8');
    expect(yaml).toMatch(/^ {2}tokens_per_month: 2000000$/m);
    expect(yaml).toMatch(/^ {2}warn_at: 0.5$/m);
  });

  it('records and logs the thresholds a lower cap crosses, and shows the scope paused', async () => {
    const warnings: unknown[][] = [];
    const logger = { ...silentLogger, warn: (...args: unknown[]) => warnings.push(args) };
    const daemon = await start({ logger });
    await createCompany(daemon, { name: 'Acme' });
    await api(daemon, '/v1/companies/acme/agents/eng-head/wake', { method: 'POST' });
    const capped = await setBudget(daemon, { scope: '@eng-head', tokens: 1000 });
    expect(capped.body.data.scopes.find((s) => s.name === '@eng-head')?.status).toBe('paused');

    await vi.waitFor(() => expect(warnings).toHaveLength(2));
    const spent = capped.body.data.scopes.find((s) => s.name === '@eng-head')?.spent;
    const period = capped.body.data.period;
    expect(warnings).toEqual([
      ['Budget warning', { slug: 'acme', scope: '@eng-head', period, spent, cap: 1000 }],
      ['Budget paused', { slug: 'acme', scope: '@eng-head', period, spent, cap: 1000 }],
    ]);
    const events = await api<EventsPage>(
      daemon,
      `/v1/companies/acme/events?limit=${EVENTS_PAGE_MAX}`,
    );
    const crossed = events.body.data
      .map((r) => r.event)
      .filter((e) => e.type === 'budget.threshold_crossed');
    expect(crossed.map((e) => [e.actor, (e.payload as { level: string }).level])).toEqual([
      ['system', 'warn'],
      ['system', 'pause'],
    ]);
  });

  it('records edits to the budget in company.yaml made while the daemon was down', async () => {
    const first = await start();
    await createCompany(first, { name: 'Acme' });
    await stop(first);
    const path = join(homePaths(home).companiesDir, 'acme', 'company.yaml');
    await writeFile(
      path,
      (await readFile(path, 'utf8')).replace(/tokens_per_month: \d+/, 'tokens_per_month: 123456'),
    );

    const daemon = await start();
    expect((await budget(daemon)).scopes[0]).toMatchObject({ cap: 123_456 });
    const events = await api<EventsPage>(daemon, '/v1/companies/acme/events');
    expect(events.body.data.at(-1)?.event).toMatchObject({
      type: 'budget.set',
      actor: 'board',
      payload: { scope: 'company', tokens: 123_456 },
    });
    await stop(daemon);
    const again = await start();
    const reopened = await api<EventsPage>(again, '/v1/companies/acme/events');
    expect(reopened.body.data).toHaveLength(FOUNDING_EVENTS + 1);
  });

  it("writes the CFO's approved change to the company's cap back to company.yaml", async () => {
    const infos: unknown[][] = [];
    const logger = { ...silentLogger, info: (...args: unknown[]) => infos.push(args) };
    const first = await start({ logger });
    await createCompany(first, { name: 'Acme' });
    const company = first.companies.require('acme');
    await company.runner.idle();
    const cfo = company.runner.state.org.handles.cfo as `agt_${string}`;
    const approval = newId('apr');
    await company.ledger.append({
      type: EVENT_TYPES.approvalRequested,
      actor: cfo,
      payload: {
        approval,
        tool: 'budget.manage',
        arguments: { scope: 'company', tokens: 7_000_000 },
        class: 'raise',
        summary: 'Cap the company at 7,000,000 tokens a month',
        reason: '',
        reviewers: ['board'],
        rule: 'class:raise',
      },
    });
    await company.runner.idle();
    const decided = await api(first, `/v1/companies/acme/approvals/${approval}/decide`, {
      method: 'POST',
      body: { verdict: 'approved' },
    });
    expect(decided.status).toBe(200);
    await company.scheduler.idle();
    await vi.waitFor(() =>
      expect(infos.filter(([m]) => m === "Wrote the company's new cap to company.yaml")).toEqual([
        [
          "Wrote the company's new cap to company.yaml",
          { slug: 'acme', by: 'cfo', tokensPerMonth: 7_000_000 },
        ],
      ]),
    );
    expect((await budget(first)).scopes[0]).toMatchObject({ cap: 7_000_000 });
    const path = join(homePaths(home).companiesDir, 'acme', 'company.yaml');
    expect(await readFile(path, 'utf8')).toContain('tokens_per_month: 7000000');
    const events = async (daemon: RunningDaemon) =>
      (await api<EventsPage>(daemon, `/v1/companies/acme/events?limit=${EVENTS_PAGE_MAX}`)).body
        .data;
    const before = (await events(first)).length;

    // Opened again, the file agrees with the ledger: nothing is recorded as the Board's edit.
    await stop(first);
    const again = await start();
    expect((await budget(again)).scopes[0]).toMatchObject({ cap: 7_000_000 });
    expect(await events(again)).toHaveLength(before);
  });
});

describe('security rules', () => {
  const rules = async (daemon: RunningDaemon) =>
    (await api<DataResponse<PolicyRuleInfo[]>>(daemon, '/v1/companies/acme/policy')).body.data;
  const add = (daemon: RunningDaemon, body: unknown) =>
    api<MutationResponse<PolicyRuleInfo>>(daemon, '/v1/companies/acme/policy', {
      method: 'POST',
      body,
    });
  const remove = (daemon: RunningDaemon, rule: string, body: unknown) =>
    api<MutationResponse<PolicyRuleInfo>>(daemon, `/v1/companies/acme/policy/${rule}/remove`, {
      method: 'POST',
      body,
    });

  it('lists, adds and removes rules for the Board, and refuses bad ones', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    expect(await rules(daemon)).toEqual([]);

    const denied = await add(daemon, {
      effect: 'deny',
      tools: ['shell.run'],
      department: '#engineering',
      reason: 'No shells yet.',
    });
    expect(denied.status).toBe(201);
    expect(denied.body.data).toMatchObject({
      effect: 'deny',
      tools: ['shell.run'],
      department: 'engineering',
      agent: null,
      reason: 'No shells yet.',
      description: 'anyone in #engineering may not use shell.run',
      addedBy: { id: 'board', name: 'board' },
    });
    expect(denied.body.events).toEqual([
      expect.objectContaining({ type: 'policy.rule_added', actor: 'board' }),
    ]);
    const reviewed = await add(daemon, {
      effect: 'review',
      tools: ['wiki.write', 'web.fetch'],
      agent: '@eng-head',
      reason: 'Check it.',
    });
    expect(reviewed.body.data).toMatchObject({
      agent: { name: '@eng-head' },
      description: "@eng-head needs the CISO's review to use wiki.write, web.fetch",
    });
    expect((await rules(daemon)).map((r) => r.id)).toEqual([
      denied.body.data.id,
      reviewed.body.data.id,
    ]);

    const bad = (body: Record<string, unknown>) =>
      add(daemon, { effect: 'deny', tools: ['shell.run'], reason: 'No.', ...body });
    expect((await bad({ department: 'sales' })).status).toBe(404);
    expect((await bad({ agent: '@ghost' })).status).toBe(404);
    expect((await bad({ agent: 'ceo', department: 'qa' })).status).toBe(400);
    expect((await bad({ tools: ['policy.manage'] })).status).toBe(400);
    expect((await bad({ effect: 'allow' })).status).toBe(400);

    const removed = await remove(daemon, denied.body.data.id.slice(0, 14), {
      reason: 'Sandboxed.',
    });
    expect(removed.status).toBe(200);
    expect(removed.body.data.id).toBe(denied.body.data.id);
    expect(removed.body.events).toEqual([
      expect.objectContaining({
        type: 'policy.rule_removed',
        payload: { rule: denied.body.data.id, reason: 'Sandboxed.', approval: null },
      }),
    ]);
    expect((await remove(daemon, denied.body.data.id, { reason: 'Again.' })).status).toBe(404);
    expect((await remove(daemon, reviewed.body.data.id, {})).status).toBe(400);

    await stop(daemon);
    const again = await start();
    expect((await rules(again)).map((r) => r.id)).toEqual([reviewed.body.data.id]);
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

describe('work', () => {
  const setGoal = (daemon: RunningDaemon, body: unknown) =>
    api<MutationResponse<GoalDetail>>(daemon, '/v1/companies/acme/goals', {
      method: 'POST',
      body,
    });
  const cancel = (daemon: RunningDaemon, item: string, reason = 'Not needed.') =>
    api<MutationResponse<CancelResult> & ApiErrorBody>(
      daemon,
      `/v1/companies/acme/work/${item}/cancel`,
      { method: 'POST', body: { reason } },
    );

  /** Writes a work entry as an agent would, and fails if the company rejects it. */
  async function acting(daemon: RunningDaemon) {
    const company = daemon.companies.require('acme');
    await company.runner.idle();
    const agent = (handle: string) => company.runner.state.org.handles[handle] as `agt_${string}`;
    const write = async (handle: string, type: string, payload: { [key: string]: JsonValue }) => {
      const [event] = await company.ledger.append({ type, actor: agent(handle), payload });
      await company.runner.idle();
      const rejected = company.runner.state.rejected.find((r) => r.id === event?.id);
      if (rejected) throw new Error(`${type} was rejected: ${rejected.reason}`);
    };
    const plan = async (goal: string, tasks = 1) => {
      const initiative = newId('ini');
      await write('ceo', EVENT_TYPES.initiativeCreated, {
        initiative,
        goal,
        title: 'Sign-up flow',
        scope: 'The sign-up page and API.',
        dod: ['Page and API exist'],
        owner: agent('eng-head'),
      });
      const ids: string[] = [];
      for (let i = 0; i < tasks; i++) {
        const task = newId('tsk');
        ids.push(task);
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
      }
      return { initiative, tasks: ids };
    };
    return { agent, write, plan };
  }

  it('lets the Board set a goal and follow it through review, audits and sign-off', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const set = await setGoal(daemon, {
      title: 'Ship the beta',
      outcome: 'Customers can sign up.',
      dod: ['Sign-up works'],
      signOffRequired: true,
    });
    expect(set.status).toBe(201);
    expect(set.body.data).toMatchObject({
      status: 'planned',
      priority: 'normal',
      signOffRequired: true,
      owner: { name: '@ceo' },
      auditor: { name: '@ceo' },
      initiatives: 0,
      initiativeList: [],
    });
    const goal = set.body.data.id;
    expect(set.body.events).toEqual([
      expect.objectContaining({ type: 'goal.set', actor: 'board', subject: goal }),
    ]);

    const { write, plan } = await acting(daemon);
    const { initiative, tasks } = await plan(goal);
    const task = tasks[0] as string;
    const goals = await api<DataResponse<GoalSummary[]>>(daemon, '/v1/companies/acme/goals');
    expect(goals.body.data).toEqual([
      expect.objectContaining({
        id: goal,
        status: 'active',
        initiatives: 1,
        tasks: 1,
        tasksDone: 0,
      }),
    ]);
    const tree = await api<DataResponse<GoalDetail>>(
      daemon,
      `/v1/companies/acme/goals/${goal.slice(0, 20)}`,
    );
    expect(tree.body.data).toMatchObject({
      id: goal,
      initiativeList: [
        {
          id: initiative,
          owner: { name: '@eng-head' },
          taskList: [
            { id: task, status: 'ready', gates: ['qa'], assignee: { name: '@software-engineer' } },
          ],
        },
      ],
    });

    const mine = await api<DataResponse<TaskSummary[]>>(
      daemon,
      '/v1/companies/acme/tasks?assignee=software-engineer',
    );
    expect(mine.body.data.map((t) => t.id)).toEqual([task]);
    const none = await api<DataResponse<TaskSummary[]>>(
      daemon,
      '/v1/companies/acme/tasks?assignee=cto',
    );
    expect(none.body.data).toEqual([]);

    await write('software-engineer', EVENT_TYPES.taskSubmitted, {
      task,
      round: 1,
      summary: 'Built it.',
      result: 'POST /signup returns 201.',
    });
    const detail = await api<DataResponse<TaskDetail>>(daemon, `/v1/companies/acme/tasks/${task}`);
    expect(detail.body.data).toMatchObject({
      status: 'in_review',
      round: 1,
      goalTitle: 'Ship the beta',
      initiativeTitle: 'Sign-up flow',
      createdBy: { name: '@eng-head' },
      reviewers: [{ gate: 'qa', reviewer: { name: '@qa-head' }, verdict: null }],
      submissions: [{ round: 1, summary: 'Built it.', result: 'POST /signup returns 201.' }],
    });

    await write('qa-head', EVENT_TYPES.reviewSubmitted, {
      task,
      round: 1,
      gate: 'qa',
      verdict: 'passed',
      findings: [],
    });
    const auditing = await api<DataResponse<InitiativeDetail>>(
      daemon,
      `/v1/companies/acme/initiatives/${initiative}`,
    );
    expect(auditing.body.data).toMatchObject({
      status: 'auditing',
      goalTitle: 'Ship the beta',
      auditor: { name: '@cto' },
      tasks: 1,
      tasksDone: 1,
    });
    await write('cto', EVENT_TYPES.workAudited, {
      item: initiative,
      verdict: 'passed',
      notes: 'OK.',
    });
    await write('ceo', EVENT_TYPES.workAudited, { item: goal, verdict: 'passed', notes: 'Done.' });

    const signed = await api<MutationResponse<GoalDetail>>(
      daemon,
      `/v1/companies/acme/goals/${goal}/sign-off`,
      { method: 'POST', body: { approved: true, note: 'Ship it.' } },
    );
    expect(signed.status).toBe(200);
    expect(signed.body.data).toMatchObject({
      status: 'closed',
      tasksDone: 1,
      audits: [{ by: { name: '@ceo' }, verdict: 'passed', notes: 'Done.' }],
      signOffs: [{ approved: true, note: 'Ship it.' }],
    });
    expect(signed.body.events).toEqual([
      expect.objectContaining({ type: 'goal.signed_off', actor: 'board', subject: goal }),
    ]);
  });

  it('cancels work, cascading to open children, and refuses what the rules do not allow', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const bad: unknown[] = [
      { title: 'T', outcome: 'O', dod: [] },
      { title: 'T', dod: ['D'] },
      { title: 'T', outcome: 'O', dod: ['D'], priority: 'urgent' },
    ];
    for (const body of bad)
      expect((await setGoal(daemon, body)).status, JSON.stringify(body)).toBe(400);

    const goal = (await setGoal(daemon, { title: 'T', outcome: 'O', dod: ['D'] })).body.data.id;
    const { initiative, tasks } = await (await acting(daemon)).plan(goal, 2);
    const [first, second] = tasks as [string, string];

    const early = await api<ApiErrorBody>(daemon, `/v1/companies/acme/goals/${goal}/sign-off`, {
      method: 'POST',
      body: { approved: true },
    });
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('The goal is active, not awaiting sign-off');

    const ambiguous = await api<ApiErrorBody>(
      daemon,
      `/v1/companies/acme/tasks/${first.slice(0, 8)}`,
    );
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.error.message).toMatch(/matches 2 tasks/);

    const one = await cancel(daemon, first);
    expect(one.status).toBe(200);
    expect(one.body.data).toEqual({ item: first, kind: 'task', cancelled: [first] });
    expect(one.body.events).toEqual([
      expect.objectContaining({ type: 'work.cancelled', actor: 'board', subject: first }),
    ]);

    const all = await cancel(daemon, goal, 'Change of plans.');
    expect(all.body.data).toEqual({
      item: goal,
      kind: 'goal',
      cancelled: [goal, initiative, second],
    });
    const again = await cancel(daemon, goal);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('The goal is cancelled');
    expect((await cancel(daemon, 'gol_nope1234')).status).toBe(404);
    expect((await cancel(daemon, 'nonsense')).body.error.message).toBe(
      '"nonsense" is not a goal, initiative or task id',
    );

    const open = await api<DataResponse<TaskSummary[]>>(daemon, '/v1/companies/acme/tasks');
    expect(open.body.data).toEqual([]);
    const cancelled = await api<DataResponse<TaskSummary[]>>(
      daemon,
      '/v1/companies/acme/tasks?status=cancelled',
    );
    expect(cancelled.body.data.map((t) => t.id)).toEqual([first, second]);
    const detail = await api<DataResponse<TaskDetail>>(
      daemon,
      `/v1/companies/acme/tasks/${second}`,
    );
    expect(detail.body.data.cancellation).toMatchObject({
      item: goal,
      by: { name: 'board' },
      reason: 'Change of plans.',
    });
    expect((await api(daemon, '/v1/companies/acme/tasks?status=bogus')).status).toBe(400);
    expect((await api(daemon, '/v1/companies/acme/goals/gol_missing1')).status).toBe(404);
    expect((await api(daemon, '/v1/companies/acme/initiatives/ini_')).status).toBe(404);
  });
});

describe('knowledge', () => {
  it('searches messages and work, ranked, as the Board or as an agent sees them', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const post = async (to: string, body: string) =>
      (
        await api<MutationResponse<MessageInfo>>(daemon, '/v1/companies/acme/messages', {
          method: 'POST',
          body: { to, body },
        })
      ).body.data.id;
    const everyone = await post('#company', 'Hotfixes need a ticket before they ship.');
    const qa = await post('#qa', 'Hotfix test plans live in the QA folder.');
    const dm = await post('@ceo', 'Keep the hotfix budget between us.');
    const goal = await api<MutationResponse<GoalDetail>>(daemon, '/v1/companies/acme/goals', {
      method: 'POST',
      body: { title: 'Faster hotfixes', outcome: 'A hotfix ships in a day.', dod: ['One day'] },
    });
    type Search = DataResponse<SearchResults>;
    const search = (query: string) =>
      api<Search & ApiErrorBody>(daemon, `/v1/companies/acme/knowledge/search?${query}`);

    const board = await search('q=hotfixes');
    expect(board.status).toBe(200);
    expect(board.body.data).toMatchObject({ query: 'hotfixes', viewer: { id: 'board' } });
    expect(board.body.data.hits.map((h) => h.ref).sort()).toEqual(
      [everyone, qa, dm, goal.body.data.id].sort(),
    );
    // Work counts more than a message, so the goal (which says hotfix twice) leads.
    expect(board.body.data.hits[0]).toMatchObject({
      ref: goal.body.data.id,
      source: 'work',
      title: 'Faster hotfixes',
      stale: false,
    });
    expect(board.body.data.hits.find((h) => h.ref === everyone)).toMatchObject({
      source: 'message',
      title: 'the Board in #company',
      snippet: 'Hotfixes need a ticket before they ship.',
    });

    const engineer = await search('q=hotfix&as=software-engineer&limit=5');
    expect(engineer.body.data.viewer).toMatchObject({ name: '@software-engineer' });
    expect(engineer.body.data.hits.map((h) => h.ref).sort()).toEqual(
      [everyone, goal.body.data.id].sort(),
    );
    expect((await search('q=hotfix&limit=1')).body.data.hits).toHaveLength(1);
    expect((await search('q=nothing+like+it')).body.data.hits).toEqual([]);

    expect((await search('q=%20')).body.error.message).toContain('Give something to search for');
    expect((await search(`q=${'x'.repeat(501)}`)).status).toBe(400);
    expect((await search('q=hotfix&limit=51')).status).toBe(400);
    expect((await search('q=hotfix&as=ghost')).status).toBe(404);
  });

  it('adds semantic search once the company names an embedding model', async () => {
    const first = await start();
    await createCompany(first, { name: 'Acme' });
    await stop(first);
    const file = join(home, 'companies', 'acme', 'company.yaml');
    await writeFile(
      file,
      `${await readFile(file, 'utf8')}\nknowledge:\n  embedding_model: mock/hash\n`,
    );
    const daemon = await start();
    const write = async (body: unknown) =>
      (
        await api<MutationResponse<PageDetail>>(daemon, '/v1/companies/acme/wiki', {
          method: 'POST',
          body,
        })
      ).body.data;
    const open = await write({
      title: 'Deploying',
      kind: 'playbook',
      body: 'Deploying happens on Fridays with the release script.',
    });
    await write({
      title: 'Redeploy checklist',
      kind: 'playbook',
      body: 'Only QA may redeploy a release.',
      department: 'qa',
      acl: { read: ['#qa'] },
    });
    await daemon.companies.require('acme').embedder.flush();

    // "redeploy" is not a word the open page uses: only its embedding is close. The restricted
    // page does use it, so it is found by keyword, but it is never sent to the embedding model.
    const hits = (
      await api<DataResponse<SearchResults>>(
        daemon,
        '/v1/companies/acme/knowledge/search?q=redeploy&as=eng-head',
      )
    ).body.data.hits;
    expect(hits.map((h) => h.ref)).toEqual([open.id]);
    await stop(daemon);
    const store = new SqliteVectorStore(
      join(companyPaths(homePaths(home).companiesDir, 'acme').stateDir, 'embeddings.db'),
    );
    expect(store.load('mock/hash').size).toBe(1);
    store.close();
  });

  it('lets the Board publish, revise and archive pages, and lists candidates', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    type Page = MutationResponse<PageDetail> & ApiErrorBody;
    const wiki = '/v1/companies/acme/wiki';
    const write = (body: unknown) => api<Page>(daemon, wiki, { method: 'POST', body });
    const revise = (ref: string, body: unknown) =>
      api<Page>(daemon, `${wiki}/${encodeURIComponent(ref)}`, { method: 'PATCH', body });
    const show = (ref: string) =>
      api<DataResponse<PageDetail> & ApiErrorBody>(daemon, `${wiki}/${encodeURIComponent(ref)}`);
    const list = (query = '') =>
      api<DataResponse<PageSummary[]> & ApiErrorBody>(daemon, `${wiki}${query}`);

    const created = await write({ title: 'Release schedule', kind: 'faq', body: 'Fridays.' });
    expect(created.status).toBe(201);
    const page = created.body.data;
    expect(page).toMatchObject({
      path: 'wiki/faq/release-schedule.md',
      kind: 'faq',
      status: 'published',
      version: 1,
      restricted: false,
      acl: null,
      createdBy: { id: 'board', name: 'board' },
    });
    expect(created.body.events).toEqual([
      expect.objectContaining({ type: 'wiki.page_written', actor: 'board', subject: page.id }),
    ]);
    expect(page.revision).toBe(created.body.events[0]?.id);
    const twin = await write({ title: 'Release schedule', kind: 'faq', body: 'Another copy.' });
    expect(twin.body.data.path).toBe('wiki/faq/release-schedule-2.md');

    const revised = await revise(page.id, {
      base: page.revision,
      title: 'Release schedule and times',
      body: 'Fridays at noon.',
    });
    expect(revised.status).toBe(200);
    expect(revised.body.data).toMatchObject({
      version: 2,
      path: page.path,
      title: 'Release schedule and times',
      body: 'Fridays at noon.',
    });
    expect(revised.body.data.revisions.map((r) => r.version)).toEqual([1, 2]);
    const stale = await revise(page.id, { base: page.revision, body: 'Thursdays.' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toContain('The page changed since you read it');
    const same = await revise(page.id, { base: revised.body.data.revision });
    expect(same.body.error.message).toBe('Nothing to change');

    expect((await show(page.path)).body.data.id).toBe(page.id);
    expect((await show(page.id.slice(0, -2))).body.data.id).toBe(page.id);
    expect((await show(page.id.slice(0, 8))).status).toBe(400);
    expect((await show('pag_nope0000')).status).toBe(404);

    const rota = await write({
      title: 'Hotfix rota',
      kind: 'playbook',
      body: 'Hotfix reviewers rotate weekly.',
      department: 'qa',
      acl: { read: ['#qa'] },
    });
    expect(rota.body.data).toMatchObject({
      path: 'wiki/playbooks/hotfix-rota.md',
      restricted: true,
    });
    const search = async (query: string) =>
      (
        await api<DataResponse<SearchResults>>(
          daemon,
          `/v1/companies/acme/knowledge/search?${query}`,
        )
      ).body.data.hits.map((h) => h.ref);
    expect(await search('q=hotfix&as=software-engineer')).toEqual([]);
    expect(await search('q=hotfix&as=qa-head')).toEqual([rota.body.data.id]);

    const refused: [unknown, number, string][] = [
      [{ title: 'X', kind: 'faq', body: 'x', department: 'sales' }, 409, 'no department "sales"'],
      [{ title: 'X', kind: 'faq', body: 'x', acl: { read: ['@ghost'] } }, 409, 'no agent @ghost'],
      [{ title: 'X', kind: 'nope', body: 'x' }, 400, 'invalid'],
      [{ title: 'X', kind: 'faq', body: '  ' }, 400, 'invalid'],
    ];
    for (const [body, status, message] of refused) {
      const result = await write(body);
      expect(result.status, JSON.stringify(body)).toBe(status);
      expect(result.body.error.message).toContain(message);
    }

    const archive = () =>
      api<Page>(daemon, `${wiki}/${twin.body.data.id}/archive`, {
        method: 'POST',
        body: { reason: 'A duplicate.' },
      });
    expect((await archive()).body.data.status).toBe('archived');
    expect((await archive()).status).toBe(409);
    expect((await list()).body.data.map((p) => p.path)).toEqual([
      'wiki/faq/release-schedule.md',
      'wiki/playbooks/hotfix-rota.md',
    ]);
    expect((await list('?status=all')).body.data).toHaveLength(3);
    expect((await list('?status=archived')).body.data.map((p) => p.id)).toEqual([
      twin.body.data.id,
    ]);
    expect((await list('?status=bogus')).status).toBe(400);
    expect(await search('q=copy')).toEqual([]);

    // An engineer proposes a change; the Board promotes it in a revision that resolves it.
    const company = daemon.companies.require('acme');
    const candidate = newId('kcd');
    await company.ledger.append({
      type: EVENT_TYPES.knowledgeCandidateProposed,
      actor: company.runner.state.org.handles['software-engineer'] as `agt_${string}`,
      payload: {
        candidate,
        page: page.id,
        base: revised.body.data.revision,
        title: 'Release schedule and times',
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Fridays at one.',
        sources: [],
      },
    });
    const candidates = (query = '') =>
      api<DataResponse<CandidateInfo[]> & ApiErrorBody>(
        daemon,
        `/v1/companies/acme/knowledge/candidates${query}`,
      );
    expect((await candidates()).body.data).toEqual([
      expect.objectContaining({
        id: candidate,
        source: 'proposal',
        status: 'pending',
        proposedBy: expect.objectContaining({ name: '@software-engineer' }),
        page: page.id,
        body: 'Fridays at one.',
      }),
    ]);
    const promoted = await revise(page.id, {
      base: revised.body.data.revision,
      body: 'Fridays at one.',
      resolves: [candidate],
    });
    expect(promoted.body.data).toMatchObject({ version: 3, candidates: [candidate] });
    expect((await candidates()).body.data).toEqual([]);
    expect((await candidates('?status=promoted')).body.data[0]).toMatchObject({
      id: candidate,
      resolution: { by: { id: 'board' }, page: page.id },
    });
    expect((await candidates('?status=bogus')).status).toBe(400);
  });

  it("lists the questions agents ask, and answers those that reach the Board's queue", async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    await company.runner.idle();
    const agent = (handle: string) => company.runner.state.org.handles[handle] as `agt_${string}`;
    const ask = async (handle: string, body: string, routedTo: string[]) => {
      const question = newId('qst');
      await company.ledger.append({
        type: EVENT_TYPES.questionAsked,
        actor: agent(handle),
        payload: {
          question,
          body,
          to: { kind: 'experts' },
          kbHits: [],
          depth: 1,
          inReplyTo: null,
          routedTo,
        },
      });
      await company.runner.idle();
      return question;
    };
    const engineer = await ask('software-engineer', 'How do we test the sign-up API?', [
      agent('qa-head'),
    ]);
    const unclaimed = await ask('ceo', 'What does a hotfix cost us?\nRoughly.', ['board']);
    expect(company.runner.state.rejected).toEqual([]);

    const questions = '/v1/companies/acme/questions';
    const list = (query = '') =>
      api<DataResponse<QuestionSummary[]> & ApiErrorBody>(daemon, `${questions}${query}`);
    expect((await list()).body.data).toEqual([
      expect.objectContaining({
        id: engineer,
        asker: expect.objectContaining({ name: '@software-engineer' }),
        to: 'experts',
        status: 'open',
        title: 'How do we test the sign-up API?',
        waitingOn: [expect.objectContaining({ name: '@qa-head' })],
        board: false,
      }),
      expect.objectContaining({
        id: unclaimed,
        title: 'What does a hotfix cost us?',
        waitingOn: [{ id: 'board', name: 'board' }],
        board: true,
      }),
    ]);
    expect((await list('?board=true')).body.data.map((q) => q.id)).toEqual([unclaimed]);
    expect((await list('?status=bogus')).status).toBe(400);

    const show = (ref: string) =>
      api<DataResponse<QuestionDetail> & ApiErrorBody>(daemon, `${questions}/${ref}`);
    expect((await show(unclaimed)).body.data).toMatchObject({
      body: 'What does a hotfix cost us?\nRoughly.',
      routedTo: [{ id: 'board' }],
      escalationList: [],
      answer: null,
    });
    expect((await show('qst_nothing')).status).toBe(404);

    type Answered = MutationResponse<QuestionDetail> & ApiErrorBody;
    const answer = (ref: string, body: unknown) =>
      api<Answered>(daemon, `${questions}/${ref}/answer`, { method: 'POST', body });
    expect((await answer(unclaimed, { body: 'About a day.', citations: ['tsk_x'] })).status).toBe(
      400,
    );
    expect((await answer(unclaimed, { body: '' })).status).toBe(400);
    const answered = await answer(unclaimed, { body: 'About a day of an engineer.' });
    expect(answered.status).toBe(200);
    expect(answered.body.data).toMatchObject({
      status: 'answered',
      waitingOn: [],
      answer: { by: { id: 'board' }, body: 'About a day of an engineer.', citations: [] },
    });
    // The CEO is told; the Board may answer any question, even one an agent holds.
    expect(company.runner.state.knowledge.notices[agent('ceo')]).toMatchObject([
      { item: unclaimed, reason: 'question_answered' },
    ]);
    expect((await answer(unclaimed, { body: 'Again.' })).status).toBe(409);
    // Questions asked moments apart share the start of their ids, so it matches both.
    let shared = 0;
    while (engineer[shared] === unclaimed[shared]) shared++;
    expect((await show(engineer.slice(0, Math.max(shared, 8)))).body.error.message).toContain(
      'matches 2 questions',
    );
    expect((await answer(engineer, { body: 'Ask QA.' })).status).toBe(200);
    expect((await list()).body.data).toEqual([]);
    expect((await list('?status=answered')).body.data.map((q) => q.id)).toEqual([
      engineer,
      unclaimed,
    ]);
    expect((await list('?status=all&board=true')).body.data.map((q) => q.id)).toEqual([unclaimed]);
  });

  it('lets the Board review pages and reject candidates', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    type Page = MutationResponse<PageDetail> & ApiErrorBody;
    const wiki = '/v1/companies/acme/wiki';
    const create = async (title: string) =>
      (
        await api<Page>(daemon, wiki, {
          method: 'POST',
          body: { title, kind: 'faq', body: `${title}.` },
        })
      ).body.data;
    const old = await create('Release days');
    const current = await create('Release schedule');
    const review = (ref: string, body: unknown) =>
      api<Page>(daemon, `${wiki}/${encodeURIComponent(ref)}/review`, { method: 'POST', body });

    const confirmed = await review(current.path, { verdict: 'current', note: 'Still true.' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data).toMatchObject({ status: 'published', supersededBy: null });
    expect(confirmed.body.events[0]?.payload).toMatchObject({
      revision: current.revision,
      note: 'Still true.',
    });
    const superseded = await review(old.id, {
      verdict: 'superseded',
      supersededBy: current.path,
      revision: old.revision,
    });
    expect(superseded.body.data).toMatchObject({ status: 'superseded', supersededBy: current.id });
    expect((await review(old.id, { verdict: 'superseded' })).status).toBe(400);
    expect((await review(old.id, { verdict: 'current', supersededBy: current.id })).status).toBe(
      400,
    );
    expect(
      (await review(old.id, { verdict: 'superseded', supersededBy: 'wiki/faq/none.md' })).status,
    ).toBe(400);
    expect(
      (await review(old.id, { verdict: 'current', revision: 'f'.repeat(64) })).body.error,
    ).toMatchObject({ code: 'conflict', message: expect.stringContaining('has no revision') });
    expect((await review('wiki/faq/none.md', { verdict: 'current' })).status).toBe(404);

    const company = daemon.companies.require('acme');
    const propose = async (title: string) => {
      const candidate = newId('kcd');
      await company.ledger.append({
        type: EVENT_TYPES.knowledgeCandidateProposed,
        actor: company.runner.state.org.handles['software-engineer'] as `agt_${string}`,
        payload: {
          candidate,
          page: null,
          base: null,
          title,
          kind: 'faq',
          department: null,
          acl: null,
          body: `${title}.`,
          sources: [],
        },
      });
      await company.runner.idle();
      return candidate;
    };
    const first = await propose('When we release');
    const second = await propose('Release timing');
    type Rejected = MutationResponse<CandidateInfo[]> & ApiErrorBody;
    const reject = (body: unknown) =>
      api<Rejected>(daemon, '/v1/companies/acme/knowledge/candidates/reject', {
        method: 'POST',
        body,
      });
    const rejected = await reject({ candidates: [first, second, first], reason: 'Covered.' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.map((c) => [c.id, c.status])).toEqual([
      [first, 'rejected'],
      [second, 'rejected'],
    ]);
    expect(rejected.body.data[0]?.resolution).toMatchObject({
      by: { id: 'board' },
      page: null,
      reason: 'Covered.',
    });
    expect((await reject({ candidates: [first], reason: 'Again.' })).body.error).toMatchObject({
      code: 'conflict',
      message: `Candidate ${first} is rejected`,
    });
    expect((await reject({ candidates: ['kcd_nothing'], reason: 'No.' })).status).toBe(404);
    expect((await reject({ candidates: [], reason: 'No.' })).status).toBe(400);
    expect(company.runner.state.rejected).toEqual([]);
  });

  it('mirrors pages to wiki/ and records edits made to the files', async () => {
    let daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const file = (path: string) => join(dir, ...path.split('/'));
    const read = (path: string) => readFile(file(path), 'utf8');
    type Page = MutationResponse<PageDetail>;
    const wiki = '/v1/companies/acme/wiki';
    const write = async (body: unknown) =>
      (await api<Page>(daemon, wiki, { method: 'POST', body })).body.data;
    const revise = async (page: PageDetail, body: unknown) =>
      (await api<Page>(daemon, `${wiki}/${page.id}`, { method: 'PATCH', body })).body.data;
    const show = async (ref: string) =>
      (await api<DataResponse<PageDetail>>(daemon, `${wiki}/${encodeURIComponent(ref)}`)).body.data;
    const pages = async () =>
      (await api<DataResponse<PageSummary[]>>(daemon, `${wiki}?status=all`)).body.data;
    const candidates = async () =>
      (await api<DataResponse<CandidateInfo[]>>(daemon, '/v1/companies/acme/knowledge/candidates'))
        .body.data;

    const schedule = await write({ title: 'Release schedule', kind: 'faq', body: 'Fridays.' });
    const rota = await write({
      title: 'Hotfix rota',
      kind: 'playbook',
      body: 'Weekly.',
      department: 'qa',
    });
    const text = await read(schedule.path);
    expect(text).toMatch(/^---\n# Managed by Directorate/);
    expect(text).toContain(`id: ${schedule.id}\n`);
    expect(text).toContain(`revision: ${schedule.revision}\n`);
    expect(text.endsWith('---\n\nFridays.\n')).toBe(true);
    expect(parsePageFile(text)).toEqual({
      ok: true,
      title: 'Release schedule',
      department: null,
      acl: null,
      body: 'Fridays.',
    });
    expect(parsePageFile(await read(rota.path))).toMatchObject({ department: 'qa' });

    // A file edited while Directorate runs, when the page moves on first, merges with the change
    // if they touch different lines (ADR-0032)...
    const steps = await write({
      title: 'Release steps',
      kind: 'playbook',
      body: 'Tag the build.\n\nRun the tests.\n\nShip it.',
    });
    const stepsText = await read(steps.path);
    await writeFile(file(steps.path), stepsText.replace('Tag the build.', 'Tag the build in git.'));
    await revise(steps, {
      base: steps.revision,
      body: 'Tag the build.\n\nRun the tests.\n\nShip.',
    });
    await daemon.companies.require('acme').wiki.flush();
    const merged = 'Tag the build in git.\n\nRun the tests.\n\nShip.';
    expect(await show(steps.id)).toMatchObject({ version: 3, body: merged });
    expect(await read(steps.path)).toContain(`\n${merged}\n`);

    // ...and is kept as a conflict for the curator if they change the same line.
    await writeFile(file(schedule.path), text.replace('Fridays.', 'Thursdays.'));
    const noon = await revise(schedule, { base: schedule.revision, body: 'Fridays at noon.' });
    await daemon.companies.require('acme').wiki.flush();
    expect(await read(schedule.path)).toContain('version: 2\n');
    expect(await read(schedule.path)).toContain('\nFridays at noon.\n');
    expect(await candidates()).toEqual([]);
    const conflicts = (
      await api<DataResponse<ConflictsView>>(daemon, '/v1/companies/acme/conflicts')
    ).body.data.conflicts;
    expect(conflicts).toEqual([
      expect.objectContaining({
        kind: 'page',
        page: schedule.id,
        path: schedule.path,
        owner: expect.objectContaining({ handle: 'cko' }),
        lost: expect.objectContaining({ by: 'board' }),
        reason: 'It changed the same lines as another revision',
      }),
    ]);
    const id = (conflicts[0] as { id: string }).id;
    const shown = (
      await api<DataResponse<ConflictDetail>>(daemon, `/v1/companies/acme/conflicts/${id}`)
    ).body.data;
    expect(shown).toMatchObject({
      presentText:
        'title: Release schedule\ndepartment: none\nreaders: everyone\n\nFridays at noon.\n',
      proposedText: 'title: Release schedule\ndepartment: none\nreaders: everyone\n\nThursdays.\n',
    });
    // The Board settles it for the curator, keeping what is there.
    const settled = await api<MutationResponse<ConflictDetail>>(
      daemon,
      `/v1/companies/acme/conflicts/${id}/resolve`,
      { method: 'POST', body: { against: shown.present, keep: 'current', reason: 'Noon it is.' } },
    );
    expect(settled.body.data).toMatchObject({
      status: 'resolved',
      resolution: { keep: 'current' },
    });
    expect(
      (await api<DataResponse<ConflictsView>>(daemon, '/v1/companies/acme/conflicts')).body.data
        .conflicts,
    ).toEqual([]);

    const twin = await write({ title: 'Release schedule', kind: 'faq', body: 'A copy.' });
    await api(daemon, `${wiki}/${twin.id}/archive`, { method: 'POST', body: { reason: 'Copy.' } });
    await expect(stat(file(twin.path))).rejects.toThrow();
    await stop(daemon);

    // Edits made while it was down are recorded as the Board's when it starts.
    const edited = (await read(schedule.path))
      .replace('title: Release schedule', 'title: When we release')
      .replace('Fridays at noon.', 'Fridays at noon, after QA signs off.')
      .replace(/\n/g, '\r\n');
    await writeFile(file(schedule.path), edited);
    await rm(file(rota.path));
    await mkdir(file('wiki/notes'), { recursive: true });
    await writeFile(file('wiki/notes/onboarding.md'), '# Onboarding\n\nAsk the CKO first.\n');
    await mkdir(file('wiki/drafts'), { recursive: true });
    await writeFile(file('wiki/drafts/idea.md'), 'Not a page folder.');
    await writeFile(file('wiki/faq/sales.md'), '---\ndepartment: sales\n---\nWe sell.');

    daemon = await start();
    expect(await show(schedule.id)).toMatchObject({
      title: 'When we release',
      body: 'Fridays at noon, after QA signs off.',
      version: 3,
    });
    expect((await show(schedule.id)).revisions[2]?.by.id).toBe('board');
    expect((await show(schedule.id)).revisions[1]?.revision).toBe(noon.revision);
    expect(await read(schedule.path)).toContain('version: 3\n');
    expect(await read(schedule.path)).not.toContain('\r');
    expect(await show(rota.id)).toMatchObject({ status: 'archived' });
    expect(await show('wiki/notes/onboarding.md')).toMatchObject({
      title: 'Onboarding',
      kind: 'note',
      body: '# Onboarding\n\nAsk the CKO first.',
      createdBy: { id: 'board' },
    });
    expect(await read('wiki/notes/onboarding.md')).toMatch(/^---\n# Managed by Directorate/);
    // An unknown department is dropped rather than losing the page.
    expect(await show('wiki/faq/sales.md')).toMatchObject({ title: 'Sales', department: null });
    expect(await read('wiki/drafts/idea.md')).toBe('Not a page folder.');
    expect((await pages()).map((p) => p.path)).toHaveLength(6);
    const entries = () => daemon.companies.require('acme').store.count();
    const recorded = await entries();
    await stop(daemon);

    // Starting again records nothing, even without the export log.
    daemon = await start();
    expect(await entries()).toBe(recorded);
    await stop(daemon);
    await rm(
      join(companyPaths(homePaths(home).companiesDir, 'acme').stateDir, 'wiki-exports.json'),
    );
    daemon = await start();
    expect(await entries()).toBe(recorded);
    expect(await read(schedule.path)).toContain('version: 3\n');
  });
});

describe('agents and the knowledge base', () => {
  /** What each tool call in a request's conversation returned, parsed. */
  const toolResults = (request: FakeChatRequest) =>
    (request.body.messages as { role: string; content: string }[])
      .filter((m) => m.role === 'tool')
      .map((m) => (m.content.startsWith('Error') ? m.content : JSON.parse(m.content)));

  it('lets agents search, read and propose pages, and the curator publish them', async () => {
    const fake = await startFakeChatServer();
    try {
      await writeFile(
        join(home, 'config.yaml'),
        `schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: ${fake.url}\n`,
      );
      const first = await start();
      await createCompany(first, { name: 'Acme' });
      await stop(first);
      const file = join(home, 'companies', 'acme', 'company.yaml');
      await writeFile(
        file,
        (await readFile(file, 'utf8')).replaceAll('mock/scripted', 'local/tiny'),
      );
      const daemon = await start();
      const wiki = '/v1/companies/acme/wiki';
      const page = (
        await api<MutationResponse<PageDetail>>(daemon, wiki, {
          method: 'POST',
          body: { title: 'Release schedule', kind: 'faq', body: 'We release on Fridays.' },
        })
      ).body.data;

      // The head of engineering looks the schedule up and proposes a change to it.
      fake.reply(
        {
          body: chatCompletion({
            tool_calls: [
              functionCall('knowledge_search', { query: 'when do we release' }, 'call_1'),
              functionCall('wiki_read', { ref: page.path }, 'call_2'),
            ],
          }),
        },
        (request) => {
          const read = toolResults(request)[1];
          return {
            body: chatCompletion({
              tool_calls: [
                functionCall('wiki_write', {
                  page: read.page,
                  base: read.revision,
                  body: 'We release on Fridays at noon.',
                }),
              ],
            }),
          };
        },
        { body: chatCompletion({ content: 'Proposed a change.' }) },
      );
      await api(daemon, '/v1/companies/acme/agents/eng-head/wake', { method: 'POST' });
      const offered = JSON.stringify(fake.requests[0]?.body.tools);
      for (const tool of ['knowledge_search', 'wiki_read', 'wiki_write']) {
        expect(offered).toContain(`"name":"${tool}"`);
      }
      const [search, read] = toolResults(fake.requests[1] as FakeChatRequest);
      expect(search.results[0]).toMatchObject({ ref: page.id, title: 'Release schedule' });
      expect(read).toMatchObject({ page: page.id, revision: page.revision });
      const [, , proposal] = toolResults(fake.requests[2] as FakeChatRequest);
      expect(proposal).toMatchObject({ ok: true, status: 'proposed', page: page.id });
      const candidates = await api<DataResponse<CandidateInfo[]>>(
        daemon,
        '/v1/companies/acme/knowledge/candidates',
      );
      expect(candidates.body.data).toEqual([
        expect.objectContaining({
          id: proposal.candidate,
          proposedBy: expect.objectContaining({ name: '@eng-head' }),
        }),
      ]);

      // The CKO, the curator, reads the proposal and publishes it.
      fake.reply(
        {
          body: chatCompletion({
            tool_calls: [functionCall('wiki_read', { ref: proposal.candidate })],
          }),
        },
        (request) => {
          const candidate = toolResults(request).at(-1);
          return {
            body: chatCompletion({
              tool_calls: [
                functionCall('wiki_write', {
                  page: candidate.page,
                  base: candidate.current_revision,
                  body: candidate.body,
                  resolves: [candidate.candidate],
                }),
              ],
            }),
          };
        },
        { body: chatCompletion({ content: 'Published.' }) },
      );
      await api(daemon, '/v1/companies/acme/agents/cko/wake', { method: 'POST' });
      const published = (await api<DataResponse<PageDetail>>(daemon, `${wiki}/${page.id}`)).body
        .data;
      expect(published).toMatchObject({
        version: 2,
        body: 'We release on Fridays at noon.',
        candidates: [proposal.candidate],
      });
      expect(published.revisions[1]?.by.name).toBe('@cko');
      await daemon.companies.require('acme').wiki.flush();
      const mirrored = await readFile(
        join(home, 'companies', 'acme', ...page.path.split('/')),
        'utf8',
      );
      expect(mirrored).toContain('version: 2\n');
      expect(daemon.companies.require('acme').runner.state.rejected).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it('lets agents ask the experts and answer the questions routed to them', async () => {
    const fake = await startFakeChatServer();
    try {
      await writeFile(
        join(home, 'config.yaml'),
        `schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: ${fake.url}\n`,
      );
      const first = await start();
      await createCompany(first, { name: 'Acme' });
      await stop(first);
      const file = join(home, 'companies', 'acme', 'company.yaml');
      await writeFile(
        file,
        (await readFile(file, 'utf8')).replaceAll('mock/scripted', 'local/tiny'),
      );
      const daemon = await start();
      const state = () => daemon.companies.require('acme').runner.state;

      // The engineer asks without naming anyone; the template's skills route it to QA.
      fake.reply(
        {
          body: chatCompletion({
            tool_calls: [
              functionCall('knowledge_ask', {
                question: 'Which test suites must pass before we merge?',
              }),
            ],
          }),
        },
        { body: chatCompletion({ content: 'Asked.' }) },
      );
      await api(daemon, '/v1/companies/acme/agents/software-engineer/wake', { method: 'POST' });
      const offered = JSON.stringify(fake.requests[0]?.body.tools);
      for (const tool of ['knowledge_ask', 'knowledge_answer']) {
        expect(offered).toContain(`"name":"${tool}"`);
      }
      const [asked] = toolResults(fake.requests[1] as FakeChatRequest);
      expect(asked).toMatchObject({ ok: true, routed_to: '@qa-head' });

      // QA sees it among the questions waiting for it, and answers.
      fake.reply(
        {
          body: chatCompletion({
            tool_calls: [
              functionCall('knowledge_answer', {
                question: asked.question,
                answer: 'The unit and checkout suites.',
              }),
            ],
          }),
        },
        { body: chatCompletion({ content: 'Answered.' }) },
      );
      await api(daemon, '/v1/companies/acme/agents/qa-head/wake', { method: 'POST' });
      const messages = (fake.requests[2] as FakeChatRequest).body.messages as { content: string }[];
      const prompt = messages[1]?.content ?? '';
      expect(prompt).toContain('# Questions for you (1, oldest first)');
      expect(prompt).toContain(`<question id="${asked.question}" from="@software-engineer"`);
      const [answered] = toolResults(fake.requests[3] as FakeChatRequest);
      expect(answered).toMatchObject({ ok: true, status: 'answered' });
      const question = state().knowledge.questions[asked.question];
      expect(question?.answer?.body).toBe('The unit and checkout suites.');
      expect(state().knowledge.notices[question?.asker as string]).toMatchObject([
        { item: asked.question, reason: 'question_answered' },
      ]);
      expect(state().rejected).toEqual([]);
    } finally {
      await fake.close();
    }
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

  it('reuses what the company knows, offline: cites pages, asks, and finds the answer later', async () => {
    const first = await start();
    await createCompany(first, { name: 'Acme' });
    await stop(first);
    const file = join(home, 'companies', 'acme', 'company.yaml');
    await writeFile(file, `${await readFile(file, 'utf8')}\nknowledge:\n  review_batch: 1\n`);
    const daemon = await start({ agents: true });
    const company = daemon.companies.require('acme');
    const page = (
      await api<MutationResponse<PageDetail>>(daemon, '/v1/companies/acme/wiki', {
        method: 'POST',
        body: { title: 'Release schedule', kind: 'faq', body: 'We release on Fridays.' },
      })
    ).body.data;
    const lastReply = async (channel: string) => (await messages(daemon, channel)).at(-1)?.body;

    // The wiki answers the first question.
    await post(daemon, { to: '@eng-head', body: 'When do we release the beta?' });
    await company.scheduler.idle();
    expect(await lastReply('@eng-head')).toContain(
      `The knowledge base has "Release schedule" (${page.id}) on this: We release on Fridays.`,
    );

    // Nothing answers the second, so the head of engineering asks the experts, who answer.
    await post(daemon, { to: '@eng-head', body: 'Who owns the billing service?' });
    await company.scheduler.idle();
    const asked = /so I asked (\S+) \((qst_\w+)\)/.exec((await lastReply('@eng-head')) ?? '');
    const question = asked?.[2] as string;
    const detail = await api<DataResponse<QuestionDetail>>(
      daemon,
      `/v1/companies/acme/questions/${question}`,
    );
    expect(detail.body.data).toMatchObject({
      status: 'answered',
      asker: { name: '@eng-head' },
      answer: { by: { name: `@${asked?.[1]}` } },
    });

    // The curator rejects the placeholder answer, so it never reaches the wiki.
    await company.scheduler.checkWork();
    await company.scheduler.idle();
    const rejected = await api<DataResponse<CandidateInfo[]>>(
      daemon,
      '/v1/companies/acme/knowledge/candidates?status=rejected',
    );
    expect(rejected.body.data.map((c) => c.id)).toEqual([question]);

    // Asked the same, someone else finds the answer in the knowledge base.
    await post(daemon, { to: '@qa-head', body: 'Who owns the billing service?' });
    await company.scheduler.idle();
    expect(await lastReply('@qa-head')).toContain(`(${question}) on this: Who owns the billing`);
  });

  it('takes a goal from the Board to closed offline, every step on the demo model', async () => {
    const daemon = await start({ agents: true });
    await createCompany(daemon, { name: 'Acme' });
    const set = await api<MutationResponse<GoalDetail>>(daemon, '/v1/companies/acme/goals', {
      method: 'POST',
      body: {
        title: 'Ship the beta',
        outcome: 'Customers can sign up.',
        dod: ['Sign-up works', 'Support knows how it works'],
        priority: 'high',
        signOffRequired: true,
      },
    });
    const company = daemon.companies.require('acme');
    await company.scheduler.idle();

    const goalPath = `/v1/companies/acme/goals/${set.body.data.id}`;
    const goal = (await api<DataResponse<GoalDetail>>(daemon, goalPath)).body.data;
    // The CEO planned it for the largest department, whose head assigned it to its engineer,
    // accepted the work, and the CTO audited the initiative before the CEO audited the goal.
    expect(goal).toMatchObject({
      status: 'awaiting_sign_off',
      initiatives: 1,
      tasks: 1,
      tasksDone: 1,
      audits: [{ by: { name: '@ceo' }, verdict: 'passed' }],
    });
    const [initiative] = goal.initiativeList;
    expect(initiative).toMatchObject({
      title: 'Ship the beta',
      status: 'closed',
      owner: { name: '@eng-head' },
    });
    expect(initiative?.taskList).toMatchObject([
      {
        status: 'done',
        assignee: { name: '@software-engineer' },
        gates: ['acceptance'],
        round: 1,
      },
    ]);
    const detail = await api<DataResponse<InitiativeDetail>>(
      daemon,
      `/v1/companies/acme/initiatives/${initiative?.id}`,
    );
    expect(detail.body.data).toMatchObject({
      scope: 'Customers can sign up.',
      dod: ['Sign-up works', 'Support knows how it works'],
      audits: [{ by: { name: '@cto' }, verdict: 'passed' }],
    });

    const signed = await api<MutationResponse<GoalDetail>>(daemon, `${goalPath}/sign-off`, {
      method: 'POST',
      body: { approved: true, note: 'Ship it.' },
    });
    expect(signed.body.data.status).toBe('closed');
    // The CKO is woken to write the goal up, which the demo model leaves to a real one.
    await company.scheduler.idle();
    const state = company.runner.state;
    expect(state.rejected).toEqual([]);
    expect(state.work.notices).toEqual({});
    expect(state.knowledge.curation).toEqual([]);
    expect(state.wakes.active).toEqual({});
    const wakes = Object.fromEntries(
      Object.entries(state.wakes.agents).map(([id, a]) => [state.org.agents[id]?.handle, a.wakes]),
    );
    expect(wakes).toEqual({ ceo: 2, 'eng-head': 2, 'software-engineer': 1, cto: 1, cko: 1 });
    const cko = state.org.handles.cko;
    expect(Object.values(state.messaging.messages).filter((m) => m.author === cko)).toEqual([]);
    expect(Object.values(state.knowledge.pages)).toEqual([]);
  });

  it('hires through an approval and pauses work on a budget offline, on the demo model', async () => {
    const daemon = await start({ agents: true });
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const cap = (scope: string, tokens: number) =>
      api(daemon, '/v1/companies/acme/budget', { method: 'POST', body: { scope, tokens } });
    const engineering = async () =>
      (
        await api<DataResponse<BudgetView>>(daemon, '/v1/companies/acme/budget')
      ).body.data.scopes.find((s) => s.name === '#engineering');

    // Asked to hire, the CTO proposes someone like the engineer. The hire would get tools that are
    // not built yet, so the CISO reviews it before it reaches the Board.
    await post(daemon, {
      to: '@cto',
      body: 'Please hire another engineer for #engineering: the backlog is growing.',
    });
    await company.scheduler.idle();
    const queue = await api<DataResponse<ApprovalSummary[]>>(
      daemon,
      '/v1/companies/acme/approvals?board=true',
    );
    expect(queue.body.data).toMatchObject([
      {
        requester: { name: '@cto' },
        tool: 'org.propose_hire',
        summary:
          'Hire @software-engineer-2 (Software Engineer 2) into #engineering, like @software-engineer',
        rule: 'autonomy:balanced grant:workspace.edit,shell.run',
        waitingOn: { name: 'board' },
      },
    ]);
    const approval = queue.body.data[0]?.id as string;
    const detail = await api<DataResponse<ApprovalDetail>>(
      daemon,
      `/v1/companies/acme/approvals/${approval}`,
    );
    expect(detail.body.data).toMatchObject({
      arguments: {
        reason:
          'The Board asked: "Please hire another engineer for #engineering: the backlog is growing."',
      },
      decisions: [
        {
          by: { name: '@ciso' },
          verdict: 'approved',
          note: expect.stringContaining('no real check was made'),
        },
      ],
    });
    expect((await messages(daemon, '@cto')).at(-1)?.body).toContain(
      `I proposed the hire; it is approval ${approval}, waiting for ciso, then the Board.`,
    );

    // The Board approves: the engineer joins and introduces itself.
    await api(daemon, `/v1/companies/acme/approvals/${approval}/decide`, {
      method: 'POST',
      body: { verdict: 'approved', note: 'Welcome aboard.' },
    });
    await company.scheduler.idle();
    const hired = await api<DataResponse<AgentDetail>>(
      daemon,
      '/v1/companies/acme/agents/software-engineer-2',
    );
    expect(hired.body.data).toMatchObject({
      status: 'active',
      role: 'software-engineer',
      hirer: { name: '@cto' },
      buddy: { name: '@software-engineer' },
    });
    expect((await messages(daemon, '#engineering')).at(-1)?.body).toMatch(
      /^Hello #engineering, I am software-engineer-2, the new software-engineer\./,
    );

    // Capped below what engineering has spent, engineering pauses: the head of engineering is not
    // woken for the goal the CEO plans for it until the Board raises the cap.
    await cap('#engineering', 1);
    await company.scheduler.idle();
    expect(await engineering()).toMatchObject({ cap: 1, status: 'paused' });
    const set = await api<MutationResponse<GoalDetail>>(daemon, '/v1/companies/acme/goals', {
      method: 'POST',
      body: { title: 'Ship the beta', outcome: 'Customers can sign up.', dod: ['Sign-up works'] },
    });
    await company.scheduler.idle();
    const goalPath = `/v1/companies/acme/goals/${set.body.data.id}`;
    const held = (await api<DataResponse<GoalDetail>>(daemon, goalPath)).body.data;
    expect(held).toMatchObject({ initiatives: 1, tasks: 0 });
    expect(held.initiativeList[0]).toMatchObject({ owner: { name: '@eng-head' }, taskList: [] });
    const engHead = company.runner.state.org.handles['eng-head'] as string;
    expect(company.runner.state.wakes.agents[engHead]).toBeUndefined();

    await cap('#engineering', 1_000_000);
    await company.scheduler.idle();
    expect(await engineering()).toMatchObject({ status: 'ok' });
    const done = (await api<DataResponse<GoalDetail>>(daemon, goalPath)).body.data;
    expect(done).toMatchObject({ status: 'closed', tasks: 1, tasksDone: 1 });
    expect(company.runner.state.rejected).toEqual([]);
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

  it('reloads providers when config.yaml changes, tests them, and keeps the last good ones', async () => {
    const fake = await startFakeChatServer();
    try {
      const config = join(home, 'config.yaml');
      const local = (extra = '') =>
        `schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: ${fake.url}\n${extra}`;
      const daemon = await start({ configCheckMs: 20 });
      const providers = async () => (await api<ProvidersResponse>(daemon, '/v1/providers')).body;
      const test = async (id: string, model: string) =>
        (
          await api<DataResponse<ProviderTestResult>>(daemon, `/v1/providers/${id}/test`, {
            method: 'POST',
            body: { model },
          })
        ).body.data;
      const mock = {
        id: 'mock',
        kind: 'built-in',
        baseUrl: null,
        apiKeyEnv: null,
        keySet: true,
        requestsPerMinute: null,
      };
      expect(await providers()).toEqual({ data: [mock], problem: null });

      // The daemon notices the file change by itself.
      await writeFile(
        config,
        local('    api_key_env: TEST_LOCAL_KEY_UNSET\n    requests_per_minute: 600\n'),
      );
      await vi.waitFor(async () => expect((await providers()).data).toHaveLength(2), {
        timeout: 5000,
      });
      expect((await providers()).data[1]).toEqual({
        id: 'local',
        kind: 'openai-compatible',
        baseUrl: fake.url,
        apiKeyEnv: 'TEST_LOCAL_KEY_UNSET',
        keySet: false,
        requestsPerMinute: 600,
      });
      expect(await test('local', 'tiny')).toEqual({
        ok: false,
        model: 'local/tiny',
        reason:
          "TEST_LOCAL_KEY_UNSET is not set in the daemon's environment; set it and restart the daemon",
      });
      expect(fake.requests).toHaveLength(0);

      // A broken file is reported, and the providers before it stay.
      await writeFile(config, 'schema: 1\nproviders:\n  mock:\n    kind: x\n');
      const broken = await api<ProvidersResponse>(daemon, '/v1/providers/reload', {
        method: 'POST',
      });
      expect(broken.body.problem).toMatch(/config\.yaml is invalid: providers\.mock\.kind: /);
      expect(broken.body.data.map((p) => p.id)).toEqual(['mock', 'local']);

      await writeFile(config, local());
      const fixed = await api<ProvidersResponse>(daemon, '/v1/providers/reload', {
        method: 'POST',
      });
      expect(fixed.body).toMatchObject({ problem: null, data: [mock, { keySet: true }] });
      fake.reply({
        body: chatCompletion(
          { content: ' Ready. ' },
          { usage: { prompt_tokens: 20, completion_tokens: 2 } },
        ),
      });
      expect(await test('local', 'tiny')).toMatchObject({
        ok: true,
        model: 'local/tiny',
        answer: 'Ready.',
        attempts: 1,
        inputTokens: 20,
        outputTokens: 2,
      });
      expect(fake.requests[0]?.body.model).toBe('tiny');
      fake.reply({ status: 404, body: { error: { message: 'model "huge" not found' } } });
      expect(await test('local', 'huge')).toEqual({
        ok: false,
        model: 'local/huge',
        reason: 'local/huge was not found (HTTP 404): model "huge" not found',
      });
      expect(await test('nope', 'x')).toMatchObject({
        ok: false,
        reason: 'There is no provider "nope"',
      });

      // Agents use the new provider at once, with no restart.
      await createCompany(daemon, { name: 'Acme' });
      const set = await api<SetModelResponse>(daemon, '/v1/companies/acme/model', {
        method: 'POST',
        body: { model: 'local/tiny' },
      });
      expect(set.body.changed).toBe(true);
      fake.requests.length = 0;
      fake.reply({ body: chatCompletion({ content: 'Nothing to do.' }) });
      const woke = await api<MutationResponse<WakeSummary>>(
        daemon,
        '/v1/companies/acme/agents/ceo/wake',
        { method: 'POST' },
      );
      expect(woke.body.data).toMatchObject({ outcome: 'completed', modelCalls: 1 });
      expect(fake.requests.map((r) => r.body.model)).toEqual(['tiny']);
    } finally {
      await fake.close();
    }
  });

  it('sets the model of every agent, a tier or one agent, and commits each file', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      'schema: 1\nproviders:\n  local:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:9/v1\n',
    );
    const daemon = await start({ git: true });
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const set = (body: unknown) =>
      api<SetModelResponse & ApiErrorBody>(daemon, '/v1/companies/acme/model', {
        method: 'POST',
        body,
      });
    const models = (detail: CompanyDetail) =>
      Object.fromEntries(detail.agents.map((a) => [a.handle, a.model]));
    const last = () => git(dir, 'log', '-1', '--format=%an%x09%s');

    const all = await set({ model: 'local/tiny' });
    expect(all.body.changed).toBe(true);
    expect(new Set(Object.values(models(all.body.data)))).toEqual(new Set(['local/tiny']));
    expect(last()).toBe("Board\tSet the company's model to local/tiny");
    // The directors' own default in the template goes too.
    expect(await readFile(join(dir, 'company.yaml'), 'utf8')).toMatch(
      /\nmodels:\n {2}default: local\/tiny\n\n/,
    );
    expect((await set({ model: 'local/tiny' })).body.changed).toBe(false);

    const heads = await set({ model: 'mock/scripted', tier: 'heads' });
    expect(models(heads.body.data)).toMatchObject({
      ceo: 'local/tiny',
      'eng-head': 'mock/scripted',
      'software-engineer': 'local/tiny',
    });
    expect(last()).toBe("Board\tSet the heads' model to mock/scripted");

    const ceo = await set({ model: 'local/big', agent: '@ceo' });
    expect(models(ceo.body.data)).toMatchObject({ ceo: 'local/big', cto: 'local/tiny' });
    expect(last()).toBe("Board\tSet @ceo's model to local/big");
    expect(git(dir, 'show', '--format=', '--name-only', 'HEAD')).toBe('agents/ceo.md');
    expect(await readFile(join(dir, 'agents', 'ceo.md'), 'utf8')).toMatch(
      /^---\n[\s\S]*\nmodel: local\/big\n---\n/,
    );
    // An agent's own model outlasts the company's.
    const again = await set({ model: 'mock/scripted' });
    expect(models(again.body.data)).toMatchObject({ ceo: 'local/big', cto: 'mock/scripted' });
    expect(git(dir, 'status', '--porcelain')).toBe('');

    const unknown = await set({ model: 'nope/x' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toContain('This daemon has no provider "nope"');
    expect((await set({ model: 'local/x', tier: 'heads', agent: 'ceo' })).status).toBe(400);
    expect((await set({ model: 'local/x', agent: 'nobody' })).status).toBe(404);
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

  it('commits each wiki page as whoever changed it, and only its file', async () => {
    const daemon = await start({ git: true });
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const last = () => git(dir, 'log', '-1', '--format=%an <%ae>%x09%s');
    const trailer = () =>
      git(dir, 'log', '-1', '--format=%(trailers:key=Directorate-Event,valueonly)');
    await writeFile(join(dir, 'charter.md'), '# Charter\n\nNot part of the page.\n');

    const wiki = '/v1/companies/acme/wiki';
    const created = await api<MutationResponse<PageDetail>>(daemon, wiki, {
      method: 'POST',
      body: { title: 'Release schedule', kind: 'faq', body: 'Fridays.' },
    });
    const page = created.body.data;
    expect(last()).toBe('Board <board@directorate.local>\tAdd wiki page "Release schedule"');
    expect(trailer()).toBe(created.body.events[0]?.id);
    expect(git(dir, 'show', '--format=', '--name-only', 'HEAD')).toBe(page.path);
    expect(git(dir, 'status', '--porcelain')).toBe('M charter.md');

    const company = daemon.companies.require('acme');
    const cko = company.runner.state.org.handles.cko as `agt_${string}`;
    const [revised] = await company.ledger.append({
      type: EVENT_TYPES.wikiPageWritten,
      actor: cko,
      subject: page.id,
      payload: {
        page: page.id,
        base: page.revision,
        path: page.path,
        title: page.title,
        kind: 'faq',
        department: null,
        acl: null,
        body: 'Fridays at noon.',
        sources: [],
        resolves: [],
      },
    });
    await company.wiki.flush();
    const name = company.runner.state.org.agents[cko]?.name;
    expect(last()).toBe(
      `${name} (@cko) <cko@agents.directorate.local>\tUpdate wiki page "Release schedule" to version 2`,
    );
    expect(trailer()).toBe(revised?.id);

    await api(daemon, `${wiki}/${page.id}/archive`, { method: 'POST', body: { reason: 'Moved.' } });
    expect(last()).toBe('Board <board@directorate.local>\tArchive wiki page "Release schedule"');
    expect(git(dir, 'ls-files', 'wiki')).toBe('');
    expect(git(dir, 'status', '--porcelain')).toBe('M charter.md');
  });

  it('writes the file of an agent a director hired, committed as the director', async () => {
    const daemon = await start({ git: true });
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const company = daemon.companies.require('acme');
    await company.runner.idle();
    const cto = company.runner.state.org.handles.cto as `agt_${string}`;
    const approval = newId('apr');
    await company.ledger.append({
      type: EVENT_TYPES.approvalRequested,
      actor: cto,
      payload: {
        approval,
        tool: 'org.propose_hire',
        arguments: {
          handle: 'software-engineer-2',
          name: 'Second Engineer',
          department: '#engineering',
          reason: 'The backlog is growing.',
          like: '@software-engineer',
        },
        class: 'hire',
        summary: 'Hire @software-engineer-2 (Second Engineer) into #engineering',
        reason: '',
        reviewers: ['board'],
        rule: 'autonomy:balanced',
      },
    });
    await company.runner.idle();
    await api(daemon, `/v1/companies/acme/approvals/${approval}/decide`, {
      method: 'POST',
      body: { verdict: 'approved' },
    });
    await company.scheduler.idle();

    const path = 'agents/software-engineer-2.md';
    await vi.waitFor(() => expect(git(dir, 'show', '--format=', '--name-only', 'HEAD')).toBe(path));
    const name = company.runner.state.org.agents[cto]?.name;
    expect(git(dir, 'log', '-1', '--format=%an <%ae>%x09%s')).toBe(
      `${name} (@cto) <cto@agents.directorate.local>\tHire @software-engineer-2 (Second Engineer) into #engineering`,
    );
    expect(git(dir, 'status', '--porcelain')).toBe('');
    const hired = await api<DataResponse<AgentDetail>>(
      daemon,
      '/v1/companies/acme/agents/software-engineer-2',
    );
    const like = await api<DataResponse<AgentDetail>>(
      daemon,
      '/v1/companies/acme/agents/software-engineer',
    );
    expect(hired.body.data).toMatchObject({
      role: 'software-engineer',
      tier: 3,
      department: 'engineering',
      reportsTo: 'eng-head',
      source: 'hire',
      definitionPath: path,
      tools: like.body.data.tools,
      persona: like.body.data.persona,
    });
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.body.data.orgProblems).toEqual([]);
  });

  it('hires an agent for the Board, who joins and introduces itself', async () => {
    const daemon = await start({ git: true, agents: true });
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const company = daemon.companies.require('acme');
    const request = {
      handle: '@writer',
      name: 'Wren Writer',
      department: '#documentation',
      reason: 'The docs lag behind.',
      role: 'technical-writer',
      tools: ['message.send'],
      persona: 'You write the docs.',
    };
    const hired = await api<MutationResponse<AgentDetail>>(daemon, '/v1/companies/acme/agents', {
      method: 'POST',
      body: request,
    });
    expect(hired.status).toBe(201);
    const { handles } = company.runner.state.org;
    expect(hired.body.data).toMatchObject({
      handle: 'writer',
      role: 'technical-writer',
      tier: 3,
      department: 'documentation',
      reportsTo: 'docs-head',
      source: 'hire',
      hirer: { id: 'board', name: 'board' },
      buddy: { id: handles['docs-head'], name: '@docs-head' },
      reason: 'The docs lag behind.',
      definitionPath: 'agents/writer.md',
      tools: ['message.send'],
      persona: 'You write the docs.',
    });
    expect(git(dir, 'log', '-1', '--format=%an%x09%s')).toBe(
      'Board\tHire @writer (Wren Writer) into #documentation',
    );

    // The new agent wakes to be onboarded and greets its department.
    await vi.waitFor(async () => {
      await company.scheduler.idle();
      const greeting = Object.values(company.runner.state.messaging.messages).find(
        (m) => m.author === handles.writer,
      );
      expect(greeting).toMatchObject({ channel: 'dept:documentation' });
      expect(greeting?.body).toMatch(/^Hello #documentation, I am .*the new technical-writer/);
    });
    expect(company.runner.state.governance.notices[handles.writer as string] ?? []).toEqual([]);

    const refusals = [
      [{ handle: 'writer' }, 409],
      [{ handle: 'writer-2', department: '#sales' }, 404],
      [{ handle: 'writer-2', like: '@docs-head', role: undefined, tools: undefined }, 400],
      [{ handle: 'writer-2', persona: undefined }, 400],
    ] as const;
    for (const [changes, status] of refusals) {
      const refused = await api(daemon, '/v1/companies/acme/agents', {
        method: 'POST',
        body: { ...request, ...changes },
      });
      expect(refused.status).toBe(status);
    }
  });

  it('moves agents between offices, refusing to move one from an office that has not synced lately', async () => {
    const daemon = await start();
    await createCompany(daemon, { name: 'Acme' });
    const company = daemon.companies.require('acme');
    const laptop = testOfficeKeys(2);
    await company.ledger.append({
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: laptop.officeId,
      payload: { office: laptop.officeId, publicKey: laptop.publicKey, name: 'Laptop' },
    });
    const desk = daemon.office.keys.officeId;
    const move = (agent: string, body: unknown) =>
      api<MutationResponse<AgentDetail> & ApiErrorBody>(
        daemon,
        `/v1/companies/acme/agents/${agent}/move`,
        { method: 'POST', body },
      );
    // The laptop says what it can do in entries of its own, which reach this office and show it is
    // there; until then nobody has heard from it.
    const joined = await openCompany({
      keys: laptop,
      store: new MemoryEventStore(),
      clock: systemClock,
      company: company.id,
      bootstrap: [{ office: desk, publicKey: daemon.office.keys.publicKey }],
    });
    const advertise = async (capabilities: OfficeCapabilities) => {
      await joined.ledger.ingest(await company.store.readOrdered(null, 10_000));
      const entries = await joined.ledger.append({
        type: EVENT_TYPES.officeAdvertised,
        actor: 'system',
        subject: laptop.officeId,
        payload: { office: laptop.officeId, addresses: [], protocol: MESH_PROTOCOL, capabilities },
      });
      await company.ledger.ingest(entries);
      await company.runner.idle();
    };
    const refusal = (reasons: string) =>
      `Laptop cannot host @software-engineer: ${reasons}. Choose another office, or force the move`;

    const unsaid = await move('software-engineer', { office: 'laptop' });
    expect(unsaid.status).toBe(409);
    expect(unsaid.body.error.message).toBe(
      refusal(
        'Laptop has not said which protocol it speaks; Laptop is away; Laptop has not said what it can do',
      ),
    );
    const linux = { os: 'linux', arch: 'x64', providers: ['ollama'], tools: [], labels: {} };
    await advertise(linux);
    expect((await move('software-engineer', { office: 'laptop' })).body.error.message).toBe(
      refusal('Laptop does not serve mock'),
    );
    const shown = await api<DataResponse<AgentDetail>>(
      daemon,
      '/v1/companies/acme/agents/software-engineer',
    );
    expect(shown.body.data.placement).toBeNull();
    expect(shown.body.data.offices).toEqual([
      {
        id: laptop.officeId,
        name: 'Laptop',
        eligible: false,
        reasons: ['Laptop does not serve mock'],
      },
      { id: desk, name: 'Test Office', eligible: true, reasons: [] },
    ]);
    await advertise({ ...linux, providers: ['mock', 'ollama'] });

    const moved = await move('software-engineer', { office: 'laptop' });
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({
      homeOffice: laptop.officeId,
      homeOfficeName: 'Laptop',
    });
    expect((await move('ghost', { office: 'laptop' })).status).toBe(404);
    expect((await move('cto', { office: 'nowhere' })).status).toBe(404);
    expect((await move('cto', { office: desk })).status).toBe(409);
    expect((await move('cto', {})).status).toBe(400);

    // The laptop has never synced with this office, so it would go on waking the engineer.
    const back = await move('software-engineer', { office: desk });
    expect(back.status).toBe(409);
    expect(back.body.error.message).toBe(
      '@software-engineer works from Laptop, which has not synced with this office yet, so it would go on waking @software-engineer until it does. Move the agent from there, or force the move',
    );
    company.lastSynced.set(laptop.officeId, Date.now() - 5 * 60_000);
    expect((await move('software-engineer', { office: desk })).body.error.message).toMatch(
      /which has not synced with this office lately/,
    );
    company.lastSynced.set(laptop.officeId, Date.now());
    expect((await move('software-engineer', { office: desk })).status).toBe(200);
    expect((await move('software-engineer', { office: 'Laptop' })).status).toBe(200);
    const forced = await move('software-engineer', { office: desk, force: true });
    expect(forced.body.data).toMatchObject({ homeOffice: desk, homeOfficeName: 'Test Office' });
    // Forcing also moves an agent to an office that cannot host it.
    await advertise(linux);
    const stranded = await move('software-engineer', { office: 'laptop', force: true });
    expect(stranded.body.data).toMatchObject({ homeOffice: laptop.officeId });
    expect(company.runner.state.rejected).toEqual([]);
  });

  it('pauses, resumes and offboards agents for the Board, archiving their files', async () => {
    const daemon = await start({ git: true });
    await createCompany(daemon, { name: 'Acme' });
    const dir = join(homePaths(home).companiesDir, 'acme');
    const company = daemon.companies.require('acme');
    const post = (path: string, body: unknown) =>
      api<MutationResponse<AgentDetail>>(daemon, `/v1/companies/acme/agents/${path}`, {
        method: 'POST',
        body,
      });
    const paused = await post('software-engineer/pause', { reason: 'On leave.' });
    expect(paused.status).toBe(200);
    expect(paused.body.data).toMatchObject({
      status: 'paused',
      statusChange: { status: 'paused', note: 'On leave.', successor: null },
    });
    expect((await post('software-engineer/pause', {})).status).toBe(409);
    expect((await post('@software-engineer/resume', {})).body.data.status).toBe('active');
    expect((await post('ghost/pause', {})).status).toBe(404);

    expect((await post('eng-head/offboard', { handoff: 'Notes.' })).status).toBe(409);
    expect((await post('software-engineer/offboard', {})).status).toBe(400);
    const stranger = await post('software-engineer/offboard', {
      handoff: 'Notes.',
      successor: 'cfo',
    });
    expect(stranger.status).toBe(400);
    expect(company.runner.state.rejected).toEqual([]);

    const { handles, agents } = company.runner.state.org;
    const engineer = handles['software-engineer'] as string;
    const offboarded = await post('software-engineer/offboard', { handoff: 'See the notes.' });
    expect(offboarded.status).toBe(200);
    expect(offboarded.body.data).toMatchObject({
      id: engineer,
      status: 'archived',
      definitionPath: null,
      statusChange: {
        status: 'archived',
        note: 'See the notes.',
        successor: { id: handles['eng-head'], name: '@eng-head' },
      },
    });
    expect(git(dir, 'log', '-1', '--format=%an%x09%s')).toBe(
      `Board\tOffboard @software-engineer (${agents[engineer]?.name})`,
    );
    expect(git(dir, 'show', '--format=', '--name-status', 'HEAD')).toMatch(
      /^R\d+\tagents\/software-engineer\.md\tagents\/archived\/software-engineer\.md$/,
    );
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect((await api(daemon, '/v1/companies/acme/agents/software-engineer')).status).toBe(404);
    expect((await api(daemon, `/v1/companies/acme/agents/${engineer}`)).status).toBe(200);

    // The handle is free for a new hire, and the company has no problems after a restart.
    const hired = await api(daemon, '/v1/companies/acme/agents', {
      method: 'POST',
      body: {
        handle: 'software-engineer',
        name: 'New Engineer',
        department: 'engineering',
        reason: 'Replacing an engineer.',
        role: 'software-engineer',
        tools: ['message.send'],
        persona: 'You build.',
      },
    });
    expect(hired.status).toBe(201);
    await stop(daemon);
    const again = await start({ git: true });
    const detail = await api<DataResponse<CompanyDetail>>(again, '/v1/companies/acme');
    expect(detail.body.data.orgProblems).toEqual([]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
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

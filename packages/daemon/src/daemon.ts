import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { type Clock, type ModelProvider, ModelRouter, systemClock } from '@directorate/core';
import {
  type DaemonInfo,
  DEFAULT_DAEMON_PORT,
  daemonInfoSchema,
  type MeshConfig,
  meshAddressSchema,
} from '@directorate/shared';
import { detectTools, officeCapabilities } from './capabilities.js';
import { CompanyService } from './companies.js';
import { GitVersioning } from './git.js';
import { createApiHandler } from './http.js';
import { createLogger, type Logger } from './logger.js';
import { createMeshHandler } from './mesh-server.js';
import { MeshPeers } from './mesh-sync.js';
import { loadOrCreateOffice, type Office } from './office.js';
import { type HomePaths, homePaths, resolveHome } from './paths.js';
import { loadInstallConfig, ProviderHost } from './providers.js';
import { EventStream } from './stream.js';
import { DEFAULT_TEMPLATES_DIR, TemplateLibrary } from './templates.js';
import { VERSION } from './version.js';

/** The daemon only listens on loopback (ADR-0003); remote access goes through the mesh. */
export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const;

export interface DaemonOptions {
  /** Defaults to `DIRECTORATE_HOME` or `~/.directorate`. */
  home?: string;
  host?: string;
  /** Defaults to 7357. Use 0 for any free port. */
  port?: number;
  /** Name for this office when it is created. Defaults to the host name. */
  officeName?: string;
  /** Defaults to `DIRECTORATE_TEMPLATES` or the repository's `templates/` folder. */
  templatesDir?: string;
  /** Version company repos with git (ADR-0006). Defaults to true; skipped if git is not installed. */
  git?: boolean;
  /** Wake agents for messages and mentions (ADR-0023). Defaults to true; the Board can always wake them. */
  agents?: boolean;
  /**
   * Serves the models agents use. Defaults to the offline demo model plus the providers in
   * `<home>/config.yaml`, reloaded when the file changes.
   */
  provider?: ModelProvider;
  /** How often to check `config.yaml` for changes, in milliseconds. Default one second. */
  configCheckMs?: number;
  /** How offices reach each other (ADR-0029); defaults to `mesh` in `config.yaml`, read once. */
  mesh?: MeshConfig;
  clock?: Clock;
  logger?: Logger;
  /**
   * The protocol this office says it speaks in its companies' ledgers, for tests that stand in for
   * an office that was upgraded or rolled back (ADR-0030). Its mesh messages use `MESH_PROTOCOL`.
   */
  protocol?: number;
  /** Bundles an office can drop from its ref on a relay before it compacts it, for tests (ADR-0035). */
  relayCompactAt?: number;
}

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly office: Office;
  readonly paths: HomePaths;
  readonly companies: CompanyService;
  /** The providers from `config.yaml`; absent when the daemon was given its provider. */
  readonly providers: ProviderHost | undefined;
  /** Where the mesh listens, or null when it is off. */
  readonly meshUrl: string | null;
  /** Where this office tells other offices to reach it. */
  readonly meshAddresses: readonly string[];
  /** Settles once the daemon has fully stopped, whether through `close()` or the API. */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export class DaemonAlreadyRunningError extends Error {
  constructor(readonly info: DaemonInfo) {
    super(`A daemon (pid ${info.pid}) is already running at ${info.url}`);
    this.name = 'DaemonAlreadyRunningError';
  }
}

/** Starts the daemon: opens the office and its companies, then serves the API on loopback. */
export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  if (!(LOOPBACK_HOSTS as readonly string[]).includes(host)) {
    throw new Error(
      `The daemon only listens on loopback (${LOOPBACK_HOSTS.join(', ')}), not ${host}`,
    );
  }
  const paths = homePaths(options.home ?? resolveHome());
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? createLogger();
  await mkdir(paths.home, { recursive: true, mode: 0o700 });

  const running = await readDaemonInfo(paths.daemonInfo);
  if (running && isAlive(running.pid)) throw new DaemonAlreadyRunningError(running);

  let provider = options.provider;
  let providers: ProviderHost | undefined;
  if (!provider) {
    providers = await ProviderHost.open(paths.config, { logger });
    logger.info('Model providers', { providers: providers.router.providers });
    provider = providers.router;
  }
  const installed = providers?.config ?? (await loadInstallConfig(paths.config));
  const mesh = options.mesh ?? installed.mesh;
  const served = provider;
  const knownProviders = () => (served instanceof ModelRouter ? served.providers : [served.id]);
  const tools = await detectTools();
  const capabilities = () =>
    officeCapabilities({
      providers: knownProviders(),
      tools,
      labels: (providers?.config ?? installed).office?.labels ?? {},
    });
  const office = await loadOrCreateOffice(paths, {
    ...(options.officeName ? { name: options.officeName } : {}),
    ...(options.protocol ? { protocol: options.protocol } : {}),
    clock,
  });
  const templates = new TemplateLibrary(
    options.templatesDir ?? process.env.DIRECTORATE_TEMPLATES ?? DEFAULT_TEMPLATES_DIR,
  );
  let git: GitVersioning | undefined;
  if (options.git !== false) {
    if (await GitVersioning.version()) {
      git = new GitVersioning({
        name: `Directorate (${office.name})`,
        email: `${office.keys.officeId.toLowerCase()}@offices.directorate.local`,
      });
    } else {
      logger.warn('git was not found; company files will not be versioned');
    }
  }
  const companies = new CompanyService({
    companiesDir: paths.companiesDir,
    office,
    clock,
    templates,
    logger,
    git,
    provider,
    knownProviders,
    agents: options.agents,
    syncSeconds: mesh?.sync_seconds,
    peers: new MeshPeers(mesh?.peers ?? [], { clock }),
    relays: mesh?.relays,
    relayCompactAt: options.relayCompactAt,
    capabilities,
  });
  providers?.onReload(() => void companies.advertiseAll());
  // The mesh listener comes first, so each company is advertised once, where it can be reached.
  let meshServer: Server | undefined;
  let meshUrl: string | null = null;
  let meshAddresses: string[] = [];
  try {
    if (mesh?.listen) {
      meshServer = createServer(
        createMeshHandler({
          keys: office.keys,
          box: office.boxKeys,
          clock,
          logger,
          company: (id) => companies.meshCompany(id),
          pair: (request) => companies.acceptJoin(request),
        }),
      );
      meshServer.requestTimeout = 60_000;
      meshServer.headersTimeout = 15_000;
      const { host: meshHost, port: meshPort } = splitHostPort(mesh.listen);
      await listen(meshServer, meshPort, meshHost);
      const port = (meshServer.address() as AddressInfo).port;
      meshUrl = `http://${hostForUrl(meshHost)}:${port}`;
      const wildcard = ['0.0.0.0', '::', '[::]'].includes(meshHost);
      meshAddresses = mesh.advertise ?? [
        `http://${wildcard ? hostname().toLowerCase() : hostForUrl(meshHost)}:${port}`,
      ];
      meshAddresses = meshAddresses.filter((address) => {
        const valid = meshAddressSchema.safeParse(address).success;
        if (!valid) logger.warn('Not advertising an address other offices cannot use', { address });
        return valid;
      });
      await companies.setMeshListener({ url: meshUrl, addresses: meshAddresses });
      logger.info('Mesh listening', { url: meshUrl, advertised: meshAddresses });
    }
    await companies.openAll();
  } catch (error) {
    meshServer?.close();
    providers?.close();
    await companies.close();
    throw error;
  }
  providers?.watch(options.configCheckMs);

  const token = randomBytes(32).toString('base64url');
  let hosts: ReadonlySet<string> = new Set();
  let origins: ReadonlySet<string> = new Set();
  let closing: Promise<void> | undefined;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server = createServer(
    createApiHandler({
      version: VERSION,
      office,
      companies,
      templates,
      providers,
      token,
      logger,
      allowedHosts: () => hosts,
      shutdown: () => {
        logger.info('Shutdown requested through the API');
        void close();
      },
    }),
  );
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  const stream = new EventStream({
    companies,
    token,
    logger,
    allowedHosts: () => hosts,
    allowedOrigins: () => origins,
  });
  stream.attach(server);

  try {
    await listen(server, options.port ?? DEFAULT_DAEMON_PORT, host);
  } catch (error) {
    meshServer?.close();
    server.close();
    providers?.close();
    await companies.close();
    throw error;
  }
  const port = (server.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  origins = new Set([...hosts].map((h) => `http://${h}`));
  const url = `http://${host === '::1' ? '[::1]' : host}:${port}`;

  const info: DaemonInfo = {
    pid: process.pid,
    url,
    token,
    office: office.keys.officeId,
    version: VERSION,
    startedAt: new Date(clock.now()).toISOString(),
  };
  await writeFile(paths.daemonInfo, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  logger.info('Daemon listening', {
    url,
    office: office.keys.officeId,
    companies: companies.list().length,
  });

  function close(): Promise<void> {
    closing ??= (async () => {
      await stream.close();
      await Promise.all(
        [server, meshServer].map(
          (open) =>
            open &&
            new Promise<void>((resolve) => {
              open.close(() => resolve());
              open.closeAllConnections();
            }),
        ),
      );
      providers?.close();
      await companies.close();
      const current = await readDaemonInfo(paths.daemonInfo);
      if (current?.token === token) await rm(paths.daemonInfo, { force: true });
      logger.info('Daemon stopped');
      markClosed();
    })();
    return closing;
  }

  return {
    url,
    port,
    token,
    office,
    paths,
    companies,
    providers,
    meshUrl,
    meshAddresses,
    closed,
    close,
  };
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** `host:port`, with an IPv6 host in brackets, as `mesh.listen` gives it. */
function splitHostPort(value: string): { host: string; port: number } {
  const at = value.lastIndexOf(':');
  const host = value.slice(0, at);
  return {
    host: host.startsWith('[') ? host.slice(1, -1) : host,
    port: Number(value.slice(at + 1)),
  };
}

function hostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/** Reads `daemon.json`, or undefined if it is missing or unreadable. */
export async function readDaemonInfo(path: string): Promise<DaemonInfo | undefined> {
  try {
    const parsed = daemonInfoSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

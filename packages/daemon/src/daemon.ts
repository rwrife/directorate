import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Clock, type ModelProvider, ModelRouter, systemClock } from '@directorate/core';
import { type DaemonInfo, DEFAULT_DAEMON_PORT, daemonInfoSchema } from '@directorate/shared';
import { CompanyService } from './companies.js';
import { GitVersioning } from './git.js';
import { createApiHandler } from './http.js';
import { createLogger, type Logger } from './logger.js';
import { loadOrCreateOffice, type Office } from './office.js';
import { type HomePaths, homePaths, resolveHome } from './paths.js';
import { ProviderHost } from './providers.js';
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
  clock?: Clock;
  logger?: Logger;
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
  const served = provider;
  const knownProviders = () => (served instanceof ModelRouter ? served.providers : [served.id]);
  const office = await loadOrCreateOffice(paths, {
    ...(options.officeName ? { name: options.officeName } : {}),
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
  });
  await companies.openAll();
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
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? DEFAULT_DAEMON_PORT, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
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
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      providers?.close();
      await companies.close();
      const current = await readDaemonInfo(paths.daemonInfo);
      if (current?.token === token) await rm(paths.daemonInfo, { force: true });
      logger.info('Daemon stopped');
      markClosed();
    })();
    return closing;
  }

  return { url, port, token, office, paths, companies, providers, closed, close };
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

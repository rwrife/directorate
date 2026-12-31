#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { DaemonAlreadyRunningError, startDaemon } from './daemon.js';
import { createLogger, type LogLevel } from './logger.js';
import { VERSION } from './version.js';

const USAGE = `Usage: directoratd [options]

Runs the Directorate daemon for this office.

Options:
  --home <dir>          Directorate home (default: $DIRECTORATE_HOME or ~/.directorate)
  --host <host>         Loopback address to listen on (default: 127.0.0.1)
  --port <port>         Port to listen on (default: 7357; 0 picks a free port)
  --office-name <name>  Name for this office when it is first created (default: host name)
  --templates <dir>     Folder of company templates
  --no-git              Do not version company repos with git
  --no-agents           Do not wake agents for messages; the Board can still wake them
  --log-level <level>   debug, info, warn or error (default: info)
  -v, --version         Print the version
  -h, --help            Print this help
`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      home: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'office-name': { type: 'string' },
      templates: { type: 'string' },
      'no-git': { type: 'boolean' },
      'no-agents': { type: 'boolean' },
      'log-level': { type: 'string' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const level = (values['log-level'] ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(level))
    throw new Error(`Unknown log level "${level}"`);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
    throw new Error(`Invalid port "${values.port}"`);
  }

  const logger = createLogger({ level });
  const daemon = await startDaemon({
    ...(values.home ? { home: values.home } : {}),
    ...(values.host ? { host: values.host } : {}),
    ...(port === undefined ? {} : { port }),
    ...(values['office-name'] ? { officeName: values['office-name'] } : {}),
    ...(values.templates ? { templatesDir: values.templates } : {}),
    ...(values['no-git'] ? { git: false } : {}),
    ...(values['no-agents'] ? { agents: false } : {}),
    logger,
  });
  await new Promise<void>((resolve) => {
    const onSignal = (signal: NodeJS.Signals) => {
      logger.info('Stopping', { signal });
      resolve();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    void daemon.closed.then(() => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolve();
    });
  });
  await daemon.close();
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof DaemonAlreadyRunningError) {
      process.stderr.write(`directoratd: ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(
      `directoratd: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);

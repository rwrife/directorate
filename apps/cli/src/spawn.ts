import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DaemonProcess {
  readonly pid: number | undefined;
  /** Exit code, or null if it was killed by a signal or could not start. */
  readonly exited: Promise<number | null>;
  unref(): void;
}

export interface SpawnDaemonOptions {
  /** Run in the background, detached from this terminal, writing output to `logFile`. */
  detached: boolean;
  logFile?: string;
}

export type SpawnDaemon = (args: readonly string[], options: SpawnDaemonOptions) => DaemonProcess;

/**
 * Path of `directoratd`'s entry point: `DIRECTORATE_DAEMON_BIN`, else the daemon bundled beside the
 * CLI in the `directorate` package, else the installed daemon package.
 */
export function daemonEntryPoint(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DIRECTORATE_DAEMON_BIN) return env.DIRECTORATE_DAEMON_BIN;
  const bundled = fileURLToPath(new URL('./directoratd.js', import.meta.url));
  if (existsSync(bundled)) return bundled;
  const manifest = createRequire(import.meta.url).resolve('@directorate/daemon/package.json');
  return join(dirname(manifest), 'dist', 'main.js');
}

/** Starts `directoratd` with the current Node.js binary. */
export const spawnDaemon: SpawnDaemon = (args, options) => {
  const entry = daemonEntryPoint();
  let log: number | undefined;
  if (options.detached && options.logFile) log = openSync(options.logFile, 'a');
  try {
    const child = spawn(process.execPath, [entry, ...args], {
      detached: options.detached,
      stdio: options.detached ? ['ignore', log ?? 'ignore', log ?? 'ignore'] : 'inherit',
      windowsHide: true,
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.once('error', () => resolve(null));
    });
    return { pid: child.pid, exited, unref: () => child.unref() };
  } finally {
    if (log !== undefined) closeSync(log);
  }
};

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_INFO_FILE, type DaemonInfo, daemonInfoSchema } from '@directorate/shared';
import { DaemonClient } from './client.js';

/** `--home`, else `DIRECTORATE_HOME`, else `~/.directorate` (the daemon resolves it the same way). */
export function resolveHome(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  return flag?.trim() || env.DIRECTORATE_HOME?.trim() || join(homedir(), '.directorate');
}

export class DaemonNotRunningError extends Error {
  constructor(message = 'The daemon is not running. Start it with: directorate daemon start') {
    super(message);
    this.name = 'DaemonNotRunningError';
  }
}

/** Reads the `daemon.json` a running daemon writes into the home, if any. */
export async function readDaemonInfo(home: string): Promise<DaemonInfo | undefined> {
  try {
    const parsed = daemonInfoSchema.safeParse(
      JSON.parse(await readFile(join(home, DAEMON_INFO_FILE), 'utf8')),
    );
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

/** Finds the daemon serving a home. Throws `DaemonNotRunningError` if there is none. */
export async function discover(home: string): Promise<{ info: DaemonInfo; client: DaemonClient }> {
  const info = await readDaemonInfo(home);
  if (!info || !isAlive(info.pid)) throw new DaemonNotRunningError();
  return { info, client: new DaemonClient({ url: info.url, token: info.token }) };
}

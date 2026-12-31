import { homedir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_INFO_FILE, INSTALL_CONFIG_FILE } from '@directorate/shared';

/** Where an install keeps its office identity, companies and daemon state (ARCHITECTURE section 5). */
export interface HomePaths {
  readonly home: string;
  /** Per-install settings, such as model providers (ADR-0024). */
  readonly config: string;
  readonly officeDir: string;
  /** The office's private signing key: a file secret store until keychain support lands. */
  readonly officeKey: string;
  /** The office's Board key, which acts for the Board once the company enrolls it (ADR-0030). */
  readonly boardKey: string;
  /** The X25519 key other offices seal their requests to (ADR-0030). */
  readonly boxKey: string;
  readonly officeInfo: string;
  /** The key of each company this office belongs to, as `<company id>.key` (ADR-0029). */
  readonly companyKeysDir: string;
  readonly companiesDir: string;
  readonly daemonInfo: string;
}

export interface CompanyPaths {
  readonly dir: string;
  /** Runtime state, ignored by git. */
  readonly stateDir: string;
  readonly database: string;
}

/** `DIRECTORATE_HOME`, or `~/.directorate`. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DIRECTORATE_HOME?.trim() || join(homedir(), '.directorate');
}

export function homePaths(home: string): HomePaths {
  const officeDir = join(home, 'office');
  return {
    home,
    config: join(home, INSTALL_CONFIG_FILE),
    officeDir,
    officeKey: join(officeDir, 'office.key'),
    boardKey: join(officeDir, 'board.key'),
    boxKey: join(officeDir, 'box.key'),
    officeInfo: join(officeDir, 'office.json'),
    companyKeysDir: join(officeDir, 'companies'),
    companiesDir: join(home, 'companies'),
    daemonInfo: join(home, DAEMON_INFO_FILE),
  };
}

export function companyPaths(companiesDir: string, slug: string): CompanyPaths {
  const dir = join(companiesDir, slug);
  const stateDir = join(dir, '.directorate');
  return { dir, stateDir, database: join(stateDir, 'state.db') };
}

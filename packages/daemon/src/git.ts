import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface CommitOptions {
  readonly message: string;
  readonly author: GitIdentity;
  /** Appended as git trailers, for example `Directorate-Event: <event id>`. */
  readonly trailers?: Readonly<Record<string, string>>;
  /** Commit only these paths (relative to the repo), leaving other changes uncommitted. */
  readonly paths?: readonly string[];
}

/** The Board's identity in company repo history. */
export const BOARD_IDENTITY: GitIdentity = { name: 'Board', email: 'board@directorate.local' };
/** Directorate itself, for changes the system records. */
export const SYSTEM_IDENTITY: GitIdentity = {
  name: 'Directorate',
  email: 'system@directorate.local',
};

/** Who an actor is in company repo history: the Board, the system or an agent by its handle. */
export function actorIdentity(
  actor: string,
  agent: { readonly name: string; readonly handle: string } | undefined,
): GitIdentity {
  if (actor === 'board') return BOARD_IDENTITY;
  if (actor === 'system' || !agent) return SYSTEM_IDENTITY;
  return {
    name: `${agent.name} (@${agent.handle})`,
    email: `${agent.handle}@agents.directorate.local`,
  };
}

// Settings that keep commits identical everywhere, whatever the user's git config says: no line
// ending conversion, no signing prompts and no hooks.
const CONFIG = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.hooksPath=.directorate/no-hooks',
  '-c',
  'init.defaultBranch=main',
];

/**
 * Versions company repos with the git command line (ADR-0006). Commits to one repo are
 * serialized. The committer is this office; the author is whoever acted.
 */
export class GitVersioning {
  readonly #binary: string;
  readonly #committer: GitIdentity;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(committer: GitIdentity, binary = 'git') {
    this.#committer = committer;
    this.#binary = binary;
  }

  /** The installed git's version, or undefined if git cannot be run. */
  static async version(binary = 'git'): Promise<string | undefined> {
    try {
      const { stdout } = await run(binary, ['--version'], { windowsHide: true });
      return stdout.trim();
    } catch {
      return undefined;
    }
  }

  async isRepo(dir: string): Promise<boolean> {
    try {
      await access(join(dir, '.git'));
      return true;
    } catch {
      return false;
    }
  }

  init(dir: string): Promise<void> {
    return this.#serial(dir, async () => {
      await this.#git(dir, ['init', '-q']);
    });
  }

  /**
   * Stages everything, or only `paths`, and commits it. Returns the new commit, or undefined if
   * nothing changed.
   */
  commitAll(dir: string, options: CommitOptions): Promise<string | undefined> {
    return this.#serial(dir, async () => {
      const paths = options.paths ? ['--', ...options.paths] : [];
      try {
        await this.#git(dir, ['add', '-A', ...paths]);
      } catch (error) {
        // A path that was never committed and is now gone matches nothing: there is nothing to add.
        if (paths.length === 0) throw error;
      }
      if (!(await this.#hasStagedChanges(dir, paths))) return undefined;
      const trailers = Object.entries(options.trailers ?? {})
        .map(([key, value]) => `${key}: ${value}`)
        .join('\n');
      const args = ['commit', '-q', '--no-verify', '-m', options.message];
      if (trailers) args.push('-m', trailers);
      args.push(...paths);
      await this.#git(dir, args, {
        GIT_AUTHOR_NAME: options.author.name,
        GIT_AUTHOR_EMAIL: options.author.email,
      });
      return (await this.head(dir)) ?? undefined;
    });
  }

  /** The current commit, or null before the first commit. */
  async head(dir: string): Promise<string | null> {
    try {
      return (await this.#git(dir, ['rev-parse', '--verify', '-q', 'HEAD'])).trim() || null;
    } catch {
      return null;
    }
  }

  async #hasStagedChanges(dir: string, paths: readonly string[] = []): Promise<boolean> {
    try {
      await this.#git(dir, ['diff', '--cached', '--quiet', ...paths]);
      return false;
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return true;
      throw error;
    }
  }

  async #git(dir: string, args: string[], env: Record<string, string> = {}): Promise<string> {
    const { stdout } = await run(this.#binary, [...CONFIG, ...args], {
      cwd: dir,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: this.#committer.name,
        GIT_AUTHOR_EMAIL: this.#committer.email,
        GIT_COMMITTER_NAME: this.#committer.name,
        GIT_COMMITTER_EMAIL: this.#committer.email,
        ...env,
      },
    });
    return stdout;
  }

  #serial<T>(dir: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(dir) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => {});
    this.#queues.set(dir, settled);
    void settled.then(() => {
      if (this.#queues.get(dir) === settled) this.#queues.delete(dir);
    });
    return next;
  }
}

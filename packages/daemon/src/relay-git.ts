import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { emptyRelayMemory, type RelayMemory, type RelayStore } from '@directorate/core';
import { OFFICE_ID_REGEX, relayMemoryFileSchema } from '@directorate/shared';
import type { GitIdentity } from './git.js';

/**
 * A company's git relay (ADR-0034), through the git command line and the user's own credentials.
 * The daemon keeps a bare mirror of the relay's refs for the company under its state folder,
 * fetches every office's ref into it, and pushes this office's ref, building each commit on the
 * one it fetched. A push refused because another device with this office's keys pushed first is
 * fetched and built again on top, keeping both sides' files.
 */

/** How long one git command may take, by default. */
export const RELAY_GIT_TIMEOUT_MS = 60_000;
/** Pushes refused because the ref moved, before a round gives up. */
const PUSH_ATTEMPTS = 4;

// Commits identical everywhere, whatever the user's git config says, and no remote helper that
// runs commands.
const CONFIG = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'init.defaultBranch=main',
];

export interface GitRelayOptions {
  /** Where the relay is, as `git push` takes it. */
  readonly url: string;
  /** The bare mirror, made on first use. */
  readonly dir: string;
  readonly company: string;
  /** This office, whose ref it pushes. */
  readonly office: string;
  /** Who commits to this office's ref. */
  readonly identity: GitIdentity;
  readonly binary?: string;
  readonly timeoutMs?: number;
}

export class GitRelay implements RelayStore {
  readonly url: string;
  readonly #options: GitRelayOptions;
  readonly #prefix: string;
  /** Each office's ref and the files on it, as of the last fetch. */
  #refs = new Map<string, { commit: string; names: readonly string[] }>();
  #ready = false;

  constructor(options: GitRelayOptions) {
    this.#options = options;
    this.url = options.url;
    this.#prefix = `refs/directorate/${options.company}/`;
  }

  async fetch(): Promise<ReadonlyMap<string, readonly string[]>> {
    await this.#init();
    await this.#git([
      'fetch',
      '--quiet',
      '--prune',
      '--no-tags',
      this.url,
      `+${this.#prefix}*:${this.#prefix}*`,
    ]);
    const listed = await this.#git([
      'for-each-ref',
      '--format=%(objectname) %(refname)',
      this.#prefix,
    ]);
    const refs = new Map<string, { commit: string; names: readonly string[] }>();
    for (const line of listed.split('\n')) {
      const [commit, ref] = line.trim().split(' ');
      if (!commit || !ref?.startsWith(this.#prefix)) continue;
      const office = ref.slice(this.#prefix.length);
      if (!OFFICE_ID_REGEX.test(office)) continue;
      const known = this.#refs.get(office);
      const names =
        known?.commit === commit
          ? known.names
          : (await this.#git(['ls-tree', '-r', '-z', '--name-only', commit]))
              .split('\0')
              .filter(Boolean);
      refs.set(office, { commit, names });
    }
    this.#refs = refs;
    return new Map([...refs].map(([office, ref]) => [office, [...ref.names]]));
  }

  async read(office: string, name: string): Promise<string | null> {
    const ref = this.#refs.get(office);
    if (!ref?.names.includes(name)) return null;
    try {
      return await this.#git(['cat-file', 'blob', `${ref.commit}:${name}`]);
    } catch {
      return null;
    }
  }

  /**
   * Pushes `files` onto this office's ref. With `drop`, the commit has no parent, so the files
   * dropped are no longer reachable from the ref, and it replaces the ref only if nobody pushed
   * to it since this office fetched it (ADR-0035).
   */
  async push(
    files: ReadonlyMap<string, string>,
    options: { readonly drop?: readonly string[] } = {},
  ): Promise<void> {
    await this.#init();
    const { office } = this.#options;
    const ref = `${this.#prefix}${office}`;
    const drop = options.drop ?? [];
    for (let attempt = 1; ; attempt++) {
      const parent = this.#refs.get(office)?.commit ?? null;
      const commit = await this.#commit(parent, files, drop);
      const lease = drop.length > 0 ? [`--force-with-lease=${ref}:${parent ?? ''}`] : [];
      try {
        await this.#git(['push', '--quiet', '--no-verify', ...lease, this.url, `${commit}:${ref}`]);
      } catch (error) {
        if (!refused(error) || attempt >= PUSH_ATTEMPTS) throw error;
        // Another device with this office's keys pushed first: build again on top of it.
        await this.fetch();
        continue;
      }
      await this.#git(['update-ref', ref, commit]);
      const names = new Set([...(this.#refs.get(office)?.names ?? []), ...files.keys()]);
      for (const name of drop) if (!files.has(name)) names.delete(name);
      this.#refs.set(office, { commit, names: [...names].sort() });
      return;
    }
  }

  /**
   * A commit of the parent's files with `files` added or replaced and `drop` removed; with no
   * parent when it drops any.
   */
  async #commit(
    parent: string | null,
    files: ReadonlyMap<string, string>,
    drop: readonly string[],
  ): Promise<string> {
    const index = join(this.#options.dir, `relay-index-${randomBytes(6).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.#git(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
      const records: string[] = [];
      // Mode 0 and a null id, as long as the repository's ids, remove a path from the index.
      for (const name of parent ? drop : []) {
        if (!files.has(name)) records.push(`0 ${'0'.repeat(parent?.length ?? 40)}\t${name}\0`);
      }
      for (const [name, text] of files) {
        const blob = (await this.#git(['hash-object', '-w', '--stdin'], { input: text })).trim();
        records.push(`100644 ${blob}\t${name}\0`);
      }
      await this.#git(['update-index', '-z', '--index-info'], { env, input: records.join('') });
      const tree = (await this.#git(['write-tree'], { env })).trim();
      const message = `Directorate relay: ${files.size} file${files.size === 1 ? '' : 's'} from ${this.#options.office}`;
      const parents = parent && drop.length === 0 ? ['-p', parent] : [];
      const args = ['commit-tree', tree, '-m', message, ...parents];
      return (await this.#git(args)).trim();
    } finally {
      await rm(index, { force: true });
    }
  }

  async #init(): Promise<void> {
    if (this.#ready) return;
    try {
      await access(join(this.#options.dir, 'HEAD'));
    } catch {
      await mkdir(dirname(this.#options.dir), { recursive: true });
      await this.#run(['init', '--bare', '--quiet', this.#options.dir]);
    }
    this.#ready = true;
  }

  #git(args: string[], options: { env?: Record<string, string>; input?: string } = {}) {
    return this.#run(['--git-dir', this.#options.dir, ...args], options);
  }

  #run(
    args: string[],
    options: { env?: Record<string, string>; input?: string } = {},
  ): Promise<string> {
    const { identity, binary = 'git', timeoutMs = RELAY_GIT_TIMEOUT_MS } = this.#options;
    return new Promise((resolve, reject) => {
      const child = execFile(
        binary,
        [...CONFIG, ...args],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 256 * 1024 * 1024,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_AUTHOR_NAME: identity.name,
            GIT_AUTHOR_EMAIL: identity.email,
            GIT_COMMITTER_NAME: identity.name,
            GIT_COMMITTER_EMAIL: identity.email,
            ...options.env,
          },
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve(stdout);
            return;
          }
          const detail = String(stderr).trim().split('\n').at(-1);
          reject(
            Object.assign(new Error(detail || error.message), {
              stderr: String(stderr),
              code: (error as { code?: unknown }).code,
            }),
          );
        },
      );
      // Git may exit before it reads its input; its exit code says why, not the broken pipe.
      child.stdin?.on('error', () => {});
      if (options.input === undefined) child.stdin?.end();
      else child.stdin?.end(options.input);
    });
  }
}

/** Whether a push was refused because the ref moved since it was fetched. */
function refused(error: unknown): boolean {
  const stderr = String((error as { stderr?: unknown }).stderr ?? '');
  return /\[rejected\]|non-fast-forward|fetch first/.test(stderr);
}

/** What this office remembers about a relay, or a fresh start if it was for another relay. */
export async function loadRelayMemory(file: string, url: string): Promise<RelayMemory> {
  try {
    const parsed = relayMemoryFileSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (parsed.success && parsed.data.url === url) return parsed.data.memory;
  } catch {
    // Missing or unreadable: start afresh.
  }
  return emptyRelayMemory();
}

export async function saveRelayMemory(
  file: string,
  url: string,
  memory: RelayMemory,
): Promise<void> {
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(temporary, JSON.stringify({ url, memory }));
  await rename(temporary, file);
}

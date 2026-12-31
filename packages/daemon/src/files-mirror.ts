import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type CompanyDefinition,
  type CompanyModel,
  companyBudgetDraft,
  fileContent,
  type Ledger,
  type ProjectionRunner,
} from '@directorate/core';
import {
  AUTONOMY_LEVELS,
  type Autonomy,
  companyDefaultsSchema,
  companyFilePathProblem,
  EVENT_TYPES,
  type EventDraft,
  MAX_COMPANY_FILE_BYTES,
  parseYaml,
  type SignedEvent,
  setYamlIn,
} from '@directorate/shared';
import { type GitIdentity, SYSTEM_IDENTITY } from './git.js';
import type { Logger } from './logger.js';

/**
 * Company files in the ledger (ADR-0029). The company's definition (`company.yaml`, the charter,
 * department files and agent files) is recorded as `file.written` and `file.removed`, so every
 * office folds the same files and merges concurrent edits the same way.
 *
 * A durable baseline holds, for each path, the hash of what this office last wrote or recorded,
 * and the ledger content that corresponds to. A pass first records local changes, found by
 * comparing the disk with the baseline, never with the ledger, so a crash between receiving a
 * change and writing it is never taken for an edit. It then writes the files the ledger holds and
 * the disk lacks, commits them and reloads the definition.
 *
 * Values that domain events own (autonomy and the company's budget) are kept out of file events:
 * the recorded `company.yaml` holds a placeholder for them, every office fills them in from its
 * projection, and an edit to one becomes its domain event.
 *
 * Every entry the mirror records is the Board's. At an office that cannot act for the Board
 * (ADR-0030), an edited file waits: it is not recorded, its baseline stays, and the ledger's
 * changes to it are not written over it, until the office can act for the Board or the ledger
 * comes to hold the same text.
 */

export const FILE_EXPORT_LOG = 'file-exports.json';
export const FILE_CONFLICTS_DIR = 'file-conflicts';
export const COMPANY_YAML = 'company.yaml';
/** Stands in, in recorded `company.yaml` content, for the values domain events own. */
export const LEDGER_VALUE = 'ledger';

const BUDGET_KEYS = ['tokens_per_month', 'warn_at', 'pause_at'] as const;
const OWNED_PATHS: readonly (readonly string[])[] = [
  ['autonomy'],
  ...BUDGET_KEYS.map((key) => ['budget', key]),
];
const budgetSchema = companyDefaultsSchema.shape.budget;

export interface BudgetValues {
  readonly tokens_per_month: number | null;
  readonly warn_at: number;
  readonly pause_at: number;
}

/** The values in `company.yaml` that domain events own, where the file holds valid ones. */
export interface OwnedValues {
  readonly autonomy?: Autonomy;
  readonly budget?: BudgetValues;
}

interface Baseline {
  /** The hash of the file this office last wrote or recorded, or null if it had none. */
  readonly disk: string | null;
  /** The ledger content that file corresponds to: the base of the next change made here. */
  readonly base: string | null;
  /** For `company.yaml`, the owned values the file then held. */
  readonly values?: OwnedValues;
  /** The file could not be recorded (it is too large), so it is left alone until it changes. */
  readonly held?: boolean;
}

interface BaselineLog {
  readonly schema: 1;
  readonly files: Record<string, Baseline>;
  /** This office's changes that lost to another, already saved to the conflicts folder. */
  readonly saved: string[];
}

export interface FilesMirrorOptions {
  readonly slug: string;
  /** The company's id, the subject of its autonomy changes. */
  readonly company: string;
  /** The company repo. */
  readonly dir: string;
  /** Its runtime state folder, where the baseline lives. */
  readonly stateDir: string;
  readonly ledger: Ledger;
  readonly runner: ProjectionRunner<CompanyModel>;
  readonly logger: Logger;
  /** The company's current definition. */
  readonly definition: () => CompanyDefinition;
  /** Runs a task after the company's other file writes, in order. */
  readonly queue: (task: () => Promise<void>) => Promise<void>;
  /** Reloads the company's definition from its files. */
  readonly reload: () => Promise<void>;
  /** Commits these paths; absent when the repo is not versioned. */
  readonly commit?: (
    paths: readonly string[],
    message: string,
    author: GitIdentity,
    event: string,
  ) => Promise<void>;
  /** Why this office cannot record the Board's entries now, or null if it can (ADR-0030). */
  readonly boardRefusal?: () => string | null;
}

/** Changes from other offices that can change what this office's files should hold. */
const APPLIED = new Set<string>([
  EVENT_TYPES.fileWritten,
  EVENT_TYPES.fileRemoved,
  EVENT_TYPES.conflictResolved,
  EVENT_TYPES.autonomyChanged,
  EVENT_TYPES.budgetSet,
]);

export class FilesMirror {
  readonly #options: FilesMirrorOptions;
  #log: BaselineLog | null = null;
  #pending: Promise<void> | null = null;
  #unsubscribe: (() => void) | null = null;
  readonly #ignored = new Set<string>();
  /** Paths edited here that wait for this office to be able to act for the Board. */
  #waiting: readonly string[] = [];

  constructor(options: FilesMirrorOptions) {
    this.#options = options;
  }

  /** Paths edited here that wait for this office to be able to act for the Board (ADR-0030). */
  waiting(): readonly string[] {
    return this.#waiting;
  }

  /** Applies changes other offices make, as they arrive. */
  start(): void {
    this.#unsubscribe ??= this.#options.ledger.subscribe((events, origin) => {
      if (origin === 'remote' && events.some((e) => APPLIED.has(e.type))) void this.sync();
    });
  }

  close(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /** Queues a pass. Coalesces with a pass that is waiting to run. */
  sync(): Promise<void> {
    if (this.#pending) return this.#pending;
    const pending = this.#options.queue(async () => {
      this.#pending = null;
      await this.run();
    });
    this.#pending = pending;
    return pending;
  }

  /**
   * Records local changes as `actor`, then writes what the ledger holds. Call it only from a task
   * on the company's file queue. Returns the entries it recorded.
   */
  async run(
    actor: 'board' | 'system' = 'board',
    causationId: string | null = null,
  ): Promise<SignedEvent[]> {
    const { runner } = this.#options;
    await runner.idle();
    const log = await this.#readLog();
    const recorded = await this.#record(log, runner.state, { actor, causationId });
    if (recorded.length > 0) await runner.idle();
    await this.#saveConflicts(log, runner.state);
    const applied = await this.#apply(log, runner.state);
    if (applied || recorded.some((e) => e.type.startsWith('file.'))) await this.#options.reload();
    return recorded;
  }

  /** Records what changed on disk since the baseline. */
  async #record(log: BaselineLog, model: CompanyModel, by: Recorder): Promise<SignedEvent[]> {
    const disk = await this.#listFiles();
    const paths = [...new Set([...disk.keys(), ...Object.keys(log.files)])].sort();
    const drafts: EventDraft[] = [];
    const updates = new Map<string, Baseline>();
    const recorded: string[] = [];
    /** Paths with drafts, which wait if this office cannot act for the Board. */
    const drafted = new Set<string>();
    for (const path of paths) {
      const text = disk.get(path);
      const entry = log.files[path];
      const hash = text === undefined ? null : sha256(text);
      if (entry ? hash === entry.disk : hash === null) continue;
      const current = model.files.files[path]?.hash ?? null;
      if (text === undefined) {
        if (current !== null && entry?.base) {
          drafts.push(removed(path, entry.base, by));
          recorded.push(path);
          drafted.add(path);
        }
        updates.set(path, { disk: null, base: null });
        continue;
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_COMPANY_FILE_BYTES) {
        this.#options.logger.warn('Not recording a company file larger than 256 KiB', {
          slug: this.#options.slug,
          path,
        });
        updates.set(path, { disk: hash, base: entry?.base ?? null, held: true });
        continue;
      }
      let content = text;
      let values: OwnedValues | undefined;
      const before = drafts.length;
      if (path === COMPANY_YAML) {
        values = ownedValues(text);
        drafts.push(...this.#valueChanges(model, values, entry?.values));
        content = canonicalize(text);
      }
      const base = sha256(content);
      if (base !== current) {
        drafts.push(written(path, content, entry?.base ?? null, by));
        recorded.push(path);
      }
      if (drafts.length > before) drafted.add(path);
      updates.set(path, { disk: hash, base, ...(values ? { values } : {}) });
    }
    const refusal = drafted.size > 0 ? (this.#options.boardRefusal?.() ?? null) : null;
    this.#wait(refusal ? [...drafted] : [], refusal);
    if (refusal) {
      drafts.length = 0;
      recorded.length = 0;
      for (const path of drafted) updates.delete(path);
    }
    if (updates.size === 0) return [];
    const events = drafts.length > 0 ? await this.#options.ledger.append(drafts) : [];
    for (const [path, entry] of updates) log.files[path] = entry;
    await this.#writeLog(log);
    if (recorded.length > 0) {
      this.#options.logger.info('Recorded changes to company files', {
        slug: this.#options.slug,
        paths: recorded,
      });
    }
    return events;
  }

  /** Notes the paths that wait, logging when they change. */
  #wait(paths: readonly string[], refusal: string | null): void {
    if (paths.join('\n') === this.#waiting.join('\n')) return;
    this.#waiting = paths;
    if (paths.length === 0) return;
    this.#options.logger.warn(
      'Not recording edits to company files until this office can act for the Board',
      {
        slug: this.#options.slug,
        paths,
        reason: refusal,
      },
    );
  }

  /** The domain events for owned values edited in `company.yaml`. */
  #valueChanges(model: CompanyModel, values: OwnedValues, before?: OwnedValues): EventDraft[] {
    const { slug } = this.#options;
    const projected = projectedValues(model);
    const was = before ?? projected;
    const drafts: EventDraft[] = [];
    const autonomy = values.autonomy;
    if (autonomy && autonomy !== was.autonomy && autonomy !== projected.autonomy) {
      drafts.push({
        type: EVENT_TYPES.autonomyChanged,
        actor: 'board',
        subject: this.#options.company,
        payload: { autonomy },
      });
      this.#options.logger.info('Recorded the autonomy edited in company.yaml', { slug, autonomy });
    }
    const state = model.governance.budget;
    const budget = values.budget;
    const edited =
      budget !== undefined &&
      !sameBudget(budget, was.budget) &&
      !sameBudget(budget, projected.budget);
    if (budget && (edited || (!before && !state.caps.company))) {
      const draft = companyBudgetDraft(state, { ...this.#options.definition().config, budget });
      if (draft) {
        drafts.push(draft);
        this.#options.logger.info(
          state.caps.company
            ? 'Recorded the budget edited in company.yaml'
            : 'Recorded the budget of a company created before budgets',
          { slug, tokensPerMonth: budget.tokens_per_month },
        );
      }
    }
    return drafts;
  }

  /**
   * Saves this office's changes that lost to another office's to the conflicts folder, so the
   * text is at hand as well as in the ledger.
   */
  async #saveConflicts(log: BaselineLog, model: CompanyModel): Promise<void> {
    const office = this.#options.ledger.officeId;
    const saved = new Set(log.saved);
    let changed = false;
    for (const conflict of model.files.conflicts) {
      if (conflict.office !== office || saved.has(conflict.change)) continue;
      const text = conflict.proposed ? model.files.contents[conflict.proposed] : undefined;
      saved.add(conflict.change);
      log.saved.push(conflict.change);
      changed = true;
      if (text === undefined) continue;
      const name = `${conflict.path.replaceAll('/', '__')}.${conflict.change.slice(0, 12)}`;
      const path = join(this.#options.stateDir, FILE_CONFLICTS_DIR, name);
      await mkdir(join(this.#options.stateDir, FILE_CONFLICTS_DIR), { recursive: true });
      await writeFile(path, text);
      this.#options.logger.warn('A change to a company file conflicted with another; saved it', {
        slug: this.#options.slug,
        path: conflict.path,
        reason: conflict.reason,
        saved: path,
      });
    }
    if (changed) await this.#writeLog(log);
  }

  /** Writes or removes each file whose disk content differs from the ledger's. */
  async #apply(log: BaselineLog, model: CompanyModel): Promise<boolean> {
    const { files } = model.files;
    const changed: string[] = [];
    let event = '';
    let rebased = false;
    const waiting = new Set(this.#waiting);
    for (const path of Object.keys(files).sort()) {
      const record = files[path];
      const entry = log.files[path];
      if (!record || entry?.held || waiting.has(path)) continue;
      const target = fileContent(model.files, path);
      try {
        if (target === undefined) {
          if (!entry || entry.disk === null) continue;
          await this.#remove(path);
          log.files[path] = { disk: null, base: null };
        } else {
          const text = entry?.disk ? await this.#read(path) : undefined;
          const rendered = render(path, target, model);
          if (
            entry &&
            text !== undefined &&
            (text === rendered || matches(path, text, target, model))
          ) {
            if (entry.base !== sha256(target)) {
              log.files[path] = { ...entry, base: sha256(target) };
              rebased = true;
            }
            continue;
          }
          await this.#write(path, rendered);
          log.files[path] = {
            disk: sha256(rendered),
            base: sha256(target),
            ...(path === COMPANY_YAML ? { values: ownedValues(rendered) } : {}),
          };
        }
      } catch (error) {
        this.#options.logger.error('Could not write a company file', {
          slug: this.#options.slug,
          path,
          error: (error as Error).message,
        });
        continue;
      }
      await this.#writeLog(log);
      changed.push(path);
      event = record.entry;
    }
    if (changed.length === 0) {
      if (rebased) await this.#writeLog(log);
      return false;
    }
    await this.#options.commit?.(
      changed,
      changed.length === 1
        ? `Update ${changed[0]} from the ledger`
        : `Update ${changed.length} company files from the ledger`,
      SYSTEM_IDENTITY,
      event,
    );
    this.#options.logger.info('Applied changes to company files from the ledger', {
      slug: this.#options.slug,
      paths: changed,
    });
    return true;
  }

  /** The company files on disk, by path. Links and paths outside the rules are left out. */
  async #listFiles(): Promise<Map<string, string>> {
    const candidates = [COMPANY_YAML, 'charter.md'];
    for (const department of await this.#entries('departments', 'directory')) {
      for (const name of await this.#entries(`departments/${department}`, 'file')) {
        if (name === 'department.yaml' || name.endsWith('.md')) {
          candidates.push(`departments/${department}/${name}`);
        }
      }
    }
    for (const folder of ['agents', 'agents/archived']) {
      for (const name of await this.#entries(folder, 'file')) {
        if (name.endsWith('.md')) candidates.push(`${folder}/${name}`);
      }
    }
    const files = new Map<string, string>();
    for (const path of candidates) {
      const problem = companyFilePathProblem(path);
      if (problem) {
        if (!this.#ignored.has(path)) {
          this.#ignored.add(path);
          this.#options.logger.warn('Not syncing a company file whose path breaks the rules', {
            slug: this.#options.slug,
            path,
            problem,
          });
        }
        continue;
      }
      const text = await this.#read(path);
      if (text !== undefined) files.set(path, text);
    }
    return files;
  }

  async #entries(folder: string, kind: 'file' | 'directory'): Promise<string[]> {
    try {
      const entries = await readdir(this.#full(folder), { withFileTypes: true });
      return entries
        .filter((e) => (kind === 'file' ? e.isFile() : e.isDirectory()))
        .map((e) => e.name)
        .sort();
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    }
  }

  /** A regular file's text, or undefined if there is none (a link counts as none). */
  async #read(path: string): Promise<string | undefined> {
    try {
      const full = this.#full(path);
      if (!(await lstat(full)).isFile()) return undefined;
      return await readFile(full, 'utf8');
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return undefined;
      }
      throw error;
    }
  }

  /** Writes through a temporary file, so a crash leaves the old text or the new. */
  async #write(path: string, text: string): Promise<void> {
    const full = await this.#safe(path, true);
    await writeFile(`${full}.directorate-tmp`, text);
    await rename(`${full}.directorate-tmp`, full);
  }

  async #remove(path: string): Promise<void> {
    await rm(await this.#safe(path, false), { force: true });
  }

  /**
   * The full path, after checking the path's rules again and that nothing on the way is a link
   * or reparse point, creating missing folders if asked.
   */
  async #safe(path: string, create: boolean): Promise<string> {
    const problem = companyFilePathProblem(path);
    if (problem) throw new Error(problem);
    let full = this.#options.dir;
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      full = join(full, part);
      let stat: Awaited<ReturnType<typeof lstat>> | null = null;
      try {
        stat = await lstat(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (stat?.isSymbolicLink()) throw new Error(`Refusing to write through a link: ${path}`);
      if (!stat && create && index < parts.length - 1) await mkdir(full);
    }
    return full;
  }

  #full(path: string): string {
    return join(this.#options.dir, ...path.split('/'));
  }

  async #readLog(): Promise<BaselineLog> {
    if (this.#log) return this.#log;
    try {
      const parsed = JSON.parse(
        await readFile(join(this.#options.stateDir, FILE_EXPORT_LOG), 'utf8'),
      ) as Partial<BaselineLog>;
      this.#log = { schema: 1, files: parsed.files ?? {}, saved: parsed.saved ?? [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#log = { schema: 1, files: {}, saved: [] };
    }
    return this.#log;
  }

  /** Replaces the log atomically, so a crash leaves the old or the new one. */
  async #writeLog(log: BaselineLog): Promise<void> {
    const path = join(this.#options.stateDir, FILE_EXPORT_LOG);
    await mkdir(this.#options.stateDir, { recursive: true });
    await writeFile(`${path}.tmp`, `${JSON.stringify(log, null, 2)}\n`);
    await rename(`${path}.tmp`, path);
  }
}

/** The owned values a `company.yaml` holds, leaving out any that are missing or invalid. */
export function ownedValues(text: string): OwnedValues {
  const parsed = parseYaml(text);
  if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) return {};
  const { autonomy, budget } = parsed.value as { autonomy?: unknown; budget?: unknown };
  const checked = budgetSchema.safeParse(budget);
  return {
    ...(AUTONOMY_LEVELS.includes(autonomy as Autonomy) ? { autonomy: autonomy as Autonomy } : {}),
    ...(checked.success ? { budget: checked.data } : {}),
  };
}

/** The owned values as the ledger has them. */
export function projectedValues(model: CompanyModel): Required<OwnedValues> {
  const budget = model.governance.budget;
  return {
    autonomy: model.company?.autonomy ?? 'balanced',
    budget: {
      tokens_per_month: budget.caps.company?.tokens ?? null,
      warn_at: budget.warnAt,
      pause_at: budget.pauseAt,
    },
  };
}

/** `company.yaml` as recorded: owned values replaced with the placeholder. Others are as they are. */
export function canonicalize(text: string): string {
  return withOwned(text, () => LEDGER_VALUE);
}

/** A file as this office writes it: for `company.yaml`, owned values from the projection. */
export function render(path: string, content: string, model: CompanyModel): string {
  if (path !== COMPANY_YAML) return content;
  const values = projectedValues(model);
  return withOwned(content, (key) =>
    key[0] === 'autonomy' ? values.autonomy : values.budget[key[1] as (typeof BUDGET_KEYS)[number]],
  );
}

function withOwned(text: string, value: (key: readonly string[]) => unknown): string {
  try {
    return OWNED_PATHS.reduce((yaml, key) => setYamlIn(yaml, key, value(key)), text);
  } catch {
    // Not a YAML mapping: kept as it is, and loading the definition reports why.
    return text;
  }
}

/** Whether a file on disk already holds the ledger's content, as this office renders it. */
function matches(path: string, text: string, content: string, model: CompanyModel): boolean {
  if (path !== COMPANY_YAML) return text === content;
  if (canonicalize(text) !== content) return false;
  const values = ownedValues(text);
  const projected = projectedValues(model);
  return values.autonomy === projected.autonomy && sameBudget(values.budget, projected.budget);
}

function sameBudget(a: BudgetValues | undefined, b: BudgetValues | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.tokens_per_month === b.tokens_per_month &&
    a.warn_at === b.warn_at &&
    a.pause_at === b.pause_at
  );
}

/** Who records local changes, and what caused them. */
interface Recorder {
  readonly actor: 'board' | 'system';
  readonly causationId: string | null;
}

function written(path: string, content: string, base: string | null, by: Recorder): EventDraft {
  return {
    type: EVENT_TYPES.fileWritten,
    actor: by.actor,
    payload: { path, content, base, resolves: [] },
    causationId: by.causationId,
  };
}

function removed(path: string, base: string, by: Recorder): EventDraft {
  return {
    type: EVENT_TYPES.fileRemoved,
    actor: by.actor,
    payload: { path, base, resolves: [] },
    causationId: by.causationId,
  };
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

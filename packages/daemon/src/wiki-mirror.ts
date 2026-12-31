import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type CompanyModel,
  knowledgeBatchDenial,
  type Ledger,
  type PageChange,
  type PageRecord,
  type PageSnapshot,
  type ProjectionRunner,
} from '@directorate/core';
import {
  EVENT_TYPES,
  type EventDraft,
  newId,
  PAGE_FOLDERS,
  PAGE_KINDS,
  PAGE_PATH_REGEX,
  type PageAcl,
  type PageKind,
  pageFileFrontmatterSchema,
  parseYaml,
  pathFolder,
  splitFrontmatter,
  stringifyYaml,
  validate,
} from '@directorate/shared';
import type { GitIdentity } from './git.js';
import { actorIdentity } from './git.js';
import type { Logger } from './logger.js';

/**
 * The `wiki/` folder of a company repo mirrors the ledger's pages (ADR-0026). After a page
 * changes, its file is written with frontmatter and committed, authored as whoever changed it.
 * Each export is recorded in a durable log, so the mirror can tell its own files from files a
 * person edited. Files are written before the log: a file a crash left unlogged has its page's
 * own content, so it is not taken for an edit. People can edit the Markdown in their editor:
 * their edits are recorded as the Board's, or kept as a Board candidate when the page has moved
 * on meanwhile, so neither side is overwritten. At an office that cannot act for the Board
 * (ADR-0030), edited files wait, neither recorded nor overwritten, until it can.
 */

export const WIKI_DIR = 'wiki';
export const EXPORT_LOG = 'wiki-exports.json';
const CONFLICTS_DIR = 'wiki-conflicts';
const HEADER =
  "# Managed by Directorate. Edit the title, department, acl or body; the change is recorded as the Board's.";

/** What the mirror last exported for a page. */
interface ExportEntry {
  readonly path: string;
  /** The revision exported, and the page's status then. */
  readonly revision: string;
  readonly status: string;
  /** The file's hash, or null if the page is archived and its file removed, or never exported. */
  readonly hash: string | null;
  /** A person's edit already recorded, so it is not recorded twice. */
  readonly handled: string | null;
}

interface ExportLog {
  readonly schema: 1;
  readonly pages: Record<string, ExportEntry>;
}

export interface WikiMirrorOptions {
  readonly slug: string;
  /** The company repo. */
  readonly dir: string;
  /** Its runtime state folder, where the export log lives. */
  readonly stateDir: string;
  readonly ledger: Ledger;
  readonly runner: ProjectionRunner<CompanyModel>;
  readonly logger: Logger;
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

const PAGE_EVENTS = new Set<string>([
  EVENT_TYPES.wikiPageWritten,
  EVENT_TYPES.conflictResolved,
  EVENT_TYPES.wikiPageReviewed,
  EVENT_TYPES.wikiPageArchived,
  EVENT_TYPES.knowledgeMarkedStale,
]);

export class WikiMirror {
  readonly #options: WikiMirrorOptions;
  #log: ExportLog | null = null;
  #queue: Promise<void> = Promise.resolve();
  #pending = false;
  #unsubscribe: (() => void) | null = null;
  /** Paths of files edited here that wait for this office to be able to act for the Board. */
  readonly #waiting = new Set<string>();

  constructor(options: WikiMirrorOptions) {
    this.#options = options;
  }

  /** Files in `wiki/` edited here that wait for this office to be able to act for the Board. */
  waiting(): readonly string[] {
    return [...this.#waiting].sort();
  }

  /** Exports pages whenever an entry changes one. */
  start(): void {
    this.#unsubscribe ??= this.#options.ledger.subscribe((events) => {
      if (events.some((e) => PAGE_EVENTS.has(e.type))) void this.sync();
    });
  }

  /**
   * Reconciles `wiki/` with the ledger, as when the company opens: edits, new files and deleted
   * files are recorded as the Board's, then every page is exported.
   */
  reconcile(): Promise<void> {
    return this.#enqueue(() => this.#pass(true));
  }

  /** Exports what changed. Coalesces with a pass that is waiting to run. */
  sync(): Promise<void> {
    if (this.#pending) return this.#queue;
    this.#pending = true;
    return this.#enqueue(() => {
      this.#pending = false;
      return this.#pass(false);
    });
  }

  /** Resolves once every queued pass has finished. */
  async flush(): Promise<void> {
    let queue: Promise<void>;
    do {
      queue = this.#queue;
      await queue;
    } while (queue !== this.#queue);
  }

  async close(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    await this.flush();
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(task).catch((error: unknown) =>
      this.#options.logger.error('Could not mirror the wiki', {
        slug: this.#options.slug,
        error: (error as Error).message,
      }),
    );
    this.#queue = run;
    return run;
  }

  async #pass(scan: boolean): Promise<void> {
    const { runner } = this.#options;
    await runner.idle();
    const log = await this.#readLog();
    const recorded = await this.#recordOutsideEdits(log, runner.state, scan);
    if (recorded) await runner.idle();
    await this.#export(log, runner.state);
  }

  /**
   * Finds files a person changed: always for pages about to be exported, so nothing is
   * overwritten, and for every file when scanning. Records them as the Board's entries.
   */
  async #recordOutsideEdits(log: ExportLog, model: CompanyModel, scan: boolean): Promise<boolean> {
    const { pages } = model.knowledge;
    const drafts: EventDraft[] = [];
    const handled = new Map<string, string>();
    const files = scan ? await this.#listFiles() : null;
    /** The paths looked at, and those with drafts, which wait if the Board's entries are refused. */
    const examined = new Set<string>();
    const drafted = new Set<string>();
    const draft = (path: string, value: EventDraft | null) => {
      if (!value) return;
      drafts.push(value);
      drafted.add(path);
    };

    for (const [id, entry] of Object.entries(log.pages)) {
      const page = pages[id];
      files?.delete(entry.path);
      if (!page) continue;
      if (!scan && !this.#needsExport(page, entry)) continue;
      examined.add(page.path);
      const text = await this.#read(entry.path);
      if (text === undefined) {
        // Deleted outside Directorate: archived by the Board when the company opens. While it
        // runs, the export below writes the file again.
        if (scan && entry.hash !== null && page.status !== 'archived') {
          draft(page.path, archived(page, 'The file was deleted outside Directorate.'));
        }
        continue;
      }
      const hash = sha256(text);
      if (hash === entry.hash || hash === entry.handled) continue;
      draft(page.path, outsideEdit(page, text, entry.revision, model.knowledge.snapshots));
      handled.set(id, hash);
    }

    if (files) {
      const byPath = new Map(Object.values(pages).map((p) => [p.path, p]));
      for (const [path, text] of files) {
        const page = byPath.get(path);
        if (page) {
          // A page without a logged export: keep the file's text unless it is the page's own.
          draft(
            path,
            outsideEdit(page, text, page.revision, model.knowledge.snapshots, {
              asCandidate: true,
            }),
          );
          handled.set(page.id, sha256(text));
          continue;
        }
        if (!PAGE_PATH_REGEX.test(path)) {
          this.#options.logger.warn('Ignoring a file in wiki/ that is not a page path', {
            slug: this.#options.slug,
            path,
            expected: 'wiki/<folder>/<slug>.md, in lowercase',
          });
          continue;
        }
        draft(path, newPage(path, text));
      }
    }

    const refusal = drafts.length > 0 ? (this.#options.boardRefusal?.() ?? null) : null;
    this.#wait(scan, examined, refusal ? drafted : new Set(), refusal);
    if (refusal) {
      drafts.length = 0;
      for (const [id] of handled) {
        if (drafted.has((pages[id] as PageRecord).path)) handled.delete(id);
      }
    }
    if (drafts.length === 0 && handled.size === 0) return false;

    const accepted = await this.#acceptable(model, drafts);
    if (accepted.length > 0) await this.#options.ledger.append(accepted);
    for (const [id, hash] of handled) {
      const page = pages[id] as PageRecord;
      log.pages[id] = {
        ...(log.pages[id] ?? {
          path: page.path,
          revision: page.revision,
          status: page.status,
          hash: null,
        }),
        handled: hash,
      };
    }
    await this.#writeLog(log);
    if (drafts.length === 0) return false;
    this.#options.logger.info('Recorded edits made to wiki files outside Directorate', {
      slug: this.#options.slug,
      entries: accepted.length,
    });
    return accepted.length > 0;
  }

  /** Notes the files that wait, logging when more do. */
  #wait(
    scan: boolean,
    examined: ReadonlySet<string>,
    waiting: ReadonlySet<string>,
    refusal: string | null,
  ): void {
    const before = this.waiting().join('\n');
    if (scan) this.#waiting.clear();
    for (const path of examined) this.#waiting.delete(path);
    for (const path of waiting) this.#waiting.add(path);
    const paths = this.waiting();
    if (paths.length === 0 || paths.join('\n') === before) return;
    this.#options.logger.warn(
      'Not recording edits to wiki files until this office can act for the Board',
      {
        slug: this.#options.slug,
        paths,
        reason: refusal,
      },
    );
  }

  /**
   * The drafts the knowledge rules accept, in order. A write they refuse (an unknown department
   * in the frontmatter, say) becomes a candidate with the page's own settings; anything still
   * refused is saved to `.directorate/wiki-conflicts/` rather than lost.
   */
  async #acceptable(model: CompanyModel, drafts: readonly EventDraft[]): Promise<EventDraft[]> {
    const accepted: EventDraft[] = [];
    const at = { office: this.#options.ledger.officeId, ts: Date.now() };
    const denial = (draft: EventDraft) =>
      knowledgeBatchDenial(model, model.knowledge, [...accepted, draft], at);
    for (const draft of drafts) {
      const denied = denial(draft);
      if (denied === null) {
        accepted.push(draft);
        continue;
      }
      const fallback = withoutSettings(model, draft);
      if (fallback && denial(fallback) === null) {
        accepted.push(fallback);
        this.#options.logger.warn('Recorded a wiki edit without the settings it asked for', {
          slug: this.#options.slug,
          reason: denied,
        });
        continue;
      }
      await this.#saveConflict(draft, denied);
    }
    return accepted;
  }

  async #saveConflict(draft: EventDraft, reason: string): Promise<void> {
    const payload = draft.payload as { title?: string; body?: string; path?: string };
    const name = `${Date.now()}-${newId('kcd').slice(4).toLowerCase()}.md`;
    const path = join(this.#options.stateDir, CONFLICTS_DIR, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `<!-- ${reason} -->\n# ${payload.title ?? ''}\n\n${payload.body ?? ''}\n`,
    );
    this.#options.logger.warn('Could not record a wiki edit; saved it instead', {
      slug: this.#options.slug,
      path,
      reason,
    });
  }

  #needsExport(page: PageRecord, entry: ExportEntry | undefined): boolean {
    if (page.status === 'archived') return entry !== undefined && entry.hash !== null;
    return entry?.hash !== sha256(renderPageFile(page));
  }

  /** Writes or removes every file that differs from its page, oldest change first. */
  async #export(log: ExportLog, model: CompanyModel): Promise<void> {
    const pages = Object.values(model.knowledge.pages).sort(
      (a, b) =>
        a.lastChange.at - b.lastChange.at ||
        (a.lastChange.entry < b.lastChange.entry
          ? -1
          : a.lastChange.entry > b.lastChange.entry
            ? 1
            : 0),
    );
    for (const page of pages) {
      const entry = log.pages[page.id];
      if (!this.#needsExport(page, entry) || this.#waiting.has(page.path)) continue;
      const file = join(this.#options.dir, ...page.path.split('/'));
      let message: string;
      if (page.status === 'archived') {
        await rm(file, { force: true });
        log.pages[page.id] = { ...(entry as ExportEntry), status: page.status, hash: null };
        await this.#writeLog(log);
        message = `Archive wiki page "${page.title}"`;
      } else {
        const text = renderPageFile(page);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
        log.pages[page.id] = {
          path: page.path,
          revision: page.revision,
          status: page.status,
          hash: sha256(text),
          handled: null,
        };
        await this.#writeLog(log);
        message = !entry?.hash
          ? `Add wiki page "${page.title}"`
          : entry.revision !== page.revision
            ? `Update wiki page "${page.title}" to version ${page.version}`
            : entry.status !== page.status
              ? `Mark wiki page "${page.title}" ${page.status}`
              : `Refresh wiki page "${page.title}"`;
      }
      await this.#options.commit?.(
        [page.path],
        message,
        this.#author(model, page.lastChange),
        page.lastChange.entry,
      );
    }
  }

  #author(model: CompanyModel, change: PageChange): GitIdentity {
    return actorIdentity(change.by, model.org.agents[change.by]);
  }

  /** The `.md` files under `wiki/`, by repo-relative path with forward slashes. */
  async #listFiles(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const walk = async (relative: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(join(this.#options.dir, ...relative.split('/')), {
          withFileTypes: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const path = `${relative}/${entry.name}`;
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const text = await this.#read(path);
          if (text !== undefined) files.set(path, text);
        }
      }
    };
    await walk(WIKI_DIR);
    return files;
  }

  async #read(path: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.#options.dir, ...path.split('/')), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async #readLog(): Promise<ExportLog> {
    if (this.#log) return this.#log;
    try {
      const parsed = JSON.parse(
        await readFile(join(this.#options.stateDir, EXPORT_LOG), 'utf8'),
      ) as ExportLog;
      this.#log = { schema: 1, pages: parsed.pages ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#log = { schema: 1, pages: {} };
    }
    return this.#log;
  }

  /** Replaces the log atomically, so a crash leaves the old or the new one. */
  async #writeLog(log: ExportLog): Promise<void> {
    const path = join(this.#options.stateDir, EXPORT_LOG);
    await mkdir(this.#options.stateDir, { recursive: true });
    await writeFile(`${path}.tmp`, `${JSON.stringify(log, null, 2)}\n`);
    await rename(`${path}.tmp`, path);
  }
}

/** A page as a Markdown file: frontmatter with its record, then its body. */
export function renderPageFile(page: PageRecord): string {
  const frontmatter = stringifyYaml({
    id: page.id,
    title: page.title,
    kind: page.kind,
    department: page.department,
    acl: page.acl,
    status: page.status,
    superseded_by: page.supersededBy,
    version: page.version,
    revision: page.revision,
    provenance: { candidates: [...page.candidates], sources: [...page.sources] },
    updated: new Date(page.updatedAt).toISOString(),
    reviewed: new Date(page.reviewedAt).toISOString(),
  });
  return `---\n${HEADER}\n${frontmatter}---\n\n${page.body}\n`;
}

export type ParsedPageFile =
  | {
      readonly ok: true;
      readonly title: string | undefined;
      readonly department: string | null | undefined;
      readonly acl: PageAcl | null | undefined;
      readonly body: string;
    }
  | { readonly ok: false; readonly reason: string };

/** Reads a page file back: the editable frontmatter, if any, and the body. */
export function parsePageFile(text: string): ParsedPageFile {
  const normalized = text.replace(/\r\n?/g, '\n');
  const split = splitFrontmatter(normalized);
  if (!split) {
    return {
      ok: true,
      title: undefined,
      department: undefined,
      acl: undefined,
      body: normalized.trim(),
    };
  }
  const yaml = parseYaml(split.frontmatter);
  if (!yaml.ok) return { ok: false, reason: yaml.reason };
  const fields = validate(pageFileFrontmatterSchema, yaml.value ?? {});
  if (!fields.ok) return { ok: false, reason: fields.reason };
  return {
    ok: true,
    title: fields.value.title,
    department: fields.value.department,
    acl: fields.value.acl,
    body: split.body.trim(),
  };
}

/**
 * The Board's entry for a file a person changed: a new revision of the page, made against the
 * revision the file was exported from. The revision names the snapshot it was exported from, so
 * changes made meanwhile, here or at another office, merge with it or make it a conflict for the
 * curator (ADR-0032); if the page has changed since and that snapshot is unknown, the edit becomes
 * a candidate. Null if nothing that matters changed.
 */
function outsideEdit(
  page: PageRecord,
  text: string,
  base: string,
  snapshots: Readonly<Record<string, PageSnapshot>>,
  options: { asCandidate?: boolean } = {},
): EventDraft | null {
  const parsed = parsePageFile(text);
  const body = parsed.ok ? parsed.body : text.replace(/\r\n?/g, '\n').trim();
  if (!body) return null;
  const baseHash =
    base === page.revision ? page.snapshot : page.revisions.find((r) => r.entry === base)?.snapshot;
  const exported = baseHash === undefined ? undefined : snapshots[baseHash];
  const from = exported ?? page;
  const content = {
    title: (parsed.ok ? parsed.title : undefined) ?? from.title,
    kind: page.kind,
    department: parsed.ok && parsed.department !== undefined ? parsed.department : from.department,
    acl: parsed.ok && parsed.acl !== undefined ? parsed.acl : from.acl,
    body,
  };
  const same = (other: PageSnapshot) =>
    content.title === other.title &&
    content.department === other.department &&
    JSON.stringify(content.acl) === JSON.stringify(other.acl) &&
    content.body === other.body;
  if (same(page) || (exported && same(exported))) return null;
  const current = parsed.ok && !options.asCandidate && page.status !== 'archived';
  if (current && (base === page.revision || exported)) {
    return {
      type: EVENT_TYPES.wikiPageWritten,
      actor: 'board',
      subject: page.id,
      payload: {
        page: page.id,
        base,
        ...(exported ? { baseHash: baseHash as string } : {}),
        path: page.path,
        ...content,
        sources: [],
        resolves: [],
      },
    };
  }
  return candidate(page.id, base, content);
}

function candidate(
  page: string,
  base: string,
  content: {
    title: string;
    kind: PageKind;
    department: string | null;
    acl: PageAcl | null;
    body: string;
  },
): EventDraft {
  const id = newId('kcd');
  return {
    type: EVENT_TYPES.knowledgeCandidateProposed,
    actor: 'board',
    subject: id,
    payload: { candidate: id, page, base, ...content, sources: [] },
  };
}

/**
 * A refused entry without the department and ACL a file asked for: a new page with neither, or a
 * candidate keeping the page's own. Null if there is nothing to drop.
 */
function withoutSettings(model: CompanyModel, draft: EventDraft): EventDraft | null {
  const p = draft.payload as {
    page: string;
    base: string | null;
    title: string;
    kind: PageKind;
    department: string | null;
    acl: PageAcl | null;
    body: string;
  };
  if (draft.type === EVENT_TYPES.wikiPageWritten && p.base === null) {
    if (p.department === null && p.acl === null) return null;
    return { ...draft, payload: { ...p, department: null, acl: null } };
  }
  const page = model.knowledge.pages[p.page];
  if (!page) return null;
  if (
    draft.type === EVENT_TYPES.knowledgeCandidateProposed &&
    p.department === page.department &&
    JSON.stringify(p.acl) === JSON.stringify(page.acl)
  ) {
    return null;
  }
  return candidate(page.id, page.revision, {
    title: p.title,
    kind: page.kind,
    department: page.department,
    acl: page.acl,
    body: p.body,
  });
}

function archived(page: PageRecord, reason: string): EventDraft {
  return {
    type: EVENT_TYPES.wikiPageArchived,
    actor: 'board',
    subject: page.id,
    payload: { page: page.id, revision: page.revision, reason },
  };
}

/** A new file in a page folder, as a new page by the Board. */
function newPage(path: string, text: string): EventDraft | null {
  const parsed = parsePageFile(text);
  const body = parsed.ok ? parsed.body : text.replace(/\r\n?/g, '\n').trim();
  if (!body) return null;
  const kind = PAGE_KINDS.find((k) => PAGE_FOLDERS[k] === pathFolder(path)) as PageKind;
  const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(body)?.[1];
  const slug = path.slice(path.lastIndexOf('/') + 1, -3);
  const title = (parsed.ok ? parsed.title : undefined) ?? heading ?? humanize(slug);
  const page = newId('pag');
  return {
    type: EVENT_TYPES.wikiPageWritten,
    actor: 'board',
    subject: page,
    payload: {
      page,
      base: null,
      path,
      title: title.slice(0, 200),
      kind,
      department: (parsed.ok ? parsed.department : undefined) ?? null,
      acl: (parsed.ok ? parsed.acl : undefined) ?? null,
      body,
      sources: [],
      resolves: [],
    },
  };
}

const humanize = (slug: string): string => {
  const words = slug.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

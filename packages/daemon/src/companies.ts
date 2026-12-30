import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import {
  type Clock,
  type CompanyDefinition,
  type CompanyState,
  companyProjection,
  foundCompany,
  instantiateTemplate,
  type KeyDirectory,
  type Ledger,
  loadCompany,
  modelFor,
  openCompany,
  ProjectionRunner,
} from '@directorate/core';
import {
  type Autonomy,
  type CompanyDetail,
  type CompanySummary,
  EVENT_TYPES,
  insertYamlKeys,
  type SignedEvent,
  SLUG_REGEX,
  slugify,
} from '@directorate/shared';
import { SqliteEventStore } from '@directorate/storage-sqlite';
import { ApiError } from './errors.js';
import type { Logger } from './logger.js';
import type { Office } from './office.js';
import { companyPaths } from './paths.js';
import { readTree, type TemplateLibrary } from './templates.js';

/** A company this daemon serves: its repo, its ledger replica and its projections. */
export interface HostedCompany {
  readonly id: string;
  readonly slug: string;
  readonly dir: string;
  readonly store: SqliteEventStore;
  readonly ledger: Ledger;
  readonly directory: KeyDirectory;
  readonly runner: ProjectionRunner<CompanyState>;
  readonly unfollow: () => void;
  definition: CompanyDefinition;
}

export interface CompanyServiceOptions {
  companiesDir: string;
  office: Office;
  clock: Clock;
  templates: TemplateLibrary;
  logger: Logger;
}

const STATE_DIRS = new Set(['.directorate', '.git']);
const GITIGNORE = '# Runtime state: the ledger replica, caches and sandboxes.\n.directorate/\n';

export class CompanyService {
  readonly #options: CompanyServiceOptions;
  readonly #companies = new Map<string, HostedCompany>();
  readonly #creating = new Set<string>();

  constructor(options: CompanyServiceOptions) {
    this.#options = options;
  }

  /** Opens every company in the companies folder. Companies that fail to open are logged and skipped. */
  async openAll(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.#options.companiesDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const slug of names.sort()) {
      if (!SLUG_REGEX.test(slug)) continue;
      try {
        await this.#open(slug);
      } catch (error) {
        this.#options.logger.warn('Skipping company that could not be opened', {
          slug,
          error: (error as Error).message,
        });
      }
    }
  }

  list(): HostedCompany[] {
    return [...this.#companies.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  }

  get(slug: string): HostedCompany | undefined {
    return this.#companies.get(slug);
  }

  require(slug: string): HostedCompany {
    const company = this.#companies.get(slug);
    if (!company) throw new ApiError('not_found', `No company "${slug}"`);
    return company;
  }

  /** Creates a company repo from a template and founds its ledger with this office as the first member. */
  async create(request: { name: string; slug?: string | undefined; template: string }): Promise<{
    company: HostedCompany;
    events: SignedEvent[];
  }> {
    const slug = request.slug ?? slugify(request.name);
    if (!slug)
      throw new ApiError('bad_request', 'The name has no letters or digits; choose a slug');
    if (this.#companies.has(slug) || this.#creating.has(slug)) {
      throw new ApiError('conflict', `A company with slug "${slug}" already exists`);
    }
    this.#creating.add(slug);
    try {
      const paths = companyPaths(this.#options.companiesDir, slug);
      if (await exists(paths.dir)) {
        throw new ApiError('conflict', `The folder for "${slug}" already exists`, {
          path: paths.dir,
        });
      }
      const files = await this.#options.templates.files(request.template);
      if (!files) throw new ApiError('not_found', `No template "${request.template}"`);
      const instance = instantiateTemplate(files, { name: request.name, slug });
      if (!instance.ok) {
        throw new ApiError('bad_request', 'The company could not be created from this template', {
          problems: instance.problems,
        });
      }

      await writeCompanyRepo(paths.dir, instance.value.files);
      let store: SqliteEventStore | undefined;
      try {
        await mkdir(paths.stateDir, { recursive: true });
        store = SqliteEventStore.open(paths.database);
        const { office, clock } = this.#options;
        const founded = await foundCompany({
          keys: office.keys,
          store,
          clock,
          name: request.name,
          slug,
          officeName: office.name,
          template: instance.value.template.id,
          autonomy: instance.value.company.config.autonomy,
        });
        const company = await this.#host(slug, paths.dir, store, founded, instance.value.company);
        this.#options.logger.info('Company created', {
          slug,
          company: company.id,
          template: request.template,
        });
        return { company, events: [founded.genesis] };
      } catch (error) {
        await store?.close();
        await rm(paths.dir, { recursive: true, force: true });
        throw error;
      }
    } finally {
      this.#creating.delete(slug);
    }
  }

  /** A Board decision: records `autonomy.changed` and mirrors it into company.yaml. */
  async setAutonomy(
    slug: string,
    autonomy: Autonomy,
  ): Promise<{ company: HostedCompany; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    if (company.runner.state.company?.autonomy === autonomy) return { company, events: [] };
    const events = await company.ledger.append({
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      subject: company.id,
      payload: { autonomy },
    });
    await company.runner.idle();
    const path = join(company.dir, 'company.yaml');
    await writeFile(path, insertYamlKeys(await readFile(path, 'utf8'), { autonomy }));
    company.definition = {
      ...company.definition,
      config: { ...company.definition.config, autonomy },
    };
    return { company, events };
  }

  async close(): Promise<void> {
    for (const company of this.#companies.values()) {
      company.unfollow();
      await company.runner.idle();
      await company.store.close();
    }
    this.#companies.clear();
  }

  async #open(slug: string): Promise<HostedCompany> {
    const paths = companyPaths(this.#options.companiesDir, slug);
    if (!(await exists(paths.database)))
      throw new Error('It has no ledger (.directorate/state.db)');
    const definition = loadCompany(await readCompanyRepo(paths.dir));
    if (!definition.ok) {
      const first = definition.problems[0];
      throw new Error(`Its files are invalid: ${first?.path}: ${first?.message}`);
    }
    const store = SqliteEventStore.open(paths.database);
    try {
      const opened = await openCompany({
        keys: this.#options.office.keys,
        store,
        clock: this.#options.clock,
      });
      return await this.#host(slug, paths.dir, store, opened, definition.value);
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  async #host(
    slug: string,
    dir: string,
    store: SqliteEventStore,
    opened: { company: string; ledger: Ledger; directory: KeyDirectory },
    definition: CompanyDefinition,
  ): Promise<HostedCompany> {
    const runner = new ProjectionRunner(store, companyProjection);
    const unfollow = runner.follow(opened.ledger, (error) =>
      this.#options.logger.error('Projection update failed', {
        slug,
        error: (error as Error).message,
      }),
    );
    await runner.idle();
    const company: HostedCompany = {
      id: opened.company,
      slug,
      dir,
      store,
      ledger: opened.ledger,
      directory: opened.directory,
      runner,
      unfollow,
      definition,
    };
    this.#companies.set(slug, company);
    return company;
  }
}

export function summarize(company: HostedCompany): CompanySummary {
  const state = company.runner.state;
  const profile = state.company;
  return {
    id: company.id,
    slug: company.slug,
    name: profile?.name ?? company.definition.config.name,
    template: profile?.template ?? company.definition.config.template,
    autonomy: profile?.autonomy ?? company.definition.config.autonomy,
    createdAt: new Date(profile?.createdAt ?? 0).toISOString(),
    offices: Object.values(state.offices).filter((o) => o.status === 'enrolled').length,
    events: company.runner.applied,
  };
}

export function describe(company: HostedCompany): CompanyDetail {
  const state = company.runner.state;
  const { config, departments, agents } = company.definition;
  return {
    ...summarize(company),
    foundingOffice: state.company?.foundingOffice ?? '',
    officeList: Object.values(state.offices).map((o) => ({
      id: o.id,
      name: o.name,
      status: o.status,
    })),
    departments: departments.map(({ config: d }) => ({
      id: d.id,
      name: d.name,
      head: d.head,
      sponsor: d.sponsor,
      reviewGate: d.review_gate !== null,
    })),
    agents: agents.map(({ frontmatter: a }) => ({
      id: a.id ?? '',
      handle: a.handle,
      name: a.name,
      role: a.role,
      tier: a.tier,
      department: a.department,
      reportsTo: a.reports_to,
      model: modelFor(config, a),
    })),
    rejected: state.rejected.length,
  };
}

/** Writes a new company repo. The folder must not exist yet; it is removed again if writing fails. */
export async function writeCompanyRepo(
  dir: string,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  await mkdir(dirname(dir), { recursive: true });
  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ApiError('conflict', 'The company folder already exists', { path: dir });
    }
    throw error;
  }
  try {
    const root = normalize(dir) + sep;
    const all = new Map(files);
    if (!all.has('.gitignore')) all.set('.gitignore', GITIGNORE);
    for (const [path, text] of all) {
      const full = normalize(join(dir, path));
      if (!full.startsWith(root) || path.split('/').some((part) => part === '..' || part === '')) {
        throw new Error(`Refusing to write outside the company folder: ${path}`);
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, text, { flag: 'wx' });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Reads a company repo's files, leaving out runtime state and git internals. */
export function readCompanyRepo(dir: string): Promise<Map<string, string>> {
  return readTree(dir, (path) => STATE_DIRS.has(path.split('/')[0] ?? ''));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

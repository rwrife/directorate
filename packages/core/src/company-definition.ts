import {
  type AgentFrontmatter,
  agentFrontmatterSchema,
  type CompanyConfig,
  type CompanyDefaults,
  companyConfigSchema,
  companyDefaultsSchema,
  type DepartmentConfig,
  departmentConfigSchema,
  type IdSource,
  insertYamlKeys,
  newId,
  parseYaml,
  type Schema,
  splitFrontmatter,
  systemIdSource,
  type TemplateManifest,
  templateManifestSchema,
  validate,
} from '@directorate/shared';

/**
 * Loading and validating company definitions: the departments, agents, charter and settings that
 * live as files in a company repo or a company template (ADR-0006, ADR-0008, templates/README.md).
 * Files are passed in as a map of POSIX-style relative paths to text, so this module does no I/O.
 */

export type CompanyFiles = ReadonlyMap<string, string>;

export interface DefinitionProblem {
  readonly path: string;
  readonly message: string;
}

export type DefinitionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly DefinitionProblem[] };

export interface DepartmentDefinition {
  readonly path: string;
  readonly config: DepartmentConfig;
  readonly standards: string;
}

export interface AgentDefinition {
  readonly path: string;
  readonly frontmatter: AgentFrontmatter;
  /** The markdown body: persona and standing instructions. */
  readonly persona: string;
}

export interface CompanyDefinition<C = CompanyConfig> {
  readonly config: C;
  readonly charter: string;
  readonly departments: readonly DepartmentDefinition[];
  readonly agents: readonly AgentDefinition[];
}

export interface TemplateDefinition extends CompanyDefinition<CompanyDefaults> {
  readonly manifest: TemplateManifest;
}

const DEPARTMENT_FILE = /^departments\/([^/]+)\/department\.yaml$/;
const AGENT_FILE = /^agents\/([^/]+)\.md$/;

/**
 * Tools only directors may hold: only a director can propose a hire (DOMAIN-MODEL invariant 1), and
 * only the CEO places agents (ADR-0031).
 */
export const DIRECTOR_ONLY_TOOLS: readonly string[] = ['org.propose_hire', 'org.place'];

/**
 * Tools only directors and department heads may hold: conflicts fall to the heads of departments,
 * the directors who hired agents, the curator and the CEO (ADR-0032).
 */
export const LEAD_ONLY_TOOLS: readonly string[] = ['conflict.resolve', 'conflict.escalate'];

export function loadTemplate(files: CompanyFiles): DefinitionResult<TemplateDefinition> {
  const problems: DefinitionProblem[] = [];
  const manifest = readYamlFile(files, 'template.yaml', templateManifestSchema, problems);
  const definition = loadDefinition(files, companyDefaultsSchema, false, problems);
  if (problems.length > 0 || !manifest || !definition) return { ok: false, problems };
  return { ok: true, value: { ...definition, manifest } };
}

export function loadCompany(files: CompanyFiles): DefinitionResult<CompanyDefinition> {
  const problems: DefinitionProblem[] = [];
  const definition = loadDefinition(files, companyConfigSchema, true, problems);
  if (problems.length > 0 || !definition) return { ok: false, problems };
  return { ok: true, value: definition };
}

export interface InstantiateOptions {
  readonly name: string;
  readonly slug: string;
  /** Source of agent ids. */
  readonly ids?: IdSource;
}

/**
 * Turns a template into the files of a new company repo: names the company, records the template
 * and gives every agent an id. `template.yaml` is not copied.
 */
export function instantiateTemplate(
  files: CompanyFiles,
  options: InstantiateOptions,
): DefinitionResult<{
  files: Map<string, string>;
  company: CompanyDefinition;
  template: TemplateManifest;
}> {
  const template = loadTemplate(files);
  if (!template.ok) return template;
  const ids = options.ids ?? systemIdSource;
  const output = new Map<string, string>();
  for (const path of [...files.keys()].sort()) {
    const text = files.get(path) as string;
    if (path === 'template.yaml') continue;
    if (path === 'company.yaml') {
      output.set(
        path,
        insertYamlKeys(
          text,
          { name: options.name, slug: options.slug, template: template.value.manifest.id },
          1,
        ),
      );
    } else if (AGENT_FILE.test(path)) {
      const parts = splitFrontmatter(text) as { frontmatter: string; body: string };
      const frontmatter = insertYamlKeys(parts.frontmatter, { id: newId('agt', ids) }, 0);
      output.set(path, `---\n${frontmatter.trimEnd()}\n---\n${parts.body}`);
    } else {
      output.set(path, text);
    }
  }
  const company = loadCompany(output);
  if (!company.ok) return company;
  return {
    ok: true,
    value: { files: output, company: company.value, template: template.value.manifest },
  };
}

/** The model an agent uses: its own, else its tier's default, else the company default. */
export function modelFor(
  config: CompanyDefaults,
  agent: Pick<AgentFrontmatter, 'tier' | 'model'>,
): string {
  const byTier = { 1: config.models.directors, 2: config.models.heads, 3: config.models.ics }[
    agent.tier
  ];
  return agent.model ?? byTier ?? config.models.default;
}

function loadDefinition<C>(
  files: CompanyFiles,
  configSchema: Schema<C>,
  requireIds: boolean,
  problems: DefinitionProblem[],
): CompanyDefinition<C> | undefined {
  const config = readYamlFile(files, 'company.yaml', configSchema, problems);
  const charter = files.get('charter.md');
  if (charter === undefined || charter.trim() === '') {
    problems.push({ path: 'charter.md', message: 'The company charter is missing or empty' });
  }

  const departments: DepartmentDefinition[] = [];
  const agents: AgentDefinition[] = [];
  for (const path of [...files.keys()].sort()) {
    const departmentMatch = DEPARTMENT_FILE.exec(path);
    if (departmentMatch) {
      const folder = departmentMatch[1] as string;
      const departmentConfig = readYamlFile(files, path, departmentConfigSchema, problems);
      const standardsPath = `departments/${folder}/standards.md`;
      const standards = files.get(standardsPath);
      if (standards === undefined || standards.trim() === '') {
        problems.push({
          path: standardsPath,
          message: 'Every department needs a standards document',
        });
      }
      if (departmentConfig && departmentConfig.id !== folder) {
        problems.push({
          path,
          message: `id "${departmentConfig.id}" must match the folder name "${folder}"`,
        });
      }
      if (departmentConfig && standards)
        departments.push({ path, config: departmentConfig, standards });
      continue;
    }
    const agentMatch = AGENT_FILE.exec(path);
    if (agentMatch) {
      const agent = readAgent(files, path, agentMatch[1] as string, requireIds, problems);
      if (agent) agents.push(agent);
    }
  }

  agents.sort(
    (a, b) =>
      a.frontmatter.tier - b.frontmatter.tier ||
      compare(a.frontmatter.handle, b.frontmatter.handle),
  );
  validateOrganization(departments, agents, problems);
  if (!config || charter === undefined) return undefined;
  return { config, charter, departments, agents };
}

function readAgent(
  files: CompanyFiles,
  path: string,
  fileHandle: string,
  requireIds: boolean,
  problems: DefinitionProblem[],
): AgentDefinition | undefined {
  const parts = splitFrontmatter(files.get(path) as string);
  if (!parts) {
    problems.push({
      path,
      message: 'Agent definitions start with YAML frontmatter between --- lines',
    });
    return undefined;
  }
  const yaml = parseYaml(parts.frontmatter);
  if (!yaml.ok) {
    problems.push({ path, message: yaml.reason });
    return undefined;
  }
  const frontmatter = validate(agentFrontmatterSchema, yaml.value);
  if (!frontmatter.ok) {
    problems.push({ path, message: frontmatter.reason });
    return undefined;
  }
  const value = frontmatter.value;
  let valid = true;
  if (value.handle !== fileHandle) {
    problems.push({
      path,
      message: `handle "${value.handle}" must match the file name "${fileHandle}"`,
    });
    valid = false;
  }
  if (requireIds && !value.id) {
    problems.push({ path, message: 'id: agents in a company need an id' });
    valid = false;
  }
  if (!requireIds && value.id) {
    problems.push({ path, message: 'id: templates must not assign agent ids' });
    valid = false;
  }
  if (parts.body.trim() === '') {
    problems.push({ path, message: 'The persona (the text after the frontmatter) is empty' });
    valid = false;
  }
  return valid ? { path, frontmatter: value, persona: parts.body.trim() } : undefined;
}

function validateOrganization(
  departments: readonly DepartmentDefinition[],
  agents: readonly AgentDefinition[],
  problems: DefinitionProblem[],
): void {
  const byHandle = new Map(agents.map((a) => [a.frontmatter.handle, a]));
  const departmentIds = new Set(departments.map((d) => d.config.id));
  const ids = new Map<string, string>();

  const ceos = agents.filter((a) => a.frontmatter.role === 'ceo');
  if (ceos.length !== 1) {
    problems.push({
      path: 'agents',
      message: `A company has exactly one CEO (role: ceo); found ${ceos.length}`,
    });
  }

  for (const agent of agents) {
    const { path, frontmatter: f } = agent;
    const problem = (message: string) => problems.push({ path, message });

    if (f.handle === 'board') problem('handle "board" is reserved for the human Board');
    if (f.id) {
      const other = ids.get(f.id);
      if (other) problem(`id ${f.id} is also used by ${other}`);
      ids.set(f.id, path);
    }
    if (f.role === 'ceo') {
      if (f.tier !== 1) problem('tier: the CEO is a director (tier 1)');
      if (f.reports_to !== 'board') problem('reports_to: the CEO reports to the board');
    } else if (f.reports_to === 'board') {
      problem('reports_to: only the CEO reports to the board');
    }

    if (f.tier === 1) {
      if (f.department !== null) problem('department: directors do not belong to a department');
    } else if (f.department === null) {
      problem('department: department heads and individual contributors belong to a department');
    } else if (!departmentIds.has(f.department)) {
      problem(`department: no department "${f.department}"`);
    }

    if (f.reports_to !== 'board') {
      const manager = byHandle.get(f.reports_to)?.frontmatter;
      if (!manager) {
        problem(`reports_to: no agent "${f.reports_to}"`);
      } else if (f.tier === 1 && manager.tier !== 1) {
        problem('reports_to: directors report to another director');
      } else if (f.tier === 3 && (manager.tier === 1 || manager.department !== f.department)) {
        problem('reports_to: individual contributors report to someone in their own department');
      }
    }

    for (const tool of f.tools) {
      if (f.tier !== 1 && DIRECTOR_ONLY_TOOLS.includes(tool))
        problem(`tools: only directors may hold ${tool}`);
      if (f.tier === 3 && LEAD_ONLY_TOOLS.includes(tool))
        problem(`tools: only directors and department heads may hold ${tool}`);
    }
  }

  for (const agent of agents) {
    const seen = new Set<string>();
    let current: AgentFrontmatter | undefined = agent.frontmatter;
    while (current && current.reports_to !== 'board') {
      if (seen.has(current.handle)) {
        problems.push({
          path: agent.path,
          message: 'reports_to: the reporting line loops back on itself',
        });
        break;
      }
      seen.add(current.handle);
      current = byHandle.get(current.reports_to)?.frontmatter;
    }
  }

  const headed = new Map<string, string>();
  for (const { path, config } of departments) {
    const head = byHandle.get(config.head)?.frontmatter;
    if (!head) {
      problems.push({ path, message: `head: no agent "${config.head}"` });
    } else {
      if (head.tier !== 2)
        problems.push({
          path,
          message: `head: "${config.head}" is not a department head (tier 2)`,
        });
      if (head.department !== config.id) {
        problems.push({
          path,
          message: `head: "${config.head}" belongs to department "${head.department}"`,
        });
      }
      if (head.reports_to !== config.sponsor) {
        problems.push({
          path,
          message: `head: "${config.head}" must report to the sponsor "${config.sponsor}"`,
        });
      }
      headed.set(config.head, config.id);
    }
    const sponsor = byHandle.get(config.sponsor)?.frontmatter;
    if (!sponsor) problems.push({ path, message: `sponsor: no agent "${config.sponsor}"` });
    else if (sponsor.tier !== 1)
      problems.push({ path, message: `sponsor: "${config.sponsor}" is not a director` });
  }

  for (const agent of agents) {
    const f = agent.frontmatter;
    if (
      f.tier === 2 &&
      f.department &&
      departmentIds.has(f.department) &&
      headed.get(f.handle) !== f.department
    ) {
      problems.push({
        path: agent.path,
        message: `tier: "${f.handle}" is not the head of department "${f.department}"`,
      });
    }
  }
}

function readYamlFile<T>(
  files: CompanyFiles,
  path: string,
  schema: Schema<T>,
  problems: DefinitionProblem[],
): T | undefined {
  const text = files.get(path);
  if (text === undefined) {
    problems.push({ path, message: 'File is missing' });
    return undefined;
  }
  const yaml = parseYaml(text);
  if (!yaml.ok) {
    problems.push({ path, message: yaml.reason });
    return undefined;
  }
  const result = validate(schema, yaml.value);
  if (!result.ok) {
    problems.push({ path, message: result.reason });
    return undefined;
  }
  return result.value;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

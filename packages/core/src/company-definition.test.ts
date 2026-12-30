import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IdSource } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  type CompanyFiles,
  instantiateTemplate,
  loadCompany,
  loadTemplate,
  modelFor,
} from './company-definition.js';
import { seededRandom } from './testing/index.js';

const TEMPLATE_DIR = fileURLToPath(new URL('../../../templates/software-studio/', import.meta.url));

function readTree(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.set(relative(dir, full).split(sep).join('/'), readFileSync(full, 'utf8'));
    }
  };
  walk(dir);
  return files;
}

function seededIds(seed: number): IdSource {
  const random = seededRandom(seed);
  return {
    now: () => 1_767_225_600_000,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256)),
  };
}

const agent = (fields: string, persona = 'Persona.') => `---\n${fields}\n---\n${persona}\n`;

/** A small valid template: a CEO, one department with a head and one engineer. */
function miniTemplate(): Map<string, string> {
  return new Map([
    ['template.yaml', 'schema: 1\nid: mini\nname: Mini\nversion: 1.0.0\ndescription: Tiny.\n'],
    [
      'company.yaml',
      'schema: 1\nautonomy: balanced\nmodels:\n  default: mock/scripted\nbudget:\n  tokens_per_month: null\n  warn_at: 0.8\n  pause_at: 1\nconcurrency:\n  max_active_agents: 2\n',
    ],
    ['charter.md', '# Charter\n'],
    [
      'departments/eng/department.yaml',
      'schema: 1\nid: eng\nname: Eng\ndescription: Builds.\nhead: eng-head\nsponsor: ceo\nreview_gate: null\n',
    ],
    ['departments/eng/standards.md', '# Standards\n'],
    [
      'agents/ceo.md',
      agent(
        'handle: ceo\nname: CEO\nrole: ceo\ntier: 1\ndepartment: null\nreports_to: board\ntools: [org.propose_hire]',
      ),
    ],
    [
      'agents/eng-head.md',
      agent(
        'handle: eng-head\nname: Head\nrole: eng-head\ntier: 2\ndepartment: eng\nreports_to: ceo',
      ),
    ],
    [
      'agents/dev.md',
      agent('handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head'),
    ],
  ]);
}

function problemsOf(files: CompanyFiles): string[] {
  const result = loadTemplate(files);
  return result.ok ? [] : result.problems.map((p) => `${p.path}: ${p.message}`);
}

function withFile(path: string, text: string | null): Map<string, string> {
  const files = miniTemplate();
  if (text === null) files.delete(path);
  else files.set(path, text);
  return files;
}

describe('the software-studio template', () => {
  const files = readTree(TEMPLATE_DIR);

  it('is valid', () => {
    const result = loadTemplate(files);
    if (!result.ok) expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('has the standard directors and six departments with Design, QA and Security gates', () => {
    const result = loadTemplate(files);
    if (!result.ok) throw new Error('invalid template');
    const { agents, departments, manifest } = result.value;
    expect(manifest.id).toBe('software-studio');
    expect(agents.filter((a) => a.frontmatter.tier === 1).map((a) => a.frontmatter.role)).toEqual([
      'ceo',
      'cfo',
      'ciso',
      'cko',
      'cto',
    ]);
    expect(departments.map((d) => d.config.id)).toEqual([
      'design-ux',
      'documentation',
      'engineering',
      'qa',
      'research',
      'security',
    ]);
    expect(departments.filter((d) => d.config.review_gate).map((d) => d.config.id)).toEqual([
      'design-ux',
      'qa',
      'security',
    ]);
  });

  it('instantiates into a valid company repo', () => {
    const result = instantiateTemplate(files, {
      name: 'Acme Studio',
      slug: 'acme',
      ids: seededIds(1),
    });
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    const { files: repo, company, template } = result.value;
    expect(template.id).toBe('software-studio');
    expect(repo.has('template.yaml')).toBe(false);
    expect(repo.size).toBe(files.size - 1);
    expect(company.config).toMatchObject({
      name: 'Acme Studio',
      slug: 'acme',
      template: 'software-studio',
    });
    // Identity goes after `schema`, and the template's comments survive.
    const companyYaml = repo.get('company.yaml') ?? '';
    expect(
      companyYaml.startsWith(
        'schema: 1\nname: Acme Studio\nslug: acme\ntemplate: software-studio\n',
      ),
    ).toBe(true);
    expect(companyYaml).toContain('# supervised | balanced | autonomous');
    const ids = company.agents.map((a) => a.frontmatter.id);
    expect(new Set(ids).size).toBe(12);
    expect(repo.get('agents/ceo.md')).toMatch(/^---\nid: agt_[0-9A-Z]{26}\nhandle: ceo\n/);
    expect(company.agents.find((a) => a.frontmatter.handle === 'ceo')?.persona).toMatch(
      /^You are the CEO/,
    );
  });

  it('assigns the same ids from the same id source', () => {
    const first = instantiateTemplate(files, { name: 'A', slug: 'a', ids: seededIds(5) });
    const second = instantiateTemplate(files, { name: 'A', slug: 'a', ids: seededIds(5) });
    expect(first.ok && second.ok && [...first.value.files]).toEqual(
      second.ok && [...second.value.files],
    );
  });

  it('resolves models from the agent, its tier, then the company default', () => {
    const result = loadTemplate(files);
    if (!result.ok) throw new Error('invalid template');
    const config = {
      ...result.value.config,
      models: { default: 'mock/small', directors: 'mock/large' },
    };
    const ceo = result.value.agents.find((a) => a.frontmatter.role === 'ceo')?.frontmatter;
    const engineer = result.value.agents.find((a) => a.frontmatter.tier === 3)?.frontmatter;
    if (!ceo || !engineer) throw new Error('missing agents');
    expect(modelFor(config, ceo)).toBe('mock/large');
    expect(modelFor(config, engineer)).toBe('mock/small');
    expect(modelFor(config, { ...engineer, model: 'local/llama' })).toBe('local/llama');
  });

  it('is not itself a company', () => {
    const result = loadCompany(files);
    expect(result.ok).toBe(false);
    const messages = result.ok ? [] : result.problems.map((p) => p.message);
    expect(messages).toContain('id: agents in a company need an id');
    expect(messages.some((m) => m.startsWith('name:'))).toBe(true);
  });
});

describe('company definition validation', () => {
  it('accepts the minimal template', () => {
    expect(problemsOf(miniTemplate())).toEqual([]);
  });

  it('rejects invalid names and slugs at instantiation', () => {
    const result = instantiateTemplate(miniTemplate(), { name: 'X', slug: 'Not Valid' });
    expect(result.ok ? [] : result.problems).toEqual([
      { path: 'company.yaml', message: 'slug: Use lowercase letters, digits and single hyphens' },
    ]);
  });

  it.each([
    [
      'missing CEO',
      withFile(
        'agents/ceo.md',
        agent('handle: ceo\nname: X\nrole: chief\ntier: 1\ndepartment: null\nreports_to: board'),
      ),
      [
        'agents: A company has exactly one CEO (role: ceo); found 0',
        'agents/ceo.md: reports_to: only the CEO reports to the board',
      ],
    ],
    [
      'IC holding the hiring tool',
      withFile(
        'agents/dev.md',
        agent(
          'handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head\ntools: [org.propose_hire]',
        ),
      ),
      ['agents/dev.md: tools: only directors may hold org.propose_hire'],
    ],
    [
      'IC reporting outside the department',
      withFile(
        'agents/dev.md',
        agent('handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: ceo'),
      ),
      [
        'agents/dev.md: reports_to: individual contributors report to someone in their own department',
      ],
    ],
    [
      'unknown department and manager',
      withFile(
        'agents/dev.md',
        agent('handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: ops\nreports_to: nobody'),
      ),
      [
        'agents/dev.md: department: no department "ops"',
        'agents/dev.md: reports_to: no agent "nobody"',
      ],
    ],
    [
      'head who is not a department head',
      withFile(
        'departments/eng/department.yaml',
        'schema: 1\nid: eng\nname: Eng\ndescription: Builds.\nhead: dev\nsponsor: ceo\nreview_gate: null\n',
      ),
      [
        'agents/eng-head.md: tier: "eng-head" is not the head of department "eng"',
        'departments/eng/department.yaml: head: "dev" is not a department head (tier 2)',
        'departments/eng/department.yaml: head: "dev" must report to the sponsor "ceo"',
      ],
    ],
    [
      'sponsor who is not a director',
      withFile(
        'departments/eng/department.yaml',
        'schema: 1\nid: eng\nname: Eng\ndescription: Builds.\nhead: eng-head\nsponsor: dev\nreview_gate: null\n',
      ),
      [
        'departments/eng/department.yaml: head: "eng-head" must report to the sponsor "dev"',
        'departments/eng/department.yaml: sponsor: "dev" is not a director',
      ],
    ],
    [
      'department folder mismatch and missing standards',
      (() => {
        const files = withFile('departments/eng/standards.md', null);
        files.set(
          'departments/eng/department.yaml',
          'schema: 1\nid: build\nname: Eng\ndescription: Builds.\nhead: eng-head\nsponsor: ceo\nreview_gate: null\n',
        );
        return files;
      })(),
      [
        'departments/eng/standards.md: Every department needs a standards document',
        'departments/eng/department.yaml: id "build" must match the folder name "eng"',
        'agents/eng-head.md: department: no department "eng"',
        'agents/dev.md: department: no department "eng"',
      ],
    ],
    [
      'malformed files',
      (() => {
        const files = withFile('company.yaml', 'schema: 1\nschema: 2\n');
        files.set('agents/dev.md', 'no frontmatter here');
        files.set('charter.md', '  ');
        return files;
      })(),
      [
        'company.yaml: Map keys must be unique at line 2, column 1',
        'charter.md: The company charter is missing or empty',
        'agents/dev.md: Agent definitions start with YAML frontmatter between --- lines',
      ],
    ],
    [
      'handle, model, id and persona problems',
      withFile(
        'agents/dev.md',
        agent(
          'handle: developer\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head',
          '   ',
        ),
      ),
      [
        'agents/dev.md: handle "developer" must match the file name "dev"',
        'agents/dev.md: The persona (the text after the frontmatter) is empty',
      ],
    ],
    [
      'invalid model reference',
      withFile(
        'agents/dev.md',
        agent(
          'handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head\nmodel: gpt',
        ),
      ),
      ['agents/dev.md: model: Expected <provider>/<model>'],
    ],
    [
      'agent id in a template',
      withFile(
        'agents/dev.md',
        agent(
          'id: agt_01ARYZ6S410000000000000000\nhandle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head',
        ),
      ),
      ['agents/dev.md: id: templates must not assign agent ids'],
    ],
    [
      'reporting loop between directors',
      (() => {
        const files = miniTemplate();
        files.set(
          'agents/cto.md',
          agent('handle: cto\nname: CTO\nrole: cto\ntier: 1\ndepartment: null\nreports_to: cfo'),
        );
        files.set(
          'agents/cfo.md',
          agent('handle: cfo\nname: CFO\nrole: cfo\ntier: 1\ndepartment: null\nreports_to: cto'),
        );
        return files;
      })(),
      [
        'agents/cfo.md: reports_to: the reporting line loops back on itself',
        'agents/cto.md: reports_to: the reporting line loops back on itself',
      ],
    ],
  ])('reports %s', (_name, files, expected) => {
    expect(problemsOf(files).sort()).toEqual([...expected].sort());
  });
});

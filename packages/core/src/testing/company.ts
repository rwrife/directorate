import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type IdSource,
  newId,
  type SignedEvent,
} from '@directorate/shared';
import { VirtualClock } from '../clock.js';
import { type CompanyLedger, foundCompany } from '../company.js';
import { type CompanyDefinition, instantiateTemplate } from '../company-definition.js';
import { type CompanyModel, companyModelRunner } from '../company-model.js';
import type { OfficeKeys } from '../keys.js';
import { MemoryEventStore } from '../memory-event-store.js';
import { draftMessage, type MessageRecord } from '../messaging.js';
import { orgSeedDrafts } from '../org.js';
import type { ProjectionRunner } from '../projection.js';
import { TEST_EPOCH_MS, testBoardKeys, testOfficeKeys } from './fixtures.js';
import { seededRandom } from './network.js';

/** Deterministic ids for tests. */
export function seededIds(seed: number, now = () => TEST_EPOCH_MS): IdSource {
  const random = seededRandom(seed);
  return {
    now,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256)),
  };
}

const agentFile = (fields: string, persona = 'Persona.') => `---\n${fields}\n---\n${persona}\n`;

/** A small valid template: a CEO, one department with a head and one engineer. */
export function miniTemplateFiles(): Map<string, string> {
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
      agentFile(
        'handle: ceo\nname: CEO\nrole: ceo\ntier: 1\ndepartment: null\nreports_to: board\ntools: [org.propose_hire]',
      ),
    ],
    [
      'agents/eng-head.md',
      agentFile(
        'handle: eng-head\nname: Head\nrole: eng-head\ntier: 2\ndepartment: eng\nreports_to: ceo',
      ),
    ],
    [
      'agents/dev.md',
      agentFile(
        'handle: dev\nname: Dev\nrole: dev\ntier: 3\ndepartment: eng\nreports_to: eng-head',
      ),
    ],
  ]);
}

/**
 * The mini template plus a CTO who sponsors `eng` and a `qa` department whose review gate applies
 * to `code`, led by @qa-head.
 */
export function gatedTemplateFiles(): Map<string, string> {
  const files = miniTemplateFiles();
  files.set(
    'departments/eng/department.yaml',
    (files.get('departments/eng/department.yaml') as string).replace(
      'sponsor: ceo',
      'sponsor: cto',
    ),
  );
  files.set(
    'departments/qa/department.yaml',
    'schema: 1\nid: qa\nname: QA\ndescription: Tests.\nhead: qa-head\nsponsor: cto\nreview_gate:\n  checks: [Tests pass]\n  applies_to: [code]\n',
  );
  files.set('departments/qa/standards.md', '# QA standards\n');
  files.set(
    'agents/eng-head.md',
    (files.get('agents/eng-head.md') as string).replace('reports_to: ceo', 'reports_to: cto'),
  );
  files.set(
    'agents/cto.md',
    agentFile('handle: cto\nname: CTO\nrole: cto\ntier: 1\ndepartment: null\nreports_to: ceo'),
  );
  files.set(
    'agents/qa-head.md',
    agentFile(
      'handle: qa-head\nname: QA Head\nrole: qa-head\ntier: 2\ndepartment: qa\nreports_to: cto',
    ),
  );
  return files;
}

/** The gated template plus a CKO, the company's curator (ADR-0026). */
export function knowledgeTemplateFiles(): Map<string, string> {
  const files = gatedTemplateFiles();
  files.set(
    'agents/cko.md',
    agentFile('handle: cko\nname: CKO\nrole: cko\ntier: 1\ndepartment: null\nreports_to: ceo'),
  );
  return files;
}

/** The mini template plus a CFO, who manages budgets (ADR-0027). */
export function financeTemplateFiles(): Map<string, string> {
  const files = miniTemplateFiles();
  files.set(
    'agents/cfo.md',
    agentFile(
      'handle: cfo\nname: CFO\nrole: cfo\ntier: 1\ndepartment: null\nreports_to: ceo\ntools: [budget.manage]',
    ),
  );
  return files;
}

/** The mini template plus a CISO who reports to the CEO and writes security rules. */
export function securityTemplateFiles(): Map<string, string> {
  const files = miniTemplateFiles();
  files.set(
    'agents/ciso.md',
    agentFile(
      'handle: ciso\nname: CISO\nrole: ciso\ntier: 1\ndepartment: null\nreports_to: ceo\ntools: [policy.manage, approval.review, approval.request]',
    ),
  );
  return files;
}

/** Gives every agent in template files these tools on top of its own. */
export function withTools(
  files: Map<string, string>,
  tools: readonly string[],
): Map<string, string> {
  const result = new Map(files);
  const list = tools.join(', ');
  for (const [path, text] of result) {
    if (!path.startsWith('agents/')) continue;
    result.set(
      path,
      text.includes('tools: [')
        ? text.replace('tools: [', `tools: [${list}, `)
        : text.replace(/^reports_to: .*$/m, `$&\ntools: [${list}]`),
    );
  }
  return result;
}

export interface TestCompany extends CompanyLedger {
  readonly keys: OfficeKeys;
  readonly store: MemoryEventStore;
  readonly clock: VirtualClock;
  readonly definition: CompanyDefinition;
  readonly genesis: SignedEvent;
  readonly seed: readonly SignedEvent[];
  readonly runner: ProjectionRunner<CompanyModel>;
  /** The company model once every stored entry has been applied. */
  model(): Promise<CompanyModel>;
}

/**
 * Founds a company from a template (the mini template by default) on an in-memory store and
 * records its org, as the daemon does. Everything is deterministic.
 */
export async function foundTestCompany(
  options: {
    files?: Map<string, string>;
    keys?: OfficeKeys;
    /** The founding office's Board key; null for a company made before Board keys. */
    boardKeys?: OfficeKeys | null;
    clock?: VirtualClock;
    seed?: boolean;
  } = {},
): Promise<TestCompany> {
  const keys = options.keys ?? testOfficeKeys(1);
  const boardKeys = options.boardKeys === undefined ? testBoardKeys(1) : options.boardKeys;
  const clock = options.clock ?? new VirtualClock(TEST_EPOCH_MS);
  const instance = instantiateTemplate(options.files ?? miniTemplateFiles(), {
    name: 'Mini Co',
    slug: 'mini-co',
    ids: seededIds(1),
  });
  if (!instance.ok) throw new Error(JSON.stringify(instance.problems));
  const definition = instance.value.company;
  const store = new MemoryEventStore();
  const founded = await foundCompany({
    keys,
    boardKeys: boardKeys ?? undefined,
    store,
    clock,
    name: 'Mini Co',
    slug: 'mini-co',
    officeName: 'Test Office',
    template: instance.value.template.id,
    ids: seededIds(2),
  });
  const seed =
    options.seed === false
      ? []
      : await founded.ledger.append(
          orgSeedDrafts(definition, { homeOffice: keys.officeId, causationId: founded.genesis.id }),
        );
  const runner = companyModelRunner(store);
  runner.follow(founded.ledger);
  const model = async () => {
    await runner.idle();
    return runner.state;
  };
  return { ...founded, keys, store, clock, definition, seed, runner, model };
}

/** Appends one entry and returns why the company model rejected it, or undefined if it applied. */
export async function appendChecked(
  test: TestCompany,
  draft: EventDraft,
): Promise<string | undefined> {
  const before = (await test.model()).rejected.length;
  await test.ledger.append(draft);
  const { rejected } = await test.model();
  return rejected.length > before ? rejected.at(-1)?.reason : undefined;
}

/** Posts a message as the Board and returns it as stored; throws if it is refused. */
export async function boardPost(
  test: TestCompany,
  to: string,
  body: string,
  hops = 0,
): Promise<MessageRecord> {
  const model = await test.model();
  const drafted = draftMessage(model.org, model.messaging, { author: 'board', to, body, hops });
  if (!drafted.ok) throw new Error(drafted.reason);
  const [event] = await test.ledger.append(drafted.draft);
  const message = (await test.model()).messaging.messages[event?.id ?? ''];
  if (!message) throw new Error('The message was rejected');
  return message;
}

/**
 * Sets a goal as the Board, has @ceo plan an initiative for @eng-head and @eng-head assign @dev a
 * task with an acceptance review, in a company from the mini or gated template.
 */
export async function seedWork(
  test: TestCompany,
  ids: IdSource = seededIds(9),
): Promise<{ goal: string; initiative: string; task: string }> {
  const { handles } = (await test.model()).org;
  const append = async (actor: Actor, type: string, payload: EventDraft['payload']) => {
    const rejected = await appendChecked(test, { type, actor, payload });
    if (rejected) throw new Error(`${type} was rejected: ${rejected}`);
  };
  const goal = newId('gol', ids);
  await append('board', EVENT_TYPES.goalSet, {
    goal,
    title: 'Ship the beta',
    outcome: 'Customers can sign up.',
    dod: ['Sign-up works'],
    priority: 'normal',
    signOffRequired: false,
  });
  const initiative = newId('ini', ids);
  await append(handles.ceo as Actor, EVENT_TYPES.initiativeCreated, {
    initiative,
    goal,
    title: 'Sign-up flow',
    scope: 'The sign-up page and API.',
    dod: ['Page and API exist'],
    owner: handles['eng-head'] as string,
  });
  const task = newId('tsk', ids);
  await append(handles['eng-head'] as Actor, EVENT_TYPES.taskCreated, {
    task,
    initiative,
    title: 'Build the sign-up API',
    description: 'POST /signup creates an account.',
    dod: ['Returns 201'],
    assignee: handles.dev as string,
    kinds: [],
    gates: [],
    due: null,
  });
  return { goal, initiative, task };
}

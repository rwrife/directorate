import {
  type Actor,
  EVENT_TYPES,
  type EventDraft,
  type HireRequest,
  hireRequestSchema,
  parsePayload,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { instantiateTemplate, loadCompany } from './company-definition.js';
import { draftHire, renderAgentFile } from './hiring.js';
import { buildOrgIndex } from './org.js';
import {
  appendChecked,
  foundTestCompany,
  miniTemplateFiles,
  seededIds,
  type TestCompany,
} from './testing/index.js';

function request(fields: Record<string, unknown>): HireRequest {
  const parsed = parsePayload(hireRequestSchema, {
    handle: 'dev-2',
    name: 'Second Dev',
    department: '#eng',
    reason: 'The backlog is growing.',
    ...fields,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

async function hire(test: TestCompany, actor: Actor, fields: Record<string, unknown>) {
  return draftHire({
    model: await test.model(),
    definition: test.definition,
    request: request(fields),
    actor,
    homeOffice: test.keys.officeId,
    ids: seededIds(40),
  });
}

describe('hiring', () => {
  it('hires an individual contributor like a colleague, reporting to the head, with a buddy', async () => {
    const test = await foundTestCompany();
    const { handles } = (await test.model()).org;
    const ceo = handles.ceo as Actor;
    const dev = test.definition.agents.find((a) => a.frontmatter.handle === 'dev');
    const result = await hire(test, ceo, { like: '@dev', persona: 'Focus on the API.' });
    if (!result.ok) throw new Error(result.reason);
    expect(result.payload).toMatchObject({
      handle: 'dev-2',
      role: 'dev',
      tier: 3,
      department: 'eng',
      reportsTo: 'eng-head',
      source: 'hire',
      buddy: handles.dev,
      reason: 'The backlog is growing.',
      definition: {
        model: null,
        tools: dev?.frontmatter.tools,
        persona: `${dev?.persona}\n\nFocus on the API.`,
      },
    });
    const [hired] = await test.ledger.append(result.draft);
    expect((await test.model()).rejected).toEqual([]);
    // Only a runtime hire is onboarded: founding members have no notice.
    expect((await test.model()).governance.notices).toEqual({
      [result.payload.agent]: [
        { entry: hired?.id, item: hired?.id, reason: 'onboarding', by: ceo, at: hired?.ts },
      ],
    });

    // Until its file is written, the org index uses the definition the hire recorded.
    const model = await test.model();
    const record = model.org.agents[result.payload.agent];
    expect(record).toMatchObject({ hirer: ceo, buddy: handles.dev, status: 'active' });
    const index = buildOrgIndex(test.definition, model.org);
    expect(index.agents.find((a) => a.handle === 'dev-2')).toMatchObject({
      definitionPath: null,
      model: 'mock/scripted',
      persona: `${dev?.persona}\n\nFocus on the API.`,
    });
    expect(index.problems).toEqual([]);

    // The file written from it loads with the company's other files.
    const files = instantiateTemplate(miniTemplateFiles(), {
      name: 'Mini Co',
      slug: 'mini-co',
      ids: seededIds(1),
    });
    if (!files.ok) throw new Error('The template did not load');
    const written = new Map(files.value.files);
    written.set('agents/dev-2.md', renderAgentFile(record as NonNullable<typeof record>) as string);
    const loaded = loadCompany(written);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
    const file = loaded.value.agents.find((a) => a.frontmatter.handle === 'dev-2');
    expect(file?.frontmatter).toMatchObject({
      id: result.payload.agent,
      role: 'dev',
      department: 'eng',
      reports_to: 'eng-head',
      tools: dev?.frontmatter.tools,
    });
    expect(buildOrgIndex(loaded.value, model.org).problems).toEqual([]);
  });

  it('hires for a new role, and refuses hires it cannot make', async () => {
    const test = await foundTestCompany();
    const { handles } = (await test.model()).org;
    const ceo = handles.ceo as Actor;
    const designer = await hire(test, 'board', {
      role: 'designer',
      tools: ['message.send', 'message.send'],
      persona: 'You design.',
      skills: ['ux'],
    });
    expect(designer.ok && designer.payload.definition).toEqual({
      model: null,
      tools: ['message.send'],
      skills: ['ux'],
      persona: 'You design.',
    });

    const refusals = [
      [handles.dev, { like: '@dev' }, 'Only the Board or a director hires'],
      [ceo, { handle: 'dev', like: '@dev' }, 'The handle @dev is already taken'],
      [
        ceo,
        { department: '#sales', like: '@dev' },
        'There is no department #sales. The departments are #eng.',
      ],
      [ceo, { like: '@ghost' }, 'There is no colleague @ghost. The colleagues to copy are @dev.'],
      [ceo, { like: '@eng-head' }, 'A hire can copy only an individual contributor'],
      [
        ceo,
        { role: 'dev', tools: ['org.propose_hire'], persona: 'P.' },
        'Only directors may hold org.propose_hire',
      ],
    ] as const;
    for (const [actor, fields, reason] of refusals) {
      expect(await hire(test, actor as Actor, fields)).toEqual({ ok: false, reason });
    }
    expect(() => request({ like: '@dev', role: 'dev' })).toThrow(/not both/);
    expect(() => request({ role: 'dev' })).toThrow(
      'For a new role, give tools and persona too; or give only like',
    );
    expect(() => request({})).toThrow(/Give like \(the @handle of a colleague/);
  });

  it('makes a free handle for a hire that names none', async () => {
    const test = await foundTestCompany();
    const ceo = (await test.model()).org.handles.ceo as Actor;
    const handle = async (fields: Record<string, unknown>) => {
      const result = await draftHire({
        model: await test.model(),
        definition: test.definition,
        request: request({ handle: undefined, ...fields }),
        actor: ceo,
        homeOffice: test.keys.officeId,
        ids: seededIds(40),
      });
      return result.ok ? result.payload.handle : result.reason;
    };
    expect(await handle({ like: '@dev' })).toBe('dev-2');
    expect(await handle({ like: '@dev', department: 'ENG' })).toBe('dev-2');
    expect(await handle({ role: 'designer', tools: ['message.send'], persona: 'P.' })).toBe(
      'designer',
    );
    expect(await handle({ role: 'dev', tools: ['message.send'], persona: 'P.' })).toBe('dev-2');
  });

  it('accepts from a director only an individual contributor with a definition under its head', async () => {
    const test = await foundTestCompany();
    const { handles } = (await test.model()).org;
    const ceo = handles.ceo as Actor;
    const result = await hire(test, ceo, { like: '@dev' });
    if (!result.ok) throw new Error(result.reason);
    const draft = (changes: Record<string, unknown>, actor: Actor = ceo): EventDraft => ({
      ...result.draft,
      actor,
      payload: { ...(result.draft.payload as object), ...changes } as EventDraft['payload'],
    });
    expect(await appendChecked(test, draft({}, handles['eng-head'] as Actor))).toBe(
      'Only the Board or a director hires',
    );
    expect(await appendChecked(test, draft({ tier: 2 }))).toBe(
      'A director hires only individual contributors',
    );
    expect(await appendChecked(test, draft({ definition: null }))).toBe(
      "A director hires with the agent's definition",
    );
    expect(await appendChecked(test, draft({ reportsTo: 'ceo' }))).toBe(
      'A hire in #eng reports to its head, @eng-head',
    );
    expect(
      await appendChecked(test, draft({ buddy: 'agt_01ARYZ6S41TSV4RRFFQ69G5FAV' }, 'board')),
    ).toBe('The buddy is not an active agent');
    expect(EVENT_TYPES.agentHired).toBe(result.draft.type);
  });
});

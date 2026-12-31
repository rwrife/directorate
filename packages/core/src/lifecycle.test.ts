import {
  type Actor,
  type EventDraft,
  type HireRequest,
  hireRequestSchema,
  parsePayload,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { modelDenial } from './company-model.js';
import { draftHire } from './hiring.js';
import { draftOffboarding, draftStatusChange, type LifecycleDraft } from './lifecycle.js';
import {
  appendChecked,
  financeTemplateFiles,
  foundTestCompany,
  seededIds,
  seedWork,
  type TestCompany,
} from './testing/index.js';

const HANDOFF = 'The API is half done; the tests are in api.test.ts.';

async function change(test: TestCompany, drafted: LifecycleDraft): Promise<string | undefined> {
  if (!drafted.ok) throw new Error(drafted.reason);
  return appendChecked(test, drafted.draft);
}

describe('pausing and offboarding', () => {
  it('pauses and resumes an agent as the Board', async () => {
    const test = await foundTestCompany();
    let { org } = await test.model();
    const dev = org.handles.dev as string;
    expect(
      await change(test, draftStatusChange(org, '@dev', 'paused', 'On leave.')),
    ).toBeUndefined();
    org = (await test.model()).org;
    expect(org.agents[dev]).toMatchObject({
      status: 'paused',
      statusChange: { status: 'paused', note: 'On leave.', successor: null },
    });
    expect(org.handles.dev).toBe(dev);
    expect(await change(test, draftStatusChange(org, 'dev', 'paused', ''))).toBe(
      '@dev is already paused',
    );
    const resume = draftStatusChange(org, 'dev', 'active', 'Back.');
    if (!resume.ok) throw new Error(resume.reason);
    const ceo = org.handles.ceo as Actor;
    expect(await appendChecked(test, { ...resume.draft, actor: ceo })).toBe(
      'Only the Board pauses and resumes agents',
    );
    expect(await appendChecked(test, resume.draft)).toBeUndefined();
    org = (await test.model()).org;
    expect(org.agents[dev]).toMatchObject({ status: 'active', statusChange: { note: 'Back.' } });
    expect(await change(test, draftStatusChange(org, dev, 'active', ''))).toBe(
      '@dev is not paused',
    );
    expect(draftStatusChange(org, 'ghost', 'paused', '')).toEqual({
      ok: false,
      reason: 'There is no agent @ghost',
    });
  });

  it('offboards an agent, handing its open tasks to its manager and freeing its handle', async () => {
    const test = await foundTestCompany();
    const { task } = await seedWork(test);
    let model = await test.model();
    const dev = model.org.handles.dev as string;
    const head = model.org.handles['eng-head'] as string;
    expect(model.work.notices[dev]?.map((n) => n.reason)).toEqual(['task_assigned']);
    const drafted = draftOffboarding(model.org, '@dev', { handoff: HANDOFF });
    if (!drafted.ok) throw new Error(drafted.reason);
    expect(drafted.draft.payload).toEqual({ agent: dev, handoff: HANDOFF, successor: head });
    const [entry] = await test.ledger.append(drafted.draft);
    model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.org.agents[dev]).toMatchObject({
      status: 'archived',
      statusChange: { entry: entry?.id, status: 'archived', note: HANDOFF, successor: head },
    });
    expect(model.org.handles.dev).toBeUndefined();
    expect(model.work.tasks[task]).toMatchObject({
      assignee: head,
      status: 'ready',
      handoffs: [{ entry: entry?.id, from: dev, to: head, note: HANDOFF, at: entry?.ts }],
    });
    expect(model.work.notices[dev]).toBeUndefined();
    expect(model.work.notices[head]).toContainEqual({
      entry: entry?.id,
      item: task,
      reason: 'task_handed_over',
      by: 'board',
      at: entry?.ts,
    });
    // The successor carries on as the assignee.
    expect(
      await appendChecked(test, {
        type: 'task.updated',
        actor: head as Actor,
        payload: { task, status: 'in_progress', note: 'Picking it up.' },
      }),
    ).toBeUndefined();
    expect(await change(test, draftOffboarding(model.org, dev, { handoff: 'Again.' }))).toBe(
      '@dev was already offboarded',
    );

    const parsed = parsePayload(hireRequestSchema, {
      handle: 'dev',
      name: 'New Dev',
      department: 'eng',
      reason: 'Replacing @dev.',
      role: 'dev',
      tools: [],
      persona: 'You build.',
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    // Once its file is moved to agents/archived/, a new hire can take the handle.
    const definition = {
      ...test.definition,
      agents: test.definition.agents.filter((a) => a.frontmatter.id !== dev),
    };
    const rehire = draftHire({
      model,
      definition,
      request: parsed.value as HireRequest,
      actor: 'board',
      homeOffice: test.keys.officeId,
      ids: seededIds(41),
    });
    if (!rehire.ok) throw new Error(rehire.reason);
    expect(await appendChecked(test, rehire.draft)).toBeUndefined();
    expect((await test.model()).org.handles.dev).toBe(rehire.payload.agent);
  });

  it('refuses offboardings the rules do not allow, without writing them', async () => {
    const test = await foundTestCompany({ files: financeTemplateFiles() });
    const model = await test.model();
    const { org } = model;
    const at = { office: test.keys.officeId, ts: test.clock.now() };
    const deny = (ref: string, successor?: string) => {
      const drafted = draftOffboarding(org, ref, {
        handoff: 'Notes.',
        ...(successor ? { successor } : {}),
      });
      return drafted.ok ? modelDenial(model, drafted.draft, at) : drafted.reason;
    };
    expect(deny('eng-head')).toBe('@eng-head heads #eng, so it cannot be offboarded yet');
    expect(deny('ceo')).toBe('@ceo reports to the Board: name a successor');
    expect(deny('ceo', 'cfo')).toBe('@ceo sponsors #eng, so it cannot be offboarded yet');
    expect(deny('dev', 'cfo')).toBe("The successor must be @dev's manager or a colleague in #eng");
    expect(deny('dev', 'dev')).toBe('An agent cannot succeed itself');
    expect(deny('dev', 'ghost')).toBe('There is no agent @ghost');
    expect(deny('cfo', 'eng-head')).toBe(
      "The successor must be @cfo's manager or another director",
    );
    expect(deny('cfo')).toBeNull();
    expect(deny('dev')).toBeNull();
    expect((await test.model()).org.agents[org.handles.dev as string]?.status).toBe('active');

    await change(test, draftStatusChange(org, 'eng-head', 'paused', ''));
    expect(await change(test, draftOffboarding(org, 'dev', { handoff: 'Notes.' }))).toBe(
      'The successor must be an active agent',
    );
    const drafted = draftOffboarding(org, 'cfo', { handoff: 'Notes.' });
    if (!drafted.ok) throw new Error(drafted.reason);
    const asCeo: EventDraft = { ...drafted.draft, actor: org.handles.ceo as Actor };
    expect(await appendChecked(test, asCeo)).toBe('Only the Board offboards agents');
  });
});

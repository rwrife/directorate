import {
  type ActionClass,
  type Actor,
  type Autonomy,
  EVENT_TYPES,
  type EventDraft,
  newId,
  type PolicyRuleRequestInput,
  policyRuleRequestSchema,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  BOARD_APPROVES,
  cisoOf,
  describePolicyRule,
  draftPolicyRule,
  draftPolicyRuleRemoval,
  effectiveAutonomy,
  evaluatePolicy,
} from './policy.js';
import {
  appendChecked,
  foundTestCompany,
  miniTemplateFiles,
  securityTemplateFiles,
  seededIds,
} from './testing/index.js';

async function company(edit: (files: Map<string, string>) => void = () => {}) {
  const files = miniTemplateFiles();
  edit(files);
  const test = await foundTestCompany({ files });
  const { handles } = (await test.model()).org;
  const decide = async (agent: string, actionClass: ActionClass) =>
    evaluatePolicy({
      model: await test.model(),
      definition: test.definition,
      agent: handles[agent] as string,
      tool: 'some.tool',
      actionClass,
    });
  return { test, handles, decide };
}

describe('the policy engine', () => {
  it("gates each action class at the levels ADR-0027 lists, by the company's autonomy", async () => {
    const { test, decide } = await company();
    const levels: Autonomy[] = ['supervised', 'balanced', 'autonomous'];
    const gated: Record<string, string[]> = {};
    for (const autonomy of levels) {
      await test.ledger.append({
        type: EVENT_TYPES.autonomyChanged,
        actor: 'board',
        payload: { autonomy },
      });
      for (const actionClass of Object.keys(BOARD_APPROVES) as ActionClass[]) {
        const decision = await decide('dev', actionClass);
        if (decision.effect === 'approval') {
          expect(decision.reviewers).toEqual(['board']);
          gated[autonomy] = [...(gated[autonomy] ?? []), `${actionClass} ${decision.rule}`];
        }
      }
    }
    expect(gated).toEqual({
      supervised: [
        'plan autonomy:supervised',
        'budget autonomy:supervised',
        'hire autonomy:supervised',
        'policy class:policy',
        'raise class:raise',
        'standards autonomy:supervised',
        'external autonomy:supervised',
        'destructive autonomy:supervised',
      ],
      balanced: [
        'hire autonomy:balanced',
        'policy class:policy',
        'raise class:raise',
        'standards autonomy:balanced',
        'external autonomy:balanced',
        'destructive autonomy:balanced',
      ],
      autonomous: ['policy class:policy', 'raise class:raise'],
    });
    expect(await decide('dev', 'routine')).toEqual({ effect: 'allow' });
  });

  it("uses the agent's override, else its department's, else the company's autonomy", async () => {
    const { test, handles } = await company((files) => {
      const department = files.get('departments/eng/department.yaml') as string;
      files.set('departments/eng/department.yaml', `${department}autonomy_override: supervised\n`);
      const dev = files.get('agents/dev.md') as string;
      files.set(
        'agents/dev.md',
        dev.replace('reports_to: eng-head', 'reports_to: eng-head\nautonomy_override: autonomous'),
      );
    });
    const model = await test.model();
    const autonomy = (handle: string) =>
      effectiveAutonomy(test.definition, model, handles[handle] as string);
    expect([autonomy('ceo'), autonomy('eng-head'), autonomy('dev')]).toEqual([
      'balanced',
      'supervised',
      'autonomous',
    ]);
  });
});

const ids = seededIds(27);

/** A company with a CISO, and helpers to write rules and decide calls. */
async function secured() {
  const test = await foundTestCompany({ files: securityTemplateFiles() });
  const { handles } = (await test.model()).org;
  const id = (handle: string) => handles[handle] as Actor;
  const add = async (actor: Actor, request: PolicyRuleRequestInput) => {
    const drafted = draftPolicyRule(
      (await test.model()).org,
      policyRuleRequestSchema.parse(request),
      actor,
      ids,
    );
    if (!drafted.ok) throw new Error(drafted.reason);
    const rejected = await appendChecked(test, drafted.draft);
    if (rejected) throw new Error(rejected);
    return drafted.rule;
  };
  const decide = async (agent: string, tool: string, actionClass: ActionClass = 'routine') =>
    evaluatePolicy({
      model: await test.model(),
      definition: test.definition,
      agent: id(agent),
      tool,
      actionClass,
    });
  const rules = async () => (await test.model()).governance.rules;
  return { test, id, add, decide, rules };
}

const removal = (actor: Actor, rule: string, approval: string | null = null): EventDraft => ({
  type: EVENT_TYPES.policyRuleRemoved,
  actor,
  payload: { rule, reason: 'No longer needed.', approval },
});

describe('security rules', () => {
  it('are written by the Board and the CISO, for everyone, a department or an agent', async () => {
    const { test, id, add, rules } = await secured();
    const org = (await test.model()).org;
    expect(cisoOf(org)).toBe(id('ciso'));
    const everyone = await add('board', {
      effect: 'review',
      tools: ['wiki.write'],
      reason: 'Docs.',
    });
    const eng = await add(id('ciso'), {
      effect: 'deny',
      tools: ['shell.run', 'fs.delete'],
      department: '#eng',
      reason: 'Not on main.',
    });
    const dev = await add(id('ciso'), {
      effect: 'approval',
      tools: ['web.fetch'],
      agent: '@dev',
      reason: 'Leaks.',
    });
    const model = await test.model();
    const text = (rule: string) =>
      describePolicyRule(model.org, model.governance.rules[rule] as never);
    expect([text(everyone), text(eng), text(dev)]).toEqual([
      "anyone needs the CISO's review to use wiki.write",
      'anyone in #eng may not use shell.run, fs.delete',
      "@dev needs the Board's approval to use web.fetch",
    ]);
    expect((await rules())[eng]).toMatchObject({
      department: 'eng',
      agent: null,
      addedBy: id('ciso'),
    });
    expect((await rules())[dev]).toMatchObject({ department: null, agent: id('dev') });
  });

  it('refuse other writers, unknown departments and agents, and the tools that fix them', async () => {
    const { test, id, add } = await secured();
    await expect(
      add(id('ceo'), { effect: 'deny', tools: ['wiki.write'], reason: 'Why not.' }),
    ).rejects.toThrow('Only the Board or the CISO writes security rules');
    await expect(
      add('board', { effect: 'deny', tools: ['x.y'], department: 'ops', reason: 'Ops.' }),
    ).rejects.toThrow('There is no department #ops');
    await expect(
      add('board', { effect: 'deny', tools: ['x.y'], agent: '@ghost', reason: 'Who.' }),
    ).rejects.toThrow('There is no agent @ghost');
    await expect(
      add('board', {
        effect: 'deny',
        tools: ['x.y'],
        agent: 'dev',
        department: 'eng',
        reason: 'Both.',
      }),
    ).rejects.toThrow('A rule names a department or an agent, not both');
    expect(
      policyRuleRequestSchema.safeParse({
        effect: 'deny',
        tools: ['policy.manage'],
        reason: 'Lock it.',
      }).success,
    ).toBe(false);
    const raw: EventDraft = {
      type: EVENT_TYPES.policyRuleAdded,
      actor: 'board',
      payload: {
        rule: newId('pol', ids),
        effect: 'deny',
        tools: ['approval.review'],
        department: null,
        agent: null,
        reason: 'Lock it.',
      },
    };
    expect(await appendChecked(test, raw)).toMatch('Rules cannot name');
  });

  it("are removed by the Board, or by the CISO only with the Board's approval", async () => {
    const { test, id, add, rules } = await secured();
    const ciso = id('ciso');
    const first = await add(ciso, { effect: 'deny', tools: ['shell.run'], reason: 'Risky.' });
    const second = await add(ciso, { effect: 'deny', tools: ['web.fetch'], reason: 'Leaks.' });

    expect(await appendChecked(test, removal(id('ceo'), first))).toBe(
      'Only the Board or the CISO removes security rules',
    );
    expect(await appendChecked(test, removal(ciso, first))).toBe(
      "The CISO removes a rule only with the Board's approval",
    );
    const approval = newId('apr', ids);
    const asked: EventDraft = {
      type: EVENT_TYPES.approvalRequested,
      actor: ciso,
      payload: {
        approval,
        tool: 'policy.manage',
        arguments: { action: 'remove', rule: first, reason: 'No longer needed.' },
        class: 'policy',
        summary: `Remove security rule ${first}`,
        reason: 'The shell is sandboxed now.',
        reviewers: ['board'],
        rule: 'class:policy',
      },
    };
    expect(await appendChecked(test, asked)).toBeUndefined();
    expect(await appendChecked(test, removal(ciso, second, approval))).toBe(
      'The approval is not for this change',
    );
    expect(await appendChecked(test, removal(ciso, first, approval))).toBe(
      'The approval was not approved',
    );
    expect(
      await appendChecked(test, {
        type: EVENT_TYPES.approvalDecided,
        actor: 'board',
        payload: { approval, verdict: 'approved', note: '' },
      }),
    ).toBeUndefined();
    expect(await appendChecked(test, removal('board', second, approval))).toBe(
      'The Board removes rules without an approval',
    );
    expect(await appendChecked(test, removal(ciso, first, approval))).toBeUndefined();
    expect(Object.keys(await rules())).toEqual([second]);

    const drafted = draftPolicyRuleRemoval(await rules(), second, 'Done.', 'board');
    expect(drafted.ok && (await appendChecked(test, drafted.draft))).toBeUndefined();
    expect(await rules()).toEqual({});
    expect(draftPolicyRuleRemoval(await rules(), second, 'Again.', 'board')).toEqual({
      ok: false,
      reason: `There is no security rule ${second}`,
    });
  });

  it('deny matching calls, and send others to the CISO, then the Board, first', async () => {
    const { test, id, add, decide } = await secured();
    const ciso = id('ciso');
    const deny = await add('board', {
      effect: 'deny',
      tools: ['shell.run'],
      department: 'eng',
      reason: 'No shells in engineering.',
    });
    const review = await add(ciso, { effect: 'review', tools: ['wiki.write'], reason: 'Docs.' });
    const approval = await add(ciso, {
      effect: 'approval',
      tools: ['web.fetch'],
      agent: 'dev',
      reason: 'Leaks.',
    });

    expect(await decide('dev', 'shell.run')).toEqual({
      effect: 'deny',
      reason: `No shells in engineering. (security rule ${deny})`,
    });
    expect(await decide('ceo', 'shell.run')).toEqual({ effect: 'allow' });
    expect(await decide('dev', 'wiki.write')).toEqual({
      effect: 'approval',
      reviewers: [ciso],
      rule: `rule:${review}`,
    });
    // The CISO's own call, and anyone's once there is no CISO, goes to the Board instead.
    expect(await decide('ciso', 'wiki.write')).toMatchObject({ reviewers: ['board'] });
    expect(await decide('dev', 'web.fetch')).toEqual({
      effect: 'approval',
      reviewers: ['board'],
      rule: `rule:${approval}`,
    });
    expect(await decide('head', 'web.fetch')).toEqual({ effect: 'allow' });
    // The class still applies on top of the rules.
    expect(await decide('dev', 'wiki.write', 'policy')).toEqual({
      effect: 'approval',
      reviewers: [ciso, 'board'],
      rule: `class:policy rule:${review}`,
    });
    const review2 = evaluatePolicy({
      model: await test.model(),
      definition: test.definition,
      agent: id('ceo'),
      tool: 'org.propose_hire',
      actionClass: 'routine',
      review: 'grant:shell.run',
    });
    expect(review2).toEqual({ effect: 'approval', reviewers: [ciso], rule: 'grant:shell.run' });

    await test.ledger.append({
      type: EVENT_TYPES.agentPaused,
      actor: 'board',
      subject: ciso,
      payload: { agent: ciso, reason: 'On leave.' },
    });
    expect(cisoOf((await test.model()).org)).toBeNull();
    expect(await decide('dev', 'wiki.write')).toMatchObject({ reviewers: ['board'] });
  });
});

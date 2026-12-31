import { type ActionClass, type Autonomy, EVENT_TYPES } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { BOARD_APPROVES, effectiveAutonomy, evaluatePolicy } from './policy.js';
import { foundTestCompany, miniTemplateFiles } from './testing/index.js';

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

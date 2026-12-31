import { type Actor, EVENT_TYPES, type EventDraft, newId } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { nextReviewer, pendingApprovalsOf } from './approvals.js';
import { appendChecked, foundTestCompany, seededIds } from './testing/index.js';

const WAKE = 'wak_01ARYZ6S41TSV4RRFFQ69G5FAV';
const ids = seededIds(41);

const requested = (
  actor: Actor,
  reviewers: string[],
  action: { tool: string; arguments: Record<string, string>; class: string } | null = null,
): EventDraft => ({
  type: EVENT_TYPES.approvalRequested,
  actor,
  payload: {
    approval: newId('apr', ids),
    tool: action?.tool ?? null,
    arguments: action?.arguments ?? null,
    class: action?.class ?? null,
    summary: action ? `Run ${action.tool}` : 'May we spend a week on the migration?',
    reason: 'The old build is slow.',
    reviewers,
    rule: action ? 'autonomy:supervised' : 'decision',
  },
});

const decided = (actor: Actor, approval: string, verdict: string, note = ''): EventDraft => ({
  type: EVENT_TYPES.approvalDecided,
  actor,
  payload: { approval, verdict, note },
});

const executed = (actor: Actor, approval: string, error: string | null = null): EventDraft => ({
  type: EVENT_TYPES.approvalExecuted,
  actor,
  payload: { approval, ok: error === null, error },
});

const slept = (actor: Actor, governance: string[]): EventDraft => ({
  type: EVENT_TYPES.agentSlept,
  actor,
  payload: {
    wake: WAKE,
    outcome: 'completed',
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    read: [],
    error: null,
    governance,
  },
});

async function setup() {
  const test = await foundTestCompany();
  const { handles } = (await test.model()).org;
  const woke: EventDraft = {
    type: EVENT_TYPES.agentWoke,
    actor: handles.dev as Actor,
    payload: { wake: WAKE, trigger: { kind: 'manual', message: null } },
  };
  return {
    test,
    ceo: handles.ceo as Actor,
    head: handles['eng-head'] as Actor,
    dev: handles.dev as Actor,
    woke,
    governance: async () => (await test.model()).governance,
  };
}

const idOf = (draft: EventDraft) => (draft.payload as { approval: string }).approval;

describe('approvals', () => {
  it('passes a request through its reviewers in order, then runs the action once', async () => {
    const { test, ceo, head, dev, woke, governance } = await setup();
    const action = { tool: 'goal.plan', arguments: { goal: 'gol_x' }, class: 'plan' };
    const request = requested(dev, [head, 'board'], action);
    const id = idOf(request);
    expect(await appendChecked(test, request)).toBeUndefined();

    let state = await governance();
    expect(state.approvals[id]).toMatchObject({
      requester: dev,
      tool: 'goal.plan',
      arguments: { goal: 'gol_x' },
      class: 'plan',
      status: 'pending',
      reviewers: [head, 'board'],
    });
    expect(nextReviewer(state.approvals[id] as never)).toBe(head);
    expect(state.notices[head]).toMatchObject([{ item: id, reason: 'approval_review' }]);

    expect(await appendChecked(test, decided(dev, id, 'approved'))).toBe(
      'It is not your turn to decide this approval',
    );
    expect(await appendChecked(test, decided(ceo, id, 'approved'))).toBe(
      'It is not your turn to decide this approval',
    );
    expect(await appendChecked(test, decided(head, id, 'approved', 'Fine by me.'))).toBeUndefined();
    state = await governance();
    expect(state.approvals[id]?.status).toBe('pending');
    expect(nextReviewer(state.approvals[id] as never)).toBe('board');
    expect(state.notices[head]).toBeUndefined();

    expect(await appendChecked(test, executed(dev, id))).toBe(
      'Only an approved action is executed',
    );
    expect(await appendChecked(test, decided('board', id, 'approved'))).toBeUndefined();
    state = await governance();
    expect(state.approvals[id]).toMatchObject({ status: 'approved', executed: null });
    expect(state.approvals[id]?.decisions.map((d) => [d.by, d.verdict, d.note])).toEqual([
      [head, 'approved', 'Fine by me.'],
      ['board', 'approved', ''],
    ]);
    // The requester hears once the action has run.
    expect(state.notices[dev]).toBeUndefined();
    expect(await appendChecked(test, decided('board', id, 'denied'))).toBe(
      'The approval was already decided',
    );

    expect(await appendChecked(test, executed(head, id))).toBe(
      'Only the agent that asked executes an approval',
    );
    expect(await appendChecked(test, executed(dev, id))).toBeUndefined();
    expect(await appendChecked(test, executed(dev, id))).toBe('The approval was already executed');
    state = await governance();
    expect(state.approvals[id]?.executed).toMatchObject({ ok: true, error: null });
    expect(state.notices[dev]).toMatchObject([{ item: id, reason: 'approval_decided' }]);

    await test.ledger.append([woke, slept(dev, [id])]);
    expect((await governance()).notices[dev]).toBeUndefined();
  });

  it('lets the Board decide at any step, and tells the requester of a denial or a decision', async () => {
    const { test, head, dev, governance } = await setup();
    const early = requested(dev, [head, 'board'], {
      tool: 'goal.plan',
      arguments: {},
      class: 'plan',
    });
    await appendChecked(test, early);
    expect(await appendChecked(test, decided('board', idOf(early), 'denied', 'Not now.'))).toBe(
      undefined,
    );
    let state = await governance();
    expect(state.approvals[idOf(early)]?.status).toBe('denied');
    expect(state.notices[head]).toBeUndefined();
    expect(state.notices[dev]).toMatchObject([{ item: idOf(early), reason: 'approval_decided' }]);

    const decision = requested(dev, ['board']);
    await appendChecked(test, decision);
    await appendChecked(test, decided('board', idOf(decision), 'approved', 'Go ahead.'));
    state = await governance();
    expect(state.approvals[idOf(decision)]).toMatchObject({ tool: null, status: 'approved' });
    expect(state.notices[dev]?.map((n) => n.item)).toEqual([idOf(early), idOf(decision)]);
    expect(await appendChecked(test, executed(dev, idOf(decision)))).toBe(
      'Only an approved action is executed',
    );
  });

  it('checks who asks, who reviews and how many requests are pending', async () => {
    const { test, head, dev, governance } = await setup();
    expect(await appendChecked(test, requested('board', ['board']))).toBe(
      'Only an active agent asks for approvals',
    );
    expect(await appendChecked(test, requested(dev, [dev, 'board']))).toBe(
      'An agent cannot review its own request',
    );
    expect(
      await appendChecked(test, requested(dev, ['agt_01ARYZ6S41TSV4RRFFQ69G5FAV', 'board'])),
    ).toBe('A reviewer is not an active agent');
    expect(await appendChecked(test, requested(dev, ['board', head]))).toMatch(
      /The Board can only be the last reviewer/,
    );
    const half = requested(dev, ['board']);
    expect(
      await appendChecked(test, {
        ...half,
        payload: { ...(half.payload as object), class: 'plan' },
      }),
    ).toMatch(/all null for a decision/);

    for (let i = 0; i < 5; i++)
      expect(await appendChecked(test, requested(dev, ['board']))).toBe(undefined);
    expect(await appendChecked(test, requested(dev, ['board']))).toBe(
      'An agent may have at most 5 pending approvals',
    );
    expect(pendingApprovalsOf(await governance(), dev)).toHaveLength(5);
    expect(await appendChecked(test, requested(head, ['board']))).toBeUndefined();
  });
});

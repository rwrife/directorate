import { type Actor, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { conflictNoticesFor, fileConflictOwner, waitsForBoard } from './conflicts.js';
import { contentHash, type FileConflict, fileContent } from './files.js';
import type { OrgState } from './org.js';
import {
  appendChecked,
  foundTestCompany,
  gatedTemplateFiles,
  type TestCompany,
} from './testing/index.js';

const lines = (...items: string[]) => items.map((line) => `${line}\n`).join('');
const V1 = lines('# Standards', 'Test everything.', 'Review every change.');
const OURS = V1.replace('Test everything.', 'Test what matters.');
const THEIRS = V1.replace('Test everything.', 'Test nothing twice.');
const STANDARDS = 'departments/eng/standards.md';
const h = contentHash;

const write = (path: string, content: string, base: string | null): EventDraft => ({
  type: EVENT_TYPES.fileWritten,
  actor: 'board',
  payload: { path, content, base, resolves: [] },
});

async function record(test: TestCompany, draft: EventDraft): Promise<string> {
  const before = (await test.model()).rejected.length;
  const [event] = await test.ledger.append(draft);
  const { rejected } = await test.model();
  if (rejected.length > before) throw new Error(rejected.at(-1)?.reason);
  return event?.id ?? '';
}

/** A gated company whose `path` holds OURS, with THEIRS lost to it. Returns the lost entry. */
async function conflicted(path = STANDARDS): Promise<{ test: TestCompany; lost: string }> {
  const test = await foundTestCompany({ files: gatedTemplateFiles() });
  await record(test, write(path, V1, null));
  await record(test, write(path, OURS, h(V1)));
  const lost = await record(test, write(path, THEIRS, h(V1)));
  return { test, lost };
}

async function agent(test: TestCompany, handle: string): Promise<Actor> {
  return (await test.model()).org.handles[handle] as Actor;
}

const resolve = (
  actor: Actor,
  conflict: string,
  against: string | null,
  keep: 'current' | 'proposed' | 'merged',
  content?: string,
): EventDraft => ({
  type: EVENT_TYPES.conflictResolved,
  actor,
  payload: {
    conflict,
    against,
    keep,
    ...(content === undefined ? {} : { content }),
    reason: 'Settled',
  },
});

const escalate = (actor: Actor, conflict: string): EventDraft => ({
  type: EVENT_TYPES.conflictEscalated,
  actor,
  payload: { conflict, reason: 'The Board should decide' },
});

let wakes = 0;

/** A wake of `agent` that showed it these conflicts, as they were present. */
async function shown(
  test: TestCompany,
  agent: Actor,
  conflicts: [
    { conflict: string; present: string | null },
    ...{ conflict: string; present: string | null }[],
  ],
): Promise<void> {
  const wake = `wak_${String(wakes++).padStart(26, '0')}`;
  await record(test, {
    type: EVENT_TYPES.agentWoke,
    actor: agent,
    payload: { wake, trigger: { kind: 'conflict', message: null, item: conflicts[0].conflict } },
  });
  await record(test, {
    type: EVENT_TYPES.agentSlept,
    actor: agent,
    payload: {
      wake,
      outcome: 'completed',
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 1,
      read: [],
      error: null,
      conflicts,
    },
  });
}

const status = (type: string, agent: Actor): EventDraft => ({
  type,
  actor: 'board',
  subject: agent,
  payload: { agent, reason: 'On leave.' },
});

describe("the owner's notices (ADR-0032)", () => {
  it('wait for the owner until a wake shows the conflict as it is, and again once it changes', async () => {
    const { test, lost } = await conflicted();
    const head = await agent(test, 'eng-head');
    const notices = async (who: Actor) => conflictNoticesFor(await test.model(), who);
    expect(await notices(head)).toEqual([
      { conflict: lost, kind: 'file', present: h(OURS), since: expect.any(Number) },
    ]);
    expect(await notices(await agent(test, 'ceo'))).toEqual([]);

    // A wake records what it showed of open conflicts only.
    await shown(test, head, [
      { conflict: lost, present: h(OURS) },
      { conflict: 'e'.repeat(64), present: null },
    ]);
    expect(await notices(head)).toEqual([]);
    expect((await test.model()).conflictsShown).toEqual({
      [lost]: { agent: head, present: h(OURS) },
    });

    // The file changes again, so the owner is shown it as it is now.
    const newer = OURS.replace('Review every change.', 'Review every change twice.');
    await record(test, write(STANDARDS, newer, h(OURS)));
    expect(await notices(head)).toEqual([expect.objectContaining({ present: h(newer) })]);
  });

  it('follow the owner, and end when the conflict is handed to the Board or resolved', async () => {
    const { test, lost } = await conflicted();
    const head = await agent(test, 'eng-head');
    const ceo = await agent(test, 'ceo');
    const notices = async (who: Actor) =>
      conflictNoticesFor(await test.model(), who).map((n) => n.conflict);
    await shown(test, head, [{ conflict: lost, present: h(OURS) }]);

    // With its head paused, the conflict falls to the CEO, who has not seen it.
    await record(test, status(EVENT_TYPES.agentPaused, head));
    expect(await notices(head)).toEqual([]);
    expect(await notices(ceo)).toEqual([lost]);
    await shown(test, ceo, [{ conflict: lost, present: h(OURS) }]);
    expect(await notices(ceo)).toEqual([]);
    // Back again, the head is shown it again: the CEO saw it last.
    await record(test, status(EVENT_TYPES.agentResumed, head));
    expect(await notices(head)).toEqual([lost]);

    expect(await appendChecked(test, escalate(head, lost))).toBeUndefined();
    expect(await notices(head)).toEqual([]);
    expect(await notices(ceo)).toEqual([]);

    const other = await conflicted('departments/qa/standards.md');
    const qa = await agent(other.test, 'qa-head');
    expect(conflictNoticesFor(await other.test.model(), qa)).toHaveLength(1);
    expect(
      await appendChecked(other.test, resolve(qa, other.lost, h(OURS), 'current')),
    ).toBeUndefined();
    expect(conflictNoticesFor(await other.test.model(), qa)).toEqual([]);
  });

  it('leave conflicts the Board owns to the Board', async () => {
    const { test } = await conflicted('company.yaml');
    const { org } = await test.model();
    for (const who of Object.keys(org.agents)) {
      expect(conflictNoticesFor(await test.model(), who)).toEqual([]);
    }
  });
});

describe('who resolves a conflict on a company file', () => {
  it('gives standards to their head, agent files to their hirer, and the rest to the Board', async () => {
    const test = await foundTestCompany({ files: gatedTemplateFiles() });
    const { org } = await test.model();
    const id = (handle: string) => org.handles[handle] as string;
    const ceo = id('ceo');

    expect(fileConflictOwner(org, 'departments/eng/standards.md')).toBe(id('eng-head'));
    expect(fileConflictOwner(org, 'departments/qa/standards.md')).toBe(id('qa-head'));
    // A department with no head of its own falls to the CEO.
    expect(fileConflictOwner(org, 'departments/ops/standards.md')).toBe(ceo);
    // The template's agents were hired by the Board, so the CEO stands in for their hirer.
    expect(fileConflictOwner(org, 'agents/dev.md')).toBe(ceo);
    expect(fileConflictOwner(org, 'agents/ceo.md')).toBeNull();
    for (const path of [
      'company.yaml',
      'charter.md',
      'departments/eng/department.yaml',
      'agents/nobody/notes.md',
    ]) {
      expect(fileConflictOwner(org, path)).toBeNull();
    }

    // A director who hired an agent resolves its file while active.
    const cto = id('cto');
    const dev = id('dev');
    const hired: OrgState = {
      ...org,
      agents: {
        ...org.agents,
        [dev]: { ...org.agents[dev], hirer: cto } as OrgState['agents'][string],
      },
    };
    expect(fileConflictOwner(hired, 'agents/dev.md')).toBe(cto);

    // Owners who left fall to the CEO, and with no CEO to the Board.
    const gone = (state: OrgState, agent: string): OrgState => ({
      ...state,
      agents: {
        ...state.agents,
        [agent]: { ...state.agents[agent], status: 'archived' } as OrgState['agents'][string],
      },
    });
    expect(fileConflictOwner(gone(hired, cto), 'agents/dev.md')).toBe(ceo);
    expect(fileConflictOwner(gone(org, id('eng-head')), STANDARDS)).toBe(ceo);
    expect(fileConflictOwner(gone(gone(org, id('eng-head')), ceo), STANDARDS)).toBeNull();
  });

  it('waits for the Board when the Board owns it, it was handed over, or it was left too long', () => {
    const conflict = { since: 1_000, escalated: null } as unknown as FileConflict;
    const hour = 3_600_000;
    expect(waitsForBoard(conflict, null, 1_000, hour)).toBe(true);
    expect(waitsForBoard(conflict, 'agt_head', 1_000 + hour - 1, hour)).toBe(false);
    expect(waitsForBoard(conflict, 'agt_head', 1_000 + hour, hour)).toBe(true);
    const handed = { ...conflict, escalated: { entry: 'e', by: 'agt_head', reason: 'r', at: 1 } };
    expect(waitsForBoard(handed as FileConflict, 'agt_head', 1_000, hour)).toBe(true);
  });
});

describe('resolving conflicts', () => {
  it('records the conflict with both sides and when the later was written', async () => {
    const test = await foundTestCompany({ files: gatedTemplateFiles() });
    await record(test, write(STANDARDS, V1, null));
    const kept = await record(test, write(STANDARDS, OURS, h(V1)));
    test.clock.advance(5_000);
    const lost = await record(test, write(STANDARDS, THEIRS, h(V1)));
    const { files } = await test.model();
    const [lostEvent, keptEvent] = await Promise.all([test.store.get(lost), test.store.get(kept)]);
    expect(files.conflicts).toEqual([
      expect.objectContaining({
        change: lost,
        by: 'board',
        at: lostEvent?.ts,
        kept,
        since: Math.max(lostEvent?.ts ?? 0, keptEvent?.ts ?? 0),
        escalated: null,
      }),
    ]);
    expect(files.files[STANDARDS]).toEqual({ hash: h(OURS), entry: kept, at: keptEvent?.ts });
  });

  it('lets the owner keep what is there or take the change that lost, against what is there', async () => {
    const { test, lost } = await conflicted();
    const head = await agent(test, 'eng-head');
    const dev = await agent(test, 'dev');

    expect(await appendChecked(test, resolve(dev, lost, h(OURS), 'current'))).toBe(
      'Only @eng-head or the Board resolves this conflict',
    );
    expect(await appendChecked(test, resolve(head, lost, h(OURS), 'merged', 'Both'))).toBe(
      'An agent chooses a side of a company file; only the Board writes merged text',
    );
    expect(await appendChecked(test, resolve(head, lost, h(V1), 'proposed'))).toBe(
      `${STANDARDS} changed since the conflict was shown; look at it again`,
    );
    expect(await appendChecked(test, resolve(head, 'e'.repeat(64), h(OURS), 'proposed'))).toBe(
      'There is no open conflict eeeeeeeeeeee',
    );

    const [settled] = await test.ledger.append(resolve(head, lost, h(OURS), 'proposed'));
    const { files } = await test.model();
    expect(files.conflicts).toEqual([]);
    expect(fileContent(files, STANDARDS)).toBe(THEIRS);
    expect(files.files[STANDARDS]).toEqual({
      hash: h(THEIRS),
      entry: settled?.id,
      at: settled?.ts,
    });
    expect(files.resolved).toEqual([
      expect.objectContaining({
        conflict: expect.objectContaining({ change: lost }),
        entry: settled?.id,
        by: head,
        keep: 'proposed',
        reason: 'Settled',
      }),
    ]);

    // The first resolution in the fold wins; a second is refused.
    expect(await appendChecked(test, resolve('board', lost, h(THEIRS), 'current'))).toBe(
      `Conflict ${lost.slice(0, 12)} was resolved already`,
    );
  });

  it('keeps what is there without writing it', async () => {
    const { test, lost } = await conflicted();
    const before = (await test.model()).files.files[STANDARDS];
    expect(
      await appendChecked(test, resolve(await agent(test, 'eng-head'), lost, h(OURS), 'current')),
    ).toBeUndefined();
    const { files } = await test.model();
    expect(files.files[STANDARDS]).toEqual(before);
    expect(files.conflicts).toEqual([]);
    expect(files.resolved.map((r) => r.keep)).toEqual(['current']);
  });

  it('lets only the Board write merged text or take a removal', async () => {
    const { test, lost } = await conflicted('charter.md');
    const ceo = await agent(test, 'ceo');
    expect(await appendChecked(test, resolve(ceo, lost, h(OURS), 'current'))).toBe(
      'Only the Board resolves this conflict',
    );
    const merged = lines(
      '# Standards',
      'Test what matters, nothing twice.',
      'Review every change.',
    );
    expect(
      await appendChecked(test, resolve('board', lost, h(OURS), 'merged', merged)),
    ).toBeUndefined();
    const { files } = await test.model();
    expect(fileContent(files, 'charter.md')).toBe(merged);
    expect(files.contents[h(merged)]).toBe(merged);

    // A removal that lost: the owner may keep the file, but only the Board takes the removal.
    const removed = await foundTestCompany({ files: gatedTemplateFiles() });
    await record(removed, write(STANDARDS, V1, null));
    await record(removed, write(STANDARDS, OURS, h(V1)));
    const removal = await record(removed, {
      type: EVENT_TYPES.fileRemoved,
      actor: 'board',
      payload: { path: STANDARDS, base: h(V1), resolves: [] },
    });
    const head = await agent(removed, 'eng-head');
    expect(await appendChecked(removed, resolve(head, removal, h(OURS), 'proposed'))).toBe(
      'Only the Board removes a company file',
    );
    expect(
      await appendChecked(removed, resolve('board', removal, h(OURS), 'proposed')),
    ).toBeUndefined();
    expect((await removed.model()).files.files[STANDARDS]?.hash).toBeNull();
    // With the file gone, the Board resolves against none.
    expect(await appendChecked(removed, resolve('board', removal, null, 'current'))).toBe(
      `Conflict ${removal.slice(0, 12)} was resolved already`,
    );
  });

  it('lets the owner hand a conflict to the Board once', async () => {
    const { test, lost } = await conflicted();
    const head = await agent(test, 'eng-head');
    expect(await appendChecked(test, escalate(await agent(test, 'dev'), lost))).toBe(
      'Only @eng-head hands this conflict to the Board',
    );
    expect(await appendChecked(test, escalate(head, lost))).toBeUndefined();
    expect((await test.model()).files.conflicts[0]?.escalated).toEqual(
      expect.objectContaining({ by: head, reason: 'The Board should decide' }),
    );
    expect(await appendChecked(test, escalate(head, lost))).toBe(
      'The conflict was handed to the Board already',
    );
    // Handed over, the owner may still settle it.
    expect(await appendChecked(test, resolve(head, lost, h(OURS), 'current'))).toBeUndefined();

    const board = await conflicted('charter.md');
    expect(
      await appendChecked(board.test, escalate(await agent(board.test, 'ceo'), board.lost)),
    ).toBe('The Board owns this conflict already');
  });
});

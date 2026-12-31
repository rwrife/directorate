import { type Actor, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { contentHash, fileContent, filePaths } from './files.js';
import { appendChecked, foundTestCompany, type TestCompany } from './testing/index.js';

const lines = (...items: string[]) => items.map((line) => `${line}\n`).join('');
const V1 = lines('# Charter', 'We make games.', '', 'Ship monthly.', 'Stay kind.');
const h = contentHash;

const write = (
  path: string,
  content: string,
  base: string | null,
  resolves: string[] = [],
  actor: Actor = 'board',
): EventDraft => ({
  type: EVENT_TYPES.fileWritten,
  actor,
  payload: { path, content, base, resolves },
});

const remove = (path: string, base: string, resolves: string[] = []): EventDraft => ({
  type: EVENT_TYPES.fileRemoved,
  actor: 'board',
  payload: { path, base, resolves },
});

async function record(test: TestCompany, draft: EventDraft): Promise<string> {
  const before = (await test.model()).rejected.length;
  const [event] = await test.ledger.append(draft);
  const { rejected } = await test.model();
  if (rejected.length > before) throw new Error(rejected.at(-1)?.reason);
  return event?.id ?? '';
}

const files = async (test: TestCompany) => (await test.model()).files;

describe('company files', () => {
  it('creates, changes, removes and recreates a file made against its current content', async () => {
    const test = await foundTestCompany();
    await record(test, write('charter.md', V1, null));
    expect(fileContent(await files(test), 'charter.md')).toBe(V1);

    const v2 = V1.replace('Ship monthly.', 'Ship weekly.');
    const changed = await record(test, write('charter.md', v2, h(V1)));
    expect((await files(test)).files['charter.md']).toEqual({
      hash: h(v2),
      entry: changed,
      at: test.clock.now(),
    });

    await record(test, remove('charter.md', h(v2)));
    expect(fileContent(await files(test), 'charter.md')).toBeUndefined();
    expect(filePaths(await files(test))).toEqual([]);

    await record(test, write('charter.md', V1, null));
    expect(filePaths(await files(test))).toEqual(['charter.md']);
    expect((await files(test)).conflicts).toEqual([]);
  });

  it('treats writing what is there and removing what is gone as no change', async () => {
    const test = await foundTestCompany();
    await record(test, write('charter.md', V1, null));
    await record(test, write('charter.md', V1, null));
    await record(test, remove('charter.md', h(V1)));
    await record(test, remove('charter.md', h(V1)));
    const state = await files(test);
    expect(state.files['charter.md']?.hash).toBeNull();
    expect(state.conflicts).toEqual([]);
  });

  it('merges a change made against an older version with the changes since', async () => {
    const test = await foundTestCompany();
    await record(test, write('charter.md', V1, null));
    await record(test, write('charter.md', V1.replace('Ship monthly.', 'Ship weekly.'), h(V1)));
    await record(test, write('charter.md', V1.replace('We make games.', 'We make tools.'), h(V1)));
    const merged = lines('# Charter', 'We make tools.', '', 'Ship weekly.', 'Stay kind.');
    const state = await files(test);
    expect(fileContent(state, 'charter.md')).toBe(merged);
    expect(state.contents[h(merged)]).toBe(merged);
    expect(state.conflicts).toEqual([]);
  });

  it('keeps the current content when two changes collide, until a change settles it', async () => {
    const test = await foundTestCompany();
    await record(test, write('charter.md', V1, null));
    const ours = V1.replace('Ship monthly.', 'Ship weekly.');
    const theirs = V1.replace('Ship monthly.', 'Ship daily.');
    const kept = await record(test, write('charter.md', ours, h(V1)));
    const lost = await record(test, write('charter.md', theirs, h(V1)));

    let state = await files(test);
    expect(fileContent(state, 'charter.md')).toBe(ours);
    expect(state.conflicts).toEqual([
      {
        path: 'charter.md',
        change: lost,
        office: test.keys.officeId,
        base: h(V1),
        proposed: h(theirs),
        current: h(ours),
        reason: 'It changed the same lines as another change',
        by: 'board',
        at: test.clock.now(),
        kept,
        since: test.clock.now(),
        escalated: null,
      },
    ]);
    // Its content stays in the ledger, so the Board can pick it.
    expect(state.contents[h(theirs)]).toBe(theirs);

    // A change that does not name the conflict leaves it, even if it fixes the lines.
    await record(test, write('agents/dev.md', '# Dev\n', null, [lost]));
    expect((await files(test)).conflicts).toHaveLength(1);
    await record(test, write('charter.md', theirs, h(ours), [lost]));
    state = await files(test);
    expect(fileContent(state, 'charter.md')).toBe(theirs);
    expect(state.conflicts).toEqual([]);
  });

  it('records a conflict for every change it cannot apply or merge', async () => {
    const test = await foundTestCompany();
    await record(test, write('charter.md', V1, null));
    const v2 = V1.replace('Stay kind.', 'Stay curious.');
    await record(test, write('charter.md', v2, h(V1)));

    await record(test, write('charter.md', lines('Another charter'), null));
    await record(test, write('charter.md', V1, h('a version nobody wrote')));
    await record(test, remove('charter.md', h(V1)));
    await record(test, remove('charter.md', h(v2)));
    await record(test, write('charter.md', lines('Back'), h(v2)));

    const state = await files(test);
    expect(state.files['charter.md']?.hash).toBeNull();
    expect(state.conflicts.map((c) => c.reason)).toEqual([
      'The file was created elsewhere meanwhile',
      'It was made against a version this ledger never had',
      'The file was changed meanwhile',
      'The file was removed meanwhile',
    ]);
    expect(state.conflicts[2]?.proposed).toBeNull();
  });

  it('takes changes only from the Board, at the paths of the company’s definition', async () => {
    const test = await foundTestCompany();
    const dev = (await test.model()).org.handles.dev as Actor;
    expect(await appendChecked(test, write('charter.md', V1, null, [], dev))).toBe(
      'Only the Board changes company files',
    );
    expect(await appendChecked(test, write('charter.md', V1, null, [], 'system'))).toBeUndefined();

    for (const path of [
      '../charter.md',
      '/charter.md',
      'notes.txt',
      'departments/eng/notes.txt',
      'departments/eng/sub/x.md',
      'agents/.hidden.md',
      'agents/con.md',
      'wiki/home.md',
    ]) {
      expect(await appendChecked(test, write(path, V1, null)), path).toBeDefined();
    }
    for (const path of [
      'company.yaml',
      'departments/eng/department.yaml',
      'departments/eng/charter.md',
      'agents/archived/old-hand-01ARYZ6S41TSV4RRFFQ69G5FAV.md',
    ]) {
      expect(await appendChecked(test, write(path, V1, null)), path).toBeUndefined();
    }

    await record(test, write('agents/dev.md', V1, null));
    expect(await appendChecked(test, write('agents/Dev.md', V1, null))).toBe(
      '"agents/Dev.md" differs from "agents/dev.md" only by case',
    );
    await record(test, remove('agents/dev.md', h(V1)));
    expect(await appendChecked(test, write('agents/Dev.md', V1, null))).toBeUndefined();
  });
});

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { emptyRelayMemory } from '@directorate/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitRelay, loadRelayMemory, saveRelayMemory } from './relay-git.js';

const run = promisify(execFile);
const DESK = 'ofc_01ARYZ6S41TSV4RRFFQ69G5FAV';
const LAPTOP = 'ofc_01ARYZ6S41TSV4RRFFQ69G5FAW';
const COMPANY = 'cmp_01ARYZ6S41TSV4RRFFQ69G5FAV';

let root: string;
let url: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'directorate-relay-'));
  url = join(root, 'relay.git');
  await run('git', ['init', '--bare', '--quiet', url]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function store(office: string, mirror: string, company = COMPANY): GitRelay {
  return new GitRelay({
    url,
    dir: join(root, mirror, 'relay.git'),
    company,
    office,
    identity: { name: 'Directorate (test)', email: 'test@offices.directorate.local' },
  });
}

describe('the git relay', () => {
  it('pushes files to its office ref, which another office fetches and reads', async () => {
    const desk = store(DESK, 'desk');
    const laptop = store(LAPTOP, 'laptop');
    expect(await desk.fetch()).toEqual(new Map());
    await desk.push(
      new Map([
        ['office.json', '{"office":"desk"}'],
        ['bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed', 'sealed\nbytes'],
      ]),
    );
    expect(await laptop.fetch()).toEqual(
      new Map([[DESK, ['bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed', 'office.json']]]),
    );
    expect(await laptop.read(DESK, 'office.json')).toBe('{"office":"desk"}');
    expect(await laptop.read(DESK, 'bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed')).toBe(
      'sealed\nbytes',
    );
    expect(await laptop.read(DESK, 'state.sealed')).toBeNull();
    expect(await laptop.read(LAPTOP, 'office.json')).toBeNull();

    // A later push replaces a file and keeps the others.
    await desk.push(new Map([['office.json', '{"office":"desk","again":true}']]));
    await laptop.push(new Map([['office.json', '{"office":"laptop"}']]));
    const listed = await laptop.fetch();
    expect(listed.get(DESK)).toHaveLength(2);
    expect(await laptop.read(DESK, 'office.json')).toBe('{"office":"desk","again":true}');
    expect(await desk.fetch()).toEqual(listed);
    const { stdout } = await run('git', ['--git-dir', url, 'for-each-ref', '--format=%(refname)']);
    expect(stdout.trim().split('\n').sort()).toEqual([
      `refs/directorate/${COMPANY}/${DESK}`,
      `refs/directorate/${COMPANY}/${LAPTOP}`,
    ]);

    // A ref removed from the relay, as when it is wiped, is gone from the mirror too.
    await run('git', [
      '--git-dir',
      url,
      'update-ref',
      '-d',
      `refs/directorate/${COMPANY}/${LAPTOP}`,
    ]);
    expect([...(await desk.fetch()).keys()]).toEqual([DESK]);
    expect(await desk.read(LAPTOP, 'office.json')).toBeNull();
  });

  it('keeps both sides when two devices with one office push to its ref', async () => {
    const first = store(DESK, 'first');
    const second = store(DESK, 'second');
    await first.fetch();
    await second.fetch();
    await first.push(
      new Map([
        ['state.sealed', 'first'],
        ['bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed', 'one'],
      ]),
    );
    // The second device built on what it fetched before the first pushed, so it is refused once.
    await second.push(
      new Map([
        ['state.sealed', 'second'],
        ['bundles/0000000000002-AAAAAAAAAAAAAAAAAAAAAA.sealed', 'two'],
      ]),
    );
    const reader = store(LAPTOP, 'reader');
    expect((await reader.fetch()).get(DESK)).toEqual([
      'bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed',
      'bundles/0000000000002-AAAAAAAAAAAAAAAAAAAAAA.sealed',
      'state.sealed',
    ]);
    expect(await reader.read(DESK, 'state.sealed')).toBe('second');
  });

  it("sees only its own company's refs, and says why it cannot reach the relay", async () => {
    await store(DESK, 'other', 'cmp_01ARYZ6S41TSV4RRFFQ69G5FAW').push(new Map([['a', 'b']]));
    expect(await store(LAPTOP, 'laptop').fetch()).toEqual(new Map());
    const missing = new GitRelay({
      url: join(root, 'nowhere.git'),
      dir: join(root, 'missing', 'relay.git'),
      company: COMPANY,
      office: DESK,
      identity: { name: 'test', email: 'test@offices.directorate.local' },
    });
    await expect(missing.fetch()).rejects.toThrow(/nowhere\.git|repository/i);
  });

  it('drops files by rewriting its ref, unless another device pushed first', async () => {
    const first = store(DESK, 'first');
    const second = store(DESK, 'second');
    const reader = store(LAPTOP, 'reader');
    const bundle = (n: number) => `bundles/000000000000${n}-AAAAAAAAAAAAAAAAAAAAAA.sealed`;
    await first.fetch();
    await first.push(new Map([[bundle(1), 'one']]));
    await first.push(new Map([[bundle(2), 'two']]));
    await first.push(new Map([[bundle(3), 'three']]));
    await second.fetch();

    // The first device compacts: one commit with no parent, and the dropped file is gone.
    await first.push(new Map([['state.sealed', 'state']]), { drop: [bundle(1), bundle(2)] });
    const ref = `refs/directorate/${COMPANY}/${DESK}`;
    expect((await run('git', ['--git-dir', url, 'rev-list', '--count', ref])).stdout.trim()).toBe(
      '1',
    );
    const objects = (await run('git', ['--git-dir', url, 'rev-list', '--objects', ref])).stdout;
    expect(objects).not.toContain(bundle(1));
    expect(objects).toContain(bundle(3));
    expect((await reader.fetch()).get(DESK)).toEqual([bundle(3), 'state.sealed']);
    expect(await reader.read(DESK, bundle(1))).toBeNull();

    // The second device fetched before that: its compacting push is refused, then built again on
    // what the first pushed, so the first device's state stays.
    await second.push(new Map([[bundle(4), 'four']]), { drop: [bundle(3)] });
    expect((await reader.fetch()).get(DESK)).toEqual([bundle(4), 'state.sealed']);
    expect(await reader.read(DESK, 'state.sealed')).toBe('state');
    expect(await first.fetch()).toEqual(await reader.fetch());
  });

  it('remembers what it knows of one relay, and starts afresh for another', async () => {
    const file = join(root, 'state', 'relay.json');
    const memory = {
      ...emptyRelayMemory(),
      taken: { [DESK]: ['bundles/0000000000001-AAAAAAAAAAAAAAAAAAAAAA.sealed'] },
      state: 'hash',
    };
    await saveRelayMemory(file, url, memory);
    expect(await loadRelayMemory(file, url)).toEqual(memory);
    expect(await loadRelayMemory(file, `${url}.moved`)).toEqual(emptyRelayMemory());
    expect(await loadRelayMemory(join(root, 'none.json'), url)).toEqual(emptyRelayMemory());
  });
});

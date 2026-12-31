import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CompanyModel,
  companyModelRunner,
  contentHash,
  fileContent,
  type Ledger,
  ledgerPeer,
  MemoryEventStore,
  openCompany,
  syncWith,
  systemClock,
} from '@directorate/core';
import { testBoardKeys, testOfficeKeys } from '@directorate/core/testing';
import {
  type ApiErrorBody,
  type CompanyDetail,
  type ConflictDetail,
  type ConflictsView,
  type DataResponse,
  EVENT_TYPES,
  EVENTS_PAGE_MAX,
  type EventsPage,
  MESH_PROTOCOL,
  type SignedEvent,
} from '@directorate/shared';
import { SqliteEventStore } from '@directorate/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from './daemon.js';
import { FILE_CONFLICTS_DIR, LEDGER_VALUE } from './files-mirror.js';
import { type Logger, silentLogger } from './logger.js';
import { loadOrCreateOffice } from './office.js';
import { companyPaths, homePaths } from './paths.js';

let home: string;
const daemons: RunningDaemon[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'directorate-files-'));
});

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.close()));
  await rm(home, { recursive: true, force: true });
});

async function start(options: { git?: boolean; logger?: Logger } = {}): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    home,
    port: 0,
    logger: silentLogger,
    officeName: 'Desk',
    git: false,
    agents: false,
    ...options,
  });
  daemons.push(daemon);
  return daemon;
}

async function stop(daemon: RunningDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.close();
}

async function api<T>(daemon: RunningDaemon, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return (await response.json()) as T;
}

const file = (path: string) => join(home, 'companies', 'acme', ...path.split('/'));
const events = async (daemon: RunningDaemon): Promise<SignedEvent[]> =>
  (await api<EventsPage>(daemon, `/v1/companies/acme/events?limit=${EVENTS_PAGE_MAX}`)).data.map(
    (r) => r.event,
  );

/**
 * A second office of the company, with its ledger in memory, enrolled by the Board on the daemon's
 * office with a Board key of its own. It syncs with the daemon through the real sync engine.
 */
async function laptop(daemon: RunningDaemon) {
  const company = daemon.companies.require('acme');
  const keys = testOfficeKeys(2);
  const boardKeys = testBoardKeys(2);
  await company.ledger.append([
    {
      type: EVENT_TYPES.officeEnrolled,
      actor: 'board',
      subject: keys.officeId,
      payload: { office: keys.officeId, publicKey: keys.publicKey, name: 'Laptop' },
    },
    {
      type: EVENT_TYPES.boardEnrolled,
      actor: 'board',
      subject: keys.officeId,
      payload: { key: boardKeys.publicKey, office: keys.officeId, name: 'Laptop' },
    },
  ]);
  const store = new MemoryEventStore();
  const { ledger } = await openCompany({
    keys,
    boardKeys,
    store,
    clock: systemClock,
    company: company.id,
    bootstrap: [{ office: daemon.office.keys.officeId, publicKey: daemon.office.keys.publicKey }],
  });
  const runner = companyModelRunner(store);
  runner.follow(ledger);
  const office = {
    keys,
    ledger,
    async model(): Promise<CompanyModel> {
      await runner.idle();
      return runner.state;
    },
    /** Syncs both ways with `peer`, the daemon's ledger unless given, and waits for its files. */
    async sync(peer: Ledger = company.ledger): Promise<void> {
      const report = await syncWith(ledger, ledgerPeer(peer));
      expect(report.stopped).toBeNull();
      if (peer === company.ledger) await company.files.sync();
      await runner.idle();
    },
    /** Writes a company file as the Board, on top of the content it has. */
    async write(path: string, change: (text: string) => string): Promise<void> {
      const current = fileContent((await office.model()).files, path) as string;
      await ledger.append({
        type: EVENT_TYPES.fileWritten,
        actor: 'board',
        payload: { path, content: change(current), base: contentHash(current), resolves: [] },
      });
    },
  };
  await office.sync();
  // Like a joining office, it says what it speaks before it writes anything else (ADR-0030).
  await ledger.append({
    type: EVENT_TYPES.officeAdvertised,
    actor: 'system',
    subject: keys.officeId,
    payload: { office: keys.officeId, addresses: [], protocol: MESH_PROTOCOL },
  });
  await office.sync();
  return office;
}

async function founded(options: { git?: boolean; logger?: Logger } = {}) {
  const daemon = await start(options);
  await api(daemon, '/v1/companies', { name: 'Acme' });
  return daemon;
}

describe('company files in the ledger', () => {
  it('records the company files when a company is created, with owned values left out', async () => {
    const daemon = await founded();
    const company = daemon.companies.require('acme');
    const files = company.runner.state.files;
    const disk = await readFile(file('company.yaml'), 'utf8');
    expect(disk).toMatch(/^autonomy: balanced$/m);
    const recorded = fileContent(files, 'company.yaml') as string;
    expect(recorded).toMatch(new RegExp(`^autonomy: ${LEDGER_VALUE}$`, 'm'));
    expect(recorded).toMatch(new RegExp(`^ {2}tokens_per_month: ${LEDGER_VALUE}$`, 'm'));
    expect(fileContent(files, 'charter.md')).toBe(await readFile(file('charter.md'), 'utf8'));
    expect(Object.keys(files.files)).toContain('agents/ceo.md');
    expect(Object.keys(files.files)).toContain('departments/engineering/standards.md');

    // Opened again, nothing has changed, so nothing more is recorded.
    const before = (await events(daemon)).length;
    await stop(daemon);
    const again = await start();
    expect(await events(again)).toHaveLength(before);
  });

  it('merges edits made on two offices to the same file, and both offices converge', async () => {
    const daemon = await founded({ git: true });
    const remote = await laptop(daemon);
    const original = await readFile(file('charter.md'), 'utf8');
    // Edited by hand here, while the laptop adds a line at the end.
    const edited = original.replace(/^# .*$/m, '# The Acme charter');
    await writeFile(file('charter.md'), edited);
    await remote.write('charter.md', (text) => `${text}\nWe ship on Fridays.\n`);
    await remote.sync();

    const merged = `${edited}\nWe ship on Fridays.\n`;
    expect(await readFile(file('charter.md'), 'utf8')).toBe(merged);
    const dir = join(home, 'companies', 'acme');
    expect(
      execFileSync('git', ['log', '-1', '--format=%an%x09%s'], { cwd: dir, encoding: 'utf8' }),
    ).toBe('Directorate\tUpdate charter.md from the ledger\n');
    const company = daemon.companies.require('acme');
    expect(company.runner.state.files.conflicts).toEqual([]);

    await remote.sync();
    expect(fileContent((await remote.model()).files, 'charter.md')).toBe(merged);
    expect(company.runner.state.files).toEqual((await remote.model()).files);
  });

  it('keeps one side of a conflict, saves the other and counts it, and the Board resolves it', async () => {
    const daemon = await founded();
    const remote = await laptop(daemon);
    const original = await readFile(file('charter.md'), 'utf8');
    const ours = original.replace(/^# .*$/m, '# Ours');
    await writeFile(file('charter.md'), ours);
    await remote.write('charter.md', (text) => text.replace(/^# .*$/m, '# Theirs'));
    await remote.sync();

    // The laptop's change sorts first; the edit made here, recorded after it, loses.
    const theirs = original.replace(/^# .*$/m, '# Theirs');
    expect(await readFile(file('charter.md'), 'utf8')).toBe(theirs);
    const saved = join(home, 'companies', 'acme', '.directorate', FILE_CONFLICTS_DIR);
    const [name] = await readdir(saved);
    expect(name).toMatch(/^charter\.md\.[0-9a-f]{12}$/);
    expect(await readFile(join(saved, name as string), 'utf8')).toBe(ours);
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.data).toMatchObject({
      conflicts: { open: 1, waitingForBoard: 1 },
      definitionProblem: null,
    });

    // The charter is the Board's, so its conflict waits for the Board at once.
    const listed = await api<DataResponse<ConflictsView>>(daemon, '/v1/companies/acme/conflicts');
    expect(listed.data.conflicts).toEqual([
      expect.objectContaining({
        kind: 'file',
        path: 'charter.md',
        status: 'open',
        owner: null,
        waitsForBoard: true,
        lost: expect.objectContaining({ by: 'board', officeName: 'Desk' }),
        kept: expect.objectContaining({ by: 'board', officeName: 'Laptop' }),
        resolution: null,
      }),
    ]);
    const id = (listed.data.conflicts[0] as { id: string }).id;
    const shown = await api<DataResponse<ConflictDetail>>(
      daemon,
      `/v1/companies/acme/conflicts/${id.slice(0, 8)}`,
    );
    expect(shown.data).toMatchObject({
      id,
      present: contentHash(theirs),
      baseText: original,
      presentText: theirs,
      proposedText: ours,
    });
    expect(shown.data.changes.present.filter((l) => l.op !== ' ')).toEqual([
      { op: '-', text: original.split('\n')[0] },
      { op: '+', text: '# Theirs' },
    ]);
    expect(shown.data.changes.proposed.filter((l) => l.op !== ' ')).toEqual([
      { op: '-', text: original.split('\n')[0] },
      { op: '+', text: '# Ours' },
    ]);

    // An edit made since it was shown counts as a change, so resolving against what was shown fails.
    const edited = `${theirs}\nOne more line.\n`;
    await writeFile(file('charter.md'), edited);
    const resolve = (body: unknown) =>
      api<DataResponse<ConflictDetail> | ApiErrorBody>(
        daemon,
        `/v1/companies/acme/conflicts/${id}/resolve`,
        body,
      );
    const stale = await resolve({
      against: contentHash(theirs).slice(0, 12),
      keep: 'proposed',
      reason: 'Ours names it better',
    });
    expect(stale).toMatchObject({
      error: {
        code: 'conflict',
        message: 'charter.md changed since you looked at it; run conflict show again',
      },
    });

    // Against what is there now, the Board takes the change that lost, and it is written to disk.
    const resolved = await resolve({
      against: contentHash(edited).slice(0, 12),
      keep: 'proposed',
      reason: 'Ours names it better',
    });
    expect(resolved).toMatchObject({
      data: { status: 'resolved', resolution: { by: 'board', keep: 'proposed' } },
    });
    expect(await readFile(file('charter.md'), 'utf8')).toBe(ours);
    const after = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(after.data.conflicts).toEqual({ open: 0, waitingForBoard: 0 });
    const again = await resolve({ against: 'none', keep: 'current', reason: 'Again' });
    expect(again).toMatchObject({
      error: { code: 'conflict', message: 'The conflict was resolved already, by the Board' },
    });

    // The laptop folds the resolution the same way.
    await remote.sync();
    expect(fileContent((await remote.model()).files, 'charter.md')).toBe(ours);
    expect((await remote.model()).files.conflicts).toEqual([]);
  });

  it('writes the autonomy and budget other offices set, and records hand edits as their events', async () => {
    const daemon = await founded();
    const company = daemon.companies.require('acme');
    const remote = await laptop(daemon);
    await remote.ledger.append([
      {
        type: EVENT_TYPES.autonomyChanged,
        actor: 'board',
        subject: company.id,
        payload: { autonomy: 'supervised' },
      },
      {
        type: EVENT_TYPES.budgetSet,
        actor: 'board',
        subject: company.id,
        payload: { scope: 'company', tokens: 5_000_000, warnAt: 0.5, pauseAt: 1, approval: null },
      },
    ]);
    const before = (await events(daemon)).length;
    await remote.sync();

    const yaml = await readFile(file('company.yaml'), 'utf8');
    expect(yaml).toMatch(/^autonomy: supervised$/m);
    expect(yaml).toMatch(/^ {2}tokens_per_month: 5000000$/m);
    expect(yaml).toMatch(/^ {2}warn_at: 0.5$/m);
    // Nothing is recorded here: the values are the ledger's, and the recorded file did not change.
    expect(await events(daemon)).toHaveLength(before + 2);

    await stop(daemon);
    await writeFile(file('company.yaml'), yaml.replace(/^autonomy: .*$/m, 'autonomy: autonomous'));
    const again = await start();
    const [last, ...others] = (await events(again)).slice(before + 2);
    expect(others).toEqual([]);
    expect(last).toMatchObject({
      type: 'autonomy.changed',
      actor: 'board',
      office: again.office.keys.officeId,
      payload: { autonomy: 'autonomous' },
    });
  });

  it('writes changes received while it was stopped, without taking its old files for edits', async () => {
    const daemon = await founded();
    const remote = await laptop(daemon);
    const officeId = daemon.office.keys.officeId;
    await stop(daemon);
    await remote.write('agents/ceo.md', (text) => `${text}\nPrefers short memos.\n`);

    // The change reaches the ledger, as if the daemon stopped before writing it.
    const office = await loadOrCreateOffice(homePaths(home), { name: 'Desk', clock: systemClock });
    const store = SqliteEventStore.open(
      companyPaths(homePaths(home).companiesDir, 'acme').database,
    );
    const { ledger } = await openCompany({ keys: office.keys, store, clock: systemClock });
    await remote.sync(ledger);
    await store.close();

    const again = await start();
    expect(await readFile(file('agents/ceo.md'), 'utf8')).toMatch(/Prefers short memos\.\n$/);
    const last = (await events(again)).at(-1);
    expect(last).toMatchObject({ type: 'file.written', office: remote.keys.officeId });
    // This office wrote nothing since it enrolled the laptop and its Board key.
    expect((await events(again)).filter((e) => e.office === officeId).at(-1)?.type).toBe(
      'board.enrolled',
    );
  });

  it('records a company.yaml that is not YAML once, and leaves it until it is fixed', async () => {
    const infos: string[] = [];
    const daemon = await founded({
      logger: { ...silentLogger, info: (message: string) => infos.push(message) },
    });
    const company = daemon.companies.require('acme');
    await writeFile(file('company.yaml'), 'autonomy: [unclosed\n');
    await company.files.sync();
    const count = (await events(daemon)).length;
    expect((await events(daemon)).at(-1)).toMatchObject({
      type: 'file.written',
      payload: { path: 'company.yaml', content: 'autonomy: [unclosed\n' },
    });
    await company.files.sync();
    expect(await events(daemon)).toHaveLength(count);
    expect(infos.filter((m) => m.includes('company files'))).toEqual([
      'Recorded changes to company files',
      'Recorded changes to company files',
    ]);
    expect(await readFile(file('company.yaml'), 'utf8')).toBe('autonomy: [unclosed\n');
    expect(company.definitionProblem).toMatch(/^company\.yaml: /);
    expect(company.definition.config.autonomy).toBe('balanced');
  });

  it('keeps running on the last valid definition while the files do not load', async () => {
    const daemon = await founded();
    const remote = await laptop(daemon);
    const concurrency = daemon.companies.require('acme').definition.config.concurrency;
    await remote.write('company.yaml', (text) =>
      text.replace(/max_active_agents: \d+/, 'max_active_agents: 0'),
    );
    await remote.sync();

    expect(await readFile(file('company.yaml'), 'utf8')).toMatch(/max_active_agents: 0/);
    const problem = expect.stringMatching(/^company\.yaml: /);
    const detail = await api<DataResponse<CompanyDetail>>(daemon, '/v1/companies/acme');
    expect(detail.data.definitionProblem).toEqual(problem);
    expect(daemon.companies.require('acme').definition.config.concurrency).toEqual(concurrency);

    await stop(daemon);
    const again = await start();
    const reopened = await api<DataResponse<CompanyDetail>>(again, '/v1/companies/acme');
    expect(reopened.data).toMatchObject({ definitionProblem: problem });
    expect(reopened.data.agents).toHaveLength(12);
  });
});

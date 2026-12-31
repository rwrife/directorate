import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draftHire } from '@directorate/core';
import {
  type Actor,
  type CompanyDetail,
  type DataResponse,
  type InviteResponse,
  type JoinResponse,
  type MeshView,
  type MessageInfo,
  type MessagesPage,
  type PageDetail,
  systemIdSource,
} from '@directorate/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RunningDaemon, startDaemon } from './daemon.js';
import { FILE_CONFLICTS_DIR, FILE_EXPORT_LOG } from './files-mirror.js';
import { silentLogger } from './logger.js';

/**
 * Several offices of one company, each a whole daemon with its own home, syncing over HTTP
 * (ADR-0029, step 7). Each office advertises a link that the test can cut and heal, as a network
 * partition would, and rounds run when a test asks for them as well as after every change.
 */

/** The way to one office's mesh listener, which a test cuts and heals. */
class Link {
  readonly #server: Server = createServer((socket) => this.#connect(socket));
  readonly #sockets = new Set<Socket>();
  #port = 0;
  #up = true;

  async open(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Points the link at an office's mesh listener, which moves when its daemon restarts. */
  to(url: string): void {
    this.#port = Number(new URL(url).port);
  }

  cut(): void {
    this.#up = false;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }

  heal(): void {
    this.#up = true;
  }

  async close(): Promise<void> {
    this.cut();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #connect(socket: Socket): void {
    if (!this.#up || this.#port === 0) {
      socket.destroy();
      return;
    }
    const upstream = connect(this.#port, '127.0.0.1');
    for (const end of [socket, upstream]) {
      this.#sockets.add(end);
      end.on('error', () => end.destroy());
      end.on('close', () => {
        this.#sockets.delete(end);
        socket.destroy();
        upstream.destroy();
      });
    }
    socket.pipe(upstream);
    upstream.pipe(socket);
  }
}

interface Office {
  readonly name: string;
  readonly home: string;
  readonly link: Link;
  readonly agents: boolean;
  daemon: RunningDaemon;
}

let root: string;
const offices: Office[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'directorate-offices-'));
});

afterEach(async () => {
  const closing = offices.splice(0);
  await Promise.all(closing.map((office) => office.daemon.close()));
  await Promise.all(closing.map((office) => office.link.close()));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function launch(office: Omit<Office, 'daemon'>): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    home: office.home,
    port: 0,
    logger: silentLogger,
    officeName: office.name,
    git: false,
    agents: office.agents,
    // A long interval: rounds run after changes, and when a test syncs.
    mesh: { listen: '127.0.0.1:0', advertise: [office.link.url], peers: [], sync_seconds: 3600 },
  });
  office.link.to(daemon.meshUrl as string);
  return daemon;
}

async function open(name: string, options: { agents?: boolean } = {}): Promise<Office> {
  const link = await new Link().open();
  const office = { name, home: join(root, name.toLowerCase()), link, agents: !!options.agents };
  const opened: Office = { ...office, daemon: await launch(office) };
  offices.push(opened);
  return opened;
}

/** Stops an office's daemon, does `meanwhile` to its files, and starts it again. */
async function restart(office: Office, meanwhile: () => Promise<void>): Promise<void> {
  await office.daemon.close();
  await meanwhile();
  office.daemon = await launch(office);
}

async function api<T>(office: Office, path: string, body?: unknown): Promise<T> {
  const { daemon } = office;
  const response = await fetch(`${daemon.url}/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${daemon.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = (await response.json()) as T & { error?: { message: string } };
  if (!response.ok) throw new Error(`${path}: ${response.status} ${parsed.error?.message}`);
  return parsed;
}

/** Joins `joiner` with an invite from `inviter`, made with `--board` unless `board` is false. */
async function pair(inviter: Office, joiner: Office, board = true): Promise<JoinResponse> {
  const invite = await api<DataResponse<InviteResponse>>(inviter, '/companies/acme/invites', {
    board,
  });
  const code = { code: invite.data.code };
  return (await api<DataResponse<JoinResponse>>(joiner, '/office/join', code)).data;
}

const sync = async (office: Office) =>
  (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh/sync', {})).data;

const post = (office: Office, to: string, body: string) =>
  api(office, '/companies/acme/messages', { to, body });

const messages = async (office: Office, channel: string): Promise<MessageInfo[]> =>
  (
    await api<MessagesPage>(
      office,
      `/companies/acme/channels/${encodeURIComponent(channel)}/messages`,
    )
  ).data;

const company = (office: Office) => office.daemon.companies.require('acme');

async function entries(office: Office): Promise<string[]> {
  await company(office).runner.idle();
  return (await company(office).store.readSince(0, 100_000)).map((s) => s.event.id).sort();
}

/** Syncs each office in turn until they all hold the same entries, and their files are written. */
async function converge(all: Office[]): Promise<number> {
  for (let round = 0; round < 6; round++) {
    for (const office of all) await sync(office);
    const held = await Promise.all(all.map(entries));
    if (held.every((ids) => ids.join() === held[0]?.join())) {
      await Promise.all(all.map((office) => company(office).files.sync()));
      return held[0]?.length ?? 0;
    }
  }
  throw new Error('The offices did not converge');
}

const read = (office: Office, path: string) => readFile(join(company(office).dir, path), 'utf8');
const write = (office: Office, path: string, text: string) =>
  writeFile(join(company(office).dir, path), text);

describe('offices of one company', () => {
  it('pair through each other and converge, even while the founder is away', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    const server = await open('Server');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);

    // With the desk unreachable, the server joins through the laptop, which has the whole history.
    desk.link.cut();
    const joined = await pair(laptop, server);
    expect(joined).toMatchObject({
      through: { name: 'Laptop' },
      office: { name: 'Server' },
      company: { slug: 'acme', definitionProblem: null },
    });
    expect(joined.company.agents).toHaveLength(12);
    await post(server, '#company', 'Hello from the server');
    const away = await sync(server);
    expect(away.offices.find((o) => o.name === 'Desk')?.lastError).not.toBeNull();
    expect(away.offices.find((o) => o.name === 'Laptop')).toMatchObject({ lastError: null });

    desk.link.heal();
    await converge([desk, laptop, server]);
    for (const office of [desk, laptop, server]) {
      expect((await messages(office, '#company')).map((m) => m.body)).toEqual([
        'Hello from the server',
      ]);
      const view = (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh')).data;
      expect(view.offices.map((o) => [o.name, o.status]).sort()).toEqual([
        ['Desk', 'enrolled'],
        ['Laptop', 'enrolled'],
        ['Server', 'enrolled'],
      ]);
      expect(company(office).runner.state.rejected).toEqual([]);
    }
    expect(await read(server, 'charter.md')).toBe(await read(desk, 'charter.md'));
  });

  it('keep working through a partition, then converge on messages and edited files', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    const charter = await read(desk, 'charter.md');
    const ceo = await read(desk, 'agents/ceo.md');
    const line = /^You are the CEO of this company\..*$/m;

    desk.link.cut();
    laptop.link.cut();
    // Both offices post, edit different lines of the charter, and the same line of the CEO's file.
    await post(desk, '#company', 'From the desk, offline');
    await post(laptop, '#company', 'From the laptop, offline');
    const titled = charter.replace(/^# .*$/m, '# The Acme charter');
    await write(desk, 'charter.md', titled);
    await write(laptop, 'charter.md', `${charter}\nWe ship on Fridays.\n`);
    const ours = ceo.replace(line, 'You lead Acme for the Board.');
    const theirs = ceo.replace(line, 'You run Acme, and answer to the Board.');
    await write(desk, 'agents/ceo.md', ours);
    await write(laptop, 'agents/ceo.md', theirs);
    for (const office of [desk, laptop]) {
      const view = await sync(office);
      expect(view.offices.find((o) => !o.self)?.failures).toBeGreaterThan(0);
    }

    desk.link.heal();
    laptop.link.heal();
    await converge([desk, laptop]);
    for (const office of [desk, laptop]) {
      expect((await messages(office, '#company')).map((m) => m.body).sort()).toEqual([
        'From the desk, offline',
        'From the laptop, offline',
      ]);
      expect(await read(office, 'charter.md')).toBe(`${titled}\nWe ship on Fridays.\n`);
      const detail = await api<DataResponse<CompanyDetail>>(office, '/companies/acme');
      expect(detail.data).toMatchObject({ fileConflicts: 1, definitionProblem: null });
      expect(company(office).runner.state.rejected).toEqual([]);
    }
    // One CEO edit is kept everywhere; the other is saved at the office that made it.
    const kept = await read(desk, 'agents/ceo.md');
    expect(await read(laptop, 'agents/ceo.md')).toBe(kept);
    expect([ours, theirs]).toContain(kept);
    const [conflict] = company(desk).runner.state.files.conflicts;
    const loser = conflict?.office === desk.daemon.office.keys.officeId ? desk : laptop;
    const saved = join(company(loser).dir, '.directorate', FILE_CONFLICTS_DIR);
    const [name] = await readdir(saved);
    expect(await readFile(join(saved, name as string), 'utf8')).toBe(kept === ours ? theirs : ours);
  });

  it('wake each agent only at its home office, wherever its messages are posted', async () => {
    const desk = await open('Desk', { agents: true });
    const laptop = await open('Laptop', { agents: true });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await api(desk, '/companies/acme/agents/cfo/move', { office: 'Laptop' });
    await converge([desk, laptop]);
    const deskId = desk.daemon.office.keys.officeId;
    const laptopId = laptop.daemon.office.keys.officeId;

    await post(desk, '@cfo', 'Hello?');
    await post(laptop, '@ceo', 'Hello?');
    await vi.waitFor(
      async () => {
        await converge([desk, laptop]);
        for (const office of [desk, laptop]) {
          const cfo = await messages(office, '@cfo');
          expect(cfo.map((m) => [m.authorName, m.office])).toEqual([
            ['board', deskId],
            ['@cfo', laptopId],
          ]);
          const ceo = await messages(office, '@ceo');
          expect(ceo.map((m) => [m.authorName, m.office])).toEqual([
            ['board', laptopId],
            ['@ceo', deskId],
          ]);
        }
      },
      { timeout: 30_000, interval: 250 },
    );
    for (const office of [desk, laptop]) {
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });

  it('leave hand edits waiting at an office that cannot act for the Board, until it can', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    const page = (
      await api<DataResponse<PageDetail>>(desk, '/companies/acme/wiki', {
        title: 'Deploys',
        kind: 'faq',
        body: 'We ship on Mondays.',
      })
    ).data;
    expect((await pair(desk, laptop, false)).board).toBe(false);
    await converge([desk, laptop]);
    await company(laptop).wiki.flush();
    await expect(post(laptop, '#company', 'Hello')).rejects.toThrow(
      '403 This office cannot act for the Board',
    );

    // Hand edits at the laptop wait there, unrecorded...
    const charter = await read(desk, 'charter.md');
    const mine = `${charter}\nWe ship on Fridays.\n`;
    const edited = (await read(laptop, page.path)).replace('Mondays', 'Fridays');
    await write(laptop, 'charter.md', mine);
    await write(laptop, page.path, edited);
    await company(laptop).files.sync();
    await company(laptop).wiki.reconcile();
    const waiting = (await api<DataResponse<CompanyDetail>>(laptop, '/companies/acme')).data;
    expect(waiting).toMatchObject({ waitingForBoard: ['charter.md', page.path].sort() });
    expect(waiting.boardRefusal).toContain('directorate board grant acme');

    // ...and are not written over while the desk changes the same files.
    const titled = charter.replace(/^# .*$/m, '# The Acme charter');
    await write(desk, 'charter.md', titled);
    await write(desk, page.path, (await read(desk, page.path)).replace('Mondays', 'Tuesdays'));
    await company(desk).wiki.reconcile();
    await converge([desk, laptop]);
    await company(laptop).wiki.flush();
    expect(await read(laptop, 'charter.md')).toBe(mine);
    expect(await read(laptop, page.path)).toBe(edited);
    expect(await read(desk, 'charter.md')).toBe(titled);

    // Once the desk lets the laptop act for the Board, its edits are recorded and merged.
    await api(desk, '/companies/acme/board/Laptop/grant', {});
    await converge([desk, laptop]);
    await company(laptop).wiki.flush();
    await converge([desk, laptop]);
    for (const office of [desk, laptop]) {
      expect(await read(office, 'charter.md')).toBe(`${titled}\nWe ship on Fridays.\n`);
      expect(company(office).runner.state.rejected).toEqual([]);
    }
    expect(company(laptop).files.waiting()).toEqual([]);
    expect(company(laptop).wiki.waiting()).toEqual([]);
    await post(laptop, '#company', 'Hello');
  });

  it('have a hire made at an office that cannot act for the Board filed by one that can', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop, false);
    await api(desk, '/companies/acme/agents/cto/move', { office: 'Laptop' });
    await converge([desk, laptop]);

    // The CTO, who works from the laptop, hires. The laptop writes the new agent's file, which
    // only an office that can act for the Board records.
    const at = company(laptop);
    const hire = draftHire({
      model: at.runner.state,
      definition: at.definition,
      request: {
        handle: 'writer',
        name: 'Wren Writer',
        department: 'documentation',
        reason: 'The docs lag behind.',
        role: 'technical-writer',
        persona: 'You write the docs.',
      },
      actor: at.runner.state.org.handles.cto as Actor,
      homeOffice: laptop.daemon.office.keys.officeId,
      ids: systemIdSource,
    });
    if (!hire.ok) throw new Error(hire.reason);
    await at.ledger.append(hire.draft);
    await vi.waitFor(() => expect(at.files.waiting()).toEqual(['agents/writer.md']));

    await converge([desk, laptop]);
    await converge([desk, laptop]);
    const file = await read(laptop, 'agents/writer.md');
    expect(await read(desk, 'agents/writer.md')).toBe(file);
    expect(at.files.waiting()).toEqual([]);
    const recorded = company(desk).runner.state.files.files['agents/writer.md'];
    expect(recorded?.entry).toBeDefined();
    const entries = await company(desk).store.readSince(0, 100_000);
    expect(entries.find((s) => s.event.id === recorded?.entry)?.event.office).toBe(
      desk.daemon.office.keys.officeId,
    );
    for (const office of [desk, laptop]) {
      expect(company(office).runner.state.rejected).toEqual([]);
      expect(company(office).runner.state.files.conflicts).toEqual([]);
    }
  });

  it('take a change after a crash between receiving and writing it, without recording an edit', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    const charterPath = join(company(laptop).dir, 'charter.md');
    const baselinePath = join(company(laptop).dir, '.directorate', FILE_EXPORT_LOG);
    const charter = await read(laptop, 'charter.md');
    const baseline = await readFile(baselinePath, 'utf8');
    const titled = charter.replace(/^# .*$/m, '# The Acme charter');
    await write(desk, 'charter.md', titled);
    await converge([desk, laptop]);
    expect(await read(laptop, 'charter.md')).toBe(titled);

    // Crashed before writing the file: the old text and the old baseline.
    await restart(laptop, async () => {
      await writeFile(charterPath, charter);
      await writeFile(baselinePath, baseline);
    });
    await company(laptop).files.sync();
    expect(await read(laptop, 'charter.md')).toBe(titled);

    // Crashed after writing the file, before the baseline.
    await restart(laptop, () => writeFile(baselinePath, baseline));
    await company(laptop).files.sync();
    expect(await read(laptop, 'charter.md')).toBe(titled);

    const laptopId = laptop.daemon.office.keys.officeId;
    const edits = (await company(laptop).store.readSince(0, 100_000)).filter(
      (s) => s.event.office === laptopId && s.event.type.startsWith('file.'),
    );
    expect(edits).toEqual([]);
    expect(await converge([desk, laptop])).toBeGreaterThan(0);
    expect(await read(desk, 'charter.md')).toBe(titled);
  });

  it('take back their own entries after a restore, and are cut off at a fork when they cannot', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    const laptopId = laptop.daemon.office.keys.officeId;
    const head = () => company(laptop).ledger.frontier().get(laptopId)?.officeSeq ?? 0;
    const backup = join(root, 'laptop-backup');
    const restore = () =>
      restart(laptop, async () => {
        await rm(laptop.home, { recursive: true, force: true, maxRetries: 3 });
        await cp(backup, laptop.home, { recursive: true });
      });

    // A backup of the laptop; then it writes on, and the desk has what it wrote.
    const backedUp = head();
    await restart(laptop, () => cp(laptop.home, backup, { recursive: true }));
    await post(laptop, '#company', 'After the backup');
    await converge([desk, laptop]);
    const wrote = head();
    expect(wrote).toBeGreaterThan(backedUp);

    // Restored from the backup, it takes those entries from the desk before it writes again.
    await restore();
    expect(head()).toBe(wrote);
    await post(laptop, '#company', 'After the restore');
    await converge([desk, laptop]);
    expect(await company(desk).ledger.forks()).toEqual(new Map());
    expect(company(desk).runner.state.rejected).toEqual([]);

    // Restored again while it cannot reach the desk, it writes where it already had: a fork.
    desk.link.cut();
    await restore();
    expect(head()).toBe(backedUp);
    await post(laptop, '#company', 'From the restored copy');
    desk.link.heal();
    await converge([desk, laptop]);
    for (const office of [desk, laptop]) {
      const view = (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh')).data;
      expect(view.offices.find((o) => o.id === laptopId)?.forkedAt).toBe(backedUp + 1);
      const { rejected } = company(office).runner.state;
      expect(rejected.length).toBeGreaterThanOrEqual(3);
      expect(new Set(rejected.map((r) => r.reason))).toEqual(
        new Set(['Written by Laptop after it forked']),
      );
      expect((await messages(office, '#company')).map((m) => m.body)).not.toContain(
        'From the restored copy',
      );
    }
  });
});

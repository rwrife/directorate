import { execFile } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type BoxKeys,
  conflictNoticesFor,
  draftHire,
  draftMessage,
  openMeshMessage,
  openRelayFile,
} from '@directorate/core';
import {
  type Actor,
  type BudgetView,
  type CompanyDetail,
  type ConflictDetail,
  type ConflictsView,
  type DataResponse,
  EVENT_TYPES,
  type InviteResponse,
  type JoinResponse,
  MESH_PROTOCOL,
  type MeshHeader,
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
import { GitRelay } from './relay-git.js';

/**
 * Several offices of one company, each a whole daemon with its own home, syncing over HTTP
 * (ADR-0029, step 7), the trust between them (ADR-0030, step 7), what happens when one goes away
 * (ADR-0031, step 6), and conflicts between what they changed apart (ADR-0032, step 5). Each office advertises a link that the test can cut and heal, as a
 * network partition would, and that records what passes through it. Rounds run when a test asks
 * for them as well as after every change, and every office runs on one clock a test can move on.
 */

/** The way to one office's mesh listener, which a test cuts and heals. */
class Link {
  /** What passed through each connection, toward the office and back. */
  readonly heard: { toward: Buffer[]; back: Buffer[] }[] = [];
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
    const heard = { toward: [] as Buffer[], back: [] as Buffer[] };
    this.heard.push(heard);
    socket.on('data', (chunk: Buffer) => heard.toward.push(chunk));
    upstream.on('data', (chunk: Buffer) => heard.back.push(chunk));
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
  /** The protocol it speaks in the ledger, if not the current one: an upgraded or older release. */
  protocol: number | undefined;
  /** The git relay it syncs through, if any (ADR-0034), and when it compacts its ref (ADR-0035). */
  relay?: string | undefined;
  compactAt?: number | undefined;
  daemon: RunningDaemon;
}

let root: string;
const offices: Office[] = [];
/** How far every office's clock runs ahead of the real one, so a test can let hours pass. */
let ahead = 0;
const clock = { now: () => Date.now() + ahead };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'directorate-offices-'));
  ahead = 0;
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
    clock,
    ...(office.protocol ? { protocol: office.protocol } : {}),
    ...(office.compactAt ? { relayCompactAt: office.compactAt } : {}),
    // A long interval: rounds run after changes, and when a test syncs.
    mesh: {
      listen: '127.0.0.1:0',
      advertise: [office.link.url],
      peers: [],
      sync_seconds: 3600,
      relays: office.relay ? { acme: office.relay } : {},
    },
  });
  office.link.to(daemon.meshUrl as string);
  return daemon;
}

async function open(
  name: string,
  options: { agents?: boolean; relay?: string; compactAt?: number } = {},
): Promise<Office> {
  const link = await new Link().open();
  const home = join(root, name.toLowerCase());
  const office = {
    name,
    home,
    link,
    agents: !!options.agents,
    protocol: undefined,
    relay: options.relay,
    compactAt: options.compactAt,
  };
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

/** Starts an office again on another release, which speaks `protocol` in the ledger. */
async function upgrade(office: Office, protocol: number): Promise<void> {
  office.protocol = protocol;
  await restart(office, async () => {});
}

const revoke = (by: Office, office: Office) =>
  api(by, `/companies/acme/offices/${office.name}/revoke`, {});

const bodies = async (office: Office) => (await messages(office, '#company')).map((m) => m.body);

/** The sealed mesh messages in what passed one way through a connection. */
function envelopes(chunks: Buffer[]): { header: MeshHeader }[] {
  const text = Buffer.concat(chunks).toString('utf8');
  const found: { header: MeshHeader }[] = [];
  const marker = '{"header":';
  for (let start = text.indexOf(marker); start !== -1; start = text.indexOf(marker, start + 1)) {
    let depth = 0;
    let quoted = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '\\') i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        found.push(JSON.parse(text.slice(start, i + 1)));
        break;
      }
    }
  }
  return found;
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

  it('learn from each other that an office they cannot reach is still there', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    const server = await open('Server');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await pair(desk, server);
    await converge([desk, laptop, server]);
    const id = (office: Office) => office.daemon.office.keys.officeId;
    const heard = (office: Office, observer: Office, subject: Office) =>
      company(office)
        .presence.observations()
        .find((o) => o.observer === id(observer) && o.subject === id(subject))?.at ?? null;

    // The desk and the laptop cannot reach each other, but both reach the server.
    desk.link.cut();
    laptop.link.cut();
    const apart = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await sync(laptop);
    expect(heard(server, server, laptop)).toBeGreaterThan(apart);
    const view = await sync(desk);
    expect(view.offices.find((o) => o.name === 'Laptop')?.lastError).not.toBeNull();

    // The desk last heard from the laptop itself before they were cut off, but the server since.
    expect(heard(desk, desk, laptop)).toBeLessThanOrEqual(apart);
    expect(heard(desk, server, laptop)).toBe(heard(server, server, laptop));
    expect(view.offices.find((o) => o.name === 'Laptop')).toMatchObject({
      lastHeard: new Date(heard(server, server, laptop) as number).toISOString(),
      away: false,
    });
    // And the laptop hears of the desk the same way.
    await sync(laptop);
    expect(heard(laptop, server, desk)).toBeGreaterThan(apart);
    expect(heard(laptop, laptop, desk)).toBeLessThanOrEqual(apart);
  });

  it('keep working through a partition, converge on messages and edited files, and settle conflicts', async () => {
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
      expect(detail.data).toMatchObject({
        conflicts: { open: 1, waitingForBoard: 1 },
        definitionProblem: null,
      });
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
    const lost = kept === ours ? theirs : ours;
    expect(await readFile(join(saved, name as string), 'utf8')).toBe(lost);

    // The CEO's file is the Board's. The Board looks at the conflict from the desk and takes the
    // change that lost.
    const listed = await api<DataResponse<ConflictsView>>(desk, '/companies/acme/conflicts');
    expect(listed.data.conflicts).toEqual([
      expect.objectContaining({ path: 'agents/ceo.md', owner: null, waitsForBoard: true }),
    ]);
    const id = (listed.data.conflicts[0] as { id: string }).id;
    const shown = await api<DataResponse<ConflictDetail>>(desk, `/companies/acme/conflicts/${id}`);
    expect(shown.data).toMatchObject({ presentText: kept, proposedText: lost });
    await api(desk, `/companies/acme/conflicts/${id}/resolve`, {
      against: shown.data.present,
      keep: 'proposed',
      reason: 'The other wording reads better',
    });
    expect(await read(desk, 'agents/ceo.md')).toBe(lost);
    // The laptop writes it as soon as the resolution reaches it, without syncing itself.
    await expect
      .poll(() => read(laptop, 'agents/ceo.md'), { timeout: 15_000, interval: 100 })
      .toBe(lost);
    await converge([desk, laptop]);
    for (const office of [desk, laptop]) {
      const detail = await api<DataResponse<CompanyDetail>>(office, '/companies/acme');
      expect(detail.data.conflicts).toEqual({ open: 0, waitingForBoard: 0 });
      const all = await api<DataResponse<ConflictsView>>(
        office,
        '/companies/acme/conflicts?all=true',
      );
      expect(all.data.conflicts).toEqual([
        expect.objectContaining({
          id,
          status: 'resolved',
          resolution: expect.objectContaining({ by: 'board', keep: 'proposed' }),
        }),
      ]);
      expect(company(office).runner.state.rejected).toEqual([]);
    }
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

  it('count nothing a revoked office wrote that the one revoking it had not seen, however it is dated', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    const server = await open('Server');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await pair(desk, server);
    await post(laptop, '#company', 'Before the laptop was lost');
    await converge([desk, laptop, server]);

    // Lost, the laptop writes on and reaches only the server, which answers.
    desk.link.cut();
    laptop.link.cut();
    await post(laptop, '#company', 'Written once it was lost');
    await sync(laptop);
    await vi.waitFor(async () =>
      expect(await bodies(server)).toContain('Written once it was lost'),
    );
    await post(server, '#company', 'The server answers');

    // The desk revokes it without having seen that, so the revocation is dated after it.
    await revoke(desk, laptop);
    desk.link.heal();
    await converge([desk, server]);
    const ledger = (await company(desk).store.readSince(0, 100_000)).map((s) => s.event);
    const lost = (await messages(laptop, '#company')).find(
      (m) => m.body === 'Written once it was lost',
    );
    const written = ledger.find((e) => e.id === lost?.id);
    const revocation = ledger.find((e) => e.type === EVENT_TYPES.officeRevoked);
    expect(written && revocation && written.hlc < revocation.hlc).toBe(true);
    for (const office of [desk, server]) {
      expect(await bodies(office)).toEqual(['Before the laptop was lost', 'The server answers']);
      const { rejected } = company(office).runner.state;
      expect(rejected.map((r) => r.id)).toContain(written?.id);
      expect(new Set(rejected.map((r) => r.reason))).toEqual(
        new Set(['Written by Laptop after it was revoked']),
      );
    }

    // Nor can it bring in more: both refuse it.
    laptop.link.heal();
    const refused = await sync(laptop);
    for (const name of ['Desk', 'Server']) {
      expect(refused.offices.find((o) => o.name === name)?.lastError).not.toBeNull();
    }
  });

  it('seal what they exchange to the office that receives it, so a revoked one cannot open it', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    const server = await open('Server');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await pair(desk, server);
    await converge([desk, laptop, server]);
    await revoke(desk, laptop);
    await converge([desk, server]);

    // The laptop keeps the company key and its own keys, and here sees all that the others send.
    for (const heard of [...desk.link.heard, ...server.link.heard]) {
      // Connections are kept open between rounds, so forget what they carried, not them.
      heard.toward.splice(0);
      heard.back.splice(0);
    }
    await post(desk, '#company', 'The launch code is 4471');
    await converge([desk, server]);

    const everyone = [desk, laptop, server];
    const opened: string[] = [];
    let requests = 0;
    for (const receiver of [desk, server]) {
      const self = receiver.daemon.office.keys.officeId;
      for (const heard of receiver.link.heard) {
        expect(Buffer.concat([...heard.toward, ...heard.back]).toString()).not.toContain('4471');
        const responses = envelopes(heard.back);
        for (const request of envelopes(heard.toward)) {
          const { header } = request;
          const as = (box: BoxKeys) =>
            openMeshMessage(request, {
              company: header.company,
              self,
              publicKeyFor: (id) =>
                everyone.find((o) => o.daemon.office.keys.officeId === id)?.daemon.office.keys
                  .publicKey,
              now: Date.now(),
              expect: { kind: 'request', method: header.method, path: header.path, box },
            });
          requests++;
          expect(as(laptop.daemon.office.boxKeys)).toMatchObject({ ok: false });
          const mine = as(receiver.daemon.office.boxKeys);
          if (!mine.ok) throw new Error(mine.reason);
          opened.push(JSON.stringify(mine.body));
          const response = responses.find((r) => r.header.re === header.id);
          if (!response) continue;
          const answer = openMeshMessage(response, {
            company: header.company,
            self: header.from,
            publicKeyFor: () => receiver.daemon.office.keys.publicKey,
            now: Date.now(),
            expect: { kind: 'response', request: header, secret: mine.secret },
          });
          if (!answer.ok) throw new Error(answer.reason);
          opened.push(JSON.stringify(answer.body));
        }
      }
    }
    expect(requests).toBeGreaterThan(0);
    expect(opened.some((text) => text.includes('The launch code is 4471'))).toBe(true);
  });

  it('turn an office that speaks less than the protocol floor read-only, until it is upgraded', async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    const raise = (floor: number) => api(desk, '/companies/acme/board/floor', { floor });
    const view = async (office: Office) =>
      (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh')).data;

    // The Board raises the floor only once every office speaks it.
    const next = MESH_PROTOCOL + 1;
    await upgrade(desk, next);
    await converge([desk, laptop]);
    await expect(raise(next)).rejects.toThrow(
      `409 Not every office speaks protocol ${next} yet: Laptop (speaks ${MESH_PROTOCOL})`,
    );
    await upgrade(laptop, next);
    await converge([desk, laptop]);

    // Apart, the desk raises it while the laptop goes back to an older release and writes.
    desk.link.cut();
    laptop.link.cut();
    await raise(next);
    await upgrade(laptop, MESH_PROTOCOL);
    await post(laptop, '#company', 'Written before the laptop heard of the floor');
    desk.link.heal();
    laptop.link.heal();
    await converge([desk, laptop]);

    // What it wrote before it heard counts. From then on it only reads, and both offices say so.
    const needs = `This company needs Directorate protocol ${next}; upgrade this office`;
    for (const office of [desk, laptop]) {
      expect(await bodies(office)).toEqual(['Written before the laptop heard of the floor']);
      expect(company(office).runner.state.rejected).toEqual([]);
      const offices = (await view(office)).offices.map((o) => [o.name, o.protocol, o.behind]);
      expect(offices.sort()).toEqual([
        ['Desk', next, false],
        ['Laptop', MESH_PROTOCOL, true],
      ]);
    }
    expect(await view(laptop)).toMatchObject({
      floor: next,
      protocol: MESH_PROTOCOL,
      readOnly: needs,
    });
    expect(await view(desk)).toMatchObject({ floor: next, protocol: next, readOnly: null });
    await expect(post(laptop, '#company', 'Hello')).rejects.toThrow(`403 ${needs}`);
    await post(desk, '#company', 'Written while the laptop was behind');
    await converge([desk, laptop]);
    expect(await bodies(laptop)).toContain('Written while the laptop was behind');

    // An office that speaks less cannot join either.
    const old = await open('Old');
    await expect(pair(desk, old)).rejects.toThrow(needs);

    // Upgraded, the laptop says so and writes again.
    await upgrade(laptop, next);
    await post(laptop, '#company', 'Upgraded');
    await converge([desk, laptop]);
    for (const office of [desk, laptop]) {
      expect(await bodies(office)).toContain('Upgraded');
      expect(company(office).runner.state.rejected).toEqual([]);
      expect((await view(office)).offices.some((o) => o.behind)).toBe(false);
    }
  });
});

describe('when an office goes away', () => {
  const id = (office: Office) => office.daemon.office.keys.officeId;
  const view = async (office: Office) =>
    (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh')).data;

  /** The office an agent works from, as an office's ledger has it. */
  function home(office: Office, handle: string): string | undefined {
    const { org } = company(office).runner.state;
    return org.agents[org.handles[handle] as string]?.homeOffice;
  }

  /** The entries of one type an office holds, in the order it took them. */
  async function logged(office: Office, type: string) {
    await company(office).runner.idle();
    const all = await company(office).store.readSince(0, 100_000);
    return all.map((s) => s.event).filter((event) => event.type === type);
  }

  /** The agents an office sees stranded: why, whether pinned, and where the fallback moves them. */
  const stranded = (seen: MeshView) =>
    seen.stranded.map((s) => [s.handle, s.reason, s.pinned, s.moveTo?.name ?? null]).sort();

  /** Lets `minutes` pass at every office, then has the ones that are up sync until they agree. */
  async function pass(minutes: number, up: Office[]): Promise<void> {
    ahead += minutes * 60_000;
    for (const office of up) await sync(office);
    await converge(up);
  }

  /** Three offices of one company, with the given agents moved from the desk to the laptop. */
  async function company3(agents: boolean, moved: string[]) {
    const desk = await open('Desk', { agents });
    const laptop = await open('Laptop', { agents });
    const server = await open('Server', { agents });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await pair(desk, server);
    for (const agent of moved) {
      await api(desk, `/companies/acme/agents/${agent}/move`, { office: 'Laptop' });
    }
    return { desk, laptop, server };
  }

  it('have the CEO move its agents to an office that can host them, which they answer from once it is back', {
    timeout: 90_000,
  }, async () => {
    const { desk, laptop, server } = await company3(true, ['cto']);
    await converge([desk, laptop, server]);
    const { handles } = company(desk).runner.state.org;

    // The laptop, which the CTO works from, is off for over an hour. The desk and the server
    // report it away, which wakes the CEO at the desk, and the CEO moves the CTO to the server.
    await restart(laptop, async () => {
      await pass(61, [desk, server]);
      await vi.waitFor(
        async () => {
          await converge([desk, server]);
          for (const office of [desk, server]) expect(home(office, 'cto')).toBe(id(server));
        },
        { timeout: 30_000, interval: 250 },
      );
      const reports = await logged(desk, EVENT_TYPES.officeAway);
      expect(reports.map((e) => [e.actor, e.subject])).toEqual([['overseer', id(laptop)]]);
      const moves = await logged(desk, EVENT_TYPES.agentRehomed);
      expect(moves.map((e) => [e.actor, e.subject])).toEqual([
        ['board', handles.cto],
        [handles.ceo, handles.cto],
      ]);
      expect(moves[1]?.payload).toMatchObject({
        office: id(server),
        from: id(laptop),
        reason: expect.stringContaining('offline demo model'),
      });
      for (const office of [desk, server]) expect((await view(office)).stranded).toEqual([]);
    });

    // Back, the laptop takes the move and no longer wakes the CTO: the CTO answers from the server.
    await converge([desk, laptop, server]);
    expect(home(laptop, 'cto')).toBe(id(server));
    await post(laptop, '@cto', 'Are you there?');
    await vi.waitFor(
      async () => {
        await converge([desk, laptop, server]);
        const cto = await messages(laptop, '@cto');
        expect(cto.map((m) => [m.authorName, m.office])).toEqual([
          ['board', id(laptop)],
          ['@cto', id(server)],
        ]);
      },
      { timeout: 30_000, interval: 250 },
    );
    for (const office of [desk, laptop, server]) {
      const seen = await view(office);
      expect(seen.offices.filter((o) => o.away)).toEqual([]);
      expect(seen.stranded).toEqual([]);
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });

  it('have the Overseer move the agents the CEO leaves there, once its time is up, but not a pinned one', {
    timeout: 90_000,
  }, async () => {
    const { desk, laptop, server } = await company3(false, ['cto', 'cfo']);
    const cfo = await read(desk, 'agents/cfo.md');
    await write(
      desk,
      'agents/cfo.md',
      cfo.replace('\n---\n', '\nplacement:\n  pin: Laptop\n---\n'),
    );
    await company(desk).files.sync();
    await converge([desk, laptop, server]);
    const { handles } = company(desk).runner.state.org;

    await restart(laptop, async () => {
      // An hour on, the desk and the server report the laptop away. No agents run, so the CEO
      // does not act, and the fallback will move the CTO, but not the CFO pinned to the laptop.
      await pass(61, [desk, server]);
      const reports = await logged(desk, EVENT_TYPES.officeAway);
      expect(reports.map((e) => [e.actor, e.subject])).toEqual([['overseer', id(laptop)]]);
      for (const office of [desk, server]) {
        const seen = await view(office);
        expect(seen.isolated).toBe(false);
        expect(stranded(seen)).toEqual([
          ['cfo', 'away', true, null],
          ['cto', 'away', false, 'Server'],
        ]);
        const cto = seen.stranded.find((s) => s.handle === 'cto');
        expect(Date.parse(cto?.movesAt ?? '') - Date.parse(cto?.reportedAt ?? '')).toBe(
          30 * 60_000,
        );
      }

      // Half an hour later the Overseer moves the CTO, citing the report, and the CFO stays.
      await pass(31, [desk, server]);
      for (const office of [desk, server]) {
        expect(home(office, 'cto')).toBe(id(server));
        expect(home(office, 'cfo')).toBe(id(laptop));
        expect(stranded(await view(office))).toEqual([['cfo', 'away', true, null]]);
      }
      const moves = await logged(desk, EVENT_TYPES.agentRehomed);
      expect(moves.map((e) => e.actor)).toEqual(['board', 'board', 'overseer']);
      expect(moves[2]).toMatchObject({
        subject: handles.cto,
        payload: {
          office: id(server),
          from: id(laptop),
          away: reports[0]?.id,
          reason: expect.stringMatching(/^Laptop is away; /),
        },
      });
    });

    // Back, the laptop takes the move and keeps the CFO, and no office sees anyone stranded.
    await converge([desk, laptop, server]);
    for (const office of [desk, laptop, server]) {
      expect(home(office, 'cto')).toBe(id(server));
      expect(home(office, 'cfo')).toBe(id(laptop));
      const seen = await view(office);
      expect(seen.offices.filter((o) => o.away)).toEqual([]);
      expect(seen.stranded).toEqual([]);
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });
});

describe('conflicts between offices', () => {
  const conflicts = async (office: Office, all = false) =>
    (
      await api<DataResponse<ConflictsView>>(
        office,
        `/companies/acme/conflicts${all ? '?all=true' : ''}`,
      )
    ).data.conflicts;
  const pageBody = async (office: Office, id: string) =>
    (await api<DataResponse<PageDetail>>(office, `/companies/acme/wiki/${id}`)).data.body;
  const counts = async (office: Office) =>
    (await api<DataResponse<CompanyDetail>>(office, '/companies/acme')).data.conflicts;

  /** Cuts the two offices apart, has each make its edits by hand, and brings them back together. */
  async function apart(desk: Office, laptop: Office, edits: [Office, string, string, string][]) {
    desk.link.cut();
    laptop.link.cut();
    for (const [office, path, from, to] of edits) {
      const text = await read(office, path);
      expect(text).toContain(from);
      await write(office, path, text.replace(from, to));
      if (path.startsWith('wiki/')) await company(office).wiki.reconcile();
      else await company(office).files.sync();
    }
    desk.link.heal();
    laptop.link.heal();
    await converge([desk, laptop]);
    await Promise.all([desk, laptop].map((office) => company(office).wiki.flush()));
  }

  it('merge a page edited apart, and have the CKO settle edits to the same lines', {
    timeout: 90_000,
  }, async () => {
    const desk = await open('Desk', { agents: true });
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    const page = (
      await api<DataResponse<PageDetail>>(desk, '/companies/acme/wiki', {
        title: 'Release steps',
        kind: 'playbook',
        body: 'Tag the build.\n\nRun the tests.\n\nShip it.',
      })
    ).data;
    await pair(desk, laptop);
    await converge([desk, laptop]);
    await company(laptop).wiki.flush();

    // Edits to different paragraphs merge, at both offices alike.
    await apart(desk, laptop, [
      [desk, page.path, 'Tag the build.', 'Tag the build in git.'],
      [laptop, page.path, 'Ship it.', 'Ship it on Fridays.'],
    ]);
    const merged = 'Tag the build in git.\n\nRun the tests.\n\nShip it on Fridays.';
    for (const office of [desk, laptop]) {
      expect(await pageBody(office, page.id)).toBe(merged);
      expect(await read(office, page.path)).toContain(`\n${merged}\n`);
      expect(await conflicts(office, true)).toEqual([]);
    }

    // Edits to the same paragraph conflict. The page is the CKO's, who works from the desk and,
    // on the demo model, keeps what is there.
    await apart(desk, laptop, [
      [desk, page.path, 'Run the tests.', 'Run every test.'],
      [laptop, page.path, 'Run the tests.', 'Run the fast tests.'],
    ]);
    await vi.waitFor(
      async () => {
        await converge([desk, laptop]);
        for (const office of [desk, laptop]) {
          expect(await conflicts(office, true)).toEqual([
            expect.objectContaining({
              kind: 'page',
              page: page.id,
              status: 'resolved',
              resolution: expect.objectContaining({ by: '@cko', keep: 'current' }),
            }),
          ]);
        }
      },
      { timeout: 30_000, interval: 250 },
    );
    const kept = await pageBody(desk, page.id);
    expect([
      merged.replace('Run the tests.', 'Run every test.'),
      merged.replace('Run the tests.', 'Run the fast tests.'),
    ]).toContain(kept);
    for (const office of [desk, laptop]) {
      await company(office).wiki.flush();
      expect(await pageBody(office, page.id)).toBe(kept);
      expect(await read(office, page.path)).toContain(`\n${kept}\n`);
      expect(await counts(office)).toEqual({ open: 0, waitingForBoard: 0 });
      const { state } = company(office).runner;
      const cko = state.org.handles.cko as string;
      expect(conflictNoticesFor(state, cko)).toEqual([]);
      expect(state.rejected).toEqual([]);
    }
  });

  it('send each conflict to its owner, settle the Board’s from either office, and leave the rest to wait for the Board', {
    timeout: 90_000,
  }, async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    const page = (
      await api<DataResponse<PageDetail>>(desk, '/companies/acme/wiki', {
        title: 'Deploys',
        kind: 'faq',
        body: 'We deploy on Mondays.',
      })
    ).data;
    // The CTO hires a writer, so the writer's file is the CTO's.
    const at = company(desk);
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
      homeOffice: desk.daemon.office.keys.officeId,
      ids: systemIdSource,
    });
    if (!hire.ok) throw new Error(hire.reason);
    await at.ledger.append(hire.draft);
    await vi.waitFor(async () => expect(await read(desk, 'agents/writer.md')).toContain('docs'));
    await pair(desk, laptop);
    await converge([desk, laptop]);
    await company(laptop).wiki.flush();

    // Each office edits the same line of the writer's file, of company.yaml and of the page.
    await apart(desk, laptop, [
      [desk, 'agents/writer.md', 'You write the docs.', 'You write the docs, briefly.'],
      [laptop, 'agents/writer.md', 'You write the docs.', 'You write the docs, in full.'],
      [desk, 'company.yaml', 'max_active_agents: 4', 'max_active_agents: 3'],
      [laptop, 'company.yaml', 'max_active_agents: 4', 'max_active_agents: 5'],
      [desk, page.path, 'Mondays', 'Tuesdays'],
      [laptop, page.path, 'Mondays', 'Fridays'],
    ]);
    const byPath = (all: ConflictsView['conflicts']) =>
      [...all].sort((a, b) => (a.path < b.path ? -1 : 1));
    const { handles } = company(desk).runner.state.org;
    for (const office of [desk, laptop]) {
      expect(byPath(await conflicts(office))).toEqual([
        expect.objectContaining({
          path: 'agents/writer.md',
          owner: { id: handles.cto, handle: 'cto' },
          waitsForBoard: false,
        }),
        expect.objectContaining({ path: 'company.yaml', owner: null, waitsForBoard: true }),
        expect.objectContaining({
          path: page.path,
          owner: { id: handles.cko, handle: 'cko' },
          waitsForBoard: false,
        }),
      ]);
      expect(await counts(office)).toEqual({ open: 3, waitingForBoard: 1 });
      const { state } = company(office).runner;
      expect(conflictNoticesFor(state, handles.cto as string).map((n) => n.kind)).toEqual(['file']);
      expect(conflictNoticesFor(state, handles.cko as string).map((n) => n.kind)).toEqual(['page']);
    }

    // The Board, at the laptop, takes the change to company.yaml that lost, and writes the page's
    // two edits together. The desk writes both as soon as the resolutions reach it.
    const settle = async (path: string, body: Record<string, string>) => {
      const id = (await conflicts(laptop)).find((c) => c.path === path)?.id as string;
      const shown = await api<DataResponse<ConflictDetail>>(
        laptop,
        `/companies/acme/conflicts/${id}`,
      );
      await api(laptop, `/companies/acme/conflicts/${id}/resolve`, {
        against: shown.data.present,
        reason: 'Settled at the laptop',
        ...body,
      });
      return shown.data;
    };
    const yaml = await settle('company.yaml', { keep: 'proposed' });
    expect(yaml.proposedText).toContain('max_active_agents: 5');
    await settle(page.path, { keep: 'merged', content: 'We deploy on Tuesdays and Fridays.' });
    await expect
      .poll(() => read(desk, 'company.yaml'), { timeout: 15_000, interval: 100 })
      .toContain('max_active_agents: 5');
    await expect
      .poll(() => read(desk, page.path), { timeout: 15_000, interval: 100 })
      .toContain('\nWe deploy on Tuesdays and Fridays.\n');

    // Nobody settles the writer's file: a day on, it waits for the Board too.
    await converge([desk, laptop]);
    ahead += 24 * 60 * 60_000;
    for (const office of [desk, laptop]) {
      expect(await counts(office)).toEqual({ open: 1, waitingForBoard: 1 });
      expect(await conflicts(office)).toEqual([
        expect.objectContaining({ path: 'agents/writer.md', status: 'open', waitsForBoard: true }),
      ]);
      expect(
        byPath(await conflicts(office, true)).map((c) => [c.path, c.resolution?.keep]),
      ).toEqual([
        ['agents/writer.md', undefined],
        ['company.yaml', 'proposed'],
        [page.path, 'merged'],
      ]);
      expect(await read(office, 'company.yaml')).toContain('max_active_agents: 5');
      expect(company(office).definition.config.concurrency?.max_active_agents).toBe(5);
      expect(await pageBody(office, page.id)).toBe('We deploy on Tuesdays and Fridays.');
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });
});

describe('budgets between offices', () => {
  const budget = async (office: Office) =>
    (await api<DataResponse<BudgetView>>(office, '/companies/acme/budget')).data;
  const wake = (office: Office, handle: string) =>
    api(office, `/companies/acme/agents/${handle}/wake`, {});

  /** The tokens each office's model calls spent, from its entries. */
  async function spentBy(office: Office): Promise<Record<string, number>> {
    await company(office).runner.idle();
    const spent: Record<string, number> = {};
    for (const { event } of await company(office).store.readSince(0, 100_000)) {
      if (event.type !== EVENT_TYPES.modelCalled) continue;
      const { inputTokens, outputTokens } = event.payload as Record<string, number>;
      spent[event.office] = (spent[event.office] ?? 0) + (inputTokens ?? 0) + (outputTokens ?? 0);
    }
    return spent;
  }

  it("show what each office spent, and this office's share while another is apart", {
    timeout: 90_000,
  }, async () => {
    const desk = await open('Desk');
    const laptop = await open('Laptop');
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await api(desk, '/companies/acme/agents/cto/move', { office: 'Laptop' });
    await converge([desk, laptop]);
    await wake(desk, 'ceo');
    await wake(laptop, 'cto');
    await api(desk, '/companies/acme/budget', { scope: 'company', tokens: 1_000_000 });
    await converge([desk, laptop]);

    const deskId = desk.daemon.office.keys.officeId;
    const laptopId = laptop.daemon.office.keys.officeId;
    const spent = await spentBy(desk);
    const [atDesk, atLaptop] = [spent[deskId] ?? 0, spent[laptopId] ?? 0];
    expect(atDesk).toBeGreaterThan(0);
    expect(atLaptop).toBeGreaterThan(0);
    const together = (await budget(desk)).scopes[0];
    expect(together?.byOffice.map((o) => [o.name, o.spent]).sort()).toEqual([
      ['Desk', atDesk],
      ['Laptop', atLaptop],
    ]);
    expect(together?.apart).toBeNull();

    // Ten minutes without hearing from each other, each spends only its share: the laptop hosts
    // one of the company's agents.
    ahead += 10 * 60_000;
    const agents = Object.values(company(desk).runner.state.org.agents);
    const all = agents.filter((a) => a.status === 'active').length;
    expect(agents.filter((a) => a.homeOffice === laptopId).map((a) => a.handle)).toEqual(['cto']);
    const share = (weight: number, others: number) =>
      Math.floor((weight * (1_000_000 - others)) / all);
    expect((await budget(desk)).scopes[0]?.apart).toEqual({
      from: ['Laptop'],
      group: ['Desk'],
      share: share(all - 1, atLaptop),
      spent: atDesk,
      left: share(all - 1, atLaptop) - atDesk,
    });
    expect((await budget(laptop)).scopes[0]?.apart).toEqual({
      from: ['Desk'],
      group: ['Laptop'],
      share: share(1, atDesk),
      spent: atLaptop,
      left: share(1, atDesk) - atLaptop,
    });
    // Scopes without a cap have no share.
    expect((await budget(desk)).scopes.filter((s) => s.apart !== null).map((s) => s.name)).toEqual([
      'Acme',
    ]);

    await sync(desk);
    expect((await budget(desk)).scopes[0]?.apart).toBeNull();
  });

  /** Waits until an office has nothing running or queued and writes nothing more. */
  async function settle(office: Office): Promise<void> {
    let held = -1;
    for (;;) {
      await company(office).scheduler.idle();
      await company(office).runner.idle();
      const now = (await company(office).store.readSince(0, 100_000)).length;
      if (now === held) return;
      held = now;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** An agent messages another, as from a wake, which wakes the other on its budgets. */
  async function say(office: Office, from: string, to: string, body: string, hops: number) {
    const { org, messaging } = company(office).runner.state;
    const author = org.handles[from] as Actor;
    const drafted = draftMessage(org, messaging, { author, to, body, hops });
    if (!drafted.ok) throw new Error(drafted.reason);
    await company(office).ledger.append(drafted.draft);
  }

  /** The wakes an office ran for its agents. */
  async function wokeAt(office: Office): Promise<string[]> {
    await company(office).runner.idle();
    const { org } = company(office).runner.state;
    return (await company(office).store.readSince(0, 100_000))
      .map((s) => s.event)
      .filter(
        (e) => e.type === EVENT_TYPES.agentWoke && e.office === office.daemon.office.keys.officeId,
      )
      .map((e) => org.agents[e.actor]?.handle ?? e.actor);
  }

  it('stop each office at its share of a small budget while apart, and let the one with work left go on once back', {
    timeout: 120_000,
  }, async () => {
    const desk = await open('Desk', { agents: true });
    const laptop = await open('Laptop', { agents: true });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    // The CFO would be woken, whatever the budgets say, when spend crosses a threshold.
    await api(desk, '/companies/acme/agents/cfo/pause', { reason: 'Not needed here' });
    for (const agent of ['cto', 'eng-head', 'qa-head', 'docs-head', 'research-head']) {
      await api(desk, `/companies/acme/agents/${agent}/move`, { office: 'Laptop' });
    }
    const cap = 110_000;
    await api(desk, '/companies/acme/budget', { scope: 'company', tokens: cap, pauseAt: 0.9 });
    await converge([desk, laptop]);
    const pausesAt = Math.floor(cap * 0.9);
    const { agents } = company(desk).runner.state.org;
    const active = Object.values(agents).filter((a) => a.status === 'active');
    const laptopId = laptop.daemon.office.keys.officeId;
    expect(active.filter((a) => a.homeOffice === laptopId)).toHaveLength(5);
    expect(active).toHaveLength(11);

    // Apart for ten minutes, the desk's CEO and CISO talk until the desk has spent its six
    // elevenths; at the laptop, the CTO's thanks to the head of engineering, at the hop limit,
    // wakes it once.
    desk.link.cut();
    laptop.link.cut();
    ahead += 10 * 60_000;
    await say(desk, 'ceo', '@ciso', 'Can you review the access rules for the release?', 1);
    await say(laptop, 'cto', '@eng-head', 'Thanks for fixing the build.', 5);
    await Promise.all([settle(desk), settle(laptop)]);

    const atDesk = (await budget(desk)).scopes[0]?.apart;
    const atLaptop = (await budget(laptop)).scopes[0]?.apart;
    expect(atDesk).toMatchObject({ from: ['Laptop'], share: Math.floor((6 * pausesAt) / 11) });
    expect(atLaptop).toMatchObject({ from: ['Desk'], share: Math.floor((5 * pausesAt) / 11) });
    // A wake starts only with context_tokens of the share left, and stops before a call that
    // would go past it; only the last reply can.
    const contextTokens = 12_000;
    expect(atDesk?.left).toBeLessThan(contextTokens);
    expect(atDesk?.spent).toBeLessThanOrEqual((atDesk?.share ?? 0) + 500);
    expect(await wokeAt(laptop)).toEqual(['eng-head']);
    expect(atLaptop?.left).toBeGreaterThanOrEqual(contextTokens);
    const apart = await wokeAt(desk);
    expect(apart.length).toBeGreaterThan(0);
    expect(apart.length).toBeLessThan(5);

    // Back in touch, the desk spends what the laptop left, as far as the company's budget goes.
    desk.link.heal();
    laptop.link.heal();
    await converge([desk, laptop]);
    await vi.waitFor(
      async () => expect((await wokeAt(desk)).length).toBeGreaterThan(apart.length),
      {
        timeout: 30_000,
        interval: 250,
      },
    );
    await settle(desk);
    await converge([desk, laptop]);
    const together = (await budget(desk)).scopes[0];
    expect(together?.apart).toBeNull();
    expect(together?.spent).toBeLessThanOrEqual(pausesAt + 500);
    expect(together?.spent).toBeLessThan(cap);
    for (const office of [desk, laptop]) {
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });
});

const git = promisify(execFile);

/** A bare repository for offices to sync through, with what to set in each office's `mesh.relays`. */
async function bareRelay(): Promise<string> {
  const relay = join(root, 'relay.git');
  await git('git', ['init', '--bare', '--quiet', relay]);
  return relay;
}

/** Syncs each office in turn, `rounds` times over, as offices that only share a relay would. */
async function relayRounds(all: Office[], rounds = 2): Promise<void> {
  for (let round = 0; round < rounds; round++) for (const office of all) await sync(office);
  await Promise.all(all.map((office) => company(office).runner.idle()));
}

describe('offices with a git relay', () => {
  it('sync through it when they cannot reach each other, leaving only sealed files there', {
    timeout: 120_000,
  }, async () => {
    const relay = join(root, 'relay.git');
    await git('git', ['init', '--bare', '--quiet', relay]);
    const desk = await open('Desk', { relay });
    const laptop = await open('Laptop', { relay });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);

    // Never again in touch directly, they pass what they write through the relay.
    desk.link.cut();
    laptop.link.cut();
    await post(desk, '#company', 'The launch code is 4471');
    const synced = await sync(desk);
    expect(synced.offices.find((o) => o.name === 'Laptop')?.lastError).not.toBeNull();
    await sync(laptop);
    expect(await bodies(laptop)).toEqual(['The launch code is 4471']);
    await post(laptop, '#company', 'Noted, from the laptop');
    await sync(laptop);
    await sync(desk);
    expect(await bodies(desk)).toEqual(['The launch code is 4471', 'Noted, from the laptop']);
    expect(await entries(desk)).toEqual(await entries(laptop));
    for (const office of [desk, laptop]) {
      expect(company(office).runner.state.rejected).toEqual([]);
      const state = join(company(office).dir, '.directorate');
      expect((await stat(join(state, 'relay.json'))).isFile()).toBe(true);
      expect((await stat(join(state, 'relay.git'))).isDirectory()).toBe(true);
    }

    // The relay holds a ref for each office, and nothing it holds can be read without a key.
    const refs = await git('git', ['--git-dir', relay, 'for-each-ref', '--format=%(refname)']);
    const id = (office: Office) => office.daemon.office.keys.officeId;
    const companyId = company(desk).id;
    expect(refs.stdout.trim().split('\n').sort()).toEqual(
      [
        `refs/directorate/${companyId}/${id(desk)}`,
        `refs/directorate/${companyId}/${id(laptop)}`,
      ].sort(),
    );
    const everything = await git(
      'git',
      ['--git-dir', relay, 'cat-file', '--batch-all-objects', '--batch'],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    expect(everything.stdout).toContain('"sig"');
    // Spaces never appear in ids or ciphertext, so these could only be the messages themselves.
    expect(everything.stdout).not.toContain('launch code');
    expect(everything.stdout).not.toContain('from the laptop');

    // Each says how it syncs through the relay, and what each office has there. Rounds also run
    // on their own soon after a change, so what one round moved depends on when it ran.
    const view = async (office: Office) =>
      (await api<DataResponse<MeshView>>(office, '/companies/acme/mesh')).data.relay;
    const [deskBefore, laptopBefore] = [await view(desk), await view(laptop)];
    await post(laptop, '#company', 'One more');
    const pushed = await sync(laptop);
    expect(pushed.relay).toMatchObject({ url: relay, lastError: null, failures: 0 });
    expect(pushed.relay?.lastRound).not.toBeNull();
    expect(pushed.relay?.pushed).toBeGreaterThan(laptopBefore?.pushed ?? 0);
    const took = await sync(desk);
    expect(took.relay).toMatchObject({ lastError: null, failures: 0 });
    expect(took.relay?.took).toBeGreaterThan(deskBefore?.took ?? 0);
    expect(took.relay?.pushed).toBeGreaterThanOrEqual(1);
    expect((await bodies(desk)).at(-1)).toBe('One more');
    expect(took.relay?.offices.map((o) => [o.name, o.self]).sort()).toEqual([
      ['Desk', true],
      ['Laptop', false],
    ]);
    for (const files of took.relay?.offices ?? []) {
      expect(files.bundles).toBeGreaterThan(0);
      expect(files.newest).not.toBeNull();
      expect(files.stateAt).not.toBeNull();
    }

    // Without the relay, a round says why, and backs off until it is back.
    await rename(relay, `${relay}.away`);
    const failed = await sync(desk);
    expect(failed.relay).toMatchObject({ failures: 1, lastSynced: took.relay?.lastSynced });
    expect(failed.relay?.lastError).toMatch(/relay\.git|repository/i);
    expect(Date.parse(failed.relay?.nextAttempt ?? '')).toBeGreaterThan(
      Date.parse(failed.relay?.lastAttempt ?? ''),
    );
    await rename(`${relay}.away`, relay);
    expect((await sync(desk)).relay).toMatchObject({ failures: 0, lastError: null });
  });

  it('pass on company files and wiki pages through it', { timeout: 120_000 }, async () => {
    const relay = await bareRelay();
    const desk = await open('Desk', { relay });
    const laptop = await open('Laptop', { relay });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    desk.link.cut();
    laptop.link.cut();

    const titled = (await read(desk, 'charter.md')).replace(/^# .*$/m, '# The Acme charter');
    await write(desk, 'charter.md', titled);
    await company(desk).files.sync();
    const deploys = (
      await api<DataResponse<PageDetail>>(desk, '/companies/acme/wiki', {
        title: 'Deploys',
        kind: 'faq',
        body: 'We ship on Mondays.',
      })
    ).data;
    const oncall = (
      await api<DataResponse<PageDetail>>(laptop, '/companies/acme/wiki', {
        title: 'On call',
        kind: 'faq',
        body: 'Whoever shipped last.',
      })
    ).data;
    await relayRounds([desk, laptop]);

    const body = async (office: Office, id: string) =>
      (await api<DataResponse<PageDetail>>(office, `/companies/acme/wiki/${id}`)).data.body;
    for (const office of [desk, laptop]) {
      await company(office).files.sync();
      expect(await read(office, 'charter.md')).toBe(titled);
      expect(await body(office, deploys.id)).toBe('We ship on Mondays.');
      expect(await body(office, oncall.id)).toBe('Whoever shipped last.');
      expect(company(office).runner.state.rejected).toEqual([]);
    }
    expect(await entries(desk)).toEqual(await entries(laptop));
  });

  it('seal what they push to the offices still enrolled, so a revoked one cannot open it', {
    timeout: 120_000,
  }, async () => {
    const relay = await bareRelay();
    const desk = await open('Desk', { relay });
    const laptop = await open('Laptop', { relay });
    const server = await open('Server', { relay });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await pair(desk, server);
    await converge([desk, laptop, server]);
    for (const office of [desk, laptop, server]) office.link.cut();

    // The server hears of the revocation through the relay, then of what the desk writes after.
    await revoke(desk, laptop);
    await relayRounds([desk, server]);
    await post(desk, '#company', 'The launch code is 4471');
    await relayRounds([desk, server, laptop]);
    expect(await bodies(server)).toEqual(['The launch code is 4471']);
    expect(await bodies(laptop)).toEqual([]);

    // Every bundle on the relay that holds the message opens for the server but not the laptop.
    const id = (office: Office) => office.daemon.office.keys.officeId;
    const companyId = company(desk).id;
    const reader = new GitRelay({
      url: relay,
      dir: join(root, 'inspect', 'relay.git'),
      company: companyId,
      office: id(server),
      identity: { name: 'Inspector', email: 'inspector@offices.directorate.local' },
    });
    const publicKeyFor = (office: string) =>
      [desk, laptop, server].find((o) => id(o) === office)?.daemon.office.keys.publicKey;
    let holding = 0;
    for (const [office, names] of await reader.fetch()) {
      for (const name of names.filter((n) => n.startsWith('bundles/'))) {
        const text = (await reader.read(office, name)) as string;
        expect(text).not.toContain('launch code');
        const as = (who: Office) =>
          openRelayFile(text, {
            company: companyId,
            office,
            name,
            self: id(who),
            box: who.daemon.office.boxKeys,
            publicKeyFor,
          });
        const opened = as(server);
        if (!opened.ok || !JSON.stringify(opened.payload).includes('4471')) continue;
        holding++;
        expect(as(laptop)).toMatchObject({ ok: false, failure: 'not-sealed' });
      }
    }
    expect(holding).toBeGreaterThan(0);
  });

  it('take back their own entries from it after a restore, before they write again', {
    timeout: 120_000,
  }, async () => {
    const relay = await bareRelay();
    const desk = await open('Desk', { relay });
    const laptop = await open('Laptop', { relay });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    const laptopId = laptop.daemon.office.keys.officeId;
    const head = () => company(laptop).ledger.frontier().get(laptopId)?.officeSeq ?? 0;
    const backup = join(root, 'laptop-backup');
    await restart(laptop, () => cp(laptop.home, backup, { recursive: true }));

    // Out of reach of the desk, the laptop writes on, and only the relay has what it wrote.
    desk.link.cut();
    laptop.link.cut();
    await post(laptop, '#company', 'After the backup');
    await sync(laptop);
    const wrote = head();

    // Restored from the backup, it takes those entries back from the relay before it writes.
    await restart(laptop, async () => {
      await rm(laptop.home, { recursive: true, force: true, maxRetries: 3 });
      await cp(backup, laptop.home, { recursive: true });
    });
    expect(head()).toBe(wrote);
    await post(laptop, '#company', 'After the restore');
    await relayRounds([laptop, desk]);
    expect(await bodies(desk)).toEqual(['After the backup', 'After the restore']);
    expect(await company(desk).ledger.forks()).toEqual(new Map());
    expect(company(desk).runner.state.rejected).toEqual([]);
  });

  it('compact their refs as they go, and still give each other everything', {
    timeout: 180_000,
  }, async () => {
    const relay = await bareRelay();
    const desk = await open('Desk', { relay, compactAt: 3 });
    const laptop = await open('Laptop', { relay, compactAt: 3 });
    await api(desk, '/companies', { name: 'Acme' });
    await pair(desk, laptop);
    await converge([desk, laptop]);
    desk.link.cut();
    laptop.link.cut();
    const said: string[] = [];
    for (let n = 0; n < 6; n++) {
      said.push(`Note ${n}`);
      await post(desk, '#company', `Note ${n}`);
      await relayRounds([desk, laptop], 1);
    }
    await relayRounds([desk, laptop]);
    expect(await bodies(laptop)).toEqual(said);

    const view = (await sync(desk)).relay;
    expect(view?.dropped).toBeGreaterThanOrEqual(3);
    expect(view?.lastCompacted).not.toBeNull();
    expect(view?.offices.find((o) => o.self)?.bundles).toBeLessThan(6);
    const ref = `refs/directorate/${company(desk).id}/${desk.daemon.office.keys.officeId}`;
    const commits = await git('git', ['--git-dir', relay, 'rev-list', '--count', ref]);
    expect(Number(commits.stdout)).toBeLessThan(6);

    // What either writes after still reaches the other.
    await post(laptop, '#company', 'Still here');
    await relayRounds([laptop, desk]);
    expect(await bodies(desk)).toEqual([...said, 'Still here']);
    expect(await entries(desk)).toEqual(await entries(laptop));
    for (const office of [desk, laptop]) {
      expect(company(office).runner.state.rejected).toEqual([]);
    }
  });
});

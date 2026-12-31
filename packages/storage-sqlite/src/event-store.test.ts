import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Ledger, MemoryEventStore, VirtualClock } from '@directorate/core';
import {
  buildChain,
  describeEventStoreContract,
  staticTrust,
  TEST_COMPANY,
  testOfficeKeys,
} from '@directorate/core/testing';
import BetterSqlite3 from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS, migrate, openDatabase, SchemaVersionError } from './database.js';
import { SqliteEventStore } from './event-store.js';

const dir = mkdtempSync(join(tmpdir(), 'directorate-sqlite-'));
let files = 0;
const nextFile = () => join(dir, `office-${++files}`, 'state.db');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describeEventStoreContract('sqlite in memory', () => SqliteEventStore.open(':memory:'));
describeEventStoreContract('sqlite file', () => SqliteEventStore.open(nextFile()));

describe('SqliteEventStore', () => {
  const A = testOfficeKeys(1);
  const B = testOfficeKeys(2);

  it('keeps entries across reopen', async () => {
    const file = nextFile();
    const chain = buildChain(A, 3);
    const store = SqliteEventStore.open(file);
    await store.append(chain);
    await store.close();

    const reopened = SqliteEventStore.open(file);
    try {
      expect(await reopened.count()).toBe(3);
      expect(await reopened.readOrdered(null, 10)).toEqual(chain);
      expect((await reopened.frontier()).get(A.officeId)?.id).toBe(chain[2]?.id);
      const result = await reopened.append(buildChain(A, 1, { after: chain[2] }));
      expect(result.appended).toHaveLength(1);
      expect((await reopened.readSince(3, 10)).map((s) => s.localSeq)).toEqual([4]);
    } finally {
      await reopened.close();
    }
  });

  it('leaves a shared database open when it does not own it', async () => {
    const db = openDatabase(':memory:');
    const store = new SqliteEventStore(db, { ownsDatabase: false });
    await store.close();
    expect(db.open).toBe(true);
    db.close();
  });

  it('continues a ledger after the office restarts', async () => {
    const file = nextFile();
    const clock = new VirtualClock();
    const open = async () =>
      Ledger.open({
        company: TEST_COMPANY,
        keys: A,
        store: SqliteEventStore.open(file),
        clock,
        trust: staticTrust(A, B),
      });

    const first = await open();
    await first.ingest(buildChain(B, 2));
    const [a1] = await first.append({ type: 'test.happened', actor: 'system', payload: {} });
    await first.store.close();

    const second = await open();
    try {
      const [a2] = await second.append({ type: 'test.happened', actor: 'system', payload: {} });
      expect(a1?.parents).toHaveLength(1);
      expect(a2).toMatchObject({ officeSeq: 2, parents: [a1?.id] });
      // Replicate to an in-memory office and get the same global order.
      const memory = await Ledger.open({
        company: TEST_COMPANY,
        keys: testOfficeKeys(3),
        store: new MemoryEventStore(),
        clock,
        trust: staticTrust(A, B),
      });
      const all = (await second.store.readSince(0, 100)).map((s) => s.event);
      expect((await memory.ingest(all.reverse())).accepted).toHaveLength(4);
      expect(await memory.store.readOrdered(null, 100)).toEqual(
        await second.store.readOrdered(null, 100),
      );
    } finally {
      await second.store.close();
    }
  });
});

describe('migrate', () => {
  it('is idempotent', () => {
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db)).toBe(MIGRATIONS.length);
      expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    } finally {
      db.close();
    }
  });

  it('keeps a company’s entries when it adds evidence beside the chain', async () => {
    const file = nextFile();
    const chain = buildChain(testOfficeKeys(1), 3);
    mkdirSync(dirname(file), { recursive: true });
    const raw = new BetterSqlite3(file);
    raw.exec(MIGRATIONS[0] as string);
    raw.pragma('user_version = 1');
    const insert = raw.prepare(
      'INSERT INTO events (id, office, office_seq, hlc, type, subject, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const e of chain) {
      insert.run(e.id, e.office, e.officeSeq, e.hlc, e.type, e.subject, JSON.stringify(e));
    }
    raw.close();

    const store = SqliteEventStore.open(file);
    try {
      expect(await store.readOrdered(null, 10)).toEqual(chain);
      expect((await store.readSince(0, 10)).map((s) => s.localSeq)).toEqual([1, 2, 3]);
      const branch = buildChain(testOfficeKeys(1), 1, { after: chain[0], startMs: 1 });
      await store.appendEvidence(branch);
      expect((await store.readSince(3, 10)).map((s) => s.localSeq)).toEqual([4]);
      expect([...(await store.forks()).values()]).toEqual([{ forkedAt: 2, highest: 3 }]);
    } finally {
      await store.close();
    }
  });

  it('refuses a database from a newer build', () => {
    const file = nextFile();
    openDatabase(file).close();
    const raw = new BetterSqlite3(file);
    raw.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    raw.close();
    expect(() => openDatabase(file)).toThrow(SchemaVersionError);
  });
});

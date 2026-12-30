import {
  type AppendResult,
  type EventStore,
  EventStoreConflictError,
  type OfficeHead,
  type OrderCursor,
  type StoredEvent,
} from '@directorate/core';
import type { SignedEvent } from '@directorate/shared';
import type BetterSqlite3 from 'better-sqlite3';
import { type Database, migrate, openDatabase } from './database.js';

interface EventRow {
  local_seq: number;
  body: string;
}

interface HeadRow {
  office: string;
  office_seq: number;
  id: string;
  hlc: string;
}

export interface SqliteEventStoreOptions {
  /** Close the database when the store is closed. Default true. */
  ownsDatabase?: boolean;
}

/**
 * `EventStore` on SQLite: one database per company per office. Entries are stored verbatim as JSON
 * with indexed columns for the orders the ledger and projections read in.
 */
export class SqliteEventStore implements EventStore {
  readonly #db: Database;
  readonly #ownsDatabase: boolean;
  readonly #exists: BetterSqlite3.Statement<[string], number>;
  readonly #headSeq: BetterSqlite3.Statement<[string], number | null>;
  readonly #insert: BetterSqlite3.Statement<
    [string, string, number, string, string, string | null, string]
  >;
  readonly #get: BetterSqlite3.Statement<[string], string>;
  readonly #getMany: BetterSqlite3.Statement<[string], string>;
  readonly #frontier: BetterSqlite3.Statement<[], HeadRow>;
  readonly #readOffice: BetterSqlite3.Statement<[string, number, number], string>;
  readonly #readSince: BetterSqlite3.Statement<[number, number], EventRow>;
  readonly #readOrderedFirst: BetterSqlite3.Statement<[number], string>;
  readonly #readOrderedAfter: BetterSqlite3.Statement<[string, string, number, number], string>;
  readonly #count: BetterSqlite3.Statement<[], number>;
  readonly #appendTx: (events: readonly SignedEvent[]) => AppendResult;

  /** Opens a database file (or `:memory:`) owned by the store. */
  static open(path: string): SqliteEventStore {
    return new SqliteEventStore(openDatabase(path));
  }

  constructor(db: Database, options: SqliteEventStoreOptions = {}) {
    migrate(db);
    this.#db = db;
    this.#ownsDatabase = options.ownsDatabase ?? true;
    this.#exists = db.prepare<[string], number>('SELECT 1 FROM events WHERE id = ?').pluck();
    this.#headSeq = db
      .prepare<[string], number | null>('SELECT MAX(office_seq) FROM events WHERE office = ?')
      .pluck();
    this.#insert = db.prepare(
      'INSERT INTO events (id, office, office_seq, hlc, type, subject, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.#get = db.prepare<[string], string>('SELECT body FROM events WHERE id = ?').pluck();
    this.#getMany = db
      .prepare<[string], string>(
        'SELECT body FROM events WHERE id IN (SELECT value FROM json_each(?))',
      )
      .pluck();
    this.#frontier = db.prepare<[], HeadRow>(
      `SELECT e.office, e.office_seq, e.id, e.hlc
         FROM events e
         JOIN (SELECT office, MAX(office_seq) AS seq FROM events GROUP BY office) h
           ON e.office = h.office AND e.office_seq = h.seq
        ORDER BY e.office`,
    );
    this.#readOffice = db
      .prepare<[string, number, number], string>(
        'SELECT body FROM events WHERE office = ? AND office_seq > ? ORDER BY office_seq LIMIT ?',
      )
      .pluck();
    this.#readSince = db.prepare<[number, number], EventRow>(
      'SELECT local_seq, body FROM events WHERE local_seq > ? ORDER BY local_seq LIMIT ?',
    );
    this.#readOrderedFirst = db
      .prepare<[number], string>('SELECT body FROM events ORDER BY hlc, office, office_seq LIMIT ?')
      .pluck();
    this.#readOrderedAfter = db
      .prepare<[string, string, number, number], string>(
        `SELECT body FROM events
          WHERE (hlc, office, office_seq) > (?, ?, ?)
          ORDER BY hlc, office, office_seq LIMIT ?`,
      )
      .pluck();
    this.#count = db.prepare<[], number>('SELECT COUNT(*) FROM events').pluck();
    this.#appendTx = db.transaction((events: readonly SignedEvent[]) =>
      this.#appendInTransaction(events),
    );
  }

  async append(events: readonly SignedEvent[]): Promise<AppendResult> {
    return this.#appendTx(events);
  }

  async get(id: string): Promise<SignedEvent | undefined> {
    const body = this.#get.get(id);
    return body === undefined ? undefined : parse(body);
  }

  async getMany(ids: readonly string[]): Promise<Map<string, SignedEvent>> {
    const byId = new Map<string, SignedEvent>();
    if (ids.length === 0) return byId;
    for (const body of this.#getMany.all(JSON.stringify(ids))) {
      const event = parse(body);
      byId.set(event.id, event);
    }
    const found = new Map<string, SignedEvent>();
    for (const id of ids) {
      const event = byId.get(id);
      if (event) found.set(id, event);
    }
    return found;
  }

  async frontier(): Promise<Map<string, OfficeHead>> {
    return new Map(
      this.#frontier
        .all()
        .map((row) => [row.office, { officeSeq: row.office_seq, id: row.id, hlc: row.hlc }]),
    );
  }

  async readOffice(office: string, afterSeq: number, limit: number): Promise<SignedEvent[]> {
    return this.#readOffice.all(office, afterSeq, limit).map(parse);
  }

  async readSince(afterLocalSeq: number, limit: number): Promise<StoredEvent[]> {
    return this.#readSince
      .all(afterLocalSeq, limit)
      .map((row) => ({ localSeq: row.local_seq, event: parse(row.body) }));
  }

  async readOrdered(after: OrderCursor | null, limit: number): Promise<SignedEvent[]> {
    const rows = after
      ? this.#readOrderedAfter.all(after.hlc, after.office, after.officeSeq, limit)
      : this.#readOrderedFirst.all(limit);
    return rows.map(parse);
  }

  async count(): Promise<number> {
    return this.#count.get() ?? 0;
  }

  async close(): Promise<void> {
    if (this.#ownsDatabase && this.#db.open) this.#db.close();
  }

  #appendInTransaction(events: readonly SignedEvent[]): AppendResult {
    const appended: SignedEvent[] = [];
    const duplicates: string[] = [];
    for (const event of events) {
      if (this.#exists.get(event.id) !== undefined) {
        duplicates.push(event.id);
        continue;
      }
      const headSeq = this.#headSeq.get(event.office) ?? 0;
      if (event.officeSeq <= headSeq) {
        throw new EventStoreConflictError('equivocation', event.office, event.officeSeq);
      }
      if (event.officeSeq > headSeq + 1) {
        throw new EventStoreConflictError('gap', event.office, event.officeSeq);
      }
      this.#insert.run(
        event.id,
        event.office,
        event.officeSeq,
        event.hlc,
        event.type,
        event.subject,
        JSON.stringify(event),
      );
      appended.push(event);
    }
    return { appended, duplicates };
  }
}

function parse(body: string): SignedEvent {
  return JSON.parse(body) as SignedEvent;
}

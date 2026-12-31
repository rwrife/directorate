import {
  type AppendResult,
  type EventStore,
  EventStoreConflictError,
  type ForkInfo,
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

interface ForkRow {
  office: string;
  forked_at: number;
  highest: number;
}

interface BranchQuery {
  office: string;
  seq: number;
  id: string | null;
  limit: number;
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
    [string, string, number, string, string, string | null, string, number]
  >;
  readonly #forks: BetterSqlite3.Statement<[], ForkRow>;
  readonly #readBranches: BetterSqlite3.Statement<[BranchQuery], string>;
  readonly #get: BetterSqlite3.Statement<[string], string>;
  readonly #getMany: BetterSqlite3.Statement<[string], string>;
  readonly #frontier: BetterSqlite3.Statement<[], HeadRow>;
  readonly #readOffice: BetterSqlite3.Statement<[string, number, number], string>;
  readonly #readSince: BetterSqlite3.Statement<[number, number], EventRow>;
  readonly #readOrderedFirst: BetterSqlite3.Statement<[number], string>;
  readonly #readOrderedAfter: BetterSqlite3.Statement<
    [string, string, number, string, number],
    string
  >;
  readonly #count: BetterSqlite3.Statement<[], number>;
  readonly #appendTx: (events: readonly SignedEvent[]) => AppendResult;
  readonly #appendEvidenceTx: (events: readonly SignedEvent[]) => AppendResult;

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
      .prepare<[string], number | null>(
        'SELECT MAX(office_seq) FROM events WHERE office = ? AND evidence = 0',
      )
      .pluck();
    this.#insert = db.prepare(
      'INSERT INTO events (id, office, office_seq, hlc, type, subject, body, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.#forks = db.prepare<[], ForkRow>(
      `SELECT office, MIN(office_seq) AS forked_at, MAX(office_seq) AS highest
         FROM events WHERE evidence = 1 GROUP BY office ORDER BY office`,
    );
    // Each branch read uses its own partial index; `>=` keeps the sequence number a range scan.
    const branch = (evidence: 0 | 1) =>
      `SELECT office_seq, id, body FROM events
        WHERE evidence = ${evidence} AND office = @office AND office_seq >= @seq
          AND (office_seq > @seq OR id > @id)
        ORDER BY office_seq, id LIMIT @limit`;
    this.#readBranches = db
      .prepare<[BranchQuery], string>(
        `SELECT body FROM (SELECT * FROM (${branch(0)}) UNION ALL SELECT * FROM (${branch(1)}))
          ORDER BY office_seq, id LIMIT @limit`,
      )
      .pluck();
    this.#get = db.prepare<[string], string>('SELECT body FROM events WHERE id = ?').pluck();
    this.#getMany = db
      .prepare<[string], string>(
        'SELECT body FROM events WHERE id IN (SELECT value FROM json_each(?))',
      )
      .pluck();
    this.#frontier = db.prepare<[], HeadRow>(
      `SELECT e.office, e.office_seq, e.id, e.hlc
         FROM events e
         JOIN (SELECT office, MAX(office_seq) AS seq FROM events WHERE evidence = 0 GROUP BY office) h
           ON e.office = h.office AND e.office_seq = h.seq AND e.evidence = 0
        ORDER BY e.office`,
    );
    this.#readOffice = db
      .prepare<[string, number, number], string>(
        'SELECT body FROM events WHERE office = ? AND office_seq > ? AND evidence = 0 ORDER BY office_seq LIMIT ?',
      )
      .pluck();
    this.#readSince = db.prepare<[number, number], EventRow>(
      'SELECT local_seq, body FROM events WHERE local_seq > ? ORDER BY local_seq LIMIT ?',
    );
    this.#readOrderedFirst = db
      .prepare<[number], string>(
        'SELECT body FROM events ORDER BY hlc, office, office_seq, id LIMIT ?',
      )
      .pluck();
    this.#readOrderedAfter = db
      .prepare<[string, string, number, string, number], string>(
        `SELECT body FROM events
          WHERE (hlc, office, office_seq, id) > (?, ?, ?, ?)
          ORDER BY hlc, office, office_seq, id LIMIT ?`,
      )
      .pluck();
    this.#count = db.prepare<[], number>('SELECT COUNT(*) FROM events').pluck();
    this.#appendTx = db.transaction((events: readonly SignedEvent[]) =>
      this.#appendInTransaction(events),
    );
    this.#appendEvidenceTx = db.transaction((events: readonly SignedEvent[]) =>
      this.#insertAll(events, 1),
    );
  }

  async append(events: readonly SignedEvent[]): Promise<AppendResult> {
    return this.#appendTx(events);
  }

  async appendEvidence(events: readonly SignedEvent[]): Promise<AppendResult> {
    return this.#appendEvidenceTx(events);
  }

  async forks(): Promise<Map<string, ForkInfo>> {
    return new Map(
      this.#forks.all().map((row) => {
        const head = this.#headSeq.get(row.office) ?? 0;
        return [row.office, { forkedAt: row.forked_at, highest: Math.max(head, row.highest) }];
      }),
    );
  }

  async readBranches(
    office: string,
    afterSeq: number,
    limit: number,
    afterId?: string,
  ): Promise<SignedEvent[]> {
    return this.#readBranches.all({ office, seq: afterSeq, id: afterId ?? null, limit }).map(parse);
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
      ? this.#readOrderedAfter.all(after.hlc, after.office, after.officeSeq, after.id, limit)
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
      this.#insertRow(event, 0);
      appended.push(event);
    }
    return { appended, duplicates };
  }

  #insertAll(events: readonly SignedEvent[], evidence: 0 | 1): AppendResult {
    const appended: SignedEvent[] = [];
    const duplicates: string[] = [];
    for (const event of events) {
      if (this.#exists.get(event.id) !== undefined) {
        duplicates.push(event.id);
        continue;
      }
      this.#insertRow(event, evidence);
      appended.push(event);
    }
    return { appended, duplicates };
  }

  #insertRow(event: SignedEvent, evidence: 0 | 1): void {
    this.#insert.run(
      event.id,
      event.office,
      event.officeSeq,
      event.hlc,
      event.type,
      event.subject,
      JSON.stringify(event),
      evidence,
    );
  }
}

function parse(body: string): SignedEvent {
  return JSON.parse(body) as SignedEvent;
}

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

export type Database = BetterSqlite3.Database;

/**
 * Schema migrations, applied in order and tracked with `PRAGMA user_version`. Append new entries;
 * never edit a released one.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE events (
    local_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
    id         TEXT    NOT NULL UNIQUE,
    office     TEXT    NOT NULL,
    office_seq INTEGER NOT NULL,
    hlc        TEXT    NOT NULL,
    type       TEXT    NOT NULL,
    subject    TEXT,
    body       TEXT    NOT NULL,
    UNIQUE (office, office_seq)
  ) STRICT;
  CREATE INDEX events_order ON events (hlc, office, office_seq);
  CREATE INDEX events_type ON events (type);
  CREATE INDEX events_subject ON events (subject) WHERE subject IS NOT NULL;
  `,
  // Entries beside a forked office's chain are kept as evidence (ADR-0030), so one sequence number
  // may hold more than one entry, but only one on the chain.
  `
  CREATE TABLE events_v2 (
    local_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
    id         TEXT    NOT NULL UNIQUE,
    office     TEXT    NOT NULL,
    office_seq INTEGER NOT NULL,
    hlc        TEXT    NOT NULL,
    type       TEXT    NOT NULL,
    subject    TEXT,
    body       TEXT    NOT NULL,
    evidence   INTEGER NOT NULL DEFAULT 0 CHECK (evidence IN (0, 1))
  ) STRICT;
  INSERT INTO events_v2 (local_seq, id, office, office_seq, hlc, type, subject, body)
    SELECT local_seq, id, office, office_seq, hlc, type, subject, body FROM events;
  DROP TABLE events;
  ALTER TABLE events_v2 RENAME TO events;
  CREATE UNIQUE INDEX events_chain ON events (office, office_seq) WHERE evidence = 0;
  CREATE INDEX events_evidence ON events (office, office_seq, id) WHERE evidence = 1;
  CREATE INDEX events_order ON events (hlc, office, office_seq, id);
  CREATE INDEX events_type ON events (type);
  CREATE INDEX events_subject ON events (subject) WHERE subject IS NOT NULL;
  `,
];

export class SchemaVersionError extends Error {
  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(`Database schema version ${found} is newer than this build supports (${supported})`);
    this.name = 'SchemaVersionError';
  }
}

/** Brings the schema up to date. Safe to call on every open. Returns the schema version. */
export function migrate(db: Database): number {
  const target = MIGRATIONS.length;
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > target) throw new SchemaVersionError(current, target);
  if (current === target) return target;
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(current)) db.exec(sql);
    db.pragma(`user_version = ${target}`);
  })();
  return target;
}

/**
 * Opens (creating if needed) a database file with Directorate's settings and an up-to-date schema.
 * Use `:memory:` for a throwaway database.
 */
export function openDatabase(path: string): Database {
  if (path !== ':memory:' && path !== '') mkdirSync(dirname(path), { recursive: true });
  const db = new BetterSqlite3(path);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

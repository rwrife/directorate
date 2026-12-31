import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { VectorStore } from '@directorate/core';
import BetterSqlite3 from 'better-sqlite3';

/** Bumped when the table changes; an older file is emptied and rebuilt, as it is only a cache. */
const SCHEMA_VERSION = 1;

/**
 * Embedding vectors in a SQLite file of their own, `.directorate/embeddings.db` (ADR-0026), each a
 * little-endian float32 blob keyed by embedding model and text hash. Semantic search scans them
 * exactly in core; this only keeps them across restarts.
 */
export class SqliteVectorStore implements VectorStore {
  readonly #db: BetterSqlite3.Database;
  readonly #load: BetterSqlite3.Statement<[string], { hash: string; vector: Buffer }>;
  readonly #put: BetterSqlite3.Statement<[string, string, Buffer]>;
  readonly #hashes: BetterSqlite3.Statement<[string], { hash: string }>;
  readonly #delete: BetterSqlite3.Statement<[string, string]>;

  /** Opens (creating if needed) a store file; `:memory:` for a throwaway one. */
  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new BetterSqlite3(path);
    try {
      this.#db.pragma('journal_mode = WAL');
      this.#db.pragma('synchronous = NORMAL');
      this.#db.pragma('busy_timeout = 5000');
      const version = this.#db.pragma('user_version', { simple: true }) as number;
      if (version !== SCHEMA_VERSION) {
        this.#db.exec(`
          DROP TABLE IF EXISTS vectors;
          CREATE TABLE vectors (
            model  TEXT NOT NULL,
            hash   TEXT NOT NULL,
            vector BLOB NOT NULL,
            PRIMARY KEY (model, hash)
          ) STRICT, WITHOUT ROWID;
        `);
        this.#db.pragma(`user_version = ${SCHEMA_VERSION}`);
      }
    } catch (error) {
      this.#db.close();
      throw error;
    }
    this.#load = this.#db.prepare('SELECT hash, vector FROM vectors WHERE model = ?');
    this.#put = this.#db.prepare(
      'INSERT OR REPLACE INTO vectors (model, hash, vector) VALUES (?, ?, ?)',
    );
    this.#hashes = this.#db.prepare('SELECT hash FROM vectors WHERE model = ?');
    this.#delete = this.#db.prepare('DELETE FROM vectors WHERE model = ? AND hash = ?');
  }

  load(model: string): Map<string, Float32Array> {
    const vectors = new Map<string, Float32Array>();
    for (const { hash, vector } of this.#load.iterate(model)) {
      // Copied into an aligned buffer of its own: SQLite's may be shared or unaligned.
      const bytes = new Uint8Array(vector.byteLength);
      bytes.set(vector);
      vectors.set(hash, new Float32Array(bytes.buffer));
    }
    return vectors;
  }

  put(model: string, vectors: ReadonlyMap<string, Float32Array>): void {
    this.#db.transaction(() => {
      for (const [hash, vector] of vectors) {
        this.#put.run(
          model,
          hash,
          Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
        );
      }
    })();
  }

  prune(model: string, keep: ReadonlySet<string>): void {
    const gone = this.#hashes
      .all(model)
      .map((row) => row.hash)
      .filter((hash) => !keep.has(hash));
    if (gone.length === 0) return;
    this.#db.transaction(() => {
      for (const hash of gone) this.#delete.run(model, hash);
    })();
  }

  close(): void {
    this.#db.close();
  }
}

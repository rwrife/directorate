import type { IndexedText, TextIndex } from '@directorate/core';
import BetterSqlite3 from 'better-sqlite3';

const TOKENIZER = 'porter unicode61 remove_diacritics 2';

/**
 * A text index in an in-memory SQLite FTS5 table with the Porter stemmer (ADR-0026). FTS5 only
 * finds documents and counts terms, through `fts5vocab`; ranking happens in core over what a
 * viewer may see, so FTS5's table-wide BM25 is never used. Rebuilt whenever a company opens.
 */
export class SqliteTextIndex implements TextIndex {
  readonly #db: BetterSqlite3.Database;
  readonly #rowids = new Map<string, number>();
  readonly #ids = new Map<number, string>();
  readonly #lengths = new Map<string, number>();
  readonly #insert: BetterSqlite3.Statement<[string]>;
  readonly #delete: BetterSqlite3.Statement<[number]>;
  readonly #postings: BetterSqlite3.Statement<[string], { doc: number; n: number }>;
  readonly #scratch: BetterSqlite3.Statement<[string]>;
  readonly #clearScratch: BetterSqlite3.Statement<[]>;
  readonly #scratchTerms: BetterSqlite3.Statement<[], { term: string; cnt: number }>;

  constructor() {
    this.#db = new BetterSqlite3(':memory:');
    this.#db.exec(`
      CREATE VIRTUAL TABLE docs USING fts5(body, tokenize = '${TOKENIZER}');
      CREATE VIRTUAL TABLE doc_terms USING fts5vocab(docs, instance);
      CREATE VIRTUAL TABLE scratch USING fts5(body, tokenize = '${TOKENIZER}');
      CREATE VIRTUAL TABLE scratch_terms USING fts5vocab(scratch, row);
    `);
    this.#insert = this.#db.prepare('INSERT INTO docs (body) VALUES (?)');
    this.#delete = this.#db.prepare('DELETE FROM docs WHERE rowid = ?');
    this.#postings = this.#db.prepare(
      'SELECT doc, COUNT(*) AS n FROM doc_terms WHERE term = ? GROUP BY doc',
    );
    this.#scratch = this.#db.prepare('INSERT INTO scratch (body) VALUES (?)');
    this.#clearScratch = this.#db.prepare('DELETE FROM scratch');
    this.#scratchTerms = this.#db.prepare('SELECT term, cnt FROM scratch_terms');
  }

  put(documents: readonly IndexedText[]): void {
    this.#db.transaction(() => {
      for (const { id, text } of documents) {
        this.#drop(id);
        const rowid = Number(this.#insert.run(text).lastInsertRowid);
        this.#rowids.set(id, rowid);
        this.#ids.set(rowid, id);
        this.#lengths.set(
          id,
          this.#analyze(text).reduce((sum, t) => sum + t.cnt, 0),
        );
      }
    })();
  }

  remove(ids: readonly string[]): void {
    this.#db.transaction(() => {
      for (const id of ids) this.#drop(id);
    })();
  }

  terms(query: string): string[] {
    return this.#analyze(query).map((t) => t.term);
  }

  postings(term: string): ReadonlyMap<string, number> {
    const result = new Map<string, number>();
    for (const { doc, n } of this.#postings.all(term)) {
      const id = this.#ids.get(doc);
      if (id !== undefined) result.set(id, n);
    }
    return result;
  }

  length(id: string): number {
    return this.#lengths.get(id) ?? 0;
  }

  size(): number {
    return this.#rowids.size;
  }

  close(): void {
    if (this.#db.open) this.#db.close();
    this.#rowids.clear();
    this.#ids.clear();
    this.#lengths.clear();
  }

  #drop(id: string): void {
    const rowid = this.#rowids.get(id);
    if (rowid === undefined) return;
    this.#delete.run(rowid);
    this.#rowids.delete(id);
    this.#ids.delete(rowid);
    this.#lengths.delete(id);
  }

  /** The distinct terms of some text and how often each occurs, as FTS5 tokenizes them. */
  #analyze(text: string): { term: string; cnt: number }[] {
    return this.#db.transaction(() => {
      this.#clearScratch.run();
      this.#scratch.run(text);
      const terms = this.#scratchTerms.all();
      this.#clearScratch.run();
      return terms;
    })();
  }
}

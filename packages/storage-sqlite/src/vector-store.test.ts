import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteVectorStore } from './vector-store.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'directorate-vectors-'));
  dirs.push(dir);
  return join(dir, 'nested', 'embeddings.db');
};

describe('SqliteVectorStore', () => {
  it('keeps vectors across restarts, by model and text hash', () => {
    const path = tempFile();
    const store = new SqliteVectorStore(path);
    store.put(
      'local/nomic',
      new Map([
        ['h1', Float32Array.of(0.5, -1.25, 3)],
        ['h2', Float32Array.of(1, 2, 3)],
      ]),
    );
    store.put('local/other', new Map([['h1', Float32Array.of(7)]]));
    store.close();

    const reopened = new SqliteVectorStore(path);
    const vectors = reopened.load('local/nomic');
    expect([...vectors.keys()].sort()).toEqual(['h1', 'h2']);
    expect([...(vectors.get('h1') ?? [])]).toEqual([0.5, -1.25, 3]);
    expect([...(reopened.load('local/other').get('h1') ?? [])]).toEqual([7]);
    reopened.close();
  });

  it('replaces a vector put again and prunes only the model named', () => {
    const store = new SqliteVectorStore();
    store.put(
      'm/a',
      new Map([
        ['h1', Float32Array.of(1)],
        ['h2', Float32Array.of(2)],
      ]),
    );
    store.put('m/a', new Map([['h1', Float32Array.of(5)]]));
    store.put('m/b', new Map([['h1', Float32Array.of(1)]]));
    store.prune('m/a', new Set(['h1']));
    expect([...store.load('m/a').entries()].map(([h, v]) => [h, [...v]])).toEqual([['h1', [5]]]);
    expect(store.load('m/b').size).toBe(1);
    store.close();
  });

  it('starts over when the file holds another version of the cache', () => {
    const path = tempFile();
    new SqliteVectorStore(path).close();
    const db = new BetterSqlite3(path);
    db.exec("INSERT INTO vectors VALUES ('m/a', 'h1', x'0000803f')");
    db.pragma('user_version = 99');
    db.close();

    const store = new SqliteVectorStore(path);
    expect(store.load('m/a').size).toBe(0);
    store.close();
  });
});

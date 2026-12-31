import {
  type CompanyModel,
  type EmbeddingRequest,
  KnowledgeSearch,
  MemoryTextIndex,
  MemoryVectorStore,
  type ProjectionRunner,
} from '@directorate/core';
import {
  foundTestCompany,
  knowledgeTemplateFiles,
  seededIds,
  seedWork,
} from '@directorate/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Logger, silentLogger } from './logger.js';
import { EMBED_RETRY_MS, SearchEmbedder } from './search-embedder.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('the search embedder', () => {
  it('embeds new knowledge, and waits before retrying while the model fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const test = await foundTestCompany({ files: knowledgeTemplateFiles() });
    let failing = true;
    const sent: string[][] = [];
    const search = new KnowledgeSearch(new MemoryTextIndex(), {
      now: () => test.clock.now(),
      semantic: {
        model: 'mock/x',
        store: new MemoryVectorStore(),
        embed: async (request: EmbeddingRequest) => {
          sent.push([...request.input]);
          if (failing) throw new Error('The embedding server is down');
          return {
            model: request.model,
            vectors: request.input.map(() => Float32Array.of(1)),
            usage: { inputTokens: 0 },
            latencyMs: 0,
          };
        },
      },
    });
    let model = await test.model();
    const runner = {
      idle: async () => {
        model = await test.model();
      },
      get state() {
        return model;
      },
    } as unknown as ProjectionRunner<CompanyModel>;
    const logged: string[] = [];
    const logger: Logger = {
      ...silentLogger,
      info: (message) => logged.push(message),
      warn: (message) => logged.push(message),
    };
    const embedder = new SearchEmbedder({
      slug: 'acme',
      search,
      runner,
      ledger: test.ledger,
      logger,
    });

    embedder.start();
    await seedWork(test, seededIds(10));
    await embedder.flush();
    expect(sent).toHaveLength(1);
    expect(logged).toEqual([
      'Semantic search is on',
      'Could not embed knowledge; search is by keyword until it can',
    ]);

    // New entries wait for the retry rather than hammering a failing model.
    await seedWork(test, seededIds(20));
    await embedder.flush();
    expect(sent).toHaveLength(1);

    failing = false;
    await vi.advanceTimersByTimeAsync(EMBED_RETRY_MS);
    await embedder.flush();
    expect(sent).toHaveLength(2);
    // Both seeds wrote the same goal, initiative and task, and identical text is embedded once.
    expect(sent[1]).toHaveLength(3);
    expect(logged.at(-1)).toBe('Semantic search is embedding again');
    expect(await search.embedPending(await test.model())).toBe(0);

    await embedder.stop();
    await seedWork(test, seededIds(30));
    await embedder.flush();
    expect(sent).toHaveLength(2);
  });

  it('does nothing without an embedding model', async () => {
    const test = await foundTestCompany({ files: knowledgeTemplateFiles() });
    const search = new KnowledgeSearch(new MemoryTextIndex(), { now: () => test.clock.now() });
    const logged: string[] = [];
    const embedder = new SearchEmbedder({
      slug: 'acme',
      search,
      runner: {} as ProjectionRunner<CompanyModel>,
      ledger: test.ledger,
      logger: { ...silentLogger, info: (message) => logged.push(message) },
    });
    embedder.start();
    await seedWork(test, seededIds(40));
    await embedder.flush();
    await embedder.stop();
    expect(logged).toEqual([]);
  });
});

import type { CompanyModel, KnowledgeSearch, Ledger, ProjectionRunner } from '@directorate/core';
import type { Logger } from './logger.js';

/** How long after new entries the embedder waits, so a burst of them is embedded together. */
export const EMBED_DELAY_MS = 500;
/** The first wait after the embedding model fails, doubling up to {@link EMBED_RETRY_MAX_MS}. */
export const EMBED_RETRY_MS = 60_000;
export const EMBED_RETRY_MAX_MS = 15 * 60_000;

export interface SearchEmbedderOptions {
  readonly slug: string;
  readonly search: KnowledgeSearch;
  readonly runner: ProjectionRunner<CompanyModel>;
  readonly ledger: Ledger;
  readonly logger: Logger;
}

/**
 * Embeds a company's knowledge for semantic search in the background (ADR-0026): when the company
 * opens and shortly after each batch of entries. While the embedding model fails it retries with
 * a growing wait, and search uses keywords for whatever is not embedded yet.
 */
export class SearchEmbedder {
  readonly #options: SearchEmbedderOptions;
  readonly #abort = new AbortController();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #failures = 0;
  #stopped = false;
  #unsubscribe: (() => void) | null = null;

  constructor(options: SearchEmbedderOptions) {
    this.#options = options;
  }

  /** Starts embedding, if the company has an embedding model. */
  start(): void {
    const model = this.#options.search.embeddingModel;
    if (!model || this.#stopped || this.#unsubscribe) return;
    this.#options.logger.info('Semantic search is on', { slug: this.#options.slug, model });
    this.#unsubscribe = this.#options.ledger.subscribe(() => this.#schedule(EMBED_DELAY_MS));
    this.#schedule(0);
  }

  /**
   * Embeds what is waiting now rather than after the delay, and resolves once nothing is left to
   * embed or the embedding model has failed.
   */
  async flush(): Promise<void> {
    for (;;) {
      if (this.#running) {
        await this.#running;
        continue;
      }
      if (!this.#timer || this.#failures > 0 || this.#stopped) return;
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#launch();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe?.();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#abort.abort();
    await this.#running;
  }

  #schedule(delay: number): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#launch();
    }, delay);
    this.#timer.unref?.();
  }

  #launch(): void {
    this.#running = this.#run().finally(() => {
      this.#running = null;
      if (this.#again) {
        this.#again = false;
        this.#schedule(EMBED_DELAY_MS);
      }
    });
  }

  async #run(): Promise<void> {
    const { slug, search, runner, logger } = this.#options;
    const model = search.embeddingModel;
    try {
      await runner.idle();
      const embedded = await search.embedPending(runner.state, this.#abort.signal);
      if (this.#failures > 0) logger.info('Semantic search is embedding again', { slug, model });
      this.#failures = 0;
      if (embedded > 0) logger.debug('Embedded knowledge for semantic search', { slug, embedded });
    } catch (error) {
      if (this.#stopped) return;
      this.#failures++;
      const retryMs = Math.min(EMBED_RETRY_MS * 2 ** (this.#failures - 1), EMBED_RETRY_MAX_MS);
      if (this.#failures === 1) {
        logger.warn('Could not embed knowledge; search is by keyword until it can', {
          slug,
          model,
          error: (error as Error).message,
        });
      }
      this.#again = false;
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#launch();
      }, retryMs);
      this.#timer.unref?.();
    }
  }
}

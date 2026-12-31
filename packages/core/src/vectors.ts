/**
 * Embedding vectors for semantic search (ADR-0026), kept by embedding model and by a hash of the
 * text embedded, so each text is embedded once per model and a restart re-embeds nothing. Like the
 * text index, the store is derived: deleting it costs only the time to embed the corpus again.
 */
export interface VectorStore {
  /** Every vector kept for a model, by text hash. */
  load(model: string): Map<string, Float32Array>;
  put(model: string, vectors: ReadonlyMap<string, Float32Array>): void;
  /** Forgets a model's vectors for text that is no longer in the corpus. */
  prune(model: string, keep: ReadonlySet<string>): void;
  close(): void;
}

/** A vector store in memory, for tests and companies without a store on disk. */
export class MemoryVectorStore implements VectorStore {
  readonly #models = new Map<string, Map<string, Float32Array>>();

  load(model: string): Map<string, Float32Array> {
    return new Map(this.#models.get(model));
  }

  put(model: string, vectors: ReadonlyMap<string, Float32Array>): void {
    const kept = this.#models.get(model) ?? new Map<string, Float32Array>();
    for (const [hash, vector] of vectors) kept.set(hash, vector);
    this.#models.set(model, kept);
  }

  prune(model: string, keep: ReadonlySet<string>): void {
    const kept = this.#models.get(model);
    if (!kept) return;
    for (const hash of [...kept.keys()]) if (!keep.has(hash)) kept.delete(hash);
  }

  close(): void {
    this.#models.clear();
  }
}

/** The cosine of the angle between two vectors: 1 for the same direction, 0 if either is empty. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/** A document to index: its id and the text to match against. */
export interface IndexedText {
  readonly id: string;
  readonly text: string;
}

/**
 * Full-text matching for knowledge search (ADR-0026). An index only finds documents and reports
 * term statistics; `KnowledgeSearch` ranks them over what a viewer may see, so ranking is the
 * same on every adapter. Indexes are derived and kept in memory, rebuilt when a company opens.
 */
export interface TextIndex {
  /** Adds documents, replacing any with the same id. */
  put(documents: readonly IndexedText[]): void;
  remove(ids: readonly string[]): void;
  /** A query's distinct terms, normalized as the index normalizes text (case-folded, stemmed). */
  terms(query: string): string[];
  /** The documents containing a term, with how often it occurs in each. */
  postings(term: string): ReadonlyMap<string, number>;
  /** A document's length in terms; 0 if it is not indexed. */
  length(id: string): number;
  size(): number;
  close(): void;
}

/**
 * An index in plain memory, with a light English stemmer. Used by tests and simulations; the
 * daemon uses SQLite FTS5 with the Porter stemmer, which conflates more word forms.
 */
export class MemoryTextIndex implements TextIndex {
  readonly #postings = new Map<string, Map<string, number>>();
  readonly #documents = new Map<string, Map<string, number>>();
  readonly #lengths = new Map<string, number>();

  put(documents: readonly IndexedText[]): void {
    for (const { id, text } of documents) {
      this.#drop(id);
      const counts = new Map<string, number>();
      const terms = analyze(text);
      for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
      this.#documents.set(id, counts);
      this.#lengths.set(id, terms.length);
      for (const [term, count] of counts) {
        let postings = this.#postings.get(term);
        if (!postings) {
          postings = new Map();
          this.#postings.set(term, postings);
        }
        postings.set(id, count);
      }
    }
  }

  remove(ids: readonly string[]): void {
    for (const id of ids) this.#drop(id);
  }

  terms(query: string): string[] {
    return [...new Set(analyze(query))];
  }

  postings(term: string): ReadonlyMap<string, number> {
    return this.#postings.get(term) ?? new Map();
  }

  length(id: string): number {
    return this.#lengths.get(id) ?? 0;
  }

  size(): number {
    return this.#documents.size;
  }

  close(): void {
    this.#postings.clear();
    this.#documents.clear();
    this.#lengths.clear();
  }

  #drop(id: string): void {
    const counts = this.#documents.get(id);
    if (!counts) return;
    for (const term of counts.keys()) {
      const postings = this.#postings.get(term);
      postings?.delete(id);
      if (postings?.size === 0) this.#postings.delete(term);
    }
    this.#documents.delete(id);
    this.#lengths.delete(id);
  }
}

/** Splits text into case-folded words without diacritics. */
export function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

function analyze(text: string): string[] {
  return words(text).map(stem);
}

/** Strips common English inflections: plurals, -ing, -ed and a final e. */
function stem(word: string): string {
  let w = word;
  if (w.length <= 3) return w;
  if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('ies')) w = `${w.slice(0, -3)}i`;
  else if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  for (const suffix of ['ing', 'ed']) {
    const base = w.slice(0, -suffix.length);
    if (w.endsWith(suffix) && base.length >= 3 && /[aeiouy]/.test(base)) {
      w = base;
      break;
    }
  }
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

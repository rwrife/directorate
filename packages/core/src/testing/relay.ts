import type { RelayStore } from '../relay.js';

/**
 * A relay in memory for tests (ADR-0034): one ref of files per office. Each office's store sees
 * the relay as of its last fetch and pushes to its own ref, keeping the files already there.
 */
export class MemoryRelay {
  readonly #refs = new Map<string, Map<string, string>>();
  /** Pushes so far, and those that dropped files (ADR-0035). */
  pushes = 0;
  compactions = 0;

  store(office: string): RelayStore {
    let fetched = new Map<string, ReadonlyMap<string, string>>();
    return {
      fetch: async () => {
        fetched = new Map([...this.#refs].map(([o, files]) => [o, new Map(files)]));
        return new Map([...fetched].map(([o, files]) => [o, [...files.keys()].sort()]));
      },
      read: async (from, name) => fetched.get(from)?.get(name) ?? null,
      push: async (files, options) => {
        const ref = this.#refs.get(office) ?? new Map<string, string>();
        this.#refs.set(office, ref);
        for (const name of options?.drop ?? []) ref.delete(name);
        for (const [name, text] of files) ref.set(name, text);
        this.pushes++;
        if (options?.drop?.length) this.compactions++;
      },
    };
  }

  /** The files on an office's ref. */
  files(office: string): ReadonlyMap<string, string> {
    return this.#refs.get(office) ?? new Map();
  }

  /** Replaces a file, as someone with write access to the relay could. */
  put(office: string, name: string, text: string): void {
    const ref = this.#refs.get(office) ?? new Map<string, string>();
    this.#refs.set(office, ref);
    ref.set(name, text);
  }
}

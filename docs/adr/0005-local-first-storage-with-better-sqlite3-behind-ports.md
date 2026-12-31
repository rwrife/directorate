# ADR-0005: Local-first storage with better-sqlite3 behind ports

- **Status:** Accepted (amended by [ADR-0015](0015-mesh-of-offices-for-roaming.md): one database per company per office; amended by [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md): the first vector backend is an exact scan, since `sqlite-vec` does not support every platform)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate is local-first and aimed at solo developers, with a possible server mode later. We need a transactional store for the event log and projections, plus vector search for semantic recall. Options for the database layer were an ORM (such as Drizzle) that can retarget Postgres, raw `better-sqlite3`, or Postgres from day one. For vectors: `sqlite-vec`, a separate vector database, or decide later.

## Decision

- Use **SQLite via `better-sqlite3` directly**, with no ORM, as the primary store. **One database file per company.**
- Use **`sqlite-vec`** for embedded vector search, behind a pluggable vector-index interface.
- All access goes through **storage ports** defined in `core` and implemented in `storage-sqlite`. `core` never imports a database.
- Ports are **coarse-grained and query-shaped** (for example "append events and update projections atomically", "search knowledge") rather than a thin table-level API.
- Port behavior is pinned by **contract tests** that every adapter must pass.

## Consequences

- Simple, fast, dependency-light, and easy to back up or delete a company.
- Synchronous `better-sqlite3` calls are fast but block the event loop; heavy work must be kept short or moved off-thread.
- A server mode with Postgres means reimplementing the ports, not flipping a config. Coarse ports and contract tests keep that feasible.
- Vector data is derived and rebuildable, so the vector backend can change without data loss.
- Native modules complicate Electron packaging (see [ADR-0002](0002-typescript-monorepo-with-pnpm.md)).

## Related

- [ARCHITECTURE: Deployment modes](../ARCHITECTURE.md#14-deployment-modes)
- [ADR-0004](0004-event-log-as-source-of-truth.md), [ADR-0006](0006-markdown-company-repo-versioned-with-git.md)

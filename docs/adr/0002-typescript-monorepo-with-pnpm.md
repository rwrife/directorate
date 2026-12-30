# ADR-0002: TypeScript monorepo managed with pnpm

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate will ship a daemon, a CLI, a TUI, a web UI and an Electron desktop app, with shared types and schemas between them. The frontend surfaces are web technologies. We want one language across the stack so schemas, event types and API contracts are shared rather than duplicated. Candidates were TypeScript, Python, Go and Rust.

## Decision

We will use **TypeScript** (strict mode) on **Node.js (current LTS)** in a **pnpm workspace monorepo**:

- `apps/` for executables (`cli`, `tui`, `web`, `desktop`).
- `packages/` for libraries (`shared`, `core`, `storage-sqlite`, `runtime`, `providers`, `tools`, `daemon`).
- `templates/` for company templates.

Package dependency rules are enforced by tooling (see [ARCHITECTURE](../ARCHITECTURE.md#4-layers-and-packages-proposed)).

## Consequences

- One language and one type system across daemon and all clients; schemas are written once in `shared`.
- Electron and the web UI share code naturally.
- Python's large ML and agent ecosystem is not directly available; external workers and MCP tools cover that gap through process boundaries.
- Native Node modules (`better-sqlite3`, `sqlite-vec`) require prebuilt binaries or a build toolchain per platform, which must be handled in packaging for Electron.
- A monorepo needs discipline about package boundaries to stay maintainable.

## Related

- [ADR-0003](0003-headless-daemon-with-http-and-websocket-api.md), [ADR-0014](0014-tooling-biome-vitest-conventional-commits.md)

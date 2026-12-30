# ADR-0003: Headless daemon with an HTTP and WebSocket API

- **Status:** Accepted (amended by [ADR-0015](0015-mesh-of-offices-for-roaming.md): one daemon per office, one mesh per company)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate needs many clients (CLI, TUI, web, Electron, chat gateways) that must behave consistently. It also runs long-lived background work: agents waking on triggers, timers, heartbeats and rituals. Business rules duplicated across clients would drift apart. The alternative was an embedded library with no separate process.

## Decision

We will build a **headless daemon (`directoratd`)** that owns all state, scheduling and rules, and exposes an **HTTP (REST/JSON) plus WebSocket API**. Every client is a thin client of that API and contains no business rules.

- Binds to localhost by default, authenticated by a local bearer token.
- The WebSocket event stream is resumable from a `seq` cursor.
- One daemon can host multiple companies.
- **Client delivery order:** CLI, then TUI, then web UI, then Electron, then chat gateways. (The TUI position is still open in the [roadmap](../ROADMAP.md#open-design-questions).)

## Consequences

- Consistent behavior everywhere, and a natural seam for a future server deployment.
- Background work continues when no client is attached.
- Clients must start or discover the daemon; the CLI and desktop app will manage its lifecycle.
- The API contract becomes a core, versioned surface that needs care.
- A process boundary adds some latency and a local security surface (the token, the port).

## Related

- [ARCHITECTURE: API surface](../ARCHITECTURE.md#12-api-surface-proposed)
- [ADR-0002](0002-typescript-monorepo-with-pnpm.md)

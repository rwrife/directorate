# Architecture Decision Records

An **ADR** records one significant decision: the context, the choice, and its consequences. ADRs capture *why* the project is the way it is, so future contributors do not have to rediscover it.

Company-level decisions made by agents inside a running Directorate company are different. Those are *decision records* in the company wiki (see the [glossary](../GLOSSARY.md)). ADRs are about building Directorate itself.

## Process

1. Copy [`0000-template.md`](0000-template.md) to `NNNN-short-title.md` using the next free number.
2. Open a pull request with status `Proposed`. Discuss on the PR.
3. Maintainers merge it as `Accepted`, or close it as `Rejected`.
4. Do not rewrite an accepted ADR to change history. Write a new ADR that supersedes it and update the old one's status to `Superseded by ADR-NNNN`.

Statuses: `Proposed`, `Accepted`, `Rejected`, `Deprecated`, `Superseded by ADR-NNNN`.

## Index

| ADR | Title | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-typescript-monorepo-with-pnpm.md) | TypeScript monorepo managed with pnpm | Accepted |
| [0003](0003-headless-daemon-with-http-and-websocket-api.md) | Headless daemon with an HTTP and WebSocket API | Accepted |
| [0004](0004-event-log-as-source-of-truth.md) | Append-only, hash-chained event log as the source of truth | Accepted |
| [0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md) | Local-first storage with better-sqlite3 behind ports | Accepted |
| [0006](0006-markdown-company-repo-versioned-with-git.md) | Markdown company repo versioned with git | Accepted |
| [0007](0007-hybrid-agent-runtime.md) | Hybrid agent runtime | Accepted |
| [0008](0008-three-tier-organization-with-director-only-hiring.md) | Three-tier organization with director-only hiring | Accepted |
| [0009](0009-work-model-and-completion-guarantees.md) | Work model and completion guarantees | Accepted |
| [0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md) | Provider-agnostic LLM adapters and deterministic testing | Accepted |
| [0011](0011-layered-memory-with-cko-curated-knowledge.md) | Layered memory with CKO-curated knowledge | Accepted |
| [0012](0012-security-posture.md) | Security posture | Accepted |
| [0013](0013-governance-autonomy-approvals-and-budgets.md) | Governance: autonomy dial, approvals and budgets | Accepted |
| [0014](0014-tooling-biome-vitest-conventional-commits.md) | Tooling: Biome, Vitest and Conventional Commits | Accepted |

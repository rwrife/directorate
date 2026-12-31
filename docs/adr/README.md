# Architecture Decision Records

An **ADR** records one significant decision: the context, the choice, and its consequences. ADRs capture *why* the project is the way it is, so future contributors do not have to rediscover it.

Company-level decisions made by agents inside a running Directorate company are different. Those are *decision records* in the company wiki (see the [glossary](../GLOSSARY.md)). ADRs are about building Directorate itself.

## Process

1. Copy [`0000-template.md`](0000-template.md) to `NNNN-short-title.md` using the next free number.
2. Open a pull request with status `Proposed`. Discuss on the PR.
3. Maintainers merge it as `Accepted`, or close it as `Rejected`.
4. Do not rewrite an accepted ADR to change history. To **replace** a decision, write a new ADR that supersedes it and set the old one's status to `Superseded by ADR-NNNN`. To **adjust part** of a decision, write a new ADR and add `Accepted (amended by ADR-NNNN: short reason)` to the old one's status line; its body stays as written.

Statuses: `Proposed`, `Accepted`, `Rejected`, `Deprecated`, `Superseded by ADR-NNNN`, and `Accepted (amended by ADR-NNNN)`.

## Index

| ADR | Title | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-typescript-monorepo-with-pnpm.md) | TypeScript monorepo managed with pnpm | Accepted |
| [0003](0003-headless-daemon-with-http-and-websocket-api.md) | Headless daemon with an HTTP and WebSocket API | Accepted (amended by 0015) |
| [0004](0004-event-log-as-source-of-truth.md) | Append-only, hash-chained event log as the source of truth | Superseded by 0016 |
| [0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md) | Local-first storage with better-sqlite3 behind ports | Accepted (amended by 0015, 0026) |
| [0006](0006-markdown-company-repo-versioned-with-git.md) | Markdown company repo versioned with git | Accepted (amended by 0026) |
| [0007](0007-hybrid-agent-runtime.md) | Hybrid agent runtime | Accepted (amended by 0017) |
| [0008](0008-three-tier-organization-with-director-only-hiring.md) | Three-tier organization with director-only hiring | Accepted |
| [0009](0009-work-model-and-completion-guarantees.md) | Work model and completion guarantees | Accepted |
| [0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md) | Provider-agnostic LLM adapters and deterministic testing | Accepted |
| [0011](0011-layered-memory-with-cko-curated-knowledge.md) | Layered memory with CKO-curated knowledge | Accepted |
| [0012](0012-security-posture.md) | Security posture | Accepted (amended by 0021) |
| [0013](0013-governance-autonomy-approvals-and-budgets.md) | Governance: autonomy dial, approvals and budgets | Accepted (amended by 0019) |
| [0014](0014-tooling-biome-vitest-conventional-commits.md) | Tooling: Biome, Vitest and Conventional Commits | Accepted |
| [0015](0015-mesh-of-offices-for-roaming.md) | Mesh of offices for roaming | Accepted |
| [0016](0016-per-office-signed-event-dag-with-checkpoints.md) | Per-office signed event DAG with checkpoints | Accepted (amended by 0029) |
| [0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md) | Overseer: deterministic control plane and fenced leases | Accepted (refined by 0031) |
| [0018](0018-placement-and-capabilities.md) | Placement and capabilities | Accepted (refined by 0031) |
| [0019](0019-offline-authority-failover-and-budget-allowances.md) | Offline authority, failover and budget allowances | Accepted (refined by 0033) |
| [0020](0020-conflict-resolution-ladder.md) | Conflict resolution ladder | Accepted (amended by 0026, 0029) |
| [0021](0021-office-trust-enrollment-keys-and-revocation.md) | Office trust: enrollment, keys and revocation | Accepted (amended by 0029, 0030) |
| [0022](0022-sync-transports-workspaces-and-version-skew.md) | Sync, transports, workspaces and version skew | Accepted (amended by 0030, refined by 0034) |
| [0023](0023-native-agent-loop-org-records-and-messaging.md) | Native agent loop, org records and messaging | Accepted |
| [0024](0024-openai-compatible-provider-and-install-config.md) | OpenAI-compatible provider and install configuration | Accepted |
| [0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md) | Work engine: goals, tasks, review gates and stalls | Accepted |
| [0026](0026-knowledge-wiki-search-questions-and-curation.md) | Knowledge: wiki, search, questions and curation | Accepted |
| [0027](0027-governance-policy-approvals-budgets-and-hiring.md) | Governance: policy, approvals, budgets and hiring | Accepted |
| [0028](0028-v0-1-release-real-providers-scenario-and-packaging.md) | The v0.1 release: real providers, the scenario and packaging | Accepted |
| [0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md) | Roaming, part 1: sync, pairing, company files and home offices | Accepted |
| [0030](0030-roaming-part-2-trust-between-offices.md) | Roaming, part 2: trust between offices | Accepted |
| [0031](0031-roaming-part-3-the-overseer-presence-and-placement.md) | Roaming, part 3: the Overseer, presence and placement | Accepted |
| [0032](0032-roaming-part-4-conflicts-and-the-resolution-ladder.md) | Roaming, part 4: conflicts and the resolution ladder | Accepted |
| [0033](0033-roaming-part-5-spending-while-apart.md) | Roaming, part 5: spending while apart | Accepted |
| [0034](0034-roaming-part-6-the-git-relay.md) | Roaming, part 6: the git relay | Accepted (refined by 0035) |
| [0035](0035-roaming-part-7-compacting-the-relay.md) | Roaming, part 7: compacting the relay | Accepted |

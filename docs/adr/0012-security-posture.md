# ADR-0012: Security posture

- **Status:** Accepted (amended by [ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md): adds office keys, Board keys, encrypted relays and revocation)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate runs autonomous agents that can read and write files, run commands, browse the web, spend money and message the outside world, while reading content from untrusted sources. We have to assume an agent can be confused or manipulated, and limit the damage when it is.

## Decision

- **Untrusted content:** tool output, web content and external messages are treated as untrusted data, never as instructions. They carry provenance and cannot grant permissions.
- **Least privilege:** per-role **tool allowlists**; the **CISO reviews** risky actions and tool grants.
- **Sandboxed execution** (Docker or OS-level, chosen per platform) for risky tools, with **network egress allowlists**.
- **Secrets** live in the **OS keychain** with an encrypted-file fallback. They are never written to the wiki, event log or prompts; logs and recordings are redacted.
- **Tamper-evident audit log:** the hash-chained event log from [ADR-0004](0004-event-log-as-source-of-truth.md).
- **Daemon access:** localhost only by default, with a local bearer token.
- The **autonomy dial can loosen approvals but never disables sandboxing or the audit log.**

## Consequences

- A defensible default posture for running autonomous agents on a personal machine.
- Sandboxing and egress controls add setup friction and platform-specific work; the per-OS sandbox choice (including Windows) is an [open question](../ROADMAP.md#open-design-questions).
- No sandbox is perfect, and a hash chain is tamper-evident, not tamper-proof. The user's machine remains the trust boundary in local mode.
- Server mode will need its own threat model.

## Related

- [SECURITY](../../SECURITY.md)
- [ARCHITECTURE: Governance](../ARCHITECTURE.md#11-governance)
- [ADR-0013](0013-governance-autonomy-approvals-and-budgets.md)

# ADR-0022: Sync, transports, workspaces and version skew

- **Status:** Accepted (refined by [ADR-0034](0034-roaming-part-6-the-git-relay.md): relay bundles sealed to box keys rather than the company key)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Offices must sync the ledger, the markdown company repo and agents' deliverables over unreliable, intermittent connections, without requiring a central server, and while running different versions during upgrades.

## Decision

**Sync protocol.** Transport-agnostic **anti-entropy**: peers exchange frontiers (per office, the highest `office_seq` and its head), request missing entries, and receive bundles of signed entries and referenced blobs. It is idempotent, resumable and order-independent. Every entry is validated (signature, per-office chain, trust list, key epoch, protocol version) before it is accepted.

**v1 transports** (behind a transport port in `core`):

1. LAN discovery with direct connections (mDNS).
2. Direct connections over an overlay the user already runs (Tailscale, WireGuard).
3. A **git remote as store-and-forward** (for example a private GitHub repo). Each office pushes encrypted bundle files under its own ref (for example `refs/directorate/offices/<office-id>`), so offices never write to the same ref and never conflict.

Direct connections are preferred, with the git remote as fallback. Self-hosted relays, shared-folder sync and a hosted relay are deferred.

**Workspaces and deliverables.**

- Code and other repositories sync through **normal git remotes**; the ledger records `workspace.ref_updated { repo, branch, commit }`.
- For failover, an office periodically pushes a **workspace branch** per task, named `directorate/<task-id>/<office-id>`.
- Non-git artifacts live in a **content-addressed store** (SHA-256, chunked, fetched lazily, encrypted under the company key epoch, with per-document keys for ACL-protected items).

**Version skew.** Offices advertise protocol and event-schema versions in the handshake. The ledger carries a **protocol floor**, raised deliberately once all enrolled offices support it. An office below the floor is **read-only and reconcile-first**; offices above it keep working with the common subset, with new behavior gated behind the floor.

## Consequences

- Sync works with no server, over LAN, VPN or a plain git remote, and tolerates long gaps between connections.
- The git relay is blind to content and cannot cause write conflicts, but bundle layout, compaction and limits need design ([open question](../MESH.md#17-open-questions)).
- An office that cannot push a workspace branch cannot protect its work in progress against loss of the machine.
- Upgrades can be staggered safely; a forgotten office will eventually block raising the protocol floor until it is upgraded or retired.
- Transport reach beyond a LAN or overlay (NAT traversal) is deferred.

## Related

- [MESH: Sync and transports](../MESH.md#13-sync-and-transports), [MESH: Versioning and skew](../MESH.md#11-versioning-and-skew)
- [ADR-0002](0002-typescript-monorepo-with-pnpm.md), [ADR-0006](0006-markdown-company-repo-versioned-with-git.md), [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md), [ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md)

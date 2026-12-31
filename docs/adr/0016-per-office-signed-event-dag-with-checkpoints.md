# ADR-0016: Per-office signed event DAG with checkpoints

- **Status:** Accepted (amended by [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md): company files sync as file events in the ledger, not through git)
- **Date:** 2026-12-30
- **Deciders:** project maintainers
- **Supersedes:** [ADR-0004](0004-event-log-as-source-of-truth.md)

## Context

[ADR-0004](0004-event-log-as-source-of-truth.md) made an append-only, hash-chained event log the source of truth. A single linear chain needs a single writer, which does not survive offices that write concurrently while disconnected ([ADR-0015](0015-mesh-of-offices-for-roaming.md)). We still want its goals: full history, replay, tamper evidence and rebuildable projections. Options for the new ledger were per-office signed logs in a DAG, real git as the ledger, or a CRDT database.

## Decision

**Retained from ADR-0004:** the event log is the source of truth; it is append-only and never edited (corrections are new events); current state is held in rebuildable projections; event schemas are versioned with upcasters; the log is tamper-evident, not tamper-proof.

**Changed:**

- **Per-office signed logs forming a DAG.** Each office appends only to its own log. Entries are signed with the office key and cross-reference the latest entries seen from other offices (`parents`), like git commits. The envelope adds `office`, `office_seq`, `hlc`, `parents[]`, `key_epoch` and `sig`.
- **Ordering by hybrid logical clock** with the office id as the tiebreaker, plus the causal links in the DAG.
- **Deterministic merge.** State is a fold over the merged DAG in `(hlc, office id)` order. Validation happens at apply time; an event that is invalid in the state it reaches is kept but marked `rejected`, and a conflict record is opened where appropriate.
- **Rewindable projections.** Projections rewind to the last checkpoint and replay when a late event sorts earlier.
- **Checkpoints and finality.** A checkpoint (epoch, frontier, state hash, trust list, key epoch) is created by the holder of the `checkpoint` coordination lease and becomes **final** when co-signed by a **quorum**, proposed to be a majority of enrolled, non-retired offices. History at or before a final checkpoint is never reordered. Late events are re-validated against post-checkpoint state during reconcile ("reconcile first").
- **Markdown stays in git** ([ADR-0006](0006-markdown-company-repo-versioned-with-git.md)); the ledger records commit ids.

Rejected alternatives:

- **Real git as the entire ledger.** Excellent for inspection and transports, but awkward for high-volume events and limited to textual merge drivers.
- **A CRDT database for all state.** Converges automatically but cannot express "only one office may claim this task" on its own, and audit history is less natural.

## Consequences

- Offices can write concurrently while offline and converge without coordination.
- Tamper evidence and the audit trail are preserved, now with per-office attribution through signatures.
- Late events and rewinds complicate projection code; checkpoint cadence bounds the cost.
- Quorum-based finality means finality (not work) pauses in a small partitioned mesh; in a two-office mesh it requires both offices. The quorum rule is an [open question](../MESH.md#17-open-questions).
- The event envelope is a core, versioned surface and must include the mesh fields from the first release.

## Related

- [MESH: The ledger](../MESH.md#6-the-ledger)
- [ADR-0015](0015-mesh-of-offices-for-roaming.md), [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md), [ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md)

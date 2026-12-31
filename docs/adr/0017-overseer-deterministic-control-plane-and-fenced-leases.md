# ADR-0017: Overseer: deterministic control plane and fenced leases

- **Status:** Accepted (refined by [ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md): presence is observed and carried in sync rather than recorded, and until there are actions that must not be repeated, the present office with the lowest id acts instead of a `placement` lease holder)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

With many offices that come and go, something must keep the mesh coherent: membership, who may do what, sync, placement fallback, checkpoints and conflict routing. It must work when LLM providers are down, budgets are paused or the CEO's office is offline. The question was whether this "omnipresent layer above the CEO" is an LLM agent or deterministic code, and whether it needs a leader. Coordination options were a leaderless design, a designated primary, an always-on hub, or an elected leader with quorum (Raft-style).

## Decision

- The layer is called the **Overseer**. It is a **deterministic control plane with no LLM**, implemented as the same state machine on every office. The CEO makes judgement calls (such as placement) on top of it.
- Its duties are membership and liveness, lease management with fencing tokens, sync and reconcile, deterministic placement fallback, signed checkpointing, conflict detection and routing, protocol and version checks, and health alerts to the Board.
- Everything it decides is a **signed event**, so it is auditable and replayable.
- **No permanent leader.** Authority is granted by **fenced, expiring leases** per scope:
  - **Home and task leases** are exclusive by construction (an agent's wake belongs to its home office; a task's execution lease is created by one placement event and renewed by its holder).
  - **Coordination leases** (`placement`, `checkpoint`, `allowance`, `membership`) can be claimed by any online office with `epoch = previous + 1`.
  - Actions cite `(scope, epoch)`. After a merge, concurrent claims for the same epoch resolve deterministically to the lowest `(hlc, office id)`; the loser's actions are re-validated and conflicting ones rejected and routed as conflicts.
- Liveness is a local observation and a hint; decisions rest on lease TTLs.
- Irreversible external effects must derive authority from something exclusive by construction (a home or task lease, an allowance, or a Board approval), never from a contested lease alone.

Rejected: an **elected leader with quorum** would let the minority side of a partition make no coordination progress, which is a poor fit for a fleet of often-offline machines; a **designated primary** and an **always-on hub** introduce a single point of failure and a required always-on machine.

## Consequences

- The mesh stays available under any partition and when the CEO or LLMs are unavailable.
- Leases give eventual uniqueness, not mutual exclusion, during a partition. A contested lease can be doubly held; the cost is repair after the merge, not corruption.
- The Overseer is plain code, so it is cheap, predictable and fully testable under the network simulator.
- Concurrent Overseer actions on different offices may see different frontiers and decide differently; fencing and the conflict ladder resolve this.
- Lease TTL defaults and clock tolerance are [open questions](../MESH.md#17-open-questions).

## Related

- [MESH: The Overseer](../MESH.md#7-the-overseer)
- [ADR-0007](0007-hybrid-agent-runtime.md), [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md), [ADR-0018](0018-placement-and-capabilities.md), [ADR-0020](0020-conflict-resolution-ladder.md)

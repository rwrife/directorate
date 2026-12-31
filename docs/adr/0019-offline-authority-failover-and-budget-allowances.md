# ADR-0019: Offline authority, failover and budget allowances

- **Status:** Accepted (refined by [ADR-0033](0033-roaming-part-5-spending-while-apart.md): allowances worked out from the ledger and presence rather than carved by the CFO)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Offices go offline mid-task, and an offline office cannot see global spend or Board approvals. We need clear rules for what a disconnected office may do, what happens when it vanishes, and how the CFO's caps stay meaningful.

## Decision

**Offline authority.** A disconnected office may: continue work it already holds a lease for; start new tasks from a local ready queue within its leased scope; spend within its local budget allowance; message and ask questions among agents homed on it; and write private notes and knowledge candidates. Everything else is blocked until it reconnects, including hiring or firing, closing goals, changing standards, and anything needing Board approval unless a Board key is present on that office. Board approvals signed on any Board device are valid on every office.

**Failover.** Leases expire after a configurable timeout. The task then becomes reassignable and the CEO (or the deterministic fallback) reassigns it. Work in progress is recovered from **workspace branches** the office pushed ([ADR-0022](0022-sync-transports-workspaces-and-version-skew.md)). The returning office reconciles first.

**Duplicate work (proposed).** Work done under a lapsed lease is accepted as a **contribution**: the owning department head merges or discards it, artifacts are preserved, and there is one effective assignee epoch per task.

**Budget allowances.** Budgets act as **bounded counters**:

- The CFO, holding the `allowance` coordination lease, carves allowances per `(scope, office)`.
- An office pauses a scope at its allowance; escalation and approval handling still run.
- On reconnect, unused allowance returns and the CFO rebalances.
- The 80% warning and 100% pause are evaluated on the merged ledger; worst-case overshoot is the sum of in-flight reservations.
- A newly enrolled office receives an equal share of unallocated budget by default (proposed).

## Consequences

- Offices stay productive without a connection while irreversible or high-impact actions stay gated.
- Caps remain meaningful with no coordination, at the cost of some stranded allowance on an idle disconnected office until it returns.
- Reassignment can produce duplicate effort; the contribution rule prevents double-counting and preserves the work.
- Anything not pushed to a remote is lost if the machine is lost.
- Lease TTL defaults and the duplicate-work policy are [open questions](../MESH.md#17-open-questions).

## Related

- [MESH: Working while apart](../MESH.md#9-working-while-apart)
- [ADR-0009](0009-work-model-and-completion-guarantees.md), [ADR-0013](0013-governance-autonomy-approvals-and-budgets.md), [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md)

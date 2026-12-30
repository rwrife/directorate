# ADR-0004: Append-only, hash-chained event log as the source of truth

- **Status:** Superseded by [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

A shared, durable history is the central feature of Directorate. We also need accountability (who did what, why), replay for debugging and tests, multiple derived views (org chart, timelines, cost dashboards), and trust that history has not been silently altered. Storing only current state loses all of that.

## Decision

We will make an **append-only event log** the single source of truth for each company.

- Every state change is an event with an envelope (`seq`, `id`, `ts`, `type`, `actor`, `subject`, `payload`, `causation_id`, `correlation_id`).
- Events are **hash-chained**: `hash = sha256(prev_hash || canonical(event))`.
- Current state is held in **projections** updated in the same transaction as the append and rebuildable from the log.
- Event schemas are versioned; upcasters migrate old events during replay.
- The log is never edited. Corrections are new events.

## Consequences

- Full history, replay, time-travel debugging and deterministic simulation tests.
- Observability views are straightforward projections.
- Tampering with history is detectable (tamper-evident, not tamper-proof).
- More design effort up front: event schemas, versioning and projection rebuilds.
- Log growth must be managed. Compaction produces summaries but never deletes raw events.
- Retrofitting a hash chain later would be painful, which is why it is included from the start.

## Related

- [ARCHITECTURE: Event store](../ARCHITECTURE.md#6-event-store-and-projections)
- [DOMAIN-MODEL: Event catalog](../DOMAIN-MODEL.md#initial-event-catalog)
- [ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md), [ADR-0012](0012-security-posture.md)

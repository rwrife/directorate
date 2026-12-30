# ADR-0015: Mesh of offices for roaming

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

The Board wants to run a company across several machines, with all work and history synced, with work placed at specific machines, and with machines going offline and returning freely. [ADR-0003](0003-headless-daemon-with-http-and-websocket-api.md) assumed one daemon per install, and [ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md) assumed one database per company.

## Decision

- A machine running a Directorate daemon is an **office**.
- Offices form a **mesh**, and there is **one mesh per company**. Each company chooses which offices participate; an office need not hold every company.
- Every office runs the **full daemon** with its own SQLite replica per company. Clients connect to an office's local API and see its replica, which is eventually consistent, with visible sync status.
- A company on a single machine is **a mesh of one**. The multi-office ledger fields are present from the first release so adding offices is not a migration.
- Agents have a **home office**, changeable by an explicit handoff event. An agent may opt in to **roaming**, and may be **seconded** to another office for one task (secondment is proposed).
- v1 targets **2 to 5 offices**, all owned by one Board. Larger meshes and multiple human users are designed for but not built.
- The terminology and design are in [MESH](../MESH.md).

## Consequences

- Roaming is a property of the core design instead of a later retrofit.
- The system must now be designed for partitions: convergence, conflict handling and testing under network faults become first-class concerns ([ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md), [ADR-0020](0020-conflict-resolution-ladder.md)).
- The single-daemon assumptions in ADR-0003 and ADR-0005 no longer hold; those ADRs are amended with a pointer here.
- More moving parts per company (keys, enrollment, sync, leases) even for users who only ever run one office.

## Related

- [MESH](../MESH.md), [ARCHITECTURE: Roaming](../ARCHITECTURE.md#17-roaming-multi-office-mesh)
- [ADR-0003](0003-headless-daemon-with-http-and-websocket-api.md), [ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md)

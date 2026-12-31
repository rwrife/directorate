# ADR-0018: Placement and capabilities

- **Status:** Accepted (refined by [ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md): agents are placed by their home office, and tasks wait for workspaces; capabilities are part of `office.advertised`, as fresh as the office is present, with no time to live)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Work should run at the office where it makes sense because of hardware, data, secrets, location or a human being present. Someone has to decide, and the decision must still happen when the CEO is unreachable. Options were: the CEO decides everything, a deterministic scheduler decides, both, or the Board assigns manually.

## Decision

- Each office advertises **capabilities** as signed, TTL-bound events (stale means unknown): OS and architecture, installed tools and runtimes, hardware (GPU, RAM, disk), network zone or location, data locality (which repositories and files are present), **names** of secrets and provider access held, availability (battery, quiet hours, uptime pattern), and human presence.
- Tasks and initiatives declare a `placement` block: `requires` (hard), `prefers` (soft), `avoid`, and `pin` (Board-only).
- Placement is decided as follows:
  1. A **Board pin** always wins.
  2. Otherwise the Overseer computes the **eligible set** (enrolled, fresh capabilities, hard constraints met, allowance available).
  3. The **CEO decides** among eligible offices and records a reason.
  4. If the CEO is unreachable within a timeout, the Overseer's **deterministic fallback** picks: hard filter, then a score favoring data locality, the assignee's home office, availability and low load, then lowest office id.
  5. The result is a single `task.placed` event, which also grants the task execution lease ([ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md)).
- Every placement carries a "why", shown in the Placement view.
- Agents have a home office; a task needing a capability the assignee's home lacks is assigned elsewhere, the agent is re-homed, or the agent is **seconded** (proposed).

## Consequences

- Work lands where its prerequisites are, and a human-in-the-loop (the Board present at an office) becomes a placeable resource.
- The company keeps placing work with no LLM available, by the deterministic fallback.
- The CEO's placement decisions are bounded to the eligible set, so a poor decision cannot violate hard constraints.
- Capability advertisements can be stale or wrong; TTLs and "unknown" handling mitigate this.
- Secondment mechanics and the cost of waking a roaming agent on another office are [open questions](../MESH.md#17-open-questions).

## Related

- [MESH: Placement and capabilities](../MESH.md#8-placement-and-capabilities)
- [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md), [ADR-0015](0015-mesh-of-offices-for-roaming.md)

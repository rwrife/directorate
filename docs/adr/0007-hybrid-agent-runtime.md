# ADR-0007: Hybrid agent runtime

- **Status:** Accepted (amended by [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md): wake leases become fenced and expiring across offices)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate needs agents that understand org semantics: roles, standards, memory layers, budgets, approvals and review gates. Capable external agents already exist (Claude Code, Codex, Copilot CLI) and are very good at coding tasks. Options were building our own loop only, wrapping external agents only, or supporting both.

## Decision

We will define an **`AgentRuntime` port** with two kinds of implementation:

- **Native loop (default):** Directorate's own agent loop with full control over context assembly, memory, policy checks and events.
- **External workers:** adapters that wrap existing agents. A worker receives a task and a scoped workspace and reports back through the same events and policy checks as native agents.

Agents are **not always running**. They **wake** on triggers (message, assignment, approval resolved, timer, question), act, and sleep. The scheduler is **event-driven and concurrent** with a configurable concurrency cap, one active wake per agent (a lease), a budget pre-check, and per-wake limits (model calls, tokens, wall time).

## Consequences

- Full control where we need it, and reuse of strong external tools where that is better.
- Two runtimes double the surface to test. The shared port, policy layer and event model keep behavior consistent.
- External workers trade some control (memory, tool use inside the worker) for capability. Their scope is limited by the workspace they are given and the approvals around them.
- Wake-based scheduling bounds cost and concurrency but makes "always on" behavior an emergent property of triggers and timers.

## Related

- [ARCHITECTURE: Agent runtime and scheduling](../ARCHITECTURE.md#7-agent-runtime-and-scheduling)
- [ADR-0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md), [ADR-0013](0013-governance-autonomy-approvals-and-budgets.md)

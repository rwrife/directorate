# ADR-0010: Provider-agnostic LLM adapters and deterministic testing

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate must not be locked to one model vendor, must support local models, and must let different roles use different models (a large model for the CEO, cheaper ones for workers). Agent behavior also has to be testable without network access, or CI becomes slow, flaky and expensive.

## Decision

- Define an **LLM provider port** in `core`; implementations are **provider adapters** in `providers`, including vendor APIs and local runtimes.
- **Each agent definition names its model**, so routing is per role.
- Ship a **deterministic mock provider** that returns scripted replies, plus a **record/replay provider** that captures real model calls (scrubbed of secrets) and replays them.
- Use a **virtual clock** port so heartbeats, standups and timeouts are testable without waiting.
- Testing strategy: unit tests, port contract tests, scripted whole-company simulation scenarios, event-log replay tests and record/replay. **CI never calls a real model API.**
- The v0.1 MVP runs on the mock provider plus **one real provider**. Which provider ships first is an [open question](../ROADMAP.md#open-design-questions).

## Consequences

- No vendor lock-in; local models are first-class.
- Deterministic, offline, fast tests for agent behavior and whole-company scenarios.
- Provider differences (tool-calling formats, context limits, pricing) must be normalized in the port, which takes ongoing care.
- Cost estimation for local models and non-standard pricing needs a defined approach (open question).
- Recordings can leak sensitive data if not scrubbed; scrubbing is a security requirement.

## Related

- [ARCHITECTURE: Testing strategy](../ARCHITECTURE.md#15-testing-strategy)
- [SECURITY: Design commitments](../../SECURITY.md#design-commitments)
- [ADR-0007](0007-hybrid-agent-runtime.md), [ADR-0014](0014-tooling-biome-vitest-conventional-commits.md)

# ADR-0009: Work model and completion guarantees

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directors must "guarantee work is completed", and departments must keep each other's output consistent. We needed a work hierarchy and a set of mechanisms that make completion and consistency structural rather than hoped for. Options for the hierarchy were an OKR-style tree, a flat ticket board, or free-form briefs that agents decompose themselves.

## Decision

- **Work hierarchy:** **Goal → Initiative → Task.** The Board or CEO sets goals; the CEO decomposes goals into initiatives for department heads; department heads decompose initiatives into tasks for ICs.
- **Every item has an owner and a written definition of done (DoD)** made of checkable criteria.
- **Review gates:** a task or initiative reaches `done` only after every required gate has a `passed` review by the department that owns the relevant standards (for example Design, QA, Security).
- **Heartbeats and stall detection:** in-progress items must show progress; a missed heartbeat emits `task.stalled`.
- **Escalation:** assignee → department head → sponsoring director → Board. **Skip-level escalation** is allowed when blocked or for security issues.
- **Director audit** before an initiative or goal closes.
- **Human sign-off** on goal completion, configurable.
- **Standards:** each department owns a living `standards.md` that other departments must consult and are checked against. Changing standards is an approval-gated action at the default autonomy level.

## Consequences

- Completion and consistency are enforced by the structure of the work, not by agent diligence alone.
- Review gates add latency and cost; they are configurable per department and work kind.
- Writing good definitions of done is itself a skill agents must be given playbooks for.
- Gate matching to work kinds and fallback reviewers when a department is paused are [open questions](../ROADMAP.md#open-design-questions).

## Related

- [ARCHITECTURE: Work engine](../ARCHITECTURE.md#9-work-engine)
- [DOMAIN-MODEL: Goal, Initiative, Task](../DOMAIN-MODEL.md#goal--initiative--task)
- [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md)

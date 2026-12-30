# ADR-0008: Three-tier organization with director-only hiring

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

The core idea of Directorate is to organize agents like a company so that direction, accountability and shared standards are structural. We had to decide how deep the hierarchy is, which directors exist, who may hire, how departments come into being, and where the human sits.

## Decision

- **Three tiers:** directors (tier 1) → department heads (tier 2) → individual contributors (tier 3).
- **Default directors:** CEO, CTO, CFO, CISO and CKO (Chief Knowledge Officer).
  - CEO: sets strategy and decomposes goals.
  - CTO: owns technical standards.
  - CFO: enforces budgets.
  - CISO: owns security review and posture.
  - CKO: owns institutional memory.
- **Only directors can hire.** Hiring proposals are subject to the autonomy dial; at the default level the Board approves.
- **Departments are defined by the human in config only.** Agents cannot create or dissolve departments.
- **The human is the Board:** sets the mission, approves consequential decisions, and can intervene anywhere. The CEO reports to the Board.
- **Multiple companies** per install, each isolated.
- **Agent identity** (named personas or anonymous slots) is configurable per company.
- **Agent definitions** are markdown files with YAML frontmatter in the company repo; the database holds a derived index ([ADR-0006](0006-markdown-company-repo-versioned-with-git.md)).
- **Offboarding archives** an agent: memories and authored knowledge are kept and a handoff note is required. **Onboarding** gives a new hire a packet (charter, department standards, recent decisions) and a buddy.

## Consequences

- Clear authority and escalation paths; consistency has a natural owner (departments own standards).
- Limiting hiring to directors prevents uncontrolled growth in headcount and spend.
- Human-defined departments keep structure predictable but mean the company cannot reorganize itself without the Board.
- Directors can become bottlenecks. Skip-level escalation, department autonomy and concurrency are the mitigations.
- Default sponsor lines between directors and departments are still an [open question](../ROADMAP.md#open-design-questions).

## Related

- [DOMAIN-MODEL: Agent](../DOMAIN-MODEL.md#agent)
- [ADR-0009](0009-work-model-and-completion-guarantees.md), [ADR-0013](0013-governance-autonomy-approvals-and-budgets.md)

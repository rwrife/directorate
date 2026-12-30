# ADR-0013: Governance: autonomy dial, approvals and budgets

- **Status:** Accepted (amended by [ADR-0019](0019-offline-authority-failover-and-budget-allowances.md): per-office budget allowances)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Humans must stay in command of a company of autonomous agents without approving every step, and spend must be controlled. The amount of human involvement should be adjustable from hands-on to nearly hands-off.

## Decision

**Policy engine.** Every tool call and state-changing command is evaluated: `evaluate(actor, action, context) → allow | deny | require_approval | require_review`. Inputs are the role's tool allowlist, autonomy level, budget status, CISO-defined rules, and whether the action follows untrusted input.

**Autonomy dial.** `supervised`, `balanced` and `autonomous`, set globally with **per-department overrides**.

**Default approvals (human):** hiring or firing an agent, spending above a threshold, destructive shell or filesystem actions, outbound external communications (email, posts), closing a goal, and changing company standards.

**Budgets (enforced by the CFO).**

- **Scopes:** company, department, goal/initiative, individual agent.
- **Ledger:** every model call is recorded (tokens in/out, estimated cost) and attributed to all applicable scopes.
- **Tiered enforcement:** warn at 80%, pause at 100% (agents in scope stop waking except for escalation and approval handling), and the human can raise the cap.
- **Pre-check:** the scheduler reserves an estimate before a wake so a single wake cannot overshoot a cap.

**Escalation.** Chain of command by default; skip-level when blocked or for security issues ([ADR-0009](0009-work-model-and-completion-guarantees.md)).

**Rituals and meetings** (standups, design reviews, retrospectives, quarterly planning, postmortems) are scheduled triggers; meetings are capped by turns and tokens and must produce written minutes and an outcome. Significant decisions are written as decision records linked to work.

## Consequences

- Humans can tune oversight to their trust level while sandboxing and auditing stay on.
- Per-scope budgets make cost predictable; the ledger and reservation add accounting complexity.
- Cost estimates depend on price tables or user input, and local models need a costing approach (open question).
- Many approval kinds can overwhelm the Board; notification and batching UX across CLI, TUI, web and chat gateways needs design.

## Related

- [ARCHITECTURE: Governance](../ARCHITECTURE.md#11-governance)
- [DOMAIN-MODEL: Approval, Budget and ledger](../DOMAIN-MODEL.md#approval)
- [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md), [ADR-0012](0012-security-posture.md)

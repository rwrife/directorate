# ADR-0020: Conflict resolution ladder

- **Status:** Accepted (amended by [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md): the three-way merge for wiki pages runs on page revisions in the ledger; by [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md): so does the merge for other company files; and by [ADR-0032](0032-roaming-part-4-conflicts-and-the-resolution-ladder.md): conflicts are found by the fold rather than recorded as `conflict.opened`)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

When offices merge after working apart, some data diverges. The Board wants offices to resolve conflicts on their own. Options ranged from purely deterministic rules, to an agent reviewing every conflict, to going straight to the human.

## Decision

Conflicts are resolved by an ordered **ladder**:

1. **Deterministic per-entity rules**, automatic and always visible in the audit trail:
   - events and messages are a set union and never conflict;
   - task and initiative status is replayed in `(hlc, office id)` order, and a transition invalid from the state reached so far is not applied;
   - placement and assignment have a single winner by fencing token, and the loser's work becomes a contribution;
   - markdown (wiki, standards, agent definitions, config) uses git three-way merge;
   - approvals are idempotent and the earliest valid Board-signed decision wins;
   - budgets are bounded counters and do not conflict by construction.
2. **Conflict record.** A `conflict.opened` event preserves **both sides**. The owning agent resolves it: the department head, the **CKO** for wiki content, the hiring director for agent definitions, the CFO for budgets. The resolution is a `conflict.resolved` event with a rationale.
3. **The Board**, when a conflict is unresolved after a time limit or touches Board-level decisions.

Nothing is silently dropped: rejected events stay in the ledger with their content, and resolved conflicts feed the CKO as lessons.

Rejected: rules only (cannot handle semantic conflicts), an agent reviewing every conflict (too expensive for what rules handle perfectly), and going straight to the human (defeats the goal that offices resolve conflicts on their own).

## Consequences

- Most merges are invisible, and genuinely ambiguous ones get a qualified owner.
- Resolver agents can make mistakes; both sides are preserved, resolutions carry rationale, and the Board sees the conflict queue.
- Conflict handling costs tokens and attention; budgets and time limits bound it.
- The full table of classes and rules lives in [MESH](../MESH.md#10-conflicts) and will grow as entities are added.

## Related

- [MESH: Conflicts](../MESH.md#10-conflicts)
- [ADR-0006](0006-markdown-company-repo-versioned-with-git.md), [ADR-0011](0011-layered-memory-with-cko-curated-knowledge.md), [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md)

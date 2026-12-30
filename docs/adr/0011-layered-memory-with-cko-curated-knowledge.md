# ADR-0011: Layered memory with CKO-curated knowledge

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Shared institutional memory and the ability for agents to ask each other questions are the reason Directorate exists. We needed to decide how memory is layered and stored, who can see what, how agents probe for knowledge, and how knowledge is kept accurate over time. A wiki that every agent writes to freely will rot.

## Decision

**Layers:** private (agent), department, company, and project/task memory.

**Substrates:** the append-only event log (raw source of truth, never forgotten), a **markdown wiki** in the company repo (curated, human-readable), and a **vector index** (`sqlite-vec`, derived and rebuildable) combined with keyword search for retrieval.

**Access control:** default-open within a company, with **per-document ACLs** for sensitive items (for example Security findings). Retrieval filters by the requesting agent's permissions *before* anything enters a prompt.

**Probing:** agents can ask via four mechanisms, tried in this default order by the `ask` tool: the **knowledge base first**, the **expert directory**, the department **ask board** (async), then a **direct message**. Unanswered questions escalate after a timeout.

**Lifecycle:** answers become **knowledge candidates**. The **CKO** (or a delegated reviewer) **promotes** a candidate to the wiki with **provenance** (links to originating events) or rejects it. The CKO periodically **compacts** history into summaries and flags stale pages. The raw event log is retained.

## Consequences

- Knowledge quality is maintained by an accountable owner, and every published entry is traceable to its source.
- The CKO is a potential bottleneck and a cost center; delegated reviewers and budgets mitigate this.
- Recall depends on retrieval quality; judging answer confidence (KB answer versus routing to an expert) is an [open question](../ROADMAP.md#open-design-questions).
- Compaction rules, staleness detection, the expert directory's construction and concurrent wiki edits are open design questions.

## Related

- [ARCHITECTURE: Knowledge system](../ARCHITECTURE.md#8-knowledge-system)
- [DOMAIN-MODEL: Knowledge entry](../DOMAIN-MODEL.md#knowledge-entry-wiki-page)
- [ADR-0004](0004-event-log-as-source-of-truth.md), [ADR-0006](0006-markdown-company-repo-versioned-with-git.md)

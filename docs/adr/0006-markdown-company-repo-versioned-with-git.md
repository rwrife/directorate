# ADR-0006: Markdown company repo versioned with git

- **Status:** Accepted (amended by [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md): wiki pages are recorded in the ledger and mirrored to `wiki/`)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Humans need to read, review, diff and edit the things that define a company: the charter, department standards, agent job descriptions, and curated knowledge. Agents also read and write these artifacts. Storing them only in a database hides them; a pure database wiki cannot be diffed or reviewed with ordinary tools.

## Decision

Each company has a **company repo**: a directory of plain markdown and YAML files, **automatically versioned with git**.

- Contains `company.yaml`, `charter.md`, `departments/*`, `agents/*.md` (frontmatter plus persona), and `wiki/` (faq, decisions, playbooks, memos, meetings, notes).
- **Markdown files are the source of truth** for these artifacts. The database holds a derived, queryable index.
- The daemon commits changes authored as the acting agent, with the originating event id in the commit trailer.
- Only **curated, human-meaningful** content is committed. Raw chatter stays in the event log. Knowledge candidates live in the event log and projections until the CKO promotes them.
- Runtime state (`.directorate/`) is gitignored.
- Documents may carry frontmatter for `acl`, `status` and `provenance`.

## Consequences

- The company is inspectable, diffable, reviewable and backed up with normal tools. Humans can edit files directly.
- Git history provides an audit trail and rollback for knowledge and org config.
- Concurrent edits by multiple agents need a strategy (per-file optimistic concurrency is proposed; this is an open question).
- Files edited outside the daemon must be detected and reconciled with the derived index.
- Keeping the index consistent with files requires a file watcher or a reload step.

## Related

- [ARCHITECTURE: The company repo and state](../ARCHITECTURE.md#5-the-company-repo-and-state)
- [ADR-0004](0004-event-log-as-source-of-truth.md), [ADR-0011](0011-layered-memory-with-cko-curated-knowledge.md)

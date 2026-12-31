# ADR-0026: Knowledge: wiki, search, questions and curation

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

[ADR-0011](0011-layered-memory-with-cko-curated-knowledge.md) sets the knowledge model: layered memory, a markdown wiki, a vector index combined with keyword search, per-document ACLs, four ways to ask (the knowledge base, the expert directory, a department's ask board, a direct message), and a CKO who promotes answers into the wiki with provenance and compacts history. It leaves open how pages are recorded so they merge across offices, how search works offline and on every platform, how an agent decides whether the knowledge base answered it, who an expert is, and when the CKO does its work. Those are ROADMAP open questions 6 to 9. Phase 4 needs answers concrete enough to build on the Phase 3 runtime.

Two facts shape the answers. First, every other piece of company state an agent changes (the org, messages, work) is a ledger entry, so it merges, replays and syncs through one mechanism. Second, `sqlite-vec` ([ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md)) is pre-1.0 and ships no build for some platforms we support (Windows on Arm, for one), while the SQLite bundled with `better-sqlite3` includes FTS5 full-text search with BM25 ranking.

## Decision

### Knowledge lives in the ledger

Wiki pages, knowledge candidates and questions are ledger entries. A page's full text travels in the entry that writes it, so a page merges, replays and syncs like everything else. Items have prefixed ids chosen by the office that creates them: `pag_` (page), `kcd_` (candidate) and `qst_` (question).

| Event | Actor | Payload |
|---|---|---|
| `wiki.page_written` | curator or Board | `page`, `base` (the revision read; null for a new page), `path`, `title`, `kind`, `department` (or null), `acl`, `body`, `resolves[]` (candidates it promotes), `sources[]` (refs it draws on) |
| `wiki.page_reviewed` | curator or Board | `page`, `revision`, `verdict` (`current`, `superseded`), `note`, `supersededBy` (a page, or null) |
| `wiki.page_archived` | curator or Board | `page`, `revision`, `reason` |
| `knowledge.candidate_proposed` | an agent that is not the curator | `candidate`, `page` (to update, or null), `base`, `title`, `kind`, `department`, `acl`, `body`, `sources[]` |
| `knowledge.rejected` | curator or Board | `candidates[]`, `reason` |
| `knowledge.review_requested` | system | `curator`, `candidates[]` (at most 10) |
| `knowledge.marked_stale` | system | `curator`, `pages[]` (each with the revision found stale; at most 10) |
| `question.asked` | agent | `question`, `body`, `to` (`@agent`, `#department` or `experts`), `routedTo[]`, `kbHits[]` (refs), `depth`, `inReplyTo` (a question, or null) |
| `question.answered` | agent or Board | `question`, `body`, `citations[]` (refs) |
| `question.escalated` | system | `question`, `to` (an agent or `board`), `level` |

- **Pages.** A page has a `kind` (`faq`, `decision`, `playbook`, `memo`, `meeting`, `note`), a path fixed when it is created (`wiki/<folder>/<slug>.md` in the folders `faq`, `decisions`, `playbooks`, `memos`, `meetings` and `notes`, for example `wiki/faq/release-schedule.md`), a status (`published`, `stale`, `superseded`, `archived`) and **provenance**: the candidates it resolved and the refs it drew on, accumulated over its revisions. A body is Markdown of at most 50,000 characters. Paths are unique ignoring case, so two pages never share a file on any platform.
- **Revisions.** A page's **revision** is the id of the entry that wrote it; its version number (1, 2, …) is for display only. Writes name the revision they read as `base`, and reviews, archives and stale marks name the revision they apply to. One that names a revision the page has moved past changes nothing, as a review of an old round does for a task. Revision ids stay unambiguous when two offices write the same page while apart.
- **Candidates.** Every answered question is a candidate, under its `qst_` id. An agent that is not the curator proposes a page, or a change to one, as a `kcd_` candidate. Candidates are `pending` until a page write resolves them (`promoted`) or the curator rejects them.
- **Refs** name what an answer or page cites: a page (`pag_…`, optionally with `#section`), a question (`qst_…`), a work item (`gol_`, `ini_`, `tsk_`) or a message (its full id). Tools accept the short message prefixes the context shows and record full ids.
- **Concurrent edits** (open question 6): a write whose `base` is not the page's current revision is rejected with "the page changed since you read it", and the writer reads it again. In a mesh, two writes on the same base from different offices are found when the logs merge. If both changed only the body, a deterministic three-way merge combines changes that do not overlap. Anything else becomes a conflict record for the curator, as [ADR-0020](0020-conflict-resolution-ladder.md) prescribes for wiki content: overlapping text, or a different title, kind, ACL or resolved candidates. A merge never widens access or resolves a candidate silently.
- **Recorded choices are facts.** The office that writes an entry resolves everything that depends on local state, such as routing, search hits and message prefixes, and records the result. Projections check recorded choices against the ledger (an agent routed to exists, is active and is not the asker; a ref exists), but never recompute them from an index, agent files or `company.yaml`. Tool allowlists decide which tools an agent is offered, not which entries are valid. Timing thresholds live in the scheduler, which records what it decides as system entries.

### The `wiki/` folder mirrors the ledger

- After a page entry applies, the daemon writes the page with its frontmatter (`id`, `title`, `kind`, `department`, `acl`, `status`, `version`, `revision`, `provenance`, `updated`, `reviewed`) and commits it, authored as whoever wrote it, with the entry id in the trailer ([ADR-0006](0006-markdown-company-repo-versioned-with-git.md)). It records each export, with the revision and file hash, in a durable export log in `.directorate/`.
- When the daemon opens a company, it reconciles `wiki/` with the ledger against that log:
  - A file that still matches its last export, but whose page has a newer revision, was interrupted, so it is exported again.
  - A file that differs from its last export was edited by a person, and is recorded as the Board's write on the exported revision.
  - A new file is recorded as a new page by the Board.
  - A missing file that had been exported is recorded as archived by the Board.
  - If a person edited a file whose page has also moved on in the ledger, the edit is recorded as a candidate from the Board for the curator to reconcile, rather than overwriting either side.
- Humans can therefore keep editing Markdown in their editor, and the ledger stays the source of truth.

### Audiences

Knowledge is default-open within a company, and every piece of it has an **audience**: the agents who may see it. The curator and the Board see everything.

- **Pages:** everyone, unless the page's `acl.read` (a list of `@handle`, `#department` and `directors`) narrows it.
- **Questions and their answers:** set by the route. A direct question is seen by the asker, the agent asked and anyone it escalates to. An ask-board question is seen by the asker, the department's members, its sponsor and anyone it escalates to. A question for the experts is seen by everyone.
- **Candidates:** an answered question keeps its question's audience; a proposed page has the audience its ACL gives it.
- **Work:** everyone. **Messages:** the readers of their channel ([ADR-0023](0023-native-agent-loop-org-records-and-messaging.md)).
- **Derived content never widens access.** A page write or proposal is rejected if anyone who could read the page could not read one of its sources, resolved candidates or citations. The fix is to narrow its ACL or leave the source out. Only the Board may publish wider than the sources, as a deliberate act. Agents may only cite what they can read.
- **Refs are rendered for the viewer.** Wherever a ref, snippet or provenance entry is shown to an agent, it is checked against that agent's access at that moment. A ref it may not read is shown as "a restricted item", with no title or text. `kbHits` are shown only to the curator and the Board.
- **The trust boundary in Phase 4 is the host.** Audiences govern what agents see, not what is stored: the ledger and the `wiki/` mirror hold restricted pages in plaintext, as they hold everything else on the user's machine. Before Phase 7 replicates them to other offices, the mesh design must keep restricted plaintext out of broadly replicated logs and git history. Per-document keys today cover only content-addressed artifacts ([MESH](../MESH.md)).

### Who may do what

- **The curator** is the active CKO, or the CEO if there is no active CKO. When the curator changes, its outstanding review requests and stale marks move to the new curator, keeping their age. With neither active, curation waits in the Board's queue. Delegated reviewers come with the policy language in Phase 5.
- **Writing pages:** the curator and the Board publish directly. Other agents propose candidates instead, so the wiki has one accountable editor and does not rot.
- **Reviewing and archiving pages, rejecting candidates:** the curator and the Board.
- **Asking:** any active agent, except of itself. An agent may have at most 5 open questions. A question asked while answering another is one level deeper (`depth`, from the wake's trigger), and questions stop at depth 3, so chains of questions cannot sustain wakes indefinitely.
- **Answering:** anyone in the question's audience except the asker. The first answer closes the question; a later one is rejected.
- **Escalations, review requests and stale marks:** only the system records them. The asker's home office records escalations, and the curator's home office records the rest, so two offices never record the same one.

### Search

- **One index per company per office**, derived and rebuildable ([ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md)). It is an in-memory SQLite FTS5 table with stemming, built from the company model when the company opens and updated after each batch of entries. It is never synced; every office derives its own.
- **The corpus** is what an agent could otherwise find by asking around: wiki page sections (each page split at its headings), answered questions with their answers, goals, initiatives and tasks (text, definition of done, latest result, review findings, audit notes), and the last 90 days of messages (`knowledge.message_days`). Older messages stay readable through the messages API. Pending candidates and archived pages are not searchable.
- **Filtered first, ranked on what is visible.** Search keeps only the documents in the agent's audience, then ranks those with BM25 computed from statistics over the visible documents alone. Hidden documents therefore do not even shift the order of what an agent sees. FTS5's built-in ranking uses table-wide statistics, so it is used only to find candidate matches.
- **Ranking** weights BM25 by source: wiki pages count double, answered questions one and a half times, work once, messages three quarters, and stale pages half. These are defaults to tune, not a contract.
- **Semantic search is optional**:
  - It is enabled when a company sets `knowledge.embedding_model`, for example `ollama/nomic-embed-text`. Document chunks and queries are then embedded through the provider's OpenAI-compatible embeddings endpoint, and an exact cosine scan over the visible chunks is fused with BM25 by reciprocal rank fusion.
  - By default only company-wide content is embedded: unrestricted pages, questions for the experts, and work. Restricted pages, department and direct questions, and messages stay keyword-only unless `knowledge.embed_restricted` is set, since configuring an endpoint does not by itself authorize sending private text to it.
  - Embedding runs in the background. A query is embedded with a short timeout and falls back to keyword search, so a provider outage never delays a wake.
  - Vectors are cached in `.directorate/embeddings.db` by model and text hash, and pruned when their text leaves the corpus.
  - The vector store sits behind the pluggable interface of ADR-0005. Its first implementation is an exact scan in plain SQLite; `sqlite-vec` can become a faster backend once it supports every platform we do.
  - Without an embedding model, which includes the offline demo, search is keyword-only.

### Asking and answering

- **Confidence** (open question 7) is judged by the asking agent, not a threshold. `knowledge.search` returns ranked evidence with refs, and the agent decides whether it answers the question. When the agent still asks someone, `question.asked` records the knowledge base's top hits at that moment, so the curator can see where the knowledge base fell short.
- **The four mechanisms** of ADR-0011:
  1. `knowledge.search`, which comes first and also runs automatically for every wake (see context below).
  2. `knowledge.ask` with no `to`, which routes to the expert directory.
  3. `knowledge.ask` to `#department`, the department's ask board.
  4. `knowledge.ask` to `@handle`, a direct question.

  `message.send` remains for conversation. A question differs in that it is tracked, answered once, escalated if ignored, and becomes a knowledge candidate.
- **The expert directory** (open question 9) is both declared and inferred, and uses only what everyone may see. An agent's profile has two parts:
  - its handle, name, role and department, and the `skills` declared in its definition;
  - what it has done in the open: the titles of its recent finished tasks, the unrestricted pages it wrote, and the questions for the experts it answered.

  Profiles are indexed like documents but are never returned by search, and whom a question was routed to therefore reveals nothing hidden.
- **Routing a question for the experts:** it goes to the best-matching active agent other than the asker. If nobody matches, it goes to the asker's department head, then that department's sponsor, then the curator, skipping the asker and anyone not active. If none of them is eligible, it goes to the Board's queue.
- **Routing an ask-board question:** it goes to the department's best-matching member, or the head if nobody matches, with the same skips and fallbacks. Every member of the department sees it in their context until it is answered.
- **Unanswered questions escalate** after `knowledge.answer_minutes` (default 60) without an answer. First they go to the head of the department they were routed into, then to the curator, then to the Board's queue, skipping the asker, anyone already asked and anyone not active. The scheduler's heartbeat ticker ([ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md)) checks for them.

### Curation, staleness and compaction

- **Batched, bounded review.** The curator is not woken for each candidate. The scheduler records `knowledge.review_requested` for up to 10 pending candidates not yet requested. It does so once `knowledge.review_batch` of them are waiting (default 5), or once the oldest has waited `knowledge.review_hours` (default 24). The next batch is requested only after the current one is resolved. The curator promotes candidates by writing a page that `resolves` them (consolidating duplicates into one page), or rejects them with a reason.
- **Staleness** (open question 8): a published page that has gone `knowledge.stale_days` (default 90) without a review or a new revision is marked stale, at most 10 pages per mark, and the curator is told. `wiki.review` confirms it is current, or marks it superseded by another page; a new revision also clears the mark. Search weights stale pages down but keeps them.
- **Compaction** (open question 8): when a goal closes, the curator is woken to write a summary page (`kind: note`) whose sources are the goal's work, so what was learned outlives the details.
- **Nothing is ever deleted.** The ledger keeps the raw history, archived pages leave search but stay in the ledger, and summaries are new pages that link back. Summarising old channel history is deferred until channels grow large enough to need it.

### Tools

| Tool | Who has it in the template | Does |
|---|---|---|
| `knowledge.search` | everyone | Searches what the agent may read; returns refs, titles, sources and snippets. |
| `wiki.read` | everyone | Reads a page in full with its revision; the curator also reads candidates this way. |
| `wiki.write` | the CKO and CEO publish when they are the curator; the other directors and department heads propose | Writes a new page or a new revision of one (its `base` required), resolving candidates; or proposes it as a candidate. |
| `knowledge.ask` | everyone | Asks `@handle`, `#department`, or the expert directory when `to` is omitted. Returns whom it went to and the knowledge base's top hits. |
| `knowledge.answer` | everyone | Answers a question the agent may answer, with citations. |
| `knowledge.reject` | the CKO and CEO | Rejects candidates with a reason, when the agent is the curator. |
| `wiki.review` | the CKO and CEO | Confirms a page is current, or marks it superseded, when the agent is the curator. |

The template's `knowledge.curate` placeholder becomes `knowledge.reject` and `wiki.review`. Each pull request that adds a tool also grants it in the template and tests it end to end, so starter companies can use it as soon as it ships.

### Triggers and context

- Knowledge entries leave **notices** in the knowledge projection, as work entries do in the work projection ([ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md)). A new trigger kind, **`knowledge`**, wakes their agents. The reasons are: a question was routed to you, escalated to you, or answered for you; candidates await your review; pages went stale; a goal closed and needs a summary.
- Each notice names one item (a question, candidate, page or goal). `agent.slept` lists the items the wake displayed, and only those are cleared. A notice also retires when its item is resolved: the question is answered, the candidate promoted or rejected, the page reviewed or rewritten. A failed or rate-limited wake clears nothing, and the notices wake the agent again within the rate limit.
- A knowledge wake leads with its items as a work wake does, but as summaries: a question in full, and candidates and pages by title, size and opening lines, so a batch never exhausts the prompt. The agent reads in full what it needs with `wiki.read`.
- Every wake's context gains **Questions for you**: open questions routed or escalated to the agent, and those on its department's ask board.
- Every wake's context gains **From the knowledge base**: the top three results (about 1,500 characters in all) for the wake's trigger (the message, the work item or the question), filtered by the agent's access and excluding the trigger itself. Under budget pressure it is trimmed first, before older inbox messages.
- **How you work** tells agents to search before asking, and to cite refs when they answer or write.

### Settings

`company.yaml` gains an optional `knowledge` block:

| Setting | Default |
|---|---|
| `answer_minutes` | 60 |
| `review_batch` | 5, at most 10 |
| `review_hours` | 24 |
| `stale_days` | 90 |
| `message_days` | 90 |
| `embedding_model` | unset |
| `embed_restricted` | false |

## Consequences

- Knowledge merges, replays and syncs with the rest of the company, and every published page is traceable to the questions, work and messages it came from.
- Derived content cannot carry restricted material to a wider audience except by a deliberate Board act. The price is that a curator must sometimes narrow a page or leave a source out.
- Each page revision is a full copy in the ledger. That is simple and fine at wiki scale; deltas can come later if logs grow.
- The wiki has one accountable editor. The CKO may become a bottleneck, which batching, the CEO as fallback, the Board's own curation and Phase 5's delegated reviewers mitigate.
- The search index is rebuilt in memory when a company opens, and ranking computes its statistics per query over the visible set. Both are fast at the scale of a solo company; a persistent index can replace them behind the same port.
- Keyword search misses synonyms. Embeddings fix that for companies that configure them, at the cost of an embedding call per new chunk and, for restricted content, an explicit opt-in.
- Routing by keyword profiles is crude, but every route is recorded, and escalation catches the misses.
- This amends three ADRs:
  - [ADR-0005](0005-local-first-storage-with-better-sqlite3-behind-ports.md): the first vector backend is an exact scan, not `sqlite-vec`.
  - [ADR-0006](0006-markdown-company-repo-versioned-with-git.md): wiki pages are recorded in the ledger and mirrored to `wiki/`.
  - [ADR-0020](0020-conflict-resolution-ladder.md): the three-way merge for wiki pages runs on revisions in the ledger rather than on git commits, and never merges access or resolution changes.
- Open questions 6 to 9 are answered for now. Two questions remain open: private agent notes and their placement (open question 30), and keeping restricted plaintext out of replicated logs (open question 28).

## Related

- [ADR-0011](0011-layered-memory-with-cko-curated-knowledge.md), [ADR-0023](0023-native-agent-loop-org-records-and-messaging.md), [ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md)
- [ARCHITECTURE: Knowledge system](../ARCHITECTURE.md#8-knowledge-system)
- [DOMAIN-MODEL: Question and Answer](../DOMAIN-MODEL.md#question-and-answer), [Knowledge entry](../DOMAIN-MODEL.md#knowledge-entry-wiki-page)

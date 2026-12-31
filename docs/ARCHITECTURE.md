# Architecture

> **Status: design.** Nothing here is implemented. Items marked **(proposed)** are suggestions not yet settled by an [ADR](adr/README.md). Open items are tracked in the [roadmap](ROADMAP.md#open-design-questions).
>
> **Roaming.** This document mostly describes **one office** (one machine). A company can span several offices; that design is in [MESH](MESH.md) and summarized in [section 17](#17-roaming-multi-office-mesh). Where they differ on single-writer or single-daemon assumptions, MESH wins.

## 1. Goals and constraints

The architecture serves the [vision](VISION.md). The constraints that shape it most:

| Constraint | Consequence |
|---|---|
| Local-first now, server-ready later | Core logic is independent of storage, process model and UI. Storage sits behind ports. |
| Every client (CLI, TUI, web, desktop, chat gateways) must behave consistently | A single headless daemon owns all rules; clients are thin. |
| Shared history is the heart of the product | An append-only event log is the source of truth; memory is built on it. |
| Humans must be able to read, diff and edit the company | Human-meaningful artifacts are plain markdown in a git-versioned company repo. |
| Any LLM, including local | An LLM provider port with swappable adapters, including a deterministic mock. |
| Autonomous agents are risky | A policy engine, sandboxing, budgets and an audit log wrap every action. |
| A company may span several machines that come and go | Every machine is an office with its own replica; writes never need a central coordinator; the ledger merges deterministically ([MESH](MESH.md)). |

## 2. Principles

1. **Events are the source of truth.** Every state change is an event. Current state is a projection that can be rebuilt.
2. **Markdown first.** Wiki, standards, agent definitions, decisions and memos are files a human can open.
3. **Ports and adapters.** `core` depends on interfaces for storage, LLMs, tools, clock and filesystem.
4. **Thin clients.** No business rules in any UI.
5. **One writer per log.** An office's daemon is the only writer of that office's log and serializes its writes. Concurrency is across agents within an office, and across offices through deterministic merge of their logs ([ADR-0016](adr/0016-per-office-signed-event-dag-with-checkpoints.md)).
6. **Everything an LLM touches is testable offline** through the mock provider and a virtual clock.
7. **Least privilege and untrusted-by-default content.**

## 3. System context

*The diagram shows one office. A mesh is several of these exchanging ledger entries; see [section 17](#17-roaming-multi-office-mesh).*

```mermaid
flowchart LR
    Board["Board (human)"]
    subgraph Clients
        CLI
        TUI
        Web["Web UI"]
        Desktop["Electron app"]
        GW["Chat gateways<br/>(Slack, Discord, Telegram)"]
    end
    subgraph Daemon["directoratd (daemon)"]
        API["HTTP + WebSocket API"]
        APP["Application services"]
        CORE["Domain (core)"]
        SCH["Scheduler"]
        RT["Agent runtime"]
        POL["Policy engine"]
    end
    subgraph Adapters
        DB[("SQLite<br/>events, projections, vectors")]
        REPO[("Company repo<br/>markdown + git")]
        LLM["LLM providers<br/>(vendors, local, mock)"]
        EXT["External workers<br/>(Claude Code, Codex, Copilot CLI)"]
        TOOLS["Tool host<br/>(MCP, shell, fs, browser)"]
        SBX["Sandbox<br/>(Docker / OS-level)"]
        KEY["Secrets<br/>(OS keychain)"]
    end
    Board --> Clients
    Clients --> API
    API --> APP --> CORE
    SCH --> RT
    RT --> POL
    POL --> CORE
    CORE --> DB
    CORE --> REPO
    RT --> LLM
    RT --> EXT
    RT --> TOOLS --> SBX
    LLM --> KEY
```

## 4. Layers and packages (proposed)

```mermaid
flowchart TD
    apps["apps: cli, tui, web, desktop"] -->|HTTP/WS only| daemon
    daemon --> core
    daemon --> runtime
    daemon --> storage["storage-sqlite"]
    daemon --> providers
    daemon --> tools
    runtime --> core
    storage --> core
    providers --> core
    tools --> core
    core --> shared
    apps -.->|types only| shared
```

```text
apps/
  cli/            directorate command
  tui/            terminal dashboard
  web/            local web UI
  desktop/        Electron shell around the web UI + daemon lifecycle
  scenario/       the v0.1 scenario: drives a company on any model and reports (not shipped)
packages/
  shared/         schemas, ids, event types, API contract
  core/           domain and application logic; defines ports; no I/O of its own
  storage-sqlite/ better-sqlite3 + sqlite-vec adapters for storage ports
  runtime/        native agent loop, context assembly, external-worker adapter interface
  providers/      mock, record/replay, vendor and local-model adapters
  tools/          built-in tools, MCP client/server bridge, sandbox integration
  daemon/         composition root, HTTP/WS server, process lifecycle
templates/
  software-studio/  starter company template
docs/
```

**Dependency rules** (enforced by lint or a dependency checker):

- `core` imports only `shared`. It never imports a database, vendor SDK, filesystem or UI.
- Adapters (`storage-sqlite`, `providers`, `tools`, `runtime`) depend on `core` and `shared`, never on each other except through `core` ports.
- Only `daemon` wires concrete adapters together.
- Apps never import `core`. They use the API and `shared` types. (The CLI depends on the `daemon` package only to find and spawn `directoratd`; it never imports its code. The scenario runs a daemon in-process and drives it through the API, reading only its scheduler and ledger to tell when the company is quiet and what each step cost.)

## 5. The company repo and state

Each company is a directory. Human-readable artifacts are git-versioned; runtime state is not.

```text
~/.directorate/
  config.yaml                 install-level: model providers (ADR-0024), later defaults and daemon settings
  office/                     this machine's office: its signing key and name, readable only by the user
    companies/<id>.key        the key that seals messages to each company's other offices (ADR-0029)
  companies/
    acme/                     ← company repo (git)
      company.yaml            name, template, autonomy dial, budgets, model defaults
      charter.md              mission, values, operating rules
      departments/
        engineering/
          department.yaml     head, sponsor director, review-gate config, budget, autonomy override
          standards.md        living standards document
      agents/
        cto.md                job description: YAML frontmatter + persona/system prompt
        eng-head.md
      wiki/
        faq/  decisions/  playbooks/  memos/  meetings/  notes/
      .directorate/           ← gitignored runtime state
        state.db              SQLite: event log, projections
        embeddings.db         cached embeddings for semantic search (optional; ADR-0026)
        file-exports.json     what this office last wrote or recorded of each company file (ADR-0029)
        definition.json       the company files of the last definition that loaded
        file-conflicts/       this office's file changes that lost to another office's
        sandboxes/  cache/
```

- **One SQLite database per company per office** isolates companies from each other, makes backup and deletion simple, and in a mesh each one is that office's replica ([ADR-0015](adr/0015-mesh-of-offices-for-roaming.md)).
- **Agent definitions are markdown** with frontmatter (id, role, tier, department, reports_to, model, tools, skills, budget, autonomy override). The database holds a derived, queryable index of them.
- **Where agents put their deliverables** (code repositories, documents, datasets) is an open question; a separate per-company `workspaces/` area is **(proposed)**.
- The daemon commits changes to the company repo automatically, authored as the acting agent, with the originating event id in the commit trailer. Only curated, human-meaningful content is committed; raw chatter lives in the event log.
- **The company's definition is also in the ledger** ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)): `company.yaml`, the charter, department files and agent files are recorded as `file.written` and `file.removed`, so every office of a company holds the same files. Edits made by hand are recorded when the daemon next scans them, concurrent edits are merged line by line, and a conflict keeps the current text and saves the other. The conflict has an owner, worked out from the org as it is: a department's head for its standards, an agent's hirer for its file, falling back to the CEO, and the Board for everything else. The Board settles it with `conflict.resolved`, bound to the hash of what it saw, keeping what is there, taking the change that lost or writing merged text ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)). Autonomy and the company's budget stay with their own events: the recorded `company.yaml` holds `ledger` in their place, each office writes in its own values, and an edit to them by hand is recorded as that event. If the merged files do not load, the company runs on its last valid definition until they are fixed.

## 6. Event store and projections

**Event log.** Table `events` (per company database, per office), append-only:

| Column | Notes |
|---|---|
| `seq` | local insertion order in this office's database |
| `id` | content hash of the canonical envelope |
| `office`, `office_seq` | author office and its per-office counter (a company on one machine is a mesh of one) |
| `hlc` | hybrid logical clock; the global order is `(hlc, office)` |
| `ts` | wall-clock timestamp from the clock port (informational) |
| `type` | for example `task.status_changed` |
| `actor` | agent id, `board`, or `system` |
| `subject` | id of the entity the event is about |
| `payload` | JSON validated by a schema in `shared` |
| `causation_id`, `correlation_id` | link events into chains and per-goal threads |
| `parents[]` | the author's previous entry plus the latest entries it had seen from other offices |
| `key_epoch`, `sig` | company key epoch for transit encryption; signature by the office key over the canonical envelope |

Each office's entries are signed and hash-linked, and offices cross-link their logs into a DAG. That makes edits and deletions detectable ([SECURITY](../SECURITY.md)). It is tamper-evident, not tamper-proof. See [ADR-0016](adr/0016-per-office-signed-event-dag-with-checkpoints.md), which supersedes the single linear chain of ADR-0004.

**Projections.** Current state (tasks, org chart, inboxes, budgets, expert directory, cost dashboards) is derived from events. Projections update in the same transaction as the event append **(proposed)** so reads are consistent, and can be rebuilt from scratch with a single command. In a mesh they must also be **rewindable to the last checkpoint**, because a late event from another office can sort before events already applied ([MESH](MESH.md#63-deterministic-merge-and-projections)). Event schemas are versioned; upcasters migrate old events during replay.

**Replay** powers the event-log replay view, drift tests, and debugging ("why did the company do that?").

## 7. Agent runtime and scheduling

### Wake cycle

Agents are not always running. They **wake** in response to triggers and sleep afterward, which keeps cost and concurrency bounded.

```mermaid
sequenceDiagram
    participant T as Trigger
    participant S as Scheduler
    participant R as Runtime
    participant P as Policy engine
    participant L as LLM provider
    participant C as Core
    T->>S: message, assignment, timer, approval resolved
    S->>S: check concurrency cap, budget, agent lease
    S->>R: wake(agent)
    R->>C: assemble context (role, standards, inbox, tasks, memory)
    loop until done or limits reached
        R->>L: model call
        L-->>R: reply and tool calls
        R->>P: evaluate each action
        P-->>R: allow, deny, require approval, require review
        R->>C: execute allowed actions, emit events
    end
    R->>C: write private notes, record spend
    R-->>S: sleep
```

- **Triggers:** new message or mention, task assigned or changed, approval resolved, heartbeat or standup timer, knowledge question addressed to the agent.
- **Scheduler:** event-driven and concurrent, with a configurable concurrency cap. It enforces one active wake per agent (a lease; across offices, a fenced and expiring lease held by the agent's home office, see [section 17](#17-roaming-multi-office-mesh)), checks the budget before waking, and applies per-wake limits (max model calls, max tokens, max wall time).
- **Context assembly** is token-budgeted and ordered: role and charter excerpt, department standards, current tasks and their definitions of done, unread inbox, then retrieved memory (private, department, company, project) via keyword and vector search. The first cut, its drop order under budget pressure and the loop guards are set in [ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md).
- **Provider routing:** each agent definition names a model, so a CEO can use a large model and workers a cheaper one.

**Built so far** (Phases 2 to 4, `packages/runtime`): direct messages, mentions, work, knowledge (questions, and the curator's queue), governance (approvals, Phase 5) and the Board's manual wake are the triggers. Work entries leave notices in the work projection for whoever must act next (a goal's owner, an initiative's owner, a task's assignee or reviewers, an auditor; see [ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)), and each notice wakes its agent until a wake has shown it; messages are answered first, then work, then questions. The scheduler keeps one wake per agent on its home office, coalesces triggers that arrive during a wake into one more, caps concurrent wakes, drops triggers over the hop or hourly rate limit (recording `trigger.dropped`), and on startup closes wakes a crash left open. A wake that failed because its provider was rate limited or unavailable is tried again for what is still unread after 30 seconds, doubling to at most 15 minutes until a wake succeeds; the OpenAI-compatible adapter itself retries transient failures with backoff for up to a minute, honouring `Retry-After`, and paces each provider to its `requests_per_minute` across every company on the machine ([ADR-0028](adr/0028-v0-1-release-real-providers-scenario-and-packaging.md)). Once a minute, and right after a review, it records the stalls and escalations due on its agents' tasks: a task idle for a heartbeat (`runtime.heartbeat_minutes`) stalls and wakes its assignee, each further heartbeat escalates it to its creator, the sponsor and then the Board, and each round of requested changes past the third escalates it to the sponsor. On the same check it passes on its agents' questions that nobody answered within `knowledge.answer_minutes`, waking whoever gets them, and, if the curator works from this office, asks it to review candidates and marks stale pages when they are due. Each wake assembles its context (a work wake leads with the item in full and what to do next, and every wake lists the agent's new and open work, which is dropped under budget pressure before the standards), calls the model and runs its tools within the per-wake limits (so far `message.send`; the work tools `goal.plan`, `task.assign`, `task.update`, `review.request`, `review.submit` and `work.audit`, which check the work rules before writing anything; and the knowledge tools of Phase 4), recording `agent.woke`, `model.called`, `tool.called` or `tool.denied`, `wake.limit_reached` and `agent.slept` with usage, the messages read and the work notices seen, but never prompts. A refused call is returned to the model as an error it can act on: names are matched without regard to case or a leading `@` or `#`, and a name that matches nothing comes with the names it may have meant (`Did you mean #eng?`) or the valid ones (`suggest.ts`). Offline, the demo model takes each step of the work with labelled placeholder results, so a goal runs from the Board to closed in CI; it cites the knowledge base in its replies, asks the experts what it cannot find, answers the questions routed to its agents with labelled placeholders, and as the curator rejects those placeholders. Budgets hold automatic wakes back and clip their token limits (see §11); policy evaluation comes later in Phase 5, and private notes and the other triggers in later phases.

### Hybrid runtime

The `AgentRuntime` port has two kinds of implementation:

- **Native loop (default):** Directorate's own agent loop with full control over memory, policy and org semantics.
- **External workers:** adapters that wrap existing agents such as Claude Code, Codex or Copilot CLI. They receive a task and a scoped workspace, and report back through the same events and policy checks. They trade some control for existing capability.

### Tools

Tools are exposed to agents through the tool host: MCP client/server support, built-in shell, filesystem and browser tools, and Directorate's own tools (read and write wiki, message, ask, assign, request review, and for directors only, hire). Each role has a **tool allowlist**. Risky tools execute in a **sandbox** (Docker or OS-level, chosen per platform) with **network egress allowlists**. Tool output is wrapped as untrusted data.

## 8. Knowledge system

The first build follows [ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md): pages, candidates and questions are ledger entries, search is a derived keyword index with optional embeddings, and the CKO curates in batches.

**Built so far** (Phase 4, `packages/core`, `packages/storage-sqlite` and `packages/daemon`):
- **Knowledge records.** The company model tracks pages with their revisions, audiences and provenance; candidates; questions with their routes and escalations; and the curator's queue.
- **The Board's wiki.** `directorate wiki list|show|write|edit|archive|candidates` and `/v1/companies/:slug/wiki` let the Board publish pages, revise them (naming the revision it read, so concurrent changes are refused rather than overwritten), archive them and see the candidates waiting for the curator.
- **Board search.** `directorate search` and `GET /v1/companies/:slug/knowledge/search` (with `as` to see what one agent may see) cover page sections, answered questions, work and the last 90 days of messages.
  - Results are filtered to what the viewer may see, then ranked with BM25 over that visible set and weighted by source. Common words such as "the" and "who" are ignored, unless a query has nothing else.
  - The index is an in-memory FTS5 table that the daemon fills when a company opens and updates as the model changes.
- **The `wiki/` mirror.** After a page changes, the daemon writes `wiki/<folder>/<slug>.md` with its record in the frontmatter and commits only that file, authored as whoever changed the page and citing the entry; an archived page's file is removed. Each export is logged first in `.directorate/wiki-exports.json` with the file's hash, so the mirror tells its own files from a person's edits, even after a crash.
  - Edits to a file's title, department, ACL or body are recorded as the Board's when the company opens: a revision made against the revision the file was exported from. If the page has moved on since, the revision names the snapshot it was exported from, so it merges with the changes since or becomes a conflict for the curator ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)); without that snapshot it is a candidate. A deleted file archives its page, and a new file in a page folder becomes a new page. While the daemon runs, an edit is found when its page next changes, so neither side is lost.
  - Settings the rules refuse, such as an unknown department, are dropped and the change kept as a candidate; anything still refused is saved to `.directorate/wiki-conflicts/`. Files outside the page folders are ignored.

- **Agents read and write the wiki.** `knowledge.search` searches what the agent may read and cites short refs; `wiki.read` returns a page (or one `#section` of it, subsections included) with the revision to revise it on, and lets the curator read candidates; `wiki.write` publishes for the curator and proposes a candidate for everyone else, resolving refs written as prefixes, paths or short message ids.
- **Pages written apart merge** ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)). A revision names the snapshot it read (`baseHash`: the hash of the title, kind, department, readers and body), and the knowledge projection keeps every snapshot written, merged or proposed. A revision made against an older snapshot merges its body line by line with the changes since; one whose settings differ from the base's or the page's, that promotes candidates, that changes the same lines, or that reaches an archived page is kept as a conflict for the curator. The curator or the Board resolves it with `conflict.resolved`, keeping the page, taking the revision that lost (checked as a write, its candidates left pending), or, for the curator too, writing a merged body. The curator's `wiki.write` refuses a change that would only be kept as a conflict, and the Board's revisions through the API still name only the revision they read.
- **Owners resolve conflicts** ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)). Conflict notices are worked out, not written: an open conflict that its owner has not handed to the Board is a notice for the owner until one of its wakes shows the conflict with what is present now. Each wake records what it showed in `agent.slept.conflicts` (the conflict and the present hash), so a notice returns when what is present changes and follows its owner when agents are hired, paused, resumed or offboarded, with no entry naming it. The scheduler looks for owners with notices at start and after entries that can change a conflict or who owns it, and takes a conflict trigger after messages and governance and before work. The wake shows the conflict as a delimited `<conflict>` block: why, who made each side, where and when, what each changed from the base they share as line diffs (40 changed lines a side at most, or what the change that lost would change from what is present when the base is unknown here), and the present hash to name as `against`. Every wake of an owner lists up to five of its other conflicts, dropped before the work lists. `conflict.resolve` checks the owner and `against`, chooses a whole side of a company file and never takes a removal, may write a merged page body, and acts in the `standards` class for a department's standards and in `plan` otherwise; `conflict.escalate` hands a conflict to the Board. Only directors and department heads may hold either, and the demo model keeps what is present.
  - Every message or work wake's context gains **From the knowledge base**: the top three results the agent may read for what woke it (about 1,500 characters in all), leaving out the trigger, the work above it and the messages already shown. It is the first thing dropped under budget pressure.
  - **How you work** tells agents to search before asking and to cite refs, and tells the curator it publishes while others propose.
  - The daemon shares each company's search between its API and its agents' wakes.
- **Agents ask and answer questions.** `knowledge.ask` sends a tracked question to `@handle`, to a department's ask board (`#department`) or, with no recipient, to the expert directory, recording the knowledge base's top hits for it; `knowledge.answer` answers one with citations, and the answer becomes a candidate for the curator.
  - The expert directory profiles each agent by its handle, name, role, department and declared `skills`, the titles of its latest finished tasks, the unrestricted pages it wrote and the questions for the experts it answered. A question goes to the agent whose profile matches it best (BM25, ignoring common words); an ask-board question to the department's best-matching member. When nobody matches, it goes to the department's head (the asker's, for the experts), then its sponsor, then the curator, skipping the asker and anyone inactive, and failing those to the Board.
  - Questions leave knowledge notices that wake their agents with the `knowledge` trigger: whoever a question is routed to wakes with it in full, and the asker wakes with the answer. Every wake lists the agent's new answers and its open questions (routed or passed on to it, or on its department's ask board), dropped under budget pressure after older inbox messages.
  - A question asked during a wake about another question is one level deeper, and three levels is the limit.
- **Unanswered questions are passed on.** A question still open `knowledge.answer_minutes` (default 60) after it was asked, or after it was last passed on, goes to the head of the department it went to (the routed agent's department for a direct question or the experts), then the curator, then the Board, skipping the asker, anyone it already reached and anyone inactive. The asker's home office records each step as a system `question.escalated` on its once-a-minute check, and whoever gets the question wakes with it and with who asked.
- **The Board's question queue.** `directorate question list|show|answer` and `/v1/companies/:slug/questions` list every question (open ones by default, or `--board` for those waiting for the Board), show one with its route, the knowledge base's hits and every step it was passed on, and let the Board answer any open question with citations, waking its asker.
- **The curator curates.** The curator (the CKO, or the CEO without one) promotes candidates by writing a page with `wiki.write` that resolves them, rejects the rest with `knowledge.reject` and a reason, and uses `wiki.review` to confirm a page is current (clearing a stale mark) or mark it superseded by another, refusing a review of a revision the page has moved past. The Board does the same with `directorate wiki review|reject`, `POST /v1/companies/:slug/wiki/:page/review` and `POST /v1/companies/:slug/knowledge/candidates/reject`.

- **Curation comes in batches.** The curator's home office asks it to review candidates once `knowledge.review_batch` (default 5) are waiting or the oldest has waited `knowledge.review_hours` (default 24), up to 10 at a time, and marks up to 10 published pages stale once nobody has reviewed or revised them for `knowledge.stale_days` (default 90). Neither happens again until the curator has dealt with the last batch or mark, so its backlog stays bounded.
  - These, and every goal that closes, leave notices in the curator's queue, which belongs to the role: a new curator inherits it. They wake the curator with the `knowledge` trigger, and the wake leads with everything waiting as summaries (each candidate's title, size, opening lines and whether the page it changes has moved on; each stale page's path, version and opening lines; each closed goal's outcome and work), at most 10 of each, with what to do: promote or reject candidates, review or revise stale pages, and write each closed goal up as a summary page citing its work.
  - The offline demo model's curator rejects the demo's own placeholder answers, so they never reach the wiki, and leaves stale pages, closed goals and other candidates to a real model.
- **Optional semantic search.** Setting `knowledge.embedding_model` (for example `ollama/nomic-embed-text`) in `company.yaml` adds semantic search to keyword search for the Board, for `knowledge.search` and `knowledge.ask`, and for every wake's knowledge.
  - Providers embed text through the OpenAI-compatible `/embeddings` endpoint. The built-in `mock` provider embeds offline with hashed character trigrams, so `mock/hash` tries the feature without a model server, though it knows nothing of meaning.
  - The daemon embeds in the background, shortly after each batch of entries, and retries with a growing wait (from a minute up to 15) while the model fails. Vectors are kept in `.directorate/embeddings.db` by model and text hash, so each text is embedded once and a restart re-embeds nothing; vectors whose text leaves the corpus are pruned.
  - Only what everyone may read is embedded (unrestricted pages, questions for the experts and work) unless `knowledge.embed_restricted` is set, which adds restricted pages, department and direct questions, and messages.
  - A query is embedded before searching, waiting at most 2 seconds; after a failure, searches stay keyword-only for a minute. Search then ranks the visible embedded documents by cosine similarity (an exact scan, halving stale pages) and fuses that with the keyword ranking by reciprocal rank fusion, so a result both agree on leads and one worded differently is still found. Until a query or a document is embedded, it is matched by keyword alone.
  - `knowledge.message_days` (default 90) sets how many days of messages search covers.

- **The knowledge loop runs offline.** On the demo model, an agent answering a message cites the best result from its wake's knowledge base, mentioning no one. Asked a real question (at least four words ending in "?") that its context has nothing on, it calls `knowledge.search`, and if that finds nothing but the message itself, asks the experts with `knowledge.ask` and says whom. Whoever the question reaches answers with a labelled placeholder, the curator rejects that answer as a candidate, and the answered question is still found by the next agent asked the same thing.

- **Governance runs offline too.** On the demo model, a director whose message asks it to hire calls `org.propose_hire` for someone `like` the first active member of the department the message names (else of the largest department), as `<their handle>-2` or the next free number, and tells the asker the approval and whom it waits for. A reviewer woken for a request with `approval.review` approves it with a note saying no real check was made. A daemon test hires an engineer this way (the CISO reviews the unbuilt tools the hire would get, then the Board approves), caps engineering below its spend so the goal the CEO plans waits, and raises the cap so the goal closes.

### Layers

| Layer | Visibility | Examples |
|---|---|---|
| Private | the agent | scratch notes, working memory, personal lessons |
| Department | the department | standards drafts, team conventions, local decisions |
| Company | everyone (ACLs for sensitive items) | charter, wiki, company decisions, FAQs |
| Project / task | agents on that goal/initiative/task | briefs, findings, meeting minutes |

### Substrates

1. **Event log:** the complete, ordered history. Never forgotten (raw).
2. **Markdown wiki:** curated, human-readable knowledge. Each page version is a ledger entry, mirrored to `wiki/` in the company repo and git-versioned; edits made to those files outside Directorate are recorded as the Board's.
3. **Search index:** SQLite FTS5 keyword search (BM25) over wiki pages, answered questions, work and messages, **derived and rebuildable** per office. Optional embeddings add semantic search, fused with keyword ranking, behind a pluggable vector interface whose first backend is an exact scan (`sqlite-vec` once it supports every platform).

### Access control

Memory is default-open inside a company. A page may carry a read ACL (`@handle`, `#department`, `directors`; for example, security findings), and messages are visible to their channel's readers. Retrieval filters results by the requesting agent's permissions *before* anything is ranked or enters a prompt. Questions are visible to the people their route involves, and derived content (answers, candidates, pages) never reaches a wider audience than its sources without a deliberate Board decision.

### Probing: how agents ask questions

Four mechanisms, in this default order (an agent can also pick one explicitly):

1. **Knowledge base first.** `knowledge.search` searches the wiki and history and returns ranked results with refs to cite. Every wake also retrieves the top results for whatever woke the agent. The agent judges whether they answer its question.
2. **Expert directory.** `knowledge.ask` with no recipient routes the question to the agent whose profile (declared skills plus finished tasks, written pages and answered questions) best matches it.
3. **Department ask board.** `knowledge.ask` to `#department`: routed to its best-matching member and visible to the whole department until answered.
4. **Direct question** to a specific agent: `knowledge.ask` to `@handle`.

A question is tracked, answered once (`knowledge.answer`, with citations), and escalates to a department head, then the CKO, if nobody answers in time.

```mermaid
sequenceDiagram
    participant A as Asking agent
    participant K as Knowledge base
    participant E as Expert directory
    participant X as Expert agent
    participant CKO
    A->>K: search(question)
    alt confident answer
        K-->>A: answer + citations
    else not enough
        A->>E: who knows this?
        E-->>A: candidate experts
        A->>X: ask (DM or ask board)
        X-->>A: answer
    end
    Note over A,X: question.asked / question.answered recorded
    A->>CKO: answer becomes a knowledge candidate
    CKO->>K: promote to wiki with provenance (or reject)
```

### Promotion and compaction

- **Answers are candidates.** So are pages that directors and heads propose with `wiki.write`. The curator (the CKO) reviews them in batches: it promotes candidates by writing a page that resolves them, with **provenance** (the candidates and the refs they drew on), or rejects them. Only published pages are committed to git.
- **Compaction.** When a goal closes, the CKO writes a summary page sourced from its work, and consolidates duplicates as it promotes. The raw event log is retained; summaries are new, linked pages. Pages not reviewed for 90 days are marked stale, weighted down in search and flagged for review.

## 9. Work engine

**Hierarchy:** Goal → Initiative → Task. Every level has an owner and a written **definition of done**.

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> ready
    ready --> in_progress
    in_progress --> in_review
    in_review --> in_progress: changes requested
    in_review --> done: all gates passed
    in_progress --> blocked
    blocked --> in_progress
    ready --> cancelled
    in_progress --> cancelled
    done --> [*]
    cancelled --> [*]
```

**Guaranteeing completion:**

1. **Definition of done** on every item, checkable and written down.
2. **Review gates:** the owning department reviews work against its standards (Design, QA and Security in the software-studio template) before `done`.
3. **Heartbeats and stall detection:** in-progress items must show progress. A missed heartbeat emits `task.stalled`.
4. **Escalation:** assignee, then department head, then sponsoring director, then Board. Skip-level is allowed when blocked or for security issues.
5. **Director audit** before an initiative or goal closes.
6. **Human sign-off** on goal completion, configurable.

Goals, initiatives and tasks are decomposed by the level above: the CEO decomposes goals, department heads decompose initiatives. How work is recorded, who may change it, how gates are matched to work and how stalls are detected are set in [ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md).

## 10. Communication and rituals

| Primitive | Purpose |
|---|---|
| Department channels | Ongoing department conversation |
| Direct messages | One-to-one questions and coordination |
| Threads | Discussion attached to a goal, initiative or task |
| Announcements | Company-wide notices from directors |
| Memos / RFCs | Proposal, review, approval; produce decision records |
| Meetings | Bounded multi-agent discussion with an agenda, a turn and token cap, and mandatory written minutes and outcome |

**Rituals** are scheduled triggers: daily standup (automated status roll-up), design and architecture reviews, retrospectives (lessons go to the CKO), quarterly planning (the CEO re-prioritizes), and incident postmortems. Significant decisions are written as **decision records** in the wiki, linked to the work they affect.

## 11. Governance

The first build follows [ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md): tool calls are evaluated by action class against the autonomy dial and the CISO's rules, approved actions run by themselves, budgets are token caps recorded in the ledger, and hires carry their definition.

**Built** (Phase 5, in `packages/core`, `packages/runtime` and `packages/daemon`). Budget accounting: caps are `budget.set` entries; the company's is seeded from `company.yaml`, and an edit to the file is recorded as the Board's when the daemon opens the company. Every model call counts toward the company, the agent, its department and the goal of the work that woke it (`agent.woke` records the goal), per calendar month in UTC (a goal over its life). The Board sees spend against caps with `budget show` and sets caps with `budget set`. `GET /v1/companies/:slug/budget` gives each scope's spend by office (`byOffice`) and, while offices that may spend in it are apart from this one, its share (`apart`: the offices apart, the group in touch, the share, what the group spent and what is left); `budget show` lists the spend by office of capped scopes more than one office spent in, and the shares.

Budget enforcement is in the scheduler (`packages/runtime`). A running wake reserves its token limit against its scopes. An automatic wake whose least headroom (`pause_at` × cap, less spend and the other running wakes' reservations) is below `context_tokens` is held, its triggers left unread rather than dropped, and tried again when a wake ends, when a cap changes and every minute, so it wakes once the Board raises the cap or a new month begins; otherwise its token limit is clipped to that headroom. While offices that may spend in a scope are apart, the tighter of that headroom and this office's share of the scope (below) applies. Wakes the Board starts, by hand or with a message, and escalations run anyway with the normal limit. After each wake and each cap change, and every minute, the office records `budget.threshold_crossed` for each level a scope has reached in the period (the projection keeps the first if two offices record it), and the daemon logs it as a warning. The CFO's notices for crossings come with `budget.manage`.

Approvals are in the ledger too: `approval.requested` by an agent, `approval.decided` by the next reviewer in order or by the Board at any step (its decision is final), and `approval.executed` by the requester once an approved action has run. The projection checks who may decide, that each step happens once, and that an agent has at most 5 requests pending; it leaves governance notices (`approval_review` for the next reviewer, `approval_decided` for the requester once its request is denied, decided or executed), which wake their agent with the `governance` trigger ahead of work and questions, whatever the budgets say. Directors ask the Board for decisions with `approval.request`; an identical pending request is returned rather than duplicated. The Board's queue is `approval list`, `approval show`, `approval approve` and `approval deny` (`/v1/companies/:slug/approvals`); `company show` counts the approvals waiting for the Board, and the daemon logs each as it arrives.

Tool calls are gated by the policy engine (`packages/core`'s `evaluatePolicy`). A tool that is not `routine` names its action class for each call (`goal.plan` is `plan`), and after the call is planned, so a call that would fail is refused as usual, the engine weighs the class against the agent's autonomy: its own `autonomy_override`, else its department's, else the company's. `policy` and `raise` always need the Board; `hire`, `standards`, `external` and `destructive` need it below `autonomous`; `plan` and `budget` need it when `supervised`. A gated call is not run: it is recorded as `approval.requested` with the call's arguments, the rule that applied (`class:<class>` or `autonomy:<level>`), a one-line summary from the tool and the agent's words as the reason, and the agent is told it waits for the Board (asked again, the same pending request is returned). Once the request is approved, the office where the requester works runs it as the requester, when the decision arrives or on start, whether or not agents wake by themselves: the call is planned again against the company as it is now and its entries are appended with `approval.executed` in one batch, caused by the decision. If the agent has since left, lost the tool or the call no longer applies, `approval.executed` records why instead. Either way the requester is woken to hear what happened, and the daemon logs it.

The CFO (the active director whose role is `cfo`) manages budgets with `budget.manage`, which takes a scope (`company`, `#department`, `@handle` or a goal id) and a cap in tokens, or null to remove it. Department, agent and goal caps are class `budget`, which runs at once unless the company is `supervised`; any change to the company's cap is class `raise`, which always needs the Board, and the `budget.set` it runs cites the approval. The projection accepts `budget.set` from the Board without an approval and from the CFO for other scopes, and from the CFO for the company only with an approved, not yet executed `budget.manage` raise of that cap. The daemon writes a company cap changed this way back to `company.yaml`, as the CFO, so the file still agrees with the ledger when the company is opened again. Each crossing recorded for the first time leaves the CFO a `budget_crossed` governance notice (its item is the crossing's entry), which wakes it whatever the budgets say with the crossing and the budget picture: every capped scope with its spend, cap and status, and the month's largest spenders.

Directors hire with `org.propose_hire` (`packages/core`'s `draftHire`): an individual contributor in an existing department, reporting to its head, either `like` a colleague whose role, tools, skills, model and persona it copies (with optional extra skills and persona notes), or with its own `role`, `tools` and `persona`. Without a `handle`, the hire gets the first free one of `like` or `role`, then `-2`, `-3` and so on. It is class `hire`, so the Board approves it unless the company is `autonomous`. `agent.hired` now carries the hire's `definition`, its `buddy` (the earliest-hired active colleague in the department with the same role, else its earliest-hired member, else its head) and the `reason`; the projection accepts it from a director only for that kind of hire. The org index uses an agent's file when there is one and its recorded definition otherwise, so the hire can wake at once; the daemon writes `agents/<handle>.md` from the ledger, committed as the hiring director, and loads it, after which the Board can edit the file as for template agents. The Board hires the same way with `agent hire` (`POST /companies/:slug/agents`), into any department and without an approval. A runtime hire leaves the new agent an `onboarding` notice, so it wakes at once to an onboarding packet: who hired it and why, its manager and buddy, the charter and department standards, and the newest decision pages it may read; it introduces itself before it is given work. Founding agents from the template get no packet.

Security rules tighten the autonomy dial. The CISO (the active director whose role is `ciso`) and the Board write them as `policy.rule_added` entries: an effect (`deny`, `review` or `approval`) on up to 32 tools, for everyone or narrowed to a department or an agent. No rule may name `policy.manage`, `approval.review` or `approval.request`, so the rules can always be fixed. Every call is checked against the rules after it is planned, routine ones included. A matching `deny` refuses the call and records `tool.denied` with the rule's reason. A `review` rule makes the CISO the first reviewer (the Board instead when there is no active CISO or the CISO is the caller), and an `approval` rule adds the Board, on top of whatever the class needs; the request's rule lists everything that applied, such as `class:policy rule:pol_…`. The CISO adds rules with `policy.manage` at once, and the CISO's context lists the rules in force. Removing a rule loosens the company's posture, so it is class `policy`: the Board approves it, and the `policy.rule_removed` that runs cites the approval. The projection accepts a removal from the CISO only with that approval and from the Board without one. The Board lists, adds and removes rules with `policy list`, `policy add` and `policy remove` (`/v1/companies/:slug/policy`).

Tool grants get the same review. A tool's plan can name the tools the call would grant (`org.propose_hire` names the hire's), and if any of them is not `routine` (its tool names an action class) or is not built yet, the call needs the CISO's review at every autonomy level, recorded as `grant:<tools>` in the request's rule. Hiring like `@software-engineer`, who holds `workspace.edit` and `shell.run`, is reviewed; hiring someone with only routine tools is not. The CISO decides with `approval.review` (the verdict and a note the requester is told), only when it is the next reviewer; approving passes the request on, usually to the Board, or lets it run, and denying ends it. Its review wake shows the request, why it needs approval in words, and what the requester did lately: its latest tool calls with why any failed or were denied (the wake projection keeps each agent's last 20), its latest messages and its other requests.

### Policy engine

Every tool call and state-changing command is evaluated:

```text
evaluate(actor, action, context) → allow | deny | require_approval | require_review
```

Inputs: the role's tool allowlist, the autonomy level (global with per-department overrides), budget status, CISO-defined rules, and whether the action follows untrusted input.

As built, `evaluatePolicy` weighs a call's action class against the agent's effective autonomy, the security rules that match it, and any review the call itself needs (risky tool grants), and returns allow, deny, or an approval with its reviewers in order. The allowlist is applied before it (a tool not granted is never offered), and budget status is enforced by the scheduler before a wake rather than per call. Untrusted input becomes an input when sandboxed tools that act on it land.

### Autonomy dial

`supervised` → `balanced` → `autonomous`, global with per-department overrides. At the default level these require human approval: hiring or firing, spending above a threshold, destructive shell/filesystem actions, outbound external communications, closing a goal, and changing company standards. The dial may loosen approvals but never disables sandboxing or the audit log.

### Budgets (CFO)

- **Scopes:** company, department, goal/initiative, individual agent.
- **Accounting:** every model call writes a ledger entry (tokens in/out, estimated cost) attributed to all applicable scopes.
- **Tiers:** warn at 80% (event to the CFO and Board), pause at 100% (agents in scope stop waking except for escalation and approvals), the human can raise the cap.
- **Pre-check:** the scheduler reserves an estimate before a wake so a single wake cannot blow through a cap.
- **Across offices:** a disconnected office spends from a per-office **allowance** carved by the CFO; global caps are evaluated on the merged ledger ([ADR-0019](adr/0019-offline-authority-failover-and-budget-allowances.md)).

### Hiring and offboarding

```mermaid
flowchart LR
    D["Director proposes hire<br/>(like a colleague, or a new role)"] --> P{"Policy / autonomy"}
    P -->|approval required| B["Board approves"]
    P -->|allowed| A
    B --> A["agent.hired with definition<br/>and buddy; agent can wake"]
    A --> W["agents/*.md written<br/>from the ledger, committed"]
    A --> O["Onboarding packet<br/>on its first wake"]
```

Only directors and the Board can hire. The Board pauses and resumes agents (`agent pause`, `agent resume`): a paused agent does not wake, its work stalls and escalates as any other work does, and once resumed it wakes for whatever reached it meanwhile. Offboarding (`agent offboard`) **archives** the agent: a **handoff note** is required, its open tasks move to a successor (its manager by default, or an active colleague in its department) who wakes with the note, its handle is freed and its file moves to `agents/archived/`, committed as the Board; what it wrote stays attributed to it. Department heads, sponsors and managers cannot be offboarded until they can be replaced at runtime. The Board also moves agents between offices (`agent move`, see §17).

### Security architecture (summary)

Sandboxed execution, egress allowlists, secrets in the OS keychain (encrypted-file fallback), untrusted-content handling, CISO review of tool grants and risky actions, and a hash-chained audit log. See [SECURITY](../SECURITY.md).

## 12. API surface (proposed)

- **REST** under `/v1`. Commands are explicit verbs on resources; every mutation returns the events it produced. Mutations accept an idempotency key.
- **Resources:** companies, departments, agents, goals, initiatives, tasks, channels and messages, questions, wiki pages, approvals, budgets, events.
- **WebSocket** `/v1/events/stream` for live subscriptions by company and topic, resumable from a `seq` cursor.
- **Schemas** are defined once in `shared` and used for validation, types and generated API docs.
- **Auth:** bound to localhost by default with a local bearer token stored in the OS keychain (or encrypted file). Remote auth is deferred to server mode.
- **Mesh resources (proposed):** offices, leases, placements, conflicts, checkpoints and sync status. Clients talk to their own office's API and see its replica; every response can include sync status. Office-to-office sync is a separate, signed and encrypted protocol, not this client API ([MESH](MESH.md#13-sync-and-transports)).

**Implemented so far** (contract in `packages/shared/src/api.ts`):

| Method and path | Purpose |
|---|---|
| `GET /v1/health` | Liveness, version and office id. The only route that needs no token. |
| `GET /v1/office` | This office's id, name and public key. |
| `GET /v1/templates` | Available company templates. |
| `GET /v1/providers`, `POST /v1/providers/reload` | The model providers the daemon serves: the built-in `mock` and those in `config.yaml`, whether the daemon has each key, and why the file could not be loaded if it is invalid now. The daemon also reloads the file when it changes. |
| `POST /v1/providers/:id/test` | One short completion through a provider's model: the answer, latency, attempts and usage, or why it failed. |
| `GET`, `POST /v1/companies` | List companies; create one from a template. |
| `GET`, `PATCH /v1/companies/:slug` | Company detail (offices, departments, agents, org problems, repo commit); change the autonomy level. |
| `POST /v1/companies/:slug/model` | The Board sets the model of every agent without its own, of one tier, or of one agent, in `company.yaml` or the agent's file, committed as the Board. A provider the daemon does not serve is refused. |
| `GET /v1/companies/:slug/agents` | Hired agents (identity and status from the ledger, model from their files, whether each is awake) and any disagreements between the two. |
| `GET /v1/companies/:slug/agents/:ref` | One agent by id or handle, with tools, skills, persona and activity (wakes, model calls, tokens, last outcome). |
| `POST /v1/companies/:slug/agents` | The Board hires an individual contributor into a department, like a colleague or with its own role, tools and persona; its file is written from the ledger and it wakes to an onboarding packet. |
| `POST /v1/companies/:slug/agents/:ref/pause`, `…/resume` | The Board pauses an agent, so it does not wake, or resumes it. |
| `POST /v1/companies/:slug/invites` | A single-use code that adds another office to the company, valid for `ttl_minutes` (15 by default, up to a day). Needs the mesh listener. |
| `POST /v1/companies/:slug/offices/:ref/revoke` | The Board revokes another office, by its name or id, with a `reason`; lists the agents whose home it was. |
| `POST /v1/office/join` | Joins a company with a code from one of its offices and hosts it here, under `slug` if given. |
| `GET /v1/companies/:slug/mesh`, `POST …/mesh/sync` | The company's offices and how this office syncs with each: addresses, agents, last sync, last error, entries taken and given; the git relay, if any, with each office's bundles there (`relay`); deferred entries and open conflicts. `sync` runs a round at once, with the relay too. |
| `GET /v1/companies/:slug/conflicts?all`, `GET …/conflicts/:conflict` | Open conflicts (with `all`, resolved ones too): the path, both sides, the owner and whether each waits for the Board; one conflict adds the base, both texts, what each changed and the hash of what is present. A conflict is named by its id or a unique prefix of 8 or more. |
| `POST /v1/companies/:slug/conflicts/:conflict/resolve` | The Board resolves a conflict `against` the hash of what it saw (or `none`), keeping `current`, `proposed` or `merged` `content`, with a `reason`; refused if the file changed since. |
| `POST /v1/companies/:slug/agents/:ref/move` | The Board moves an agent to another enrolled office, by its name or id, which wakes it from then on; `force` moves it from an office that has not synced lately. |
| `POST /v1/companies/:slug/agents/:ref/offboard` | The Board offboards an agent with a handoff note: its open tasks go to a successor (by default its manager), its handle is freed and its file is archived. |
| `POST /v1/companies/:slug/agents/:ref/wake` | The Board wakes an agent and gets an answer once it is asleep again: outcome, usage and the messages it posted. Agents also wake by themselves for direct messages, mentions and work, unless the daemon runs with `--no-agents`. |
| `GET /v1/companies/:slug/agents/:ref/inbox` | The agent's unread messages: its channels plus mentions, excluding its own. |
| `GET /v1/companies/:slug/channels` | `#company`, every department channel, and direct conversations that have messages. |
| `GET /v1/companies/:slug/channels/:channel/messages?limit` | The latest messages of a channel, named by id, `#name` or `@handle` (a DM with the Board). |
| `POST /v1/companies/:slug/messages` | The Board posts to `@handle`, `#company`, `#<department>` or a channel id; `@mentions` are resolved now. |
| `GET`, `POST /v1/companies/:slug/goals` | List goals, open ones first; the Board sets a goal for the CEO, with an outcome, a definition of done, a priority and whether it needs the Board's sign-off. |
| `GET /v1/companies/:slug/goals/:goal` | A goal with its initiatives and their tasks, audits, sign-offs and auditor. Work items are named by id or a unique prefix of one. |
| `POST /v1/companies/:slug/goals/:goal/sign-off` | The Board approves (closes) or rejects (reopens) an audited goal that awaits its sign-off. |
| `GET /v1/companies/:slug/initiatives/:initiative` | An initiative with its scope, tasks, auditor and audits. |
| `GET /v1/companies/:slug/tasks?assignee&status` | Tasks, open ones unless `status` is a task status or `all`, with stalls and escalations flagged. |
| `GET /v1/companies/:slug/tasks/:task` | A task with its gates and reviewers, submitted results, reviews, updates and escalations. |
| `POST /v1/companies/:slug/work/:item/cancel` | The Board cancels a goal, initiative or task, and every open item under it. |
| `GET`, `POST /v1/companies/:slug/wiki?status` | List wiki pages; the Board writes one. |
| `GET`, `PATCH /v1/companies/:slug/wiki/:page` | A page with its history; the Board revises it, naming the revision it read. |
| `POST /v1/companies/:slug/wiki/:page/archive`, `…/review` | The Board archives a page, or reviews it as current or superseded by another. |
| `GET /v1/companies/:slug/knowledge/candidates?status` | Changes agents proposed for the curator, pending by default. |
| `POST /v1/companies/:slug/knowledge/candidates/reject` | The Board rejects candidates, with a reason. |
| `GET /v1/companies/:slug/knowledge/search?q&limit&as` | Ranked search over pages, messages, work and answers, as the Board or as an agent sees them. |
| `GET /v1/companies/:slug/questions?status&board`, `…/questions/:question` | The questions agents ask, or those in the Board's queue, and one with its routing and answer. |
| `POST /v1/companies/:slug/questions/:question/answer` | The Board answers a question, with citations. |
| `GET`, `POST /v1/companies/:slug/budget` | Spend against caps by scope this month; the Board sets or removes a cap. |
| `GET /v1/companies/:slug/approvals?status&board`, `…/approvals/:approval` | Approvals, pending by default or only those waiting for the Board, and one with its arguments, reviewers, decisions and outcome. |
| `POST /v1/companies/:slug/approvals/:approval/decide` | The Board approves or denies, at any step; an approved action then runs as the agent that asked. |
| `GET`, `POST /v1/companies/:slug/policy`, `…/policy/:rule/remove` | The security rules in force; the Board adds and removes them. |
| `GET /v1/companies/:slug/events?after&limit` | Page through this office's copy of the ledger by local `seq`. |
| `POST /v1/daemon/shutdown` | Stop the daemon gracefully. |
| WS `/v1/events/stream?company&after` | Backlog after the cursor, a `caught_up` marker, then live events. |

- Success bodies are `{ data }`; mutations add the `events` they produced. Errors are `{ error: { code, message, details } }` with a stable `code`.
- The daemon listens on loopback only (default port 7357). It generates a fresh bearer token at each start and writes it, with the URL and pid, to `daemon.json` in the home folder (readable only by the user); keychain storage comes later. Requests must also carry an allowed `Host` header (a DNS-rebinding guard), and WebSocket upgrades from a browser must come from a local origin.
- `POST` and `PATCH` accept an `Idempotency-Key`: a retry with the same key and body replays the first response, and the same key with a different body is a `409`.
- Other offices never use these routes. They reach the mesh listener, a separate port that serves only `/mesh/v1/...` ([§17](#17-roaming-multi-office-mesh)).

## 13. Clients

Delivery order: **CLI, TUI, web UI, Electron desktop, chat gateways** (TUI's exact position is an open question).

- **CLI** (`directorate`): command per resource, `--json` output for scripting, auto-starts the daemon when needed.
- **TUI:** a live terminal dashboard (activity feed, approvals queue, org view).
- **Web UI:** the observability views below plus goal and approval management.
- **Desktop (Electron):** a shell around the web UI that manages the daemon lifecycle.
- **Chat gateways:** bridge Slack, Discord and Telegram to the Board's interactions (status, goals, approvals). The user talks to the company through a normal chat app.

**Observability views** (all projections of the event log): org chart, live activity feed, per-goal timeline, cost dashboard, message and Q&A inspector, event-log replay.

## 14. Deployment modes

| | Local (now) | Roaming mesh (planned) | Server (later) |
|---|---|---|---|
| Process | One daemon on the user's machine, started by the CLI or desktop app | One daemon per office, each on a machine the Board owns | Long-running service |
| Storage | SQLite file per company + markdown/git repo | The same, replicated per office; the ledger merges across offices | A different storage adapter (for example Postgres) behind the same ports |
| Auth | localhost + local token | Office keys and Board keys; end-to-end encrypted sync | Real auth (for example OIDC), multi-user Board |
| Isolation | Per-company database and repo | Per-company mesh; offices opt in per company | Same, plus tenant-level isolation |

A single-office local company is a mesh of one, so the roaming design is not a separate mode to migrate to.

Locally, Directorate installs as one npm package, `directorate` ([ADR-0028](adr/0028-v0-1-release-real-providers-scenario-and-packaging.md)): a Rolldown bundle of the CLI and `directoratd` with every workspace package inlined, the templates beside it, and `better-sqlite3`, `ws`, `yaml` and `zod` as its only dependencies. The daemon looks for templates in `DIRECTORATE_TEMPLATES`, then in `templates/` beside its bundle, then in the repository's, and the CLI starts the `directoratd.js` beside it. Each release attaches the packed tarball to a GitHub Release.

Choosing raw `better-sqlite3` instead of an ORM means the storage ports must be designed carefully now; a Postgres adapter is a reimplementation of the ports, not a config switch. Keep ports coarse-grained and query-shaped to make that feasible.

**Portability rules to keep server mode possible:** no filesystem or clock access in `core`, opaque IDs (ULID/UUIDv7), async-first interfaces, no assumption of in-process shared memory between the API and the scheduler.

## 15. Testing strategy

| Technique | Purpose |
|---|---|
| Unit tests (Vitest) | Pure domain logic, state machines, policy engine |
| Port contract tests | One suite run against every adapter of a port |
| **Deterministic mock LLM** | Scripted replies so agent behavior runs offline and repeatably |
| **Simulation scenarios** | A scripted whole-company run (goal in, events out) with assertions on the event log. `pnpm scenario` (`apps/scenario`) drives the starter company through five steps on any model, checking outcomes in the ledger rather than wording, and reports each step's cost and the knowledge-reuse rates; CI runs it on the demo model |
| **Event-log replay tests** | Replay recorded logs through projections to catch drift and migration bugs |
| **Record/replay** | Record real model calls once (scrubbed of secrets) and replay them in CI |
| Virtual clock | Time-dependent behavior (heartbeats, standups, timeouts) without waiting |
| **Network simulator** | Deterministic multi-office runs with partitions, delay, reordering, duplication, drops, mid-sync crashes and clock skew |
| **Convergence property tests** | For any delivery order of the same entries, every office computes the same projections |

CI never calls a real model API. The scenario's real-provider run is a separate workflow, started by hand.

## 16. Key trade-offs and risks

- **Hash-chained log vs. simplicity.** Cheap to add early, painful to retrofit; kept, and extended to per-office signed logs.
- **Availability vs. consistency in the mesh.** Leases are available under partition and repaired after merge; finality needs a quorum. We accept repair work to keep offices productive ([ADR-0017](adr/0017-overseer-deterministic-control-plane-and-fenced-leases.md)).
- **Key management.** Office keys, Board keys, key epochs and revocation are real complexity and need careful review.
- **Raw SQLite vs. ORM.** Less abstraction and dependency, more work to port later. Mitigated by coarse ports and contract tests.
- **Markdown-first vs. database-first.** Human-friendly and diffable, but concurrent edits and indexing need care. Mitigated by optimistic concurrency per file and a derived index.
- **Hierarchy vs. throughput.** Directors can bottleneck. Mitigated by skip-level escalation, department autonomy and concurrency.
- **Coordination cost.** Meetings and reviews spend tokens. Mitigated by caps, budgets and measuring overhead.
- **Hybrid runtime.** Two runtimes doubles the surface area. Mitigated by the shared port and policy layer.

## 17. Roaming (multi-office mesh)

A company can run on several of the Board's machines. Each machine is an **office** with its own daemon and replica; offices form one **mesh per company**. The full design is in [MESH](MESH.md); this section places it in the architecture.

```mermaid
flowchart LR
    subgraph Office["One office"]
        API["HTTP + WebSocket API"] --> APP["Application services"] --> CORE["Domain (core)"]
        CORE --> OV["Overseer<br/>pure state machine"]
        CORE --> LOG[("Own signed log<br/>+ replica of others")]
        MESH["mesh package<br/>sync, crypto, transports"] <--> LOG
    end
    MESH <-->|"LAN, overlay, git relay<br/>(encrypted, signed)"| PEERS["Other offices"]
```

| Concern | Where it lives | Reference |
|---|---|---|
| Overseer: leases, placement fallback, checkpoint proposals, conflict routing | `core`, as a deterministic state machine with no I/O and no LLM | [ADR-0017](adr/0017-overseer-deterministic-control-plane-and-fenced-leases.md) |
| Ledger: per-office signed logs, HLC ordering, checkpoints | `core` (rules) and `storage-sqlite` (replica store) | [ADR-0016](adr/0016-per-office-signed-event-dag-with-checkpoints.md) |
| Sync engine, transports (LAN, overlay, git relay), encryption, signing | new `mesh` package (proposed) behind ports | [ADR-0022](adr/0022-sync-transports-workspaces-and-version-skew.md) |
| Office and Board keys, enrollment, revocation | `mesh` plus the secrets adapter | [ADR-0021](adr/0021-office-trust-enrollment-keys-and-revocation.md) |
| Placement and capabilities | `core` (rules), `daemon` (capability probes) | [ADR-0018](adr/0018-placement-and-capabilities.md) |
| Offline authority, failover, allowances | `core` policy engine and scheduler | [ADR-0019](adr/0019-offline-authority-failover-and-budget-allowances.md) |
| Conflict records and resolution | `core`; resolver agents use normal tools | [ADR-0020](adr/0020-conflict-resolution-ladder.md) |

**The path of a write.** An agent action on an office is policy-checked, then appended as a signed entry to that office's own log with `parents` pointing at what the office had seen, and projected locally. The mesh package later sends it to peers as an encrypted bundle. Receiving offices verify signature, chain, trust list and protocol version, then merge it in `(hlc, office)` order, re-validating against policy, leases and the state machine.

**Home offices** ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). Every agent works from one office, the only one that wakes it. The Board moves an agent with `directorate agent move <company> <agent> <office>` (`agent.rehomed`), naming the office by its name or id. An agent's entries, its wakes and all they write, must be written by its home office as the ledger has it at their place; anything else is rejected and kept, so the work an old home does after a move never counts. When a move takes an agent away, its old home drops its queued wake, interrupts its running one and stops retrying it; when one brings it home, that office wakes it for what it has not read. Both follow the projection, so they also happen when merging other offices' entries changes which office is home. Moving an agent away from another office that has not synced with this one in the last four sync intervals is refused unless forced, since that office would go on waking the agent until it heard of the move; an office that was revoked does not count.

**Capabilities and placement** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). An office says what it can do in its `office.advertised` (`OfficeRecord.capabilities`): its operating system and architecture as Node names them, the model providers it serves, which of a fixed list of programs (git, docker, node, python, go, cargo, dotnet, java, xcodebuild, gh) were on its `PATH` when the daemon started, and the labels under `office.labels` in its `config.yaml`, kept as text. It advertises again when any of that changes: when it opens a company, and when `config.yaml` reloads with other providers or labels. An agent file's `placement` block, which the Board writes, says where the agent may work: what an office `requires` (`os`, `arch`, `tools`, `labels`), the labels it `prefers`, and a `pin` to one office by name or id. An office can host an agent when it is enrolled, has not forked, speaks at least the company's floor, has said what it can do, serves the provider of the agent's model, and meets its requirements and pin (`eligibility` in `@directorate/core`, which gives every reason it cannot). `agent move` refuses an office that cannot host the agent unless forced, and `agent show` lists the offices that can and why the others cannot. A hire works from the hiring office if that office can host it; otherwise from the office with the most labels it prefers, then the fewest agents, then the lowest id (`choosePlacement`), or from the hiring office anyway if none can. `office list` shows what each enrolled office said it can do.

**Presence** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). Each daemon keeps, in memory, when each office of a company last heard from each other one (`Presence` in `@directorate/core`, `HostedCompany.presence`). It hears from an office when it syncs with it, when that office's request opens at its mesh listener, and when it takes an entry that office wrote, as of the entry's own time, so an old entry that arrives late does not make its office look present; when it opens a company, the newest entry it holds from each office counts the same way. After each sync with an office, the two exchange everything they know (`POST /mesh/v1/companies/:id/presence`) and keep the latest time for each pair of enrolled offices, never stamping a time anew and counting one ahead of their clock as now, so a desk that cannot reach the laptop learns that the server heard from it. An office is away when nobody has heard from it in `placement.away_minutes` (`company.yaml`, 60 by default), or ever; an office is never away to itself. An office that is away cannot host agents, so `agent move` refuses it unless forced. `office list` shows when each office was last heard from and which are away. Presence is a hint: it decides nothing in the ledger. `agent move` still checks that the agent's office synced with this one directly before moving the agent away from it.

**Who may move agents** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). `agent.rehomed` may name the office the mover expects the agent to work from (`from`), why it moves (`reason`), and the `office.away` it relies on (`away`). The Board moves agents as before, and its move is rejected if it names an office the agent no longer works from. The CEO, writing at its home office like its other entries, and the Overseer, with the `overseer` actor, must name `from`, and move agents only to an enrolled office at the protocol floor. The Overseer moves an agent only from an office it reported with `office.away { office, lastHeard, reason }`, kept as `OfficeRecord.awayReports`, or from one that was revoked or retired. So of two moves of an agent made apart, the first in fold order counts and the other is rejected as stale ("@cto no longer works from Laptop"), and nothing the away office writes, wherever it sorts, undoes a failover. The projection checks only the ledger: never presence, eligibility, pins or approvals. The scheduler compares every agent's home before and after each batch of entries it takes, so it follows a move that a late entry rewinds or trust voids as well as a new one.

**The Overseer** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). `Overseer` in `@directorate/core` is pure apart from remembering when it first saw each piece of its work due. Given the company state, each agent's model and placement, this office's presence and the time, it finds the **stranded** agents: those whose office is away, below the floor, revoked, retired, or present but unable to host them, with the offices that can and the one the fallback picks (`choosePlacement`, spreading several agents as it goes). The **acting office** is the one with the lowest id among the offices this one believes present and able to write, itself included. It records `office.away` once per absence of an office with agents there; a report covers the absence until someone hears from the office again. `placement.fallback_minutes` (`company.yaml`, 30 by default) after the report, it moves those agents with `agent.rehomed` from the `overseer`, citing the report; an office that was revoked or retired needs no report, and its agents move at once. Pinned agents stay, agents no office can host stay, and agents whose office is present but cannot host them are only reported. Any other office that can write does the acting office's work once it is overdue by `fallback_minutes`. An office that hears from no other cannot tell whether they went away or it did, so its fallback moves no agent away from an office that is away; in a company of two offices, the CEO and the Board place the agents of one that goes away. Each daemon runs the Overseer after every sync round and once a minute, and right after the Board revokes an office. `office list` (`MeshView.overseer`, `isolated`, `stranded`) shows the acting office and each stranded agent with what will happen to it and when.

**The CEO places agents** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). An `office.away` the projection accepts leaves the CEO an `office_away` governance notice, which the scheduler wakes it for like other governance notices. The daemon gives the scheduler what this office observes of the others (`OfficeObservation`: away, forked, last heard from), which reaches every wake and every approved action as it runs; `overseerInputOf` builds the Overseer's input from it, the company model and the agent files, so the daemon's Overseer and the CEO's wakes see the same report. The CEO's wake for the notice opens with the office and when it was last heard from, then `placementSection`: each stranded agent with why, the offices that can host it, and what the fallback will do and when, or why it will not. The CEO's other wakes list them too, dropped before the work lists when the context is too long. `org.place { agent, office, from?, reason }` is class `plan`, so a supervised company's Board approves it; it records `agent.rehomed` by the CEO with `from` the office the agent works from, and refuses anyone but the CEO, pinned agents, and an office that cannot host the agent as this office sees it, naming the ones that can. Agent files may give it only to directors. A tool can say which arguments its approval requests record (`Tool.approvalArguments`): `org.place` records `from`, so an approved move whose agent was moved meanwhile fails, saying so, instead of undoing that move, and one to an office that went away meanwhile is refused. On the demo model, the CEO moves each agent the fallback would move, to where the fallback would.

**Spending while apart** ([ADR-0033](adr/0033-roaming-part-5-spending-while-apart.md)). Spend is counted from the merged ledger, so offices that cannot see each other's spend would each spend what a budget has left. The budget projection also counts what each office's entries spent, per scope and period (`BudgetState.spentBy`). The offices that may spend in a scope are those enrolled and not forked with active agents homed there whose spend counts toward it, each weighted by how many (`spendingWeights`): every agent for the company and a goal, a department's agents for the department, the agent for its own scope. An office is in touch with another that any office, as far as it has been told, heard from within `allowances.apart_minutes` (`company.yaml`, 5 by default); otherwise they are apart (`apartViewOf`). While offices that may spend in a capped scope are apart from this one, this office and those in touch with it may spend between them `floor(their weight / all the weight × (pause point − what the offices outside the group spent))` (`apartShare`), and a wake starts only while the group's spend, this office's reservations and `context_tokens` fit within it (`apartHeadroom`). When every office that may spend is in touch, that is the company-wide check, so a company on one machine never notices. Groups that separate holding the same entries spend at most the pause point between them; spend not yet synced when they separated, moves made apart and offices that disagree about who is apart can take a scope past it. The scheduler looks again at which offices are in touch before each wake runs and when it tries held agents again: after a wake, on a cap change, every minute and when it takes entries another office wrote. No entry records any of it.

Offices on protocols 2 and 3 do not sync with each other, so upgrade a company's offices together; a new company's floor is 3, and `board floor <company> 3` raises an older one's.

**The mesh listener** ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). With `mesh.listen` in `config.yaml`, read when the daemon starts, the daemon opens a second port for the company's other offices. It serves only these routes; the Board's API is never on it:

| Method and path | Purpose |
|---|---|
| `GET /mesh/v1/office` | Which office listens here and the protocol it speaks. Unsigned, so only a hint. |
| `POST /mesh/v1/pair` | A new office's request to join with an invite; plain JSON, authenticated by the code's secret. |
| `POST /mesh/v1/companies/:id/frontier` | The latest entry this office holds from each office, and for a forked office where it forked and the newest entry of each branch. |
| `POST /mesh/v1/companies/:id/read` | Entries after a cursor, in pages of up to 1,000; a forked office's on every branch. |
| `POST /mesh/v1/companies/:id/write` | Entries for this office's ledger, which checks each one as it checks any other. |
| `POST /mesh/v1/companies/:id/presence` | When the company's offices last heard from each other, as the caller knows it; the answer is what this office knows ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). |

The company routes carry sealed messages, sealed to the office that receives them ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). Each office has an X25519 box key (`office/box.key`), which `GET /mesh/v1/office` serves signed with its office key; a caller checks that signature against the office key the ledger enrolled, and keeps the box key for later rounds until a request sealed to it is refused. For each request the caller makes a fresh X25519 key and names it in the header (`box`); the secret between the two keys, through HKDF-SHA256 bound to the company, the direction and a hash of the request's header, gives the AES-256-GCM key for the request and the one for its response. The sender signs the header and sealed body with its office key. A request from an office that is not enrolled, or that does not open with this office's box key, is refused with `403`; a company this office does not sync is a `404`. So an office that is revoked, or that merely sees the traffic, cannot read what other offices exchange. The company key no longer seals anything between offices; pairing still hands it over. Sealing changed the envelope, so the mesh protocol became 2, and what offices say they can do made it 3 ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)); an office on another protocol is refused with a message naming both. Each office records where it can be reached, the protocol it speaks, its Board key and what it can do in an `office.advertised` entry (`mesh.advertise`, or `http://<hostname>:<port>` by default) when it opens a company whose ledger does not say so yet; only the office itself can record its own. The daemon starts the listener before it opens its companies, so it advertises once where it can be reached, and without a listener it keeps the addresses it advertised before.

**The sync loop.** Every company this office hosts syncs with each other enrolled office it can reach: at the addresses that office advertised, or at a `mesh.peers` address where it answered `GET /mesh/v1/office`. A round runs every `mesh.sync_seconds` (30 by default) and two seconds after new entries, from this office or another, so entries travel on through offices that can reach each other. Each round first records edits to the company's files, then runs the sync engine with each office that is due. An office that cannot be reached is retried after 5 seconds, doubling up to 5 minutes. The last successful sync with each office is what `agent move` checks before moving an agent away from it. `directorate office list <company>` shows it all, and `office sync <company>` runs a round at once.

**The git relay** ([ADR-0034](adr/0034-roaming-part-6-the-git-relay.md)). Offices that never reach each other sync through a git repository they can all reach, each pushing to a ref of its own: its `office.json`, its frontier in `state.sealed`, and bundles of up to 1,000 entries. `@directorate/core` has the format and the round, and the daemon's `GitRelay` is the store. A file is sealed once under a fresh AES-256-GCM key, that key wrapped for each recipient's box key through X25519 with a fresh key and HKDF-SHA256 bound to the company, the office, the file's name and the recipient, and signed by the office (`sealRelayFile`, `openRelayFile`). An office seals to itself and to every office it knows to be enrolled and not forked whose box key it has, so revoking an office needs no key rotation. A round (`runRelayRound`, against the `RelayStore` port) fetches, opens the bundles it has not taken and passes their entries to the ledger, learns box keys from `office.json` checked against the ledger's office keys, then works out from each office's state what it lacks (`entriesBeyond`, as a sync's push would), less what this office pushed for it since that state, and pushes all of it, sealed to every office it can seal to, with its own state and `office.json`. What it remembers between rounds is `RelayMemory`. In the daemon, `mesh.relays` in `config.yaml` names each company's relay by slug, as any URL `git push` takes. `GitRelay` keeps a bare mirror in the company's `.directorate/relay.git`, fetches only `refs/directorate/<company>/*`, pruning refs gone from the relay, and builds each push as a commit on the office's ref with a temporary index, so it needs no working tree; a push refused because another device of the office pushed first fetches and builds again, up to four times. Git runs without prompts, using the machine's own credentials, with `ext::` URLs disallowed, and a URL that starts with `-` is refused. `RelayMemory` is kept beside the mirror in `relay.json` with the URL, so an office pointed at another relay starts afresh. The sync loop runs a relay round after each round of direct syncs, so it passes on what they brought, and backs off from the relay as from an office it cannot reach. Opening a company waits up to 15 seconds for a round with the relay, which takes back what the office pushed there, sealed to itself. Each office compacts its own ref ([ADR-0035](adr/0035-roaming-part-7-compacting-the-relay.md)): once 16 of its bundles hold nothing that an office it pushes for lacks, by that office's own state rather than what it assumes, it drops them, keeping the entries it wrote itself in bundles sealed to itself alone, and pushes the ref as one commit with no parent, with `--force-with-lease`. `office list` (`MeshView.relay`) shows how syncing through the relay goes, why it fails, and how many bundles each office has there and when it last pushed.

**Forks** ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). An office that signs two different entries at one sequence number, as when a backup of it is restored while it still runs, has forked. The ledger keeps the entry that does not follow its chain as evidence beside it (`EventStore.appendEvidence`; a column in SQLite), so other offices' entries that name it are accepted and sync carries both branches everywhere; a fork no longer stops a sync. The trust judge voids the office's entries from the fork on, on both branches and trust facts included, and the global order breaks a tie between two branches by entry id. `office list` shows the office as forked, for the Board to revoke. When a company opens, the daemon asks each office it can reach, waiting up to 3 seconds, how far its own log goes, and takes its own entries from any that hold more before it writes anything.

**Board keys** ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). A company founded with a Board key (`company.created` names it, and `CompanyProfile.boardSince` is its genesis) counts the Board's entries only when they carry a Board signature (`board: { key, sig }` in the envelope, signed before the office signs the whole entry). The Board's entries are those whose actor is `board` and those of a type only the Board records (`BOARD_EVENT_TYPES`: the trust facts, `autonomy.changed`, `department.config_loaded` and company files). `board.enrolled` and `board.revoked` are trust facts: the judge checks a fact's Board key against the keys accepted before it in fold order, and gives every other entry its office's range for the key, from its first entry with the key's enrollment in its past through the frontier of the key's removal, as for offices. Revoking an office revokes its Board key, and neither the last office nor the last Board key can be removed. The ledger signs the Board's drafts with the office's Board key (`LedgerOptions.boardKeys`) when it has one. A company made before Board keys counts unsigned Board entries until it adopts them: its founding office records `board.enrolled` for its own key with an `adoption` listing the decisions it excludes, signed by that key (`CompanyProfile.adoption`). The judge tries the founder's adoptions in fold order in pass 1 and takes the first the projection accepts; from then on an unsigned Board entry counts only if it is in the adoption's causal past and not excluded. In pass 2 that is a sequence number per office, the newest of the office's entries in the adoption's past, since an office's entries form one chain below any fork. The daemon adopts a company in which no other office was ever enrolled when it opens it, and `board adopt` previews the unsigned decisions by office (`GET /v1/companies/:slug/board/adoption`) and adopts with `--confirm` (`POST .../board/adopt`).

Each daemon keeps its Board key in `office/board.key` beside its office key, founds companies with it, and advertises its public half in `office.advertised` (`OfficeRecord.boardKey`). An office can act for the Board when its key is enrolled for it. Otherwise the ledger's `authorize` hook refuses any batch with a Board entry, which the API returns as `403`, invites included. The files and wiki mirrors leave hand edits that would be Board entries unrecorded and keep the ledger's changes from overwriting them (`waiting()`, shown as `waitingForBoard` by `company show`); file edits are recorded at the next sync round after the office can act for the Board, and wiki edits when the `board.enrolled` arrives. Because a hire's agent file is a company file, offices that can act for the Board also write the files for hires and offboardings recorded at other offices, which settles the same file waiting at the office that made the hire. `office invite --board` makes an invite that enrolls the joining office's Board key, sent in its join request, with `office.enrolled`; `board grant` enrolls the key an office advertised, `board revoke` revokes it (never the last one), and `board list` (`GET /v1/companies/:slug/board`) shows them.

**The protocol floor** ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). `protocol.raised { floor }` is a Board entry and a trust fact, and the company's floor (`CompanyProfile.floor`) is the highest one accepted; it is null in a company made before the floor. An office advertises the protocol it speaks (`OfficeRecord.protocol`) before it writes anything else, and a new company records the founding office's advertisement and then the current protocol as its floor right after its genesis entry. The judge voids an entry, trust facts included, when a floor raise in its causal past is above the protocol its author last advertised before it, in its own log; `office.advertised` is exempt, so an office that upgrades can say so. Pass 1 checks each fact against the floors accepted before it in fold order. For other entries the judge keeps, per floor and office, the first of the office's entries below the floor that has the floor in its past, found by the same binary search as an enrollment's, so a verdict needs no walk of the past; an entry below a floor that none of its office's entries has in its past makes it look again. A daemon whose company's floor is above its own protocol only reads: the ledger's `authorize` hook refuses any batch with more than `office.advertised` with "This company needs Directorate protocol <n>; upgrade this office", the Board API refuses the same way, the scheduler wakes no agent and records nothing due (`halted`), and the files and wiki mirrors leave edits waiting. It keeps syncing, so it is current when it is upgraded. `board floor <company> <protocol>` (`POST /v1/companies/:slug/board/floor`) raises the floor once every enrolled office has advertised that protocol, and `office list` shows the floor, each office's protocol, and which ones are behind. A join request names the protocol the joining office speaks, and the inviting office refuses one below the floor.

**Pairing.** `directorate office invite <company>` makes a single-use code, held only in the daemon's memory, that names the company, this office and its addresses, and carries a 256-bit secret. `directorate office join <code>` on the new machine sends a join request to `POST /mesh/v1/pair`, proven with the secret and signed with the new office's key. The inviting office, which must be able to act for the Board, enrolls it as the Board (`office.enrolled`, and with `--board` its Board key) and replies with the company key sealed with the secret and the company's trust anchors. The new office syncs the whole ledger from the inviting office in a staging folder, checks that the history enrolls both offices, writes the company's files from the ledger, and only then hosts the company. It needs no listener of its own, since it can sync by reaching out. `directorate office revoke <company> <office>` records `office.revoked` as the Board: offices that hear of it refuse the office's requests, and it cannot join again. Its entries count only up to the last one the revoking office had seen, however they are dated: the revocation's causal past is its frontier ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). Revocations and enrollments themselves take effect in the order the ledger folds them, so of two offices that revoke each other unseen, the first revocation counts and the other does not.

**Portability rules, extended.** No assumption that peers are online together; no wall-clock trust (HLC); no reliance on a central coordinator for correctness; transports sit behind a port so a relay server can be added later without touching the ledger.

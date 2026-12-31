# Roadmap

Directorate is in **early development**: the design is written down, Phase 1 (the walking skeleton) is built, Phase 2 has agents waking to answer direct messages and mentions on the offline demo model or any OpenAI-compatible server, Phase 3 puts them to work: the CEO plans the goals the Board sets, heads assign tasks, and work passes review gates and director audits, escalating when it stalls. Phase 4 gives them a shared wiki, search and questions routed to whoever knows most, and Phase 5 governs them: approvals, security rules, token budgets, and hiring and offboarding. This roadmap is a plan, not a promise; phases may be reordered as the design firms up.

## Phases

### Phase 0: Design ✅

- Vision, architecture, domain model, glossary, security model and initial ADRs. ✅
- Roaming design: [MESH](MESH.md) and ADRs 0015 to 0022. ✅
- Design work continues alongside the build; see [Next design steps](#next-design-steps) and the [open design questions](#open-design-questions).

### Phase 1: Walking skeleton ✅

- pnpm + TypeScript monorepo with Biome, Vitest and CI on Linux and Windows. ✅ (#50)
- `shared` (schemas, ids, event envelope **including the mesh fields** `office`, `officeSeq`, `hlc`, `parents` and `sig`), `core` ports, `storage-sqlite` event store with per-office signed hash-linked log and rebuildable, rewindable projections. ✅ (#51 to #55)
- Office key generation and local signing, so a single-machine company is already **a mesh of one**. ✅ (#51, #58)
- Deterministic mock LLM provider, virtual clock and the first cut of the network simulator, with convergence property tests. ✅ (#51, #55, #56)
- The `software-studio` template and company definition loading. ✅ (#57)
- Daemon with a minimal HTTP/WS API; CLI that creates a company from the `software-studio` template and reads the event stream. ✅ (#58, #59)

Deferred from Phase 1 to the phase that needs them:

- Automatic git commits of the company repo ([ADR-0006](adr/0006-markdown-company-repo-versioned-with-git.md)): Phase 2. ✅ (#62)
- Office key in the OS keychain (today a file readable only by the user): Phase 7, with the rest of key management.
- Record/replay provider: Phase 6, to replay the v0.1 scenario against a real provider in CI. The first real provider landed in Phase 2.

### Phase 2: Org and agent runtime ✅

Design: [ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md) and [ADR-0024](adr/0024-openai-compatible-provider-and-install-config.md). The org lives in the ledger, the Board and agents message each other, and agents wake for direct messages and mentions, answer within per-wake limits, and run on the offline demo model or any OpenAI-compatible server.

1. Automatic git versioning of the company repo ([ADR-0006](adr/0006-markdown-company-repo-versioned-with-git.md)), deferred from Phase 1. ✅ (#62)
2. Org records: `department.config_loaded` and `agent.hired` at company creation, the org projection and index, and agent commands in the API and CLI. ✅ (#63)
3. Messaging: deterministic channels, `message.posted`, mentions, inboxes, and posting and reading from the API and CLI. ✅ (#64)
4. Native agent loop: context assembly, the `message.send` tool, the wake events and per-wake limits, in a new `runtime` package. ✅ (#65)
5. Scheduler: triggers, coalescing, concurrency cap, hop and rate limits (recorded as `trigger.dropped`), crash recovery, the demo mock script and a manual wake. ✅ (#66)
6. OpenAI-compatible provider and `<home>/config.yaml`. ✅ (#67)

Deferred from Phase 2 to the phase that needs them:

- Every tool beyond `message.send`: Phase 3 onward, with the work they serve. The work tools came in Phase 3 (#73, #74).
- Threads attached to work items: deferred again in Phase 3, see below.
- Checking the budget before a wake (today only per-wake limits apply): Phase 5, with budgets.
- Hiring, pausing and firing agents after founding (today the template's org is recorded once): Phase 5, with the hiring flow.
- Fenced wake leases across offices: Phase 7, part 3. Today each office wakes only the agents homed on it, and the office fence rejects an agent's entries from any other office.
- API keys in the OS keychain (today environment variables): Phase 7, with key management.

### Phase 3: Work engine ✅

Design: [ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md) (#69). Work lives in the ledger: the Board sets goals, the CEO plans them into initiatives for department heads, heads assign tasks, tasks pass their review gates, directors audit, stalls and thrash escalate, and the Board signs off. On the demo model a goal runs end to end offline.

1. Work records: goals, initiatives and tasks in the ledger, with their state machines, review rounds, audits and permissions, in the company model. ✅ (#70)
2. The Board's view: set goals, read the work tree and tasks, sign off goals and cancel items, in the API and CLI. ✅ (#71)
3. Planning and doing, in two pull requests: first work notices, work triggers and a **Your work** section in the agent's context; then the `goal.plan`, `task.assign` (with gate resolution from department files) and `task.update` tools, a blocker escalating to the task's creator. ✅ (#72, #73)
4. Reviews and audits: the `review.request`, `review.submit` and `work.audit` tools, and the template's tool lists to match. ✅ (#74)
5. Heartbeats, stall detection and escalation, and the thrash escalation: recorded by the assignee's home office, which watches its agents' tasks (`runtime.heartbeat_minutes`, default 60). ✅ (#75)
6. An offline simulation in CI: the `software-studio` company completes a goal end to end on the demo model, which takes each step of the work with labelled placeholder results. ✅ (#76)

Deferred from Phase 3 to the phase that needs them:

- Workspaces and real deliverables: a task's result is text (at most 20,000 characters) until they exist. They need their own design first ([next design step 6](#next-design-steps), [open question 15](#open-design-questions)).
- Threads attached to work items: notes, findings and audit notes are recorded on the item itself, and agents discuss work in channels and direct messages. Not yet scheduled.
- Business hours and pacing for heartbeats ([open question 19](#open-design-questions)): heartbeats count wall-clock time.
- Checking the budget before a wake, and hiring after founding: still Phase 5.

### Phase 4: Knowledge ✅

Design: [ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md) (#78). Knowledge lives in the ledger: agents search and read a wiki mirrored into the company repo, propose changes that the curator (the CKO) reviews in batches, and ask questions that the expert directory routes to whoever knows most, passed up the chain when nobody answers in time. Search is filtered to what each agent may read, ranked by keyword, and semantic too when a company configures an embedding model. On the demo model the loop runs offline.

1. Knowledge records: wiki pages, candidates and questions in the ledger, with their revisions, audiences, provenance, permissions and notices, in the company model. ✅ (#79)
2. Search: the index port with in-memory and SQLite FTS5 adapters, ranking over the visible documents, the corpus with each document's audience, the daemon keeping it current, and search for the Board in the API and CLI. ✅ (#80)
3. The wiki in the company repo: the Board's wiki commands in the API and CLI, pages mirrored to `wiki/` and committed with an export log, and edits made outside Directorate reconciled. ✅ (#81, #82)
4. Reading and writing: the `knowledge.search`, `wiki.read` and `wiki.write` tools, retrieved knowledge in every wake's context, and the template's tool lists for them. ✅ (#83)
5. Questions: the `knowledge.ask` and `knowledge.answer` tools, the expert directory, the `knowledge` trigger, escalation of unanswered questions, the Board's question queue and commands, and the template's tool lists for them. ✅ (#84, #85)
6. Curation: the `knowledge.reject` and `wiki.review` tools, batched review requests, stale pages, goal summaries, and the curation tools for the CKO and the CEO as its fallback. ✅ (#86, #87)
7. Semantic search: optional embeddings through the provider, the exact-scan vector store and hybrid ranking. ✅ (#88, #89)
8. An offline simulation: the demo model searches, asks, answers and curates, and a daemon test shows knowledge being reused. ✅ (#90)

Deferred from Phase 4 to later phases:

- Delegated reviewers to share the curator's load: deferred again by ADR-0027 until a real company shows the curator to be a bottleneck. Until then the CKO curates, the CEO stands in without one, and the Board can curate too.
- A persistent search index: the keyword index is rebuilt in memory whenever a company opens, which is fast at a solo company's scale.
- `sqlite-vec` as the vector backend, once it supports every platform we do: until then semantic search scans every vector.
- Measuring knowledge reuse with a real model, for the v0.1 definition of done: the offline test shows the loop working, not how well a model uses it.

### Phase 5: Governance ✅

Design: [ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md). Every tool call is evaluated by its action class against the autonomy dial and the CISO's rules; a gated call becomes an approval, and approved actions run by themselves. Budgets are token caps per company, department, agent and goal, recorded in the ledger, that pause work without losing it. Directors hire individual contributors whose definitions travel in the ledger, with a buddy and an onboarding packet; the Board pauses and offboards with a handoff note.

1. Budget accounting: caps and spend by scope and period in the company model, the seeded and reconciled company cap, and the Board's budget view and commands. ✅ (#93)
2. Budget enforcement: threshold crossings, pauses, reservations and clipped wakes, and what still wakes while paused. ✅ (#94)
3. Policy and approvals: the policy engine, gated tool calls, approvals executed when approved, the `governance` trigger, `approval.request`, and the Board's queue. ✅ (#95, #96)
4. The CFO: `budget.manage`, a `budget` notice for each threshold crossed, its budget context, and raising the company's cap through an approval. ✅ (#97)
5. Hiring: `org.propose_hire`, hires with their definition, agent files written from the ledger, buddies and onboarding packets. ✅ (#98, #99).
6. Pausing and offboarding: the Board's commands, handoff notes and reassigned work. ✅ (#100).
7. Security review: security rules in the policy engine, `policy.manage`, the Board's `policy` commands, `approval.review` and review of tool grants. ✅ (#101, #102)
8. An offline simulation: the demo model hires through an approval, and a budget pauses work until the Board raises it. ✅ (#103)

Deferred from Phase 5:

- Sandboxed execution moves to the workspaces design, with the file, shell and outbound tools it protects: nothing runs outside the ledger yet. Their action classes are set, so they are gated when they land, and hires granting them already get the CISO's review.
- Money: estimates from provider price tables, and caps in money rather than tokens.
- Hiring heads and directors at runtime, and replacing or re-prompting directors (open question 14), which need department heads recorded in the ledger.
- Per-office allowances, approval expiry and notification batching.

### Phase 6: MVP release (v0.1), "Slice A"

**CLI only.** A user sets a Goal; the CEO decomposes it; department heads and ICs execute with a review gate; the shared wiki and agent Q&A work. Runs end to end on the **mock LLM** and **one real provider**, with the starter template.

Design: [ADR-0028](adr/0028-v0-1-release-real-providers-scenario-and-packaging.md). Model calls retry and pace themselves and failed wakes are retried, providers and models are set from the CLI, a scenario drives the starter company through the API on any model and measures knowledge reuse, and the CLI ships as one installable package.

1. Design: ADR-0028.
2. Resilient model calls: adapter retries, `requests_per_minute` pacing, and retried failed wakes. ✅ (#106)
3. First-run commands: `provider add|list|remove|test` with config reload, and `company model`. ✅ (#107)
4. The scenario: `apps/scenario`, its report and reuse measures, and its CI run on the demo model. ✅ (#108)
5. The real-provider run: `scenario.yml` on Ollama or an OpenAI-compatible API, and the fixes it shows are needed. The first run, on `qwen2.5:7b` on a CPU runner, ran every step without a failed wake but failed them on tool use; tools now forgive and correct the mistakes it made (#117).
6. Packaging and release: the bundled `directorate` package, the template lookup and the release workflow. ✅ (#110)
7. v0.1.0: `CHANGELOG.md`, README install and quickstart, the version bump and the tag.

**Definition of done for v0.1:**

- A scripted simulation of the `software-studio` company completes a goal offline in CI. ✅ (#76, on the demo model)
- The same scenario runs against one real provider.
- Budgets pause work at 100%, approvals gate the listed actions, stalled tasks escalate. ✅ (#75, #94, #96; shown offline on the demo model in #103)
- Agents measurably reuse wiki knowledge instead of re-asking. Shown offline on the demo model (#90) and measured by the scenario on any model (#108); measuring it with a real provider remains.

### Phase 7: Roaming (mesh), after v0.1

Builds the [mesh](MESH.md) on the Phase 1 foundations, in parts, each with its own design. Order approximate:

1. **Test first:** the network simulator and convergence property tests, with the mesh invariants as assertions.
2. **Trust:** office and Board keys, trust list, pairing-code enrollment, revocation, key epochs.
3. **Sync:** anti-entropy engine and the v1 transports (LAN discovery, overlay, git relay), all behind the transport port.
4. **Overseer:** membership, fenced leases, deterministic placement fallback, capabilities and the CEO `place` tool.
5. **Repair:** checkpoints with quorum co-signing, reconcile-first, conflict records and the resolution ladder.
6. **Money and work:** per-office allowances, failover with workspace branches, the content-addressed store.
7. **Views:** office map, lease holders, conflict queue, partition indicator, per-office cost and placement views.

**Part 1** ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)): one company on two or more machines, synced directly, with each agent working at its home office. ✅

1. Design: ADR-0029. ✅ (#113)
2. The sync engine: `MeshPeer` and anti-entropy in `core`, the simulator syncing through it with duplicated and interrupted delivery, and the first invariant checks. ✅ (#114)
3. Company files in the ledger: `file.written` and `file.removed`, path rules, the three-way merge and the files projection; then values owned by domain events, recording against a baseline, applying remote changes and reloading. ✅ (#115, #116)
4. Home offices: `agent.rehomed`, `agent move`, the office fence on wakes and work, and the scheduler following moves. ✅ (#118)
5. Direct sync: the company key, the mesh listener with sealed and signed messages, `office.advertised`, peers, the sync loop and `office list`. ✅ (#119, #120, #121)
6. Pairing: `office invite`, `office join` and `office revoke`. ✅ (#122, #123)
7. Two offices in CI: daemons pair, sync both ways, work at their agents' home offices, edit the same files and converge, including after a partition. ✅ (#124)

**Part 2** ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)): trust between offices. A revoked office cannot reach back into history, a server can serve a company without acting for the Board, a revoked office cannot read the others' traffic, a forking office is cut off, and mixed versions stop instead of diverging. ✅

1. Design: ADR-0030. ✅ (#125)
2. Causal trust: causal pasts, trust decided in two passes, frontiers from the revocation's causal past, voiding with rewinds, and Board devices revoking each other. ✅ (#126)
3. Forks: both branches kept as evidence and exchanged in sync, the office void from the fork, and pulling an office's own entries before it writes. ✅ (#127)
4. Board keys, in three pull requests: Board signatures in the ledger, with `board.enrolled` and `board.revoked` judged like offices (✅ #128); then the daemon's Board keys, offices without Board authority, `office invite --board`, and `board grant`, `board revoke` and `board list` (✅ #129); then `board adopt` for companies made before Board keys (✅ #130).
5. Sealing: box keys served signed from `/mesh/v1/office`, and each request sealed to the receiving office. ✅ (#131)
6. The protocol floor: protocol 2, `protocol.raised`, entries judged by the floor in their past, and read-only offices. ✅ (#132)
7. Tests across offices: Board authority, backdating, sealing, forks and the floor across daemons in CI. ✅ (#133)

**Part 3** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)): the Overseer, presence and placement. Offices say what they can do, agents work only where they can, and when an office goes away the CEO is told and places its agents, or the Overseer does when the CEO does not. ✅

1. Design: ADR-0031. ✅ (#134)
2. Capabilities and eligibility: protocol 3, detection, `office.labels`, capabilities in the advertisement, the agent `placement` block, `eligibility`, and its use by `agent move` and hires. ✅ (#135)
3. Presence: observations carried in sync, `placement.away_minutes`, and `office list`. ✅ (#136)
4. Who may move agents: `office.away`, the projection's rules for moves by the Board, the CEO and the Overseer, the scheduler following every change of home, and invariant 10 in the simulator. ✅ (#137)
5. The Overseer: the report, the acting office, reporting absences, the fallback, and `office list`. ✅ (#138)
6. The CEO: woken by `office.away`, the placement context, and `org.place`. ✅ (#139)
7. Tests across offices: an office going away, the CEO placing its agents, the fallback, and its return across daemons in CI. ✅ (#140)

**Part 4** ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)): conflicts and the resolution ladder. Edits made apart merge, or wait for the agent that owns them to choose, and the Board sees the conflicts that are its own or that nobody settled. ✅

1. Design: ADR-0032. ✅ (#141)
2. Conflict records: conflicts and their owners, `conflict.resolved` and `conflict.escalated` from the Board, protocol 4, and `conflict list|show|resolve`. ✅ (#142)
3. Pages that merge: `baseHash`, the snapshots, and page revisions merged or kept as conflicts. ✅ (#143)
4. The owners: the `conflict` notice, the wake, `conflict.resolve` and `conflict.escalate` for agents, and the demo model. ✅ (#144)
5. Tests across offices: pages merging, owners and the Board resolving, and conflicts waiting for the Board, across daemons in CI, with invariant 11 in the simulator. ✅ (#145)

**Part 5** ([ADR-0033](adr/0033-roaming-part-5-spending-while-apart.md)): spending while apart. Offices that cannot see each other's spend each spend only a share of what the others have not spent, so between them they spend about what was left when they separated. ✅

1. ✅ Design: ADR-0033 (#146).
2. ✅ Spending apart: spend by office, weights, `allowances.apart_minutes`, the allowance in `core`, and the scheduler using it (#147).
3. ✅ Views: `budget show` and the API (#148).
4. ✅ Tests across offices: offices spending apart in the simulator, and a desk and a laptop on a small budget across daemons in CI (#149).

**Part 6** ([ADR-0034](adr/0034-roaming-part-6-the-git-relay.md)): the git relay. Offices that are never online together, or cannot reach each other, sync through a git repository they can all reach, pushing bundles sealed to each other's box keys, so the host sees only ciphertext and revoking an office needs no key rotation. ✅

1. ✅ Design: ADR-0034 (#150).
2. ✅ Sealed bundles and relay rounds in `core`, with an in-memory relay in the simulator (#151).
3. ✅ The git relay in the daemon: `mesh.relays`, fetch and push, rounds alongside direct syncs, `office sync` (#152).
4. ✅ Views: `office list` and the API (#153).
5. ✅ Tests across offices: a desk and a laptop that never connect directly converging through a bare repository in CI, with company files and wiki pages, a revoked office that cannot open what is pushed after, and a restored office taking back what it pushed (#154).

**Part 7** ([ADR-0035](adr/0035-roaming-part-7-compacting-the-relay.md)): compacting the relay. Each office drops from its own ref the bundles that every office it pushes for already holds, by its own state, so the relay holds about what offices still need rather than everything ever pushed. ✅

1. ✅ Design: ADR-0035 (#155).
2. ✅ Compaction in `core`: which bundles can go, what each bundle holds, an office's own entries kept for a restore, a push that drops files in the in-memory and git stores, and the simulator (#156).
3. ✅ Compaction in the daemon: the views, and tests across daemons (#157).

Later parts: repair (settled history, checkpoints, contributions, and placing tasks with execution leases once they run in workspaces); reach and views (LAN discovery, the mesh views).

**Definition of done:** a simulated three-office company survives partitions, offline gaps and a revoked office in CI, converging to identical projections with every mesh invariant holding; then the same scenario runs across real machines.

### After v0.1 (order approximate)

1. **TUI** (position to confirm) and richer CLI.
2. **Web UI** with the observability views (org chart, activity feed, per-goal timeline, cost dashboard, Q&A inspector, replay).
3. **Electron desktop app.**
4. **MCP** client/server, **external workers** (Claude Code, Codex, Copilot CLI), browser tool.
5. Meetings, memos/RFCs and the full set of rituals, if not already in earlier phases.
6. **Chat gateways** (Slack, Discord, Telegram).
7. **Server mode** design: storage adapter for a server database, real auth, multi-user Board.
8. Additional company templates (research lab, content studio, ...).

## Next design steps

The remaining design work, in the order we plan to tackle it:

1. **Agent loop and context assembly:** what an agent sees on each wake, token budgeting, retrieval strategy, planning and reflection. *First cut in [ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md), built in Phase 2; retrieval in [ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md), built in Phase 4; planning and reflection remain.*
2. **Policy and gate language:** how review gates, approval rules and CISO policies are expressed in config. *Review gates in [ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md); action classes, the autonomy matrix and security rules in [ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md).*
3. **Event schemas and API contract:** concrete payloads, versioning and the first set of endpoints. *Started:* the Phase 1 envelope, company events and `/v1` endpoints are in `packages/shared`; each phase extends them.
4. **Company template format:** structure, parameters, distribution and the `software-studio` content. *Done for v1 of the format:* see [templates/README.md](../templates/README.md); parameters and distribution remain open.
5. **Communication protocols:** meetings, memos/RFCs, standups and retros in detail.
6. **Workspaces and deliverables:** where agents produce real artifacts and how they relate to the company repo.
7. **UX design:** CLI grammar, TUI and web information architecture, approvals experience.
8. **Mesh protocol:** the lease and checkpoint algorithms, the sync wire format, the git relay layout, and the network simulator design.
9. **Key management:** key generation, rotation, wrapping, and recovery if every Board device is lost.

## Open design questions

These are open on purpose. Raise answers or alternatives in issues and discussions.

**Runtime and agents**

1. Which **real LLM provider** ships first in v0.1? *An OpenAI-compatible adapter, which also covers local servers ([ADR-0024](adr/0024-openai-compatible-provider-and-install-config.md)); shipped in #67.*
2. What does an agent see on a wake, and how do we budget its context across standards, tasks, inbox and retrieved memory? *First cut in [ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md); work joined it in Phase 3 ([ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)), and retrieved memory joins it in Phase 4.*
3. How are **runaway loops and thrash** (work bouncing between agents) detected beyond turn and token caps? *Messages carry a hop count and agents have a wake rate limit ([ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md), built in #66); a task that keeps failing review escalates after three rounds ([ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)).*
4. How do **external workers** receive scoped workspaces and report structured results?
5. What is the **sandbox** per OS (Docker vs. OS-level)? What is the Windows story?

**Knowledge**

6. How are **concurrent wiki edits** resolved: per-file optimistic concurrency, merge, or single-writer-per-page? *Page revisions in the ledger: a write on a stale revision is rejected, and across offices a three-way merge of body-only changes runs before a conflict goes to the CKO ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).*
7. How is retrieval **confidence** judged when the KB answers a question versus routing to an expert? *The asking agent judges from ranked, cited results; each question records what the knowledge base returned, so the CKO sees its gaps ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).*
8. What are the **compaction and staleness rules**, and how aggressively does the CKO forget? *Nothing is deleted; pages go stale after 90 days without review, and a closed goal gets a summary page ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)). Summarising channel history is still open.*
9. How is the **expert directory** built and kept current (declared, inferred from authored work, or both)? *Both: declared skills plus finished tasks, written pages and answered questions ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).*

**Organization and governance**

10. What are the default **sponsor/reporting lines** between directors and departments in the template? (Currently proposed: Engineering, Design/UX, QA to CTO; Security to CISO; Documentation to CKO; Research to CEO.)
11. How are **review gates** matched to work kinds, and who reviews when a department is busy or paused? *A task's kinds are matched against each department's `review_gate.applies_to`; the department's sponsor reviews when its head is the assignee or not active ([ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)).*
12. Where do **cost estimates** come from (provider price tables, user-supplied) and how are local models costed? *Budgets are token caps, which treat hosted and local models alike; money estimates from provider price tables come later ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)).*
13. How does the **Board** get notified and reach approvals across CLI, TUI, web and chat gateways? *First cut: an approval queue in the API and CLI, counted in the company's status and carried by the event stream that later clients and gateways subscribe to ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)).*
14. Can directors be **replaced or re-prompted** by the Board, and how does that interact with their memory? *Deferred by [ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md): until department heads are recorded in the ledger, the Board edits agent files, and re-prompting is editing the persona.*

**Platform**

15. What is the **workspace** model for deliverables (code repos, documents, datasets)?
16. Where does the **TUI** fall in delivery order, and does it share rendering code with the CLI?
17. What is the **web UI framework** and how are shared types and API clients generated?
18. How does the **daemon auth** model work for Electron and for gateways, and how is the API versioned?
19. **Real time vs. simulated time:** do companies have business hours or pacing, and how does the virtual clock extend beyond tests?
20. What is the **template format** and how are templates shared? *The format is settled for now ([templates/README.md](../templates/README.md)); sharing and distribution are still open.*
21. Naming: the CLI binary (`directorate`, a short alias?) and the daemon (`directoratd`). *Phase 1 ships `directorate` and `directoratd`; a short alias is still open.*

**Roaming (mesh)** (detail in [MESH](MESH.md#17-open-questions))

22. **Checkpoint quorum:** is a majority of enrolled, non-retired offices right? How does the Board retire an office that is gone for good? Two offices means finality pauses during any partition.
23. **Lease TTLs and clock tolerance:** default lease lengths, renewal cadence and the HLC future-drift tolerance.
24. **Duplicate work:** is "contribution reviewed by the department head" right, or should some work be discarded automatically?
25. **Honest events from a revoked office:** is there a review-and-readmit path if a lost laptop is found?
26. **Secondment mechanics:** how an agent's memory and context reach the visited office, and what limits apply.
27. **Git relay layout:** bundle format, compaction on the remote, size and rate limits.
28. **Content-addressed store:** garbage collection, and key management for per-document ACL encryption. *Also: keeping restricted wiki pages out of replicated logs and git history ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).*
29. **Transport selection and reach:** preference order when several work, and NAT traversal beyond a LAN or overlay.
30. **Private agent memory placement:** which offices may hold an agent's private memory, and how it is encrypted for them.
31. **Roaming wake cost:** the cost of context re-assembly when a roaming agent wakes on a different office.
32. **Human presence:** how "the Board is physically at this office" is detected reliably and privately.

## How to influence the roadmap

Open an issue or discussion. If you propose changing a decision that is already recorded, write an [ADR](adr/README.md) that supersedes it.

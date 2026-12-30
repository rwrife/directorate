# Roadmap

Directorate is in its **design phase**. This roadmap is a plan, not a promise; phases may be reordered as the design firms up.

## Phases

### Phase 0: Design (current)

- Vision, architecture, domain model, glossary, security model and initial ADRs. ✅
- Resolve the [open design questions](#open-design-questions) that block Phase 1.
- Detailed design of the next layer (see [Next design steps](#next-design-steps)).

### Phase 1: Walking skeleton

- pnpm + TypeScript monorepo with Biome, Vitest and CI.
- `shared` (schemas, ids, event envelope), `core` ports, `storage-sqlite` event store with hash chain and rebuildable projections.
- Deterministic mock LLM provider and virtual clock.
- Daemon with a minimal HTTP/WS API; CLI that creates a company from the `software-studio` template and reads the event stream.

### Phase 2: Org and agent runtime

- Load departments and agent definitions from the company repo; derived index.
- Native agent loop, context assembly, wake cycle, scheduler with concurrency cap and leases.
- Channels, DMs and threads.

### Phase 3: Work engine

- Goal → Initiative → Task with definitions of done.
- CEO decomposition, department-head planning, review gates.
- Heartbeats, stall detection and escalation.

### Phase 4: Knowledge

- Markdown wiki with git versioning, ACLs and provenance.
- Vector index (`sqlite-vec`) behind a pluggable interface.
- The four question mechanisms, the expert directory, CKO promotion and compaction.

### Phase 5: Governance

- Policy engine, autonomy dial and approval queue.
- Tiered budgets, ledger and CFO behavior.
- Hiring flow, onboarding packets, buddies, offboarding with handoff.
- CISO review of tool grants and risky actions; sandboxed tool execution.

### Phase 6: MVP release (v0.1), "Slice A"

**CLI only.** A user sets a Goal; the CEO decomposes it; department heads and ICs execute with a review gate; the shared wiki and agent Q&A work. Runs end to end on the **mock LLM** and **one real provider**, with the starter template.

**Definition of done for v0.1:**

- A scripted simulation of the `software-studio` company completes a goal offline in CI.
- The same scenario runs against one real provider.
- Budgets pause work at 100%, approvals gate the listed actions, stalled tasks escalate.
- Agents measurably reuse wiki knowledge instead of re-asking.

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

1. **Agent loop and context assembly:** what an agent sees on each wake, token budgeting, retrieval strategy, planning and reflection.
2. **Policy and gate language:** how review gates, approval rules and CISO policies are expressed in config.
3. **Event schemas and API contract:** concrete payloads, versioning and the first set of endpoints.
4. **Company template format:** structure, parameters, distribution and the `software-studio` content.
5. **Communication protocols:** meetings, memos/RFCs, standups and retros in detail.
6. **Workspaces and deliverables:** where agents produce real artifacts and how they relate to the company repo.
7. **UX design:** CLI grammar, TUI and web information architecture, approvals experience.

## Open design questions

These are open on purpose. Raise answers or alternatives in issues and discussions.

**Runtime and agents**

1. Which **real LLM provider** ships first in v0.1?
2. What does an agent see on a wake, and how do we budget its context across standards, tasks, inbox and retrieved memory?
3. How are **runaway loops and thrash** (work bouncing between agents) detected beyond turn and token caps?
4. How do **external workers** receive scoped workspaces and report structured results?
5. What is the **sandbox** per OS (Docker vs. OS-level)? What is the Windows story?

**Knowledge**

6. How are **concurrent wiki edits** resolved: per-file optimistic concurrency, merge, or single-writer-per-page?
7. How is retrieval **confidence** judged when the KB answers a question versus routing to an expert?
8. What are the **compaction and staleness rules**, and how aggressively does the CKO forget?
9. How is the **expert directory** built and kept current (declared, inferred from authored work, or both)?

**Organization and governance**

10. What are the default **sponsor/reporting lines** between directors and departments in the template? (Currently proposed: Engineering, Design/UX, QA to CTO; Security to CISO; Documentation to CKO; Research to CEO.)
11. How are **review gates** matched to work kinds, and who reviews when a department is busy or paused?
12. Where do **cost estimates** come from (provider price tables, user-supplied) and how are local models costed?
13. How does the **Board** get notified and reach approvals across CLI, TUI, web and chat gateways?
14. Can directors be **replaced or re-prompted** by the Board, and how does that interact with their memory?

**Platform**

15. What is the **workspace** model for deliverables (code repos, documents, datasets)?
16. Where does the **TUI** fall in delivery order, and does it share rendering code with the CLI?
17. What is the **web UI framework** and how are shared types and API clients generated?
18. How does the **daemon auth** model work for Electron and for gateways, and how is the API versioned?
19. **Real time vs. simulated time:** do companies have business hours or pacing, and how does the virtual clock extend beyond tests?
20. What is the **template format** and how are templates shared?
21. Naming: the CLI binary (`directorate`, a short alias?) and the daemon (`directoratd`).

## How to influence the roadmap

Open an issue or discussion. If you propose changing a decision that is already recorded, write an [ADR](adr/README.md) that supersedes it.

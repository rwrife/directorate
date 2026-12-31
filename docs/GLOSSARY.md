# Glossary

Terms used across the Directorate docs. If you introduce a new term, add it here.

**ACL (access control list).** Per-document rule restricting who may read or edit a wiki page or memory item. Memory is default-open within a company; ACLs protect sensitive items.

**Action class.** What a tool call does, for the policy engine: `routine`, `plan`, `budget`, `hire`, `policy`, `raise`, `standards`, `external` or `destructive`. Each class needs the Board's approval at some autonomy levels; `policy` and `raise` always do.

**Allowance.** A slice of a budget scope that one office may spend while disconnected. Carved out by the CFO; unused allowance returns on reconnect.

**Anti-entropy.** The sync procedure in which two offices compare frontiers, request the entries they lack, and validate them before accepting. Idempotent, resumable and order-independent.

**Approval.** A request for a decision, or for a tool call the policy engine gated, decided by its reviewers in order: the CISO for a security review, then the Board, which may also decide at any step. An approved call runs by itself as the agent that asked.

**Ask board.** An asynchronous, per-department list of open questions that any qualified agent may answer. One of four ways agents probe for knowledge.

**Audit log.** The tamper-evident view of the event log (see **Event log** below). Entries are signed and hash-linked, so edits and deletions are detectable.

**Autonomy dial.** A setting (supervised, balanced, autonomous) that controls how many actions need human approval. Set globally with per-department overrides.

**Board.** The human owner(s) of a company. Sets the mission, approves consequential decisions, and can intervene anywhere. Also called the Founder.

**Board key.** A signing key held by one device the Board uses. Board approvals are signed with it and are valid on every office.

**Box key.** An office's X25519 key, served from its mesh listener signed with its office key. Other offices seal their requests to it, so only that office can read them.

**Budget.** A spending limit, in tokens or currency, scoped to a company, department, goal/initiative or agent. Enforced in tiers: warn at 80%, pause at 100%, human can raise the cap.

**Buddy.** An existing agent assigned to guide a new hire through onboarding.

**Capability.** A fact an office advertises: OS and architecture, tools and runtimes, hardware, network zone, repositories present, the *names* of secrets held, availability, or human presence. Tasks declare placement constraints against capabilities. So far offices advertise their OS and architecture, model providers, tools and labels, and agents' `placement` blocks require and prefer them ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)).

**Eligible office.** An office where an agent may work: enrolled, not forked, at the protocol floor, not away, having said what it can do, serving the agent's model provider and meeting its `placement` requirements, and the office it is pinned to if it has a pin ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)).

**Charter.** The company-wide document stating mission, values and operating rules. Read by every agent on onboarding.

**Checkpoint.** A signed, quorum-co-signed marker of an agreed frontier of the ledger. History at or before a final checkpoint is never reordered.

**CKO (Chief Knowledge Officer).** Director who owns institutional memory: curates candidate knowledge into the wiki, runs compaction, and keeps the expert directory current.

**Company.** An isolated organization with its own org, memory, budget, config and company repo. One install can host many.

**Company repo.** The on-disk directory (git-versioned) holding a company's human-readable artifacts: config, charter, departments, agent definitions, wiki, decisions. State such as the event log lives alongside it in SQLite.

**Company template.** A starter bundle (departments, roles, standards, playbooks) used to create a company. The first is `software-studio`.

**Conflict record.** A first-class record that preserves both sides of a divergence that rules could not resolve, until the owning agent or the Board resolves it.

**Content-addressed store (CAS).** Storage for non-git artifacts keyed by SHA-256 hash, chunked and fetched lazily between offices.

**CEO / CTO / CFO / CISO.** Directors. CEO sets strategy and decomposes goals. CTO owns technical standards. CFO enforces budgets. CISO owns security review and posture.

**Curator.** The agent who publishes wiki pages and reviews knowledge candidates: the CKO, or the CEO if there is no active CKO. Other agents propose pages as candidates.

**Decision record.** A written decision with context, rationale and links to the work it affects. *Company* decision records live in the company wiki; the *project's* own decisions are [ADRs](adr/README.md).

**Definition of done (DoD).** Written, checkable criteria that must be true for a task, initiative or goal to close.

**Department.** A group of agents organized around a discipline, with a head and a set of standards. Defined by the human in config.

**Department head.** Tier-2 agent who leads a department, breaks initiatives into tasks and owns the department's standards and review gate.

**Director.** Tier-1 (C-level) agent. Directors give high-level instructions, guarantee completion, and are the only agents allowed to hire.

**Escalation.** Passing a blocked or stalled item up the chain of command. Skip-level escalation is allowed when blocked or for security issues.

**Event.** An immutable record of something that happened (a message, a status change, a hire, a spend). Events are the source of truth.

**Event log.** The append-only sequence of all events in a company. Each office appends to its own signed, hash-linked log, and offices cross-link their logs into a DAG; a company on one machine is a mesh of one.

**Expert directory.** A lookup of which agents own or know which topics, used to route questions.

**Fencing token (epoch).** A number that increases each time a lease changes hands. Actions cite it, so a stale holder's actions can be recognized and rejected after a merge.

**Goal.** Top-level outcome set by the Board or the CEO. Decomposed into initiatives.

**Heartbeat.** Periodic liveness and progress signal from an agent or task. Missing heartbeats trigger stall detection and escalation.

**Home office.** The office an agent normally wakes on. Changed only by an explicit handoff event (`agent.rehomed`), recorded by the Board, the CEO, or the Overseer when the agent's office is away.

**Hybrid logical clock (HLC).** A timestamp combining physical time with a logical counter, so events from different offices order consistently with causality despite imperfect clocks. Ties break by office id.

**IC (individual contributor).** Tier-3 agent who performs tasks.

**Initiative.** A bounded body of work serving a goal, owned by a department head, possibly spanning departments. Decomposed into tasks.

**Key epoch.** A generation of the company data key used to encrypt data in transit through relays. Rotated when an office is revoked.

**Knowledge base.** The company wiki plus its search index (keyword search, with optional embeddings), which also covers answered questions, work and messages. The first place agents look when they need context.

**Knowledge candidate.** An answer, lesson or finding proposed for promotion into the wiki. The curator promotes it with provenance, or rejects it.

**Late event.** An event written on an office that had not yet seen the latest checkpoint. It is re-validated against post-checkpoint state when the office reconciles.

**Lease.** A time-limited, fenced grant of authority over a scope: an agent's wake, a task's execution, or a coordination role such as placement or checkpointing.

**Meeting.** A bounded multi-agent conversation with an agenda, caps on turns and tokens, and mandatory written minutes and outcome.

**Memo / RFC.** A long-form proposal that goes through review and approval before becoming a decision.

**Memory layers.** Private (agent), department, company, and project/task memory.

**Mesh.** The set of offices enrolled in one company, kept in sync through the ledger. One mesh per company.

**MCP (Model Context Protocol).** Protocol for exposing tools and context to models. Directorate acts as both client and server.

**Office.** One machine running a Directorate daemon with its own replica of a company. The machine-level counterpart of a department.

**Onboarding packet.** The charter, department standards and recent decisions given to a new hire.

**Overseer.** The deterministic, LLM-free control plane, identical on every office, that manages membership, leases, sync, placement fallback, checkpoints and conflict routing. It keeps the mesh coherent so the CEO can focus on judgement. The present office with the lowest id writes its entries, as the `overseer` actor: it reports offices that went away (`office.away`) and, `placement.fallback_minutes` later, moves their agents to offices that can host them ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)).

**Presence.** When an office last heard from another, by syncing with it, holding its entries, or being told by a third office. An office heard from by nobody for `placement.away_minutes` is **away**, and its agents are **stranded** until it returns or they move ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)).

**Pairing code.** A short-lived, single-use code shown on an existing office and entered on a new one to authenticate the key exchange when enrolling an office.

**Placement.** The decision about which office runs a task: a Board pin, the CEO's choice among eligible offices, or the Overseer's deterministic fallback. Until tasks run in workspaces, work is placed by where its agents work.

**Policy engine.** The pure function that decides each tool call: allow it, deny it, or turn it into an approval with its reviewers, from the call's action class, the agent's autonomy, the security rules that match it and any risky tool grants.

**Port.** An interface that domain logic depends on (storage, LLM provider, tool host, clock). Implementations are adapters.

**Projection.** State derived by replaying events (for example current task status). Can be rebuilt from the event log.

**Protocol floor.** The minimum protocol version the mesh requires, recorded in the ledger with `protocol.raised` when a company is founded and when the Board raises it (`directorate board floor`). An office below it is read-only until upgraded.

**Provider adapter.** Implementation of the LLM provider port for a specific model vendor or local runtime, including the deterministic mock provider.

**Reconcile first.** The state of an office that must pull history, adopt the latest checkpoint and re-validate its unsynced events before it can write or hold leases again.

**Ref.** A short pointer that answers and pages cite and search returns: a wiki page (`pag_…`), a question (`qst_…`), a work item (`gol_`, `ini_`, `tsk_`) or a message.

**Review gate.** A check a department must pass before work is `done`, performed by the department that owns the relevant standard (Design, QA, Security, ...).

**Revocation.** A Board-signed act that removes an office from the trust list at a causal frontier, rotates the company key and triggers a secrets-rotation checklist.

**Role.** A job definition: tier, department, reports-to, model, tools and skills.

**Secondment.** *(Proposed.)* A time-bounded visit by an agent to another office to work on one task, without re-homing it.

**Security rule.** A rule the CISO or the Board writes that denies tools, or sends their calls to the CISO or the Board first, for everyone, a department or an agent. Rules only tighten what the autonomy level allows; the CISO removes one only with the Board's approval.

**Skill / playbook.** A reusable, wiki-stored procedure an agent can follow for a recurring kind of task.

**Standards.** A department's living document of conventions (design system, API conventions, security baseline) that other departments must consult and are checked against.

**Stall detection.** Noticing that a task has not progressed within expected bounds and triggering escalation.

**Store-and-forward.** Delivering data through an intermediary, such as a git remote, when peers are never online at the same time.

**Task.** The smallest assignable unit of work, owned by one agent, with a definition of done.

**Tier.** Level in the hierarchy: 1 = directors, 2 = department heads, 3 = ICs.

**Trust list.** The set of office and Board keys allowed to sign entries, derived from the ledger and sealed by checkpoints.

**Wake cycle.** One activation of an agent: assemble context, reason and act, emit events, sleep.

**Worker (external).** An agent implemented by an outside tool (Claude Code, Codex, Copilot CLI) plugged in through the runtime port.

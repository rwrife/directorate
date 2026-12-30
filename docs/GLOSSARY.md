# Glossary

Terms used across the Directorate docs. If you introduce a new term, add it here.

**ACL (access control list).** Per-document rule restricting who may read or edit a wiki page or memory item. Memory is default-open within a company; ACLs protect sensitive items.

**Ask board.** An asynchronous, per-department list of open questions that any qualified agent may answer. One of four ways agents probe for knowledge.

**Audit log.** The tamper-evident view of the [event log](#event-log). Events are hash-chained so edits and deletions are detectable.

**Autonomy dial.** A setting (supervised, balanced, autonomous) that controls how many actions need human approval. Set globally with per-department overrides.

**Board.** The human owner(s) of a company. Sets the mission, approves consequential decisions, and can intervene anywhere. Also called the Founder.

**Budget.** A spending limit, in tokens or currency, scoped to a company, department, goal/initiative or agent. Enforced in tiers: warn at 80%, pause at 100%, human can raise the cap.

**Buddy.** An existing agent assigned to guide a new hire through onboarding.

**Charter.** The company-wide document stating mission, values and operating rules. Read by every agent on onboarding.

**CKO (Chief Knowledge Officer).** Director who owns institutional memory: curates candidate knowledge into the wiki, runs compaction, and keeps the expert directory current.

**Company.** An isolated organization with its own org, memory, budget, config and company repo. One install can host many.

**Company repo.** The on-disk directory (git-versioned) holding a company's human-readable artifacts: config, charter, departments, agent definitions, wiki, decisions. State such as the event log lives alongside it in SQLite.

**Company template.** A starter bundle (departments, roles, standards, playbooks) used to create a company. The first is `software-studio`.

**CEO / CTO / CFO / CISO.** Directors. CEO sets strategy and decomposes goals. CTO owns technical standards. CFO enforces budgets. CISO owns security review and posture.

**Decision record.** A written decision with context, rationale and links to the work it affects. *Company* decision records live in the company wiki; the *project's* own decisions are [ADRs](adr/README.md).

**Definition of done (DoD).** Written, checkable criteria that must be true for a task, initiative or goal to close.

**Department.** A group of agents organized around a discipline, with a head and a set of standards. Defined by the human in config.

**Department head.** Tier-2 agent who leads a department, breaks initiatives into tasks and owns the department's standards and review gate.

**Director.** Tier-1 (C-level) agent. Directors give high-level instructions, guarantee completion, and are the only agents allowed to hire.

**Escalation.** Passing a blocked or stalled item up the chain of command. Skip-level escalation is allowed when blocked or for security issues.

**Event.** An immutable record of something that happened (a message, a status change, a hire, a spend). Events are the source of truth.

**Event log.** The append-only, hash-chained sequence of all events in a company.

**Expert directory.** A lookup of which agents own or know which topics, used to route questions.

**Goal.** Top-level outcome set by the Board or the CEO. Decomposed into initiatives.

**Heartbeat.** Periodic liveness and progress signal from an agent or task. Missing heartbeats trigger stall detection and escalation.

**IC (individual contributor).** Tier-3 agent who performs tasks.

**Initiative.** A bounded body of work serving a goal, owned by a department head, possibly spanning departments. Decomposed into tasks.

**Knowledge base.** The company wiki plus its vector index. The first place agents look when they need context.

**Knowledge candidate.** An answer, lesson or finding proposed for promotion into the wiki. The CKO (or a reviewer) promotes it with provenance.

**Meeting.** A bounded multi-agent conversation with an agenda, caps on turns and tokens, and mandatory written minutes and outcome.

**Memo / RFC.** A long-form proposal that goes through review and approval before becoming a decision.

**Memory layers.** Private (agent), department, company, and project/task memory.

**MCP (Model Context Protocol).** Protocol for exposing tools and context to models. Directorate acts as both client and server.

**Onboarding packet.** The charter, department standards and recent decisions given to a new hire.

**Port.** An interface that domain logic depends on (storage, LLM provider, tool host, clock). Implementations are adapters.

**Projection.** State derived by replaying events (for example current task status). Can be rebuilt from the event log.

**Provider adapter.** Implementation of the LLM provider port for a specific model vendor or local runtime, including the deterministic mock provider.

**Review gate.** A check a department must pass before work is `done`, performed by the department that owns the relevant standard (Design, QA, Security, ...).

**Role.** A job definition: tier, department, reports-to, model, tools and skills.

**Skill / playbook.** A reusable, wiki-stored procedure an agent can follow for a recurring kind of task.

**Standards.** A department's living document of conventions (design system, API conventions, security baseline) that other departments must consult and are checked against.

**Stall detection.** Noticing that a task has not progressed within expected bounds and triggering escalation.

**Task.** The smallest assignable unit of work, owned by one agent, with a definition of done.

**Tier.** Level in the hierarchy: 1 = directors, 2 = department heads, 3 = ICs.

**Wake cycle.** One activation of an agent: assemble context, reason and act, emit events, sleep.

**Worker (external).** An agent implemented by an outside tool (Claude Code, Codex, Copilot CLI) plugged in through the runtime port.

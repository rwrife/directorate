# Vision

## The problem

Today's agent tools fall into two camps:

1. **A single personal assistant** that is always on and helpful, but is one mind with one context.
2. **A swarm of workers** that fan out on a task, but share nothing durable. Each starts cold, reinvents conventions, contradicts the others and forgets what was decided yesterday.

Neither scales to the kind of work that needs *consistency over time and across many parts*: a suite of tools that should feel like one product, a research program that builds on its own findings, a content operation with a single voice.

Human organizations solved this problem. They have roles and reporting lines so people know who decides what. They have standards and reviews so separate teams produce compatible work. They write things down (memos, decisions, wikis) so knowledge outlives any one person. They have budgets, escalation paths and audits so work actually gets finished and money is not wasted.

## The idea

**Directorate runs AI agents as a company.**

- Agents are **employees** with roles, a manager, a department and a job description.
- **Departments** group agents around a discipline and own that discipline's **standards**.
- **Directors** (C-level agents) give high-level direction, guarantee that work is completed, and are the only ones who can hire.
- All agents share an **institutional memory**: a common history and a wiki, plus the ability to **ask each other questions** to probe for knowledge rather than guess.
- **Review gates** make departments check each other's work against the standards, so the pieces fit.
- The human is the **Board**: sets the mission, approves the consequential decisions, and can intervene anywhere.

### A worked example

You want a suite of three small tools that must feel like one product.

- Design/UX publishes a design system as a living standards document. Engineering publishes API and error-handling conventions. The CTO sets the technical baseline; the CISO sets a security baseline.
- The CEO turns your goal into initiatives, one per tool, each with a written definition of done that includes "conforms to the design system and API conventions".
- Engineering ICs build. Before a task is `done` it passes the Design review gate (UI conforms), the QA gate (tests exist and pass) and the Security gate (no new risky grants).
- Midway, an IC is unsure why the first tool stores data the way it does. It asks the knowledge base, which points to a decision record, and the expert directory, which names the agent who wrote it. The answer is recorded and the CKO promotes it to the wiki so the next agent does not have to ask.
- One initiative stalls. The heartbeat notices, the department head is nudged, then the CTO. The CTO requests a hire; you approve; the new agent receives an onboarding packet and a buddy.
- At the end, directors audit the result against the goal, and you sign off.

Consistency is not a hope; it is the output of the organization's structure.

## Design goals

1. **Shared knowledge is first-class.** Memory and agent-to-agent questioning are core, not plug-ins.
2. **Accountability by construction.** Every goal, initiative and task has an owner, a definition of done and an escalation path.
3. **Consistency through standards.** Departments own standards; review gates enforce them.
4. **Human in command, dial included.** Humans set direction and approve what matters. How much is configurable, from supervised to autonomous.
5. **Local-first and transparent.** Runs on your machine. State is plain files and SQLite. You can read, diff and version the company.
6. **Provider-agnostic.** No lock-in to a model vendor. Different roles can use different models, including local ones.
7. **Observable and replayable.** You can see what the company is doing and why, and replay history.
8. **Cost-aware.** Budgets are enforced at several scopes by the CFO, with graduated responses.
9. **General-purpose.** Departments are defined in config. Software engineering is the first template, not the only use.
10. **Safe by default.** Sandboxing, least privilege, untrusted-content handling, approvals and a tamper-evident audit log.
11. **Roaming.** A company can span several of the user's machines. Work is placed where it makes sense, machines come and go freely, and shared history converges on its own.

## Who it is for

Primary: **solo developers and hobbyists** who want a capable, inspectable team of agents on their own machine.
Later: small teams, then organizations that need server deployment, multi-user access and governance.

## Non-goals (for now)

- Not a hosted SaaS or multi-tenant cloud service. Server mode is a design constraint, not a deliverable of v1.
- Not a general workflow-automation or RPA tool.
- Not a model-training or fine-tuning platform.
- Not a replacement for human teams. Agents are organized like a company; humans remain the Board.
- Not a simulation or game of corporate life. The structure exists because it produces better outcomes, not for entertainment.

## What success looks like

- A user can create a company from a template, give it a goal, and watch it plan, execute, review and report, with every step inspectable.
- Agents demonstrably reuse knowledge: repeated questions drop over time as the wiki grows.
- Work produced by different departments is consistent with the shared standards, and violations are caught at review gates rather than after delivery.
- Spend never exceeds a configured hard budget, and the user is warned before it does.
- A stalled task always surfaces to someone who can act on it.

## Risks we are watching

| Risk | Why it matters | Direction |
|---|---|---|
| Coordination overhead | Meetings, memos and reviews cost tokens. A company can spend more on process than on work. | Meeting caps, budgets, autonomy settings, measure overhead. |
| Runaway loops and thrash | Agents can bounce work between each other indefinitely. | Turn and token caps, stall detection, director escalation. |
| Knowledge rot | A wiki full of stale or wrong entries misleads agents. | CKO curation, provenance on every entry, compaction, staleness review. |
| Hierarchy as a bottleneck | Everything funneling through directors slows work. | Skip-level escalation, department-level autonomy, concurrency. |
| Over-anthropomorphizing | Personas can distract from outcomes. | Identity style is configurable; named personas are optional. |
| Security | Autonomy plus untrusted content is dangerous. | See [SECURITY](../SECURITY.md). |

# ADR-0025: Work engine: goals, tasks, review gates and stalls

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

[ADR-0009](0009-work-model-and-completion-guarantees.md) sets the work model: Goal → Initiative → Task, a definition of done on every item, review gates, heartbeats with stall detection, escalation, director audits and optional Board sign-off. It does not say how work is recorded so that it merges across offices, what agents can do to it, who reviews what, or how a stall is noticed when agents only run while awake. ROADMAP open questions 3 (thrash over tasks) and 11 (matching gates to work and fallback reviewers) are also open. Phase 3 needs answers concrete enough to build on the Phase 2 runtime.

## Decision

### Work lives in the ledger

Goals, initiatives and tasks are ledger entries, like the org and messages, so they merge across offices and can be rebuilt from the log. Items have prefixed ids (`gol_`, `ini_`, `tsk_`) chosen by the office that creates them, so agents and the Board can refer to them before the entry syncs anywhere.

| Event | Actor | Payload |
|---|---|---|
| `goal.set` | Board | `goal`, `title`, `outcome`, `dod[]`, `priority` (`low`, `normal`, `high`), `signOffRequired` |
| `initiative.created` | CEO or Board | `initiative`, `goal`, `title`, `scope`, `dod[]`, `owner` (a department head) |
| `task.created` | see below | `task`, `initiative`, `title`, `description`, `dod[]`, `assignee`, `kinds[]`, `gates[]`, `due` (optional) |
| `task.updated` | assignee | `task`, `status` (`in_progress`, `blocked` or unchanged), `note` |
| `task.submitted` | assignee | `task`, `round`, `summary`, `result` |
| `review.submitted` | the gate's reviewer | `task`, `round`, `gate`, `verdict` (`passed`, `changes_requested`), `findings[]` |
| `work.audited` | the item's auditor | `item`, `verdict` (`passed`, `gaps`), `notes` |
| `goal.signed_off` | Board | `goal`, `approved`, `note` |
| `work.cancelled` | see below | `item`, `reason` |
| `task.stalled` | system | `task`, `since`, `level` |
| `task.escalated` | system | `task`, `to` (an agent id or `board`), `level`, `reason` |

A **definition of done** is a list of one to twenty checkable criteria. The work projection applies the state machines in [DOMAIN-MODEL](../DOMAIN-MODEL.md#goal--initiative--task) and rejects entries that break them, as the org and messaging projections do. A task is created `ready`, since it always has an assignee and a definition of done; `draft` is reserved for planning tools that come later.

### Who may do what

- **Goals:** the Board sets them. The goal's owner is the company's CEO.
- **Initiatives:** the CEO or the Board creates them under a goal. The owner must be an active department head.
- **Tasks:** the initiative's owner, the sponsor of the owner's department, the CEO or the Board creates them. The assignee must be an active department head or individual contributor; directors coordinate rather than execute.
- **Updates and submissions:** the assignee only.
- **Cancelling:** the Board can cancel anything. The CEO can cancel initiatives and tasks. An initiative's owner can cancel its tasks. Cancelling an item cancels its open children.
- **Reviews and audits:** see below. The Board may also review any gate and audit any item, as it may intervene anywhere.
- **Stalls and escalations:** only the system records them, from the assignee's home office.

Rules about people are checked against the org at the point in the log where the entry applies, as for messages.

### Review gates

- A task's **work kinds** (`kinds[]`, for example `code`, `api`, `ui`) are matched against each department's `review_gate.applies_to`. Every department whose gate applies, plus any departments the creator names in `gates[]`, is a **required gate**. The creating office resolves this from the department files and records the final list in `task.created`, so every office agrees on it even if the files later change.
- A task with no gates still gets a second pair of eyes: an **acceptance** review by the agent who created it.
- A gate is reviewed by the **head of its department**. If the head is the assignee, or is not active, the department's **sponsor** reviews instead. If the Board created the task, acceptance falls to the initiative's owner; if the acceptance reviewer would be the assignee or is not active, the sponsor of the assignee's department accepts it, then the CEO.
- Submitting starts a **review round**. The task is `done` when every required gate has passed in the current round. Any `changes_requested` sends it back to `in_progress`; the next submission starts a new round, and reviews of an older round are rejected. A review of the current round that arrives after it failed (from another office, say) is kept but changes nothing.
- **Thrash guard:** after three rounds of requested changes, the next request also escalates the task to the sponsor of the assignee's department.

### Deliverables

Agents have no workspace tools yet ([open question 15](../ROADMAP.md#open-design-questions)). Until they do, a task's deliverable is the written **`result`** submitted with it (Markdown, at most 20,000 characters), which reviewers read. Workspaces, files and repositories replace this in a later phase. The ledger carries the result, so it syncs with the task.

### Audits and sign-off

- An initiative enters **auditing** when all of its tasks are done or cancelled and at least one is done. Its auditor is the sponsor of the owner's department, or the CEO if the sponsor is not active. `passed` closes it; `gaps` sends it back to `active`, and the owner adds tasks.
- A goal enters auditing when all of its initiatives are closed or cancelled and at least one is closed. Its auditor is the CEO. `passed` closes it, or moves it to **awaiting sign-off** if `signOffRequired` is set. The Board then approves (closed) or rejects (back to `active`).

### Tools

Phase 3 adds these tools to the runtime. An agent is still offered only the tools in its allowlist, and each tool checks the rules above before writing anything:

| Tool | Who has it in the template | Does |
|---|---|---|
| `goal.plan` | CEO | Creates initiatives under a goal, each with an owner and a definition of done. |
| `task.assign` | department heads, and the CEO and directors who sponsor departments | Creates a task under an initiative, resolving its gates from its kinds. |
| `task.update` | department heads, individual contributors | Starts a task, records progress or a blocker. |
| `review.request` | department heads, individual contributors | Submits a task with a summary and its result. |
| `review.submit` | department heads, and the CEO and directors who sponsor departments | Records a verdict for one gate or an acceptance review, with findings. |
| `work.audit` | the CEO and directors who sponsor departments | Records an audit verdict for an initiative or goal. |

### Triggers and context

- A new trigger kind, **`work`**, wakes an agent when work needs it. `agent.woke` records the triggering entry's id. Work wakes:
  - the CEO for a new goal, a goal audit, or a goal the Board rejected;
  - an initiative's owner when it is created or an audit finds gaps;
  - an assignee for a new task, requested changes or a stall;
  - each reviewer when a task is submitted;
  - the auditor when an item enters auditing;
  - whoever a task escalates to, and the task's creator when it is blocked.
- Who must act is kept as **notices** in the work projection, not worked out by the scheduler, so notices survive restarts and sync between offices. An entry leaves a notice for each agent it wakes, its own author included, since an entry can give its author new work (a task it assigned itself, or a goal audit that its own initiative audit led to). `agent.slept` lists the notices the wake showed, which clears them; a failed wake clears nothing. Notices about finished or cancelled items are dropped, as are review requests for a round that failed and audit requests once someone audits. An agent with notices left wakes again, after its unread messages.
- The hop limit applies only to messages. Work wakes are bounded by the rate limit and by the state machines, since every work trigger needs a state change.
- The context gains a **Your work** section: the item that triggered the wake in full (definition of done, latest note, the result and findings when reviewing), then the agent's other open items in brief (tasks assigned, reviews and audits awaiting it, initiatives or goals it owns). Under budget pressure, the brief list is trimmed after older inbox messages and before standards.

### Heartbeats, stalls and escalation

- A task that is `ready` or `in_progress` must show **activity**: an update, submission or review. The default heartbeat is 60 minutes of wall-clock time, set by `runtime.heartbeat_minutes`.
- The scheduler checks once a minute. When a task has had no activity for a heartbeat, it records `task.stalled` (level 1) and wakes the assignee. After another heartbeat with no activity it records `task.escalated` to the next level: the task's creator, then the sponsor of the assignee's department, then the Board. Each escalation wakes its target, except the Board, whose escalations are listed for it to act on.
- A task updated to `blocked` escalates to its creator at once.
- Only the assignee's home office records stalls and escalations, so two offices never raise the same one. Any activity on the task resets the count.
- An escalation skips people who are not active or are the assignee, and asks no one twice; once the Board has been asked, the stall rests with it. The thrash escalation goes to the sponsor (then the CEO, then the Board), once for each round of requested changes past the third.
- The office's scheduler checks while its agents wake by themselves, and also right after a review lands, so a thrash escalation is immediate. A daemon started with `--no-agents` records none, since no agent would act on them.

### Offline

The offline demo model (`mock/scripted`, [ADR-0024](0024-openai-compatible-provider-and-install-config.md)) takes the next step on each work wake with clearly labelled placeholder content. It reads only what the context shows (the work item and the org directory), so a goal is planned for the head of the largest department, assigned to that department's first member, started and submitted, accepted, and audited with no model configured. That shows the flow out of the box and lets CI run a goal end to end through the daemon. It does no real work and always passes reviews and audits.

### The Board's view

The API and CLI let the Board set goals, read the work tree and tasks (with reviews, results and escalations), sign off goals and cancel items. This is the first place the Board acts on work rather than on messages.

## Consequences

- Work, reviews and audits merge across offices and can be replayed, like the rest of the company.
- Recording gates when a task is created makes reviews deterministic, but a later change to a department's gate does not apply to tasks already created.
- Acceptance reviews mean no task closes on its assignee's word alone, at the cost of an extra wake per ungated task.
- Text results keep Phase 3 small and testable offline but cannot represent code changes. Workspaces are the next large design step.
- Wall-clock heartbeats suit a company that runs continuously. Business hours and pacing ([open question 19](../ROADMAP.md#open-design-questions)) are not addressed.
- The thrash guard answers open question 3 for tasks; open question 11 is answered by matching kinds and falling back to sponsors.

## Related

- [ADR-0009](0009-work-model-and-completion-guarantees.md), [ADR-0023](0023-native-agent-loop-org-records-and-messaging.md), [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md)
- [ARCHITECTURE: Work engine](../ARCHITECTURE.md#9-work-engine)
- [DOMAIN-MODEL: Goal, Initiative, Task](../DOMAIN-MODEL.md#goal--initiative--task), [Review](../DOMAIN-MODEL.md#review)

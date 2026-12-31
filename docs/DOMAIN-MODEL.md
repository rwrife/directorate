# Domain Model

> **Status: design (conceptual).** Field lists are indicative, not final schemas. The authoritative schemas will live in `packages/shared` once the repo is scaffolded. See [ARCHITECTURE](ARCHITECTURE.md) for how these pieces run.

## Entity overview

```mermaid
erDiagram
    COMPANY ||--o{ DEPARTMENT : has
    COMPANY ||--o{ AGENT : employs
    COMPANY ||--o{ GOAL : pursues
    COMPANY ||--|| BUDGET : "has root"
    DEPARTMENT ||--o{ AGENT : groups
    DEPARTMENT ||--|| STANDARD : owns
    AGENT }o--o| AGENT : "reports to"
    GOAL ||--o{ INITIATIVE : "decomposes into"
    INITIATIVE ||--o{ TASK : "decomposes into"
    TASK ||--o{ REVIEW : "gated by"
    DEPARTMENT ||--o{ REVIEW : performs
    AGENT ||--o{ TASK : "assigned"
    AGENT ||--o{ MESSAGE : sends
    CHANNEL ||--o{ MESSAGE : contains
    AGENT ||--o{ QUESTION : asks
    QUESTION ||--o{ ANSWER : receives
    ANSWER ||--o| KNOWLEDGE_ENTRY : "promoted to"
    KNOWLEDGE_ENTRY }o--o{ EVENT : "provenance"
    COMPANY ||--o{ EVENT : records
    COMPANY ||--o{ APPROVAL : requests
    BUDGET ||--o{ LEDGER_ENTRY : accrues
    COMPANY ||--o{ OFFICE : "meshes across"
    OFFICE ||--o{ AGENT : "is home to"
    OFFICE ||--o{ CAPABILITY : advertises
    OFFICE ||--o{ LEASE : holds
    TASK ||--o| PLACEMENT : "placed by"
    PLACEMENT }o--|| OFFICE : "runs at"
    BUDGET ||--o{ ALLOWANCE : "carved into"
    OFFICE ||--o{ ALLOWANCE : "spends from"
    COMPANY ||--o{ CHECKPOINT : seals
    COMPANY ||--o{ CONFLICT : "tracks open"
```

*Offices, leases, placements, checkpoints, conflicts and allowances come from the roaming design; see [MESH](MESH.md).*

## Entities

### Company

An isolated organization.

| Field | Notes |
|---|---|
| `id`, `slug`, `name` | identity |
| `template` | the template it was created from |
| `autonomy` | `supervised` &#124; `balanced` &#124; `autonomous` |
| `budget` | root budget |
| `defaults` | default models, thresholds, concurrency cap |

### Board (the human)

Not an agent. Holds approval authority. Sends goals, answers approvals, can intervene on any item. Actor id is `board` in events.

### Department

Defined in config (`departments/<name>/department.yaml`) only; agents cannot create or dissolve departments.

| Field | Notes |
|---|---|
| `id`, `name`, `description` | identity |
| `head` | agent id (tier 2) |
| `sponsor` | director agent id this department reports to |
| `standards` | path to `standards.md` |
| `review_gate` | what this department checks and for which work kinds |
| `budget`, `autonomy_override` | optional |

### Agent

An employee. Its definition (persona, model, tools) lives in `agents/<handle>.md`; its identity and lifecycle (hire, pause, archive, home office) are ledger events; the database holds an index joining the two ([ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md)).

| Field | Notes |
|---|---|
| `id`, `name`, `persona` | persona optional (named or anonymous slot) |
| `tier` | 1 director, 2 department head, 3 IC |
| `role` | for example `cto`, `eng-head`, `backend-engineer` |
| `department` | null for directors |
| `reports_to` | agent id; CEO reports to the Board |
| `model` | provider and model, per-agent |
| `tools` | allowlist |
| `skills` | wiki playbooks |
| `budget`, `autonomy_override` | optional |
| `home_office` | office id the agent normally wakes on; changed only by an `agent.rehomed` handoff |
| `placement` | optional, in its file: what an office `requires` (`os`, `arch`, `tools`, `labels`), the labels it `prefers`, and a `pin` to one office; decides which offices can host it ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)) |
| `roaming` | optional; if true, any office may wake the agent under a fenced per-wake lease |
| `status` | see lifecycle below |

**Starter directors:** CEO, CTO, CFO, CISO, CKO.

**Lifecycle:** `proposed → approved → onboarding → active ⇄ paused → archived`. Only directors can propose a hire. Archiving requires a handoff note.

### Goal / Initiative / Task

| | Goal | Initiative | Task |
|---|---|---|---|
| Set by | Board or CEO | CEO (assigning to a head) | Department head or IC lead |
| Owner | CEO | Department head | One agent |
| Parent | none | Goal | Initiative |
| Key fields | `title`, `outcome`, `dod`, `priority`, `sign_off_required` | `title`, `scope`, `dod`, `owner` | `title`, `description`, `dod`, `assignee`, `kinds[]`, `gates[]`, `due`, `result` |

Every item has a **definition of done** (`dod`): a list of checkable criteria. A task's `kinds[]` (for example `code`, `ui`) select its review gates, and until workspaces exist its deliverable is the written `result` submitted for review ([ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)).

Tasks and initiatives may also carry a `placement` block (`requires`, `prefers`, `avoid`, and a Board-only `pin`) that constrains which office may run them; see [Placement](#placement).

**Task state machine**

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> ready: assigned & DoD written
    ready --> in_progress: agent starts
    in_progress --> in_review: submitted
    in_review --> in_progress: changes requested
    in_review --> done: all gates passed
    in_progress --> blocked: dependency or question open
    blocked --> in_progress: unblocked
    draft --> cancelled
    ready --> cancelled
    in_progress --> cancelled
    done --> [*]
    cancelled --> [*]
```

**Initiative and goal state machine**

```mermaid
stateDiagram-v2
    [*] --> planned
    planned --> active: children created
    active --> auditing: all children done
    auditing --> active: audit finds gaps
    auditing --> awaiting_sign_off: audit passed and sign-off required
    auditing --> closed: audit passed
    awaiting_sign_off --> closed: Board approves
    awaiting_sign_off --> active: Board rejects
    planned --> cancelled
    active --> cancelled
    closed --> [*]
    cancelled --> [*]
```

### Review

A gate check on a task or initiative, performed by a department against its standards.

| Field | Notes |
|---|---|
| `subject` | task or initiative id |
| `gate` | the gate's department (for example Design, QA, Security), or `acceptance` for a task with no gates, reviewed by its creator |
| `round` | which submission of the task it reviews |
| `reviewer` | agent id |
| `verdict` | `passed` &#124; `changes_requested` |
| `findings` | structured list referencing standards sections |

An item reaches `done` only when every required gate has a `passed` review in the current round. Gates are derived from the task's `kinds[]` matched against the departments' `review_gate.applies_to`, plus any named in `gates[]`, and recorded when the task is created. A gate is reviewed by its department's head, or the department's sponsor when the head is the assignee or not active.

### Standard

A department's living `standards.md`. Changing standards is an approval-gated action at default autonomy. Standards are retrievable by every agent and are what review gates check against.

### Channel, Message, Thread

| Entity | Notes |
|---|---|
| Channel | kinds: `department`, `dm`, `company`, `thread`. Ids are deterministic: `company`, `dept:<department>`, `dm:<a>:<b>` (sorted actor ids) ([ADR-0023](adr/0023-native-agent-loop-org-records-and-messaging.md)) |
| Message | `author`, `channel`, `thread?`, `body`, `mentions[]`, `refs[]` (to tasks, wiki, events), `hops` (reply depth, used to stop agent-to-agent loops) |
| Thread | attached to a goal, initiative or task |

### Memo and Decision

- **Memo / RFC:** `proposed → in_review → approved | rejected | withdrawn`. Approval produces a **Decision** record in the wiki.
- **Decision (company):** `title`, `context`, `decision`, `consequences`, `links` to the work affected. Distinct from the project's [ADRs](adr/README.md).

### Meeting

| Field | Notes |
|---|---|
| `agenda`, `participants[]`, `facilitator` | |
| `caps` | max turns and max tokens |
| `minutes`, `outcome` | mandatory; the meeting cannot close without them |

### Question and Answer

| Field | Notes |
|---|---|
| `Question` | `id` (`qst_`), `asker`, `body`, `to` (`@agent` &#124; `#department` (ask board) &#124; `experts`), `routedTo[]`, `kbHits[]` (what search returned when it was asked; shown only to the curator and the Board), `depth` (at most 3), `status` (`open` &#124; `answered`), `escalations[]`. Its audience follows the route: the people involved, the department, or everyone |
| `Answer` | `question`, `author` (an agent or the Board), `body`, `citations[]` (refs to pages, questions, work items or messages) |

The first answer closes a question, and the answered question becomes a **knowledge candidate** under its `qst_` id. Unanswered questions escalate to a department head, then the CKO ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).

### Knowledge entry (wiki page)

Recorded in the ledger, version by version, and mirrored to a Markdown file with frontmatter under `wiki/` ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)).

| Field | Notes |
|---|---|
| `id`, `path` | `pag_` id; the path is fixed when the page is created, for example `wiki/faq/release-schedule.md` |
| `title`, `kind` | `faq` &#124; `decision` &#124; `playbook` &#124; `memo` &#124; `meeting` &#124; `note` (standards stay in each department's `standards.md`) |
| `department` | the department it belongs to, or none |
| `acl` | optional `read` list (`@handle`, `#department`, `directors`); default-open otherwise. A page may not be readable by anyone who could not read its sources |
| `status` | `published` &#124; `stale` &#124; `superseded` &#124; `archived` |
| `revision`, `version` | the id of the entry that wrote the current text, and its number for display; a write names the revision it read |
| `provenance[]` | the candidates it resolved and the refs it drew on |
| `updated`, `reviewed` | for staleness review |

A **knowledge candidate** is an answered question (under its `qst_` id) or a page proposed by an agent that is not the curator (`kcd_`). It is `pending` until a page write promotes it or the curator rejects it.

### Approval

A request for a decision by the Board, and by the CISO first when a review is needed, created when the policy engine gates a tool call or when an agent asks with `approval.request` ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)).

| Field | Notes |
|---|---|
| `id` | `apr_…` |
| `requested_by`, `summary`, `reason` | |
| `tool`, `arguments` | the gated action; null for a decision request |
| `class`, `rule` | the action class (`plan`, `budget`, `hire`, `policy`, `raise`, `standards`, `external`, `destructive`) and what required approval |
| `reviewers[]` | in order: the CISO for a review, then `board` |
| `status` | `pending` &#124; `approved` &#124; `denied` |
| `executed` | for an action: whether it ran when approved, and why not |

### Security rule

Written by the CISO or the Board (`policy.rule_added`) to tighten what the autonomy level allows ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)): `effect` (`deny` refuses matching calls, `review` sends them to the CISO first, `approval` to the Board), `tools[]`, and optionally a `department` or an `agent` it is narrowed to, with a `reason`. The Board removes rules (`policy.rule_removed`); the CISO removes one only with the Board's approval.

### Budget and ledger

- **Budget:** `scope` (company, department, goal, agent), `limit` in tokens per calendar month (per goal: over its life), `warn_at` (0.8), `pause_at` (1.0), `status` (`ok` &#124; `warning` &#124; `paused`). Caps are `budget.set` entries ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)); money estimates come later.
- **Ledger entry:** `agent`, `model`, `tokens_in`, `tokens_out`, `cost_estimate`, `scopes[]`, `office`, `event_id`.
- **Allowance:** a slice of a budget scope that one office may spend while disconnected: `budget`, `office`, `amount`, `expires`, `spent`. Granted and rebalanced by the CFO under the `allowance` coordination lease. Unused allowance returns on reconnect.

### Office

A machine in the company's mesh. Created by `office.enrolled`, which the Board approves.

| Field | Notes |
|---|---|
| `id` | derived from the office's public signing key |
| `name`, `status` | `enrolled` &#124; `reconcile_first` &#124; `read_only` &#124; `revoked` &#124; `retired` |
| `keys` | signing and encryption public keys |
| `capabilities` | what it can do, from its own `office.advertised`; see [Capability](#capability) |
| `protocol` | the protocol it speaks, from its own `office.advertised`; below the company's [protocol floor](MESH.md#11-versioning-and-skew) it only reads ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)) |
| `addresses[]` | where other offices reach its mesh listener, from its own `office.advertised` |
| `boardKey` | the public half of its Board key, from its own `office.advertised` or the genesis entry; it acts for the Board once `board.enrolled` enrolls it ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)) |
| `last_heard`, `away` | when any office last heard from it, as this office knows, and whether that was longer ago than `placement.away_minutes`; observations kept in memory and exchanged as offices sync, never in the ledger ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)) |
| `awayReports[]` | the Overseer's `office.away` entries about it, oldest first: whether it was away or below the floor, when the reporting office last heard from it, which office reported it and when; the Overseer's moves of its agents cite one ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)) |

A company on one machine has exactly one office.

### Capability

What an office says it can do, in its own signed `office.advertised` ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)): its OS and architecture, the model providers it serves, which of a fixed list of programs are on its `PATH`, and the labels under `office.labels` in its `config.yaml`, which describe anything else, such as hardware or location. It is as fresh as the office is present, so there is no time to live; an office says it again whenever it changes. Labels name things, such as secrets held, and never hold secret values.

### Placement

The decision about which office runs a task or initiative.

| Field | Notes |
|---|---|
| `subject` | task or initiative id |
| `office` | chosen office |
| `decided_by` | `board` (pin), an agent (the CEO), or `overseer` (deterministic fallback) |
| `reason` | why this office; shown in the Placement view |
| `lease` | the task execution lease granted by the placement |

### Lease

A time-limited, fenced grant of authority over a scope.

| Field | Notes |
|---|---|
| `scope` | `agent_wake:<id>`, `task:<id>`, or a coordination role (`placement`, `checkpoint`, `allowance`, `membership`) |
| `holder` | office id |
| `epoch` | fencing token; increases whenever the scope changes hands |
| `ttl`, `granted_at`, `renewed_at` | |
| `status` | `held` &#124; `expired` &#124; `released` |

Actions taken under a lease cite `(scope, epoch)`.

### Checkpoint

A signed marker after which history is never reordered: `epoch`, `frontier` (head of each office's log), `state_hash`, `trust_list`, `key_epoch`, `signatures[]`. It is `proposed` until co-signed by a quorum, then `final`.

### Conflict

A divergence that rules could not resolve, preserved until someone resolves it.

| Field | Notes |
|---|---|
| `kind` | for example `task_status`, `wiki_merge`, `agent_definition`, `lease_claim`, `approval`, `duplicate_hire`, `late_event_rejected` |
| `subject`, `sides[]` | the entity and the preserved competing versions |
| `owner` | who resolves it (department head, CKO, hiring director, CFO, or Board) |
| `status` | `open` &#124; `resolved` &#124; `escalated` |
| `resolution`, `rationale` | set by `conflict.resolved` |

### Event

See the [event store](ARCHITECTURE.md#6-event-store-and-projections) for the envelope. In a mesh each event is also signed by its author office and carries `office`, `office_seq`, `hlc` and `parents`. Payloads are schema-versioned.

## Initial event catalog

Names are `<entity>.<past-tense-verb>` and are a starting point, not a contract.

| Area | Events |
|---|---|
| Company | `company.created`, `company.config_changed`, `autonomy.changed` |
| Org ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)) | `agent.hired`, `agent.paused`, `agent.resumed`, `agent.offboarded`, `agent.rehomed` ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md), [ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)), `department.config_loaded` |
| Work | `goal.set`, `initiative.created`, `task.created`, `task.updated`, `task.submitted`, `work.audited`, `goal.signed_off`, `work.cancelled`, `task.stalled`, `task.escalated` ([ADR-0025](adr/0025-work-engine-goals-tasks-review-gates-and-stalls.md)) |
| Review | `review.submitted` |
| Comms | `message.posted`, `meeting.started`, `meeting.closed`, `memo.proposed`, `memo.resolved`, `announcement.posted` |
| Knowledge ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)) | `wiki.page_written`, `wiki.page_reviewed`, `wiki.page_archived`, `knowledge.candidate_proposed`, `knowledge.rejected`, `knowledge.review_requested`, `knowledge.marked_stale`, `question.asked`, `question.answered`, `question.escalated` |
| Governance ([ADR-0027](adr/0027-governance-policy-approvals-budgets-and-hiring.md)) | `approval.requested`, `approval.decided`, `approval.executed`, `budget.set`, `budget.threshold_crossed`, `policy.rule_added`, `policy.rule_removed` |
| Runtime | `agent.woke`, `agent.slept`, `model.called`, `tool.called`, `tool.denied`, `wake.limit_reached`, `trigger.dropped` |
| Rituals | `standup.compiled`, `retro.completed`, `planning.completed`, `postmortem.completed` |
| Mesh: membership | `office.enrolled`, `office.revoked`, `office.retired`, `office.advertised`, `board.enrolled`, `board.revoked`, `key_epoch.rotated`, `protocol.raised` |
| Mesh: coordination | `office.away` ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)), `lease.claimed`, `lease.renewed`, `lease.released`, `lease.expired`, `task.placed`, `task.reassignable`, `agent.rehomed`, `agent.seconded`, `checkpoint.proposed`, `checkpoint.finalized` |
| Mesh: sync and repair | `sync.completed`, `reconcile.started`, `reconcile.completed`, `event.rejected`, `conflict.opened`, `conflict.resolved`, `conflict.escalated`, `contribution.submitted` |
| Mesh: workspaces and budget | `workspace.ref_updated`, `artifact.stored`, `repo.committed`, `allowance.granted`, `allowance.returned` |

## Invariants

1. Only a director can create a hire proposal (`agent.proposed`).
2. Departments exist only if defined in config.
3. A task cannot be `done` unless it has a definition of done and every required gate has a `passed` review.
4. A paused budget scope allows only escalation and approval-handling wakes.
5. A meeting cannot close without minutes and an outcome.
6. A published knowledge entry has provenance.
7. Archiving an agent requires a handoff note and reassigns its open work.
8. Every state change has a corresponding event; projections hold no state that cannot be rebuilt.
9. Every event is signed by an office key that is on the trust list at its position in history, and an office's `office_seq` has no gaps.
10. History at or before a final checkpoint is never reordered.
11. A task has exactly one effective assignee epoch, so it is never counted `done` twice.
12. Irreversible external effects (spend, outbound messages, destructive actions) derive authority from a home or task lease, an allowance, or a Board approval, never from a contested coordination lease alone.
13. After a merge, at most one claim per `(scope, epoch)` is effective; actions under a losing claim are re-validated, and any that conflict are rejected and surfaced as conflicts.
14. Events from a revoked office outside its revocation frontier are never applied.
15. Secret values are never written to the ledger; only their names appear in capabilities.
16. Only the Board, the CEO and the Overseer move agents. The CEO and the Overseer name the office the agent works from, and a move that names one it has left does not count; the Overseer moves an agent only from an office it reported away, or one that was revoked or retired.

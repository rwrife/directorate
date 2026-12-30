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
```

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

An employee. Source of truth is `agents/<id>.md`; the database holds an index.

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
| `status` | see lifecycle below |

**Starter directors:** CEO, CTO, CFO, CISO, CKO.

**Lifecycle:** `proposed → approved → onboarding → active ⇄ paused → archived`. Only directors can propose a hire. Archiving requires a handoff note.

### Goal / Initiative / Task

| | Goal | Initiative | Task |
|---|---|---|---|
| Set by | Board or CEO | CEO (assigning to a head) | Department head or IC lead |
| Owner | CEO | Department head | One agent |
| Parent | none | Goal | Initiative |
| Key fields | `title`, `outcome`, `dod`, `priority`, `sign_off_required` | `title`, `scope`, `dod`, `departments[]`, `gates[]` | `title`, `description`, `dod`, `assignee`, `gates[]`, `due`, `expected_heartbeat` |

Every item has a **definition of done** (`dod`): a list of checkable criteria.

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
| `department` | gate owner (for example Design, QA, Security) |
| `reviewer` | agent id |
| `verdict` | `pending` &#124; `passed` &#124; `changes_requested` |
| `findings` | structured list referencing standards sections |

An item reaches `done` only when every required gate has a `passed` review. Gates are derived from the item's `gates[]` and the departments' `review_gate` config.

### Standard

A department's living `standards.md`. Changing standards is an approval-gated action at default autonomy. Standards are retrievable by every agent and are what review gates check against.

### Channel, Message, Thread

| Entity | Notes |
|---|---|
| Channel | kinds: `department`, `dm`, `company`, `thread` |
| Message | `author`, `channel`, `thread?`, `body`, `mentions[]`, `refs[]` (to tasks, wiki, events) |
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
| `Question` | `asker`, `body`, `route` (`kb` &#124; `expert` &#124; `ask_board` &#124; `dm`), `status`, `scope` (task/department/company) |
| `Answer` | `question`, `author` (agent or KB), `body`, `citations[]` |

An answer creates a **knowledge candidate**.

### Knowledge entry (wiki page)

Markdown file with frontmatter.

| Field | Notes |
|---|---|
| `title`, `kind` | `faq` &#124; `decision` &#124; `playbook` &#124; `standard` &#124; `memo` &#124; `meeting` &#124; `note` |
| `owner`, `department` | |
| `acl` | optional read/write restrictions |
| `status` | `candidate` &#124; `published` &#124; `stale` &#124; `superseded` |
| `provenance[]` | event ids the content derives from |
| `updated`, `reviewed` | for staleness review |

### Approval

A request for a Board decision, created by the policy engine.

| Field | Notes |
|---|---|
| `kind` | `hire` &#124; `fire` &#124; `spend` &#124; `destructive_action` &#124; `outbound_comms` &#124; `close_goal` &#124; `change_standards` &#124; `raise_budget` |
| `requested_by`, `subject`, `reason`, `context` | |
| `status` | `pending` &#124; `approved` &#124; `rejected` &#124; `expired` |

### Budget and ledger

- **Budget:** `scope` (company, department, goal/initiative, agent), `limit`, `unit` (tokens or currency), `warn_at` (0.8), `pause_at` (1.0), `status` (`ok` &#124; `warning` &#124; `paused`).
- **Ledger entry:** `agent`, `model`, `tokens_in`, `tokens_out`, `cost_estimate`, `scopes[]`, `event_id`.

### Event

See the [event store](ARCHITECTURE.md#6-event-store-and-projections) for the envelope. Payloads are schema-versioned.

## Initial event catalog

Names are `<entity>.<past-tense-verb>` and are a starting point, not a contract.

| Area | Events |
|---|---|
| Company | `company.created`, `company.config_changed`, `autonomy.changed` |
| Org | `agent.proposed`, `agent.hired`, `agent.onboarded`, `agent.paused`, `agent.archived`, `department.config_loaded` |
| Work | `goal.set`, `initiative.created`, `task.created`, `task.assigned`, `task.status_changed`, `task.stalled`, `task.escalated`, `item.audited`, `goal.closed` |
| Review | `review.requested`, `review.completed` |
| Comms | `message.posted`, `meeting.started`, `meeting.closed`, `memo.proposed`, `memo.resolved`, `announcement.posted` |
| Knowledge | `question.asked`, `question.answered`, `knowledge.candidate_proposed`, `knowledge.promoted`, `knowledge.rejected`, `knowledge.marked_stale`, `history.compacted` |
| Governance | `approval.requested`, `approval.resolved`, `policy.denied`, `budget.warning`, `budget.paused`, `budget.raised` |
| Runtime | `agent.woke`, `agent.slept`, `model.called`, `tool.called`, `tool.denied`, `wake.limit_reached` |
| Rituals | `standup.compiled`, `retro.completed`, `planning.completed`, `postmortem.completed` |

## Invariants

1. Only a director can create a hire proposal (`agent.proposed`).
2. Departments exist only if defined in config.
3. A task cannot be `done` unless it has a definition of done and every required gate has a `passed` review.
4. A paused budget scope allows only escalation and approval-handling wakes.
5. A meeting cannot close without minutes and an outcome.
6. A published knowledge entry has provenance.
7. Archiving an agent requires a handoff note and reassigns its open work.
8. Every state change has a corresponding event; projections hold no state that cannot be rebuilt.

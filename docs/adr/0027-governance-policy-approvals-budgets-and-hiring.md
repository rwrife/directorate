# ADR-0027: Governance: policy, approvals, budgets and hiring

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

[ADR-0013](0013-governance-autonomy-approvals-and-budgets.md) sets the governance model: a policy engine that evaluates every action, an autonomy dial with per-department overrides, a list of actions the Board approves by default, budgets per scope with a warning at 80% and a pause at 100%, and a scheduler that reserves an estimate before each wake. [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md) says only directors hire, offboarding archives an agent and needs a handoff note, and a new hire gets an onboarding packet and a buddy. [ADR-0012](0012-security-posture.md) gives the CISO the review of tool grants and risky actions. [ADR-0019](0019-offline-authority-failover-and-budget-allowances.md) and [MESH](../MESH.md) add that anything with an irreversible effect must draw its authority from a lease, an allowance or a Board approval.

None of it is built. After Phase 4, agents run on a tool allowlist alone, the company's `budget` block in `company.yaml` is read by nothing, only the Board hires (when a company is founded), and the template already grants tools that do not exist yet (`approval.request`, `org.propose_hire`, `budget.manage`, `policy.manage`). Phase 5 needs concrete answers: how a gated tool call becomes an approval and what happens when it is approved, where budget caps live and how spend is attributed, how an agent hired at runtime gets a definition, and what the CISO actually does. ROADMAP open questions 12 (cost estimates) and 13 (reaching the Board) bear on this.

The answers have to fit what Phases 1 to 4 settled: every change an agent makes is a ledger entry; projections are pure folds that check recorded facts but never recompute choices from files or indexes ([ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md)); timing and thresholds live in the scheduler, which records what it decides as system entries; and an agent's home office is the one that acts for it ([ADR-0023](0023-native-agent-loop-org-records-and-messaging.md)).

## Decision

### Records in the ledger

Governance is a new part of the company model, applied after knowledge. Approvals have `apr_` ids and security rules `pol_` ids, chosen by the office that creates them.

| Event | Actor | Payload |
|---|---|---|
| `approval.requested` | agent | `approval`, `tool`, `arguments` and `class` (the action; all null for a decision), `summary`, `reason`, `reviewers[]` (agent ids, then `board`), `rule` (what required it) |
| `approval.decided` | the next reviewer, or the Board | `approval`, `verdict` (`approved`, `denied`), `note` |
| `approval.executed` | the requesting agent | `approval`, `ok`, `error` |
| `budget.set` | Board, or the CFO | `scope`, `tokens` (the cap, or null for none), `warnAt` and `pauseAt` (company scope only), `approval` (or null) |
| `budget.threshold_crossed` | system | `scope`, `period`, `level` (`warn`, `pause`), `spent`, `cap` |
| `policy.rule_added` | CISO or Board | `rule`, `effect` (`review`, `approval`, `deny`), `tools[]`, `department` (or null), `agent` (or null), `reason` |
| `policy.rule_removed` | CISO or Board | `rule`, `reason`, `approval` (the Board's approval of the CISO's removal, or null) |
| `agent.hired` (extended) | Board, or a director | adds `definition` (`model`, `tools[]`, `skills[]`, `persona`; null for template agents), `buddy` (or null), `reason` |
| `agent.paused`, `agent.resumed` | Board | `agent`, `reason` |
| `agent.offboarded` | Board | `agent`, `handoff`, `successor` |

`agent.woke` gains `goal`: the goal of the work item that woke the agent, or null, recorded by the waking office so spend can be attributed to goals. `agent.slept` gains `governance[]`, the governance notices the agent saw, which it clears as it clears work and knowledge notices.

### The policy engine

A pure function in `core`, run by the office that is about to act:

```text
evaluate(actor, action, context) → allow | deny(reason) | approval(reviewers, rule)
```

- **Action classes.** Every tool declares the class of what a call does, which may depend on its arguments:

  | Class | Tools | `supervised` | `balanced` | `autonomous` |
  |---|---|---|---|---|
  | `routine` | reading, messages, questions, candidates, wiki, task work, reviews, audits | allow | allow | allow |
  | `plan` | `goal.plan` | Board | allow | allow |
  | `budget` | `budget.manage` below the company's cap | Board | allow | allow |
  | `hire` | `org.propose_hire` | Board | Board | allow |
  | `policy` | `policy.manage` removing a rule | Board | Board | Board |
  | `raise` | `budget.manage` raising the company's cap | Board | Board | Board |
  | `standards` | changing department standards (tool to come) | Board | Board | allow |
  | `external` | outbound communication (tools to come) | Board | Board | allow |
  | `destructive` | destructive file or shell actions (tools to come) | Board | Board | allow |

  The balanced column is ADR-0013's default approval list. Closing a goal is already gated by the Board's sign-off ([ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md)), whose per-goal `signOffRequired` flag stays its dial. Raising the company's cap and loosening security rules stay with the Board at every level: the dial can loosen oversight of work, not of money or security posture. It never turns off the audit log or, once tools run outside the ledger, sandboxing ([ADR-0012](0012-security-posture.md)).
- **Effective autonomy** is the agent file's `autonomy_override`, else its department's `autonomy_override` in `department.yaml`, else the company's autonomy from the ledger.
- **Security rules** from the CISO only tighten: `deny` refuses the call with the rule's reason; `review` adds the CISO as a reviewer; `approval` adds the Board. A rule matches a call by tool name, narrowed to a department or an agent if it names one. The strongest effect wins (`deny`, then the union of reviewers). Rules cannot name `policy.manage`, `approval.review` or `approval.request`, so the CISO and the Board can never be locked out of fixing them.
- **Reviewers** are resolved when the request is made and recorded: the active CISO first if a review is needed (the Board instead when there is no active CISO, or the CISO is the one asking), then the Board if an approval is needed.
- **Tool grants.** A hire that grants any tool outside the `routine` class, or a tool no Directorate version implements yet, gets a CISO review at every autonomy level.
- **Untrusted input.** The engine takes whether the wake has read untrusted content. Nothing untrusted reaches agents yet; when the first source does (the web, MCP or a chat gateway), `external` and `destructive` actions after untrusted input will need the Board at every level.
- **Decisions are facts.** As with routing in ADR-0026, the deciding office records the outcome (an approval request, a `tool.denied` with the rule's reason, or the action itself). Projections enforce only the rules that hold at every autonomy level: who may hire, set budgets, write rules and decide approvals. They do not re-evaluate the dial, which depends on files.

### Approvals

- **A gated tool call becomes a request.** The wake first plans the call against the current state, so the Board approves an action that is valid now. Instead of the action's entries, it records `approval.requested` with the tool, its arguments, a one-line summary from the tool, the agent's `reason` argument and the reviewers. The model is told the approval is pending, with its id and who it waits for. A call identical to a pending request (same tool, same canonical arguments) returns the existing request. An agent may have at most 5 pending approvals.
- **Decisions.** The next reviewer in order decides; the Board may decide at any step, and its decision is final. The last approval makes the request `approved`; any denial makes it `denied`. A decision out of turn, or on a request that is no longer pending, is rejected.
- **Approved actions run by themselves.** When a request with a tool becomes approved, the requester's home office plans the call again against the state at that moment, as the agent, and appends its entries together with `approval.executed` (`ok: true`), caused by the decision. If the plan now fails (something changed, or the agent is no longer active), it records `approval.executed` with `ok: false` and the error. Executing is idempotent: a second `approval.executed` is rejected, and an office that restarts executes approvals it finds approved and not yet executed. The Board approves an action, not a permission, so nothing depends on the model asking again.
- **Decision requests.** `approval.request` lets an agent ask the Board for a decision that is not a tool call ("may we spend a week on the migration?"). It has no action, so nothing executes; the decision is the answer.
- **Notices and wakes.** A new `governance` wake trigger carries an `item`. The next reviewer, if it is an agent, gets an `approval_review` notice. The requester gets an `approval_decided` notice once its request is denied, executed or, for a decision request, decided. The wake shows the request, the verdict, the note and the outcome.
- **The Board's queue** (open question 13): the API and CLI list approvals by status, show one, and approve or deny it with a note. Pending approvals that wait for the Board are counted in the company's status, logged when they arrive, and carried by the event stream that later clients and chat gateways subscribe to. Expiry and batching wait until a real company shows the queue growing.

### Budgets

- **Tokens are the unit** (open question 12). A model call's spend is its input plus output tokens. Caps in tokens work the same for hosted and local models, and need no price table. Estimated money cost, from prices a provider declares in `config.yaml`, can be shown later without changing how caps work.
- **Scopes and periods.** The company, a department, an agent and a goal. Company, department and agent caps are per calendar month in UTC, taken from the wall clock of each entry's HLC; a goal's cap covers its whole life. Spend is attributed through the wake: every `model.called` counts toward the company, the agent, the agent's department when it woke (directors have none) and the wake's goal.
- **Caps live in the ledger**, so the CFO can change them and they merge across offices. The company's cap is seeded from `company.yaml` when a company is founded, or when an older company is first opened. When the daemon opens a company whose `company.yaml` budget differs from the ledger, it records the Board's `budget.set`, as it does for edits to `wiki/`. The Board's command for the company's cap writes `company.yaml` back. `warn_at` and `pause_at` are company-wide and apply to every scope.
- **Who sets caps.** The Board sets any cap. The CFO sets department, agent and goal caps with `budget.manage` (class `budget`). Changing the company's cap is the Board's: a CFO's `budget.set` on the company scope must cite an approved, not yet executed approval of that call, and the projection rejects it otherwise.
- **Thresholds.** After each wake, and after each `budget.set`, the office checks the scopes involved. The first time a scope's spend reaches `warn_at` or `pause_at` of its cap in a period, it records `budget.threshold_crossed`. Two offices recording the same crossing is harmless: the projection keeps the first. Every crossing leaves a `budget` notice for the CFO, and the Board sees it in the company's budget view and in the log.
- **Pausing.** A scope is paused while its spend in the current period is at or above `pause_at` of its cap. An agent does not wake while any of its scopes is paused: the company, its department, itself, and the goal of the work that would wake it. Its triggers are not dropped: messages stay unread and notices stay pending, and it wakes once the cap is raised or a new month begins. The scheduler checks both every minute and after every `budget.set`.
- **What still wakes when paused:** wakes the Board starts, `governance` wakes (approval decisions, reviews and the CFO's budget notices) and escalations, as ADR-0013 requires. Each runs with the normal per-wake token limit, so the overshoot is bounded by the number of such wakes.
- **Reservations.** The scheduler reserves each running wake's token limit against all its scopes. A new wake's limit is the smaller of `max_tokens_per_wake` and the least headroom among its scopes (`pause_at × cap`, minus spend, minus running reservations). If that is below `context_tokens`, too little is left for one model call and the agent waits as if paused. One wake therefore cannot carry a scope past its pause point, and neither can several at once.
- **The CFO** wakes on each crossing with the budget picture in its context: every capped scope with its spend, cap and status, and the month's largest spenders. It can rebalance department, agent and goal caps, message owners, or ask the Board to raise the company's cap, which `budget.manage` turns into an approval. Per-office allowances arrive with the mesh in Phase 7; until then budgets are evaluated on each office's ledger.

### Hiring and onboarding

- **Only directors hire** (ADR-0008). The projection accepts `agent.hired` from the Board or an active director, and a director may hire only individual contributors (tier 3) into an existing department, reporting to its head. Template agents are still recorded by the Board when the company is founded.
- **`org.propose_hire`** takes a `handle`, a `name`, a `department` and a `reason`. It also needs either `like`, an existing individual contributor whose role, tools, skills, model and persona the hire copies, or an explicit `role`, `tools` and `persona` for a new role. Extra `skills` and persona notes can be added. It is class `hire`, so at the default level the Board approves it and the hire runs when approved.
- **The hire carries its definition.** `agent.hired` records the agent's model, tools, skills and persona. The daemon writes `agents/<handle>.md` from it and commits it as the hiring director. The org index uses the file when there is one and the recorded definition otherwise, so an office can wake the agent before its file is written, and the Board can still edit the file afterward, as with template agents.
- **The buddy** is chosen by the hiring office and recorded: the earliest-hired active agent in the department with the same role, else another active member of the department, else its head.
- **Onboarding.** A hire leaves an `onboarding` notice for the new agent. Its first wake carries the onboarding packet: the company charter, its department's standards, the most recent decision pages it may read, its manager, its buddy and why it was hired. It is asked to introduce itself to both. Template agents are founding members and get no packet.

### Pausing and offboarding

- **The Board pauses and resumes** agents (`agent.paused`, `agent.resumed`). A paused agent does not wake. Its work stalls and escalates as any other work does ([ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md)).
- **The Board offboards** with a handoff note, which is required, and a successor in the same department, which defaults to the agent's manager. `agent.offboarded` archives the agent and frees its handle. Its open tasks move to the successor, who gets a work notice with the handoff note. Its authored messages, pages, answers and reviews stay attributed to it. Its file moves to `agents/archived/`. Directors who want someone offboarded ask the Board with `approval.request`; a director tool for it can follow once there is demand.

### Security review

- **`policy.manage`** lets the CISO add and remove security rules. Adding a rule only tightens policy, so it is `routine`. Removing one is class `policy`, which the Board approves at every level. The Board can do both directly through the API and CLI.
- **`approval.review`** lets the CISO approve or deny a request waiting for its review, with a note. The Board can always decide in its place.
- The CISO wakes on each `approval_review` notice. The request and the requester's recent activity are in its context, and it checks the action against the security standards.

### Who may do what

| Action | Who |
|---|---|
| Set the company's cap | Board; the CFO only through an approval |
| Set department, agent and goal caps | Board, CFO (`budget` class) |
| Hire an individual contributor | Board; a director (`hire` class) |
| Pause, resume, offboard | Board |
| Add a security rule | CISO, Board |
| Remove a security rule | Board; the CISO through an approval |
| Decide an approval | its next reviewer; the Board at any time |
| Ask the Board for a decision | any agent granted `approval.request` |
| Record threshold crossings | system |

### Deferred

- **Sandboxed execution** and the file, shell and outbound tools it protects come with the workspaces design (next design step 6). Nothing runs outside the ledger yet, and their policy classes are set here so they are gated when they land.
- **Standards changes** (`standards.propose`) come with memos and RFCs (next design step 5); their class is set here.
- **Estimated money cost** from provider price tables, and caps in money.
- **Hiring heads and directors at runtime**, and replacing or re-prompting directors (open question 14): this needs department heads recorded in the ledger, not just in `department.yaml`. Until then the Board edits agent files, and re-prompting is editing the persona.
- **Delegated curation reviewers**, deferred from Phase 4, wait until a real company shows the curator to be a bottleneck.
- **Per-office allowances**, approval expiry and notification batching.

### Phase 5 plan

1. **Budget accounting:** caps and spend by scope and period in the company model, the seeded and reconciled company cap, and the Board's budget view and commands.
2. **Budget enforcement:** threshold crossings, pauses, reservations and clipped wakes, and what still wakes while paused.
3. **Policy and approvals:** the policy engine, gated tool calls, approvals executed when approved, the `governance` trigger, `approval.request`, and the Board's queue.
4. **The CFO:** `budget.manage`, its budget context, and raising the company's cap through an approval.
5. **Hiring:** `org.propose_hire`, hires with their definition, agent files written from the ledger, buddies and onboarding packets.
6. **Pausing and offboarding:** the Board's commands, handoff notes and reassigned work.
7. **Security review:** `policy.manage`, `approval.review` and review of tool grants.
8. **An offline simulation:** the demo model hires through an approval, and a budget pauses work until the Board raises it.

## Consequences

- The Board is asked only for what its autonomy level says, and every decision has a record: who asked, who decided and what ran.
- Running approved actions automatically makes the approval queue the Board's main control. In return, an action can run some time after the agent asked for it, against a company that has moved on. Planning it again at that moment, and reporting failure to the agent, keeps that safe.
- Token caps are simple and provider-neutral, but they price a hosted model's tokens and a local model's tokens the same. Money caps remain future work.
- Pausing without dropping triggers means nothing is lost when a cap is hit, but a long pause leaves a backlog that wakes all at once when the cap is raised. The concurrency limit spreads that out.
- Recording the hire's definition in the ledger makes hiring merge across offices like everything else. The agent file becomes a mirror for runtime hires, as `wiki/` is for pages.
- Security rules that only tighten, plus Board-only loosening, mean a confused or manipulated CISO can block work but cannot widen access.

## Related

- [ARCHITECTURE: Governance](../ARCHITECTURE.md#11-governance)
- [DOMAIN-MODEL: Approval, Budget and ledger](../DOMAIN-MODEL.md#approval)
- [ADR-0008](0008-three-tier-organization-with-director-only-hiring.md), [ADR-0012](0012-security-posture.md), [ADR-0013](0013-governance-autonomy-approvals-and-budgets.md), [ADR-0019](0019-offline-authority-failover-and-budget-allowances.md), [ADR-0023](0023-native-agent-loop-org-records-and-messaging.md), [ADR-0025](0025-work-engine-goals-tasks-review-gates-and-stalls.md), [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md)

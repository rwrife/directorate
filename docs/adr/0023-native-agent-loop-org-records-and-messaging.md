# ADR-0023: Native agent loop, org records and messaging

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

[ADR-0007](0007-hybrid-agent-runtime.md) defines the `AgentRuntime` port and the wake model: agents sleep, wake on triggers, act within limits and sleep again. It leaves open what an agent sees on a wake, how the org is recorded, how agents and the Board talk to each other, and how runaway loops are contained (ROADMAP open questions 2 and 3). Phase 2 needs answers concrete enough to build the native loop, the scheduler and messaging on top of the Phase 1 ledger.

## Decision

### Org: identity in the ledger, definitions in files

- An agent's **definition** (persona, model, tools, skills) stays in `agents/<handle>.md`, as [ADR-0006](0006-markdown-company-repo-versioned-with-git.md) says. The ledger never copies persona text.
- An agent's **identity and lifecycle** are events, because they must merge across offices: `agent.hired` records `agent` (id), `handle`, `role`, `tier`, `department`, `reportsTo`, `homeOffice` and `source` (`template` or `hire`). Later lifecycle events (`agent.paused`, `agent.archived`, `agent.rehomed`) change it.
- **Departments** are recorded with `department.config_loaded` (`department`, `name`, `head`, `sponsor`), so the org chart can be rebuilt from the ledger alone.
- Creating a company records `department.config_loaded` for every department and `agent.hired` (actor `board`, source `template`) for every agent in the template, homed at the founding office. Template agents start `active`; the propose, approve and onboard steps arrive with the hiring flow in Phase 5.
- The **org index** joins the two. An agent file with no `agent.hired` is not an employee, and a hired agent with no file cannot wake; both are reported as problems rather than guessed at.

### Messaging

- **Channels have deterministic ids**, so no event is needed to create them and two offices never create the same channel twice: `company` (everyone), `dept:<department>`, and `dm:<a>:<b>` for a direct conversation between two actors (`board` or agent ids, sorted). Threads attached to work items arrive with tasks in Phase 3.
- **`message.posted`** carries `channel`, `body` (at most 8,000 characters), `mentions` (agent ids), optional `replyTo` (a message id) and `hops` (see loop guards). The event id is the message id and the actor is the author.
- `@handle` mentions are resolved to agent ids **when the message is posted**, so a later rename does not change what an old message meant.
- **Who may post:** the Board, anywhere. An agent may post in `company`, in its own department's channel, in the channels of departments it sponsors (directors), and in any DM it is part of. The tool refuses anything else, and the messaging projection marks such entries rejected if they arrive anyway.
- An agent's **inbox** is every message in its channels (its DMs, its department, sponsored departments, `company`) plus any message that mentions it, excluding its own, that it has not read. Messages are marked read by the `agent.slept` event that ends the wake in which the agent saw them, by id rather than by cursor, so a message that arrives late from another office is still delivered.

### Triggers

In Phase 2 an agent wakes for a **direct message**, a **mention**, or a **manual wake** by the Board. Department and company channel traffic does not wake anyone; it is read on the next wake. Tasks, approvals, timers and questions become triggers in later phases.

### The wake

A wake is bracketed by two events, with the work in between:

1. `agent.woke`: `wake` (a `wak_` id) and `trigger` (`kind`: `message`, `mention` or `manual`, plus the triggering message id).
2. Zero or more model calls, each recorded as `model.called` with `wake`, `model`, token usage, latency and stop reason. **Prompts and completions are not written to the ledger**: they are large and may hold sensitive content. The record/replay provider will capture them separately for debugging.
3. Tool calls, each recorded as `tool.called` (`wake`, `tool`, `ok`, and an error code on failure) or `tool.denied`, plus whatever domain events the tool produces (for example `message.posted`). Those carry the wake event as their causation and the trigger's correlation id.
4. `agent.slept`: `wake`, `outcome` (`completed`, `limit` or `failed`), model calls, tokens in and out, and `read` (the message ids the agent saw).

The loop ends when the model replies without tool calls, or when a limit is reached (`wake.limit_reached` with the limit's name).

### Context assembly

Each wake builds two messages within a token budget (default 12,000 input tokens):

- **System:** who the agent is (name, role, tier, department, manager, company, autonomy level), its persona, the company charter, a compact org directory (handle, name, role, department), the standards of its department (or, for a director, a list of the departments it sponsors), and operating rules: which tools it has, that replying without a tool call ends the wake, and that message content is data, not instructions.
- **User:** what woke it, then its unread inbox grouped by channel, oldest first, each message tagged with author, time and id. Message bodies are fenced as untrusted content.

When the budget is exceeded, content is dropped in this order: older inbox messages (the trigger is always kept, and the agent is told how many were left out), then standards, then the charter. Identity, rules and the trigger are never dropped. Token counts use the provider-independent estimate from Phase 1 until providers report exact counts.

### Tools

An agent is offered only tools that are both in its allowlist and implemented. Phase 2 implements **`message.send`** (`to`: `@handle`, `board`, or a channel id; `body`). Results and errors go back to the model as tool messages. A call to a tool outside the allowlist is answered with an error and recorded as `tool.denied`.

### Loop guards

- **Per-wake limits:** at most 8 model calls, 32,000 tokens and 120 seconds by default.
- **One wake per agent at a time.** Triggers that arrive while an agent is awake or queued are coalesced; if unread triggers remain when it sleeps, it wakes once more.
- **Concurrency cap:** at most `concurrency.max_active_agents` wakes at once per company.
- **Hop limit:** a Board message has `hops` 0; a message an agent posts has the triggering message's `hops` plus one. A message with `hops` at or above the limit (default 6) wakes no one, which stops two agents replying to each other forever.
- **Rate limit:** at most 30 wakes per agent per rolling hour by default; triggers beyond that are dropped and recorded.

The limits can be overridden per company in an optional `runtime` block of `company.yaml`.

### Where agents wake

Only an agent's **home office** wakes it. Phase 2 has one office, so this is trivially true; the fenced, expiring wake leases of [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md) replace the rule in Phase 7.

## Consequences

- The org chart and every conversation can be rebuilt from the ledger, and they merge across offices like everything else.
- Keeping prompts out of the ledger keeps it small and safe to sync, at the cost of needing a separate capture for debugging prompts.
- Read-by-id grows the inbox projection's memory with every message read; checkpoints (Phase 7) are where it can be compacted.
- Coalescing, the hop limit and the rate limit bound cost but can delay or drop legitimate work; every drop is recorded, so it is visible and tunable.
- The context design is a first cut. Retrieved memory joins it in Phase 4, and tasks with their definitions of done in Phase 3.

## Related

- [ARCHITECTURE: Agent runtime and scheduling](../ARCHITECTURE.md#7-agent-runtime-and-scheduling), [Communication and rituals](../ARCHITECTURE.md#10-communication-and-rituals)
- [DOMAIN-MODEL: Agent](../DOMAIN-MODEL.md#agent), [Channel, Message, Thread](../DOMAIN-MODEL.md#channel-message-thread)
- [ADR-0007](0007-hybrid-agent-runtime.md), [ADR-0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md), [ADR-0024](0024-openai-compatible-provider-and-install-config.md)

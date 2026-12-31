# Changelog

All notable changes to Directorate are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, a minor version may change the API, the CLI and the files a company keeps.

## [Unreleased]

The first release: a company of agents, run from the CLI on one machine, on the offline demo model or any OpenAI-compatible server.

### Added

- **A company as a signed ledger.** Every fact is an event in a hash-linked log, signed with the office's key and stamped with a hybrid logical clock, so one machine is already a mesh of one. The org, work, knowledge and governance are projections that rebuild from the ledger. Company files (`company.yaml`, departments, agents and the wiki) live in a git repository that Directorate commits to as it goes.
- **The daemon and the CLI.** `directoratd` serves an HTTP and WebSocket API on localhost with a token; `directorate` drives it: commands for the daemon, providers, companies, agents, channels and messages, goals and tasks, the wiki, questions and search, approvals, budgets and security rules, and the event log, followed live with `events --follow`.
- **The `software-studio` template:** a CEO, CTO, CFO, CISO and CKO, and engineering, design and UX, QA, documentation, research and security departments with their heads and a software engineer.
- **Agents.** A native agent loop wakes an agent for its messages, mentions, work, questions, budgets and approvals, assembles its context within a token budget, and runs its tools under per-wake limits on model calls, tokens and time. A scheduler coalesces triggers, caps how many agents are awake, limits wakes per hour and hops between agents, recovers after a crash, and retries wakes that failed because of the provider.
- **Models.** The offline demo model (`mock/scripted`) and an OpenAI-compatible provider for OpenAI, Ollama, LM Studio, llama.cpp, vLLM and similar servers. Providers live in `config.yaml` with their keys in environment variables; requests are retried with backoff and can be paced under a rate limit. `provider add|list|remove|test` and `company model` set them up without a restart.
- **Work.** The Board sets goals; the CEO plans them into initiatives for department heads, who assign tasks to their teams. Tasks pass review gates from their department's rules, directors audit what is done, blockers and stalls escalate up the chain, and the Board signs goals off.
- **Knowledge.** A shared wiki mirrored into the company repository, with edits made outside Directorate reconciled; keyword search, and semantic search when a company sets an embedding model, filtered to what each reader may see; questions routed to whoever knows most and passed up the chain when nobody answers; and curation by the CKO, who reviews proposed pages in batches and flags stale ones.
- **Governance.** Every tool call is checked against the company's autonomy setting and the CISO's security rules; a gated call becomes an approval for a director or the Board, and runs once approved. Token budgets per company, department, agent and goal warn and then pause work without losing it, and the CFO can ask to raise them. Directors hire individual contributors through the CISO's review and the Board's approval, with a buddy and an onboarding packet; the Board pauses and offboards agents with a handoff note.
- **The scenario.** `pnpm scenario --model <provider/model>` runs the starter company through five steps on any model and reports each step's outcome, wakes, model calls and tokens, and how often agents reused what the company knew. CI runs it on the demo model at every change, and the Scenario workflow runs it on a real one.
- **One package.** The CLI, the daemon and the templates ship as one `directorate` package, attached to each GitHub release.
- **Company files in the ledger,** the first step toward running a company on several machines: `company.yaml`, the charter, department and agent files are recorded as signed events, concurrent edits are merged line by line, and edits to autonomy or the budget in `company.yaml` are recorded as those changes. `company show` reports files that do not load, while the company runs on its last valid ones, and file changes that conflicted.
- **Home offices.** `directorate agent move <company> <agent> <office>` moves an agent to another office, which wakes it from then on. Its old office interrupts any wake it is in, and an agent's entries from any office but its home are rejected. Moving an agent away from an office that has not synced lately needs `--force`. `agent show` names the agent's office.

### Changed

- **Tools that small models can use.** From the first real-provider run of the scenario: names are matched without regard to case or a leading `@` or `#`, and the Board as `@board` or `the board` too; a name that matches nothing says which ones were meant or lists the valid ones; `org.propose_hire` makes a free handle when none is given and says which fields are missing; `wiki.write` writes a path that names no page yet as a new page; `knowledge.answer` says that messages are answered with `message.send`; and an agent assigned a task is told to finish and submit it in the same wake.

[Unreleased]: https://github.com/rwrife/directorate/commits/main
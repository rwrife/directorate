# ADR-0028: The v0.1 release: real providers, the scenario and packaging

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Phases 1 to 5 built the company: the org and the ledger, agents that wake for messages and work, the work engine, shared knowledge and governance. The [roadmap](../ROADMAP.md) defines v0.1 ("Slice A") as **CLI only**: a user sets a goal, the CEO decomposes it, heads and individual contributors execute it with a review gate, and the shared wiki and agent Q&A work, end to end on the mock model and **one real provider**, with the starter template. Two items of its definition of done are met offline (#76, #75, #94, #96, #103). Two remain:

- **The same scenario runs against one real provider.** Every end-to-end test runs on the demo model `mock/scripted`, which follows a script. Nothing shows that a real model can drive a goal from the Board to closed.
- **Agents measurably reuse wiki knowledge instead of re-asking.** It is shown offline (#90), but there is no measurement and no real model in the loop.

Running real models exposes gaps that the demo model hides:

- **Rate limits and transient errors.** The OpenAI-compatible adapter maps HTTP 429 to a `rate_limited` error and does not retry, so the wake fails. A failed wake marks nothing read, which is right, but the scheduler only wakes the agent again on its next trigger. Until then the work waits, and if it waits past the heartbeat it is escalated as stalled.
- **Setting up a provider.** Today you edit `config.yaml` and `company.yaml` by hand and restart the daemon.
- **Installing.** Today you clone the repository and build it. Every package is private at version `0.0.0`, the daemon finds templates relative to the repository, and storage uses `better-sqlite3`, a native module.

## Decision

### Resilient model calls

- **Retries in the adapter.** The OpenAI-compatible provider retries transient failures with exponential backoff and jitter (1 s, then 2 s, 4 s and 8 s, at most 4 retries). Transient means HTTP 408, 409, 429 and 5xx, network errors and timeouts. It waits as long as `Retry-After` asks when the response gives one. It never waits past the request's abort signal or past 60 seconds in total. Authentication, bad-request and unknown-model errors fail at once. The `model.called` entry records the call that answered, with the attempts it took.
- **Pacing.** A provider in `config.yaml` may set `requests_per_minute`. Every wake on that provider shares one limiter, which spaces requests out instead of bursting into a 429. Hosted free tiers need this, since some allow only a few requests a minute.
- **Failed wakes are retried.** When a wake fails because of its provider (rate limited, unavailable, timed out or interrupted), the scheduler wakes the agent again for what is still unread after a backoff: 30 seconds, doubling to at most 15 minutes, and reset by a wake that succeeds. Failures that retrying cannot fix, such as an unknown model or a missing key, are logged once and wait for the next trigger. The backoff is local scheduling, like budget holds; nothing new goes in the ledger.

### First-run commands

- `directorate provider add <id> --base-url <url> [--api-key-env <VAR>] [--requests-per-minute <n>]`, `provider list` and `provider remove` edit `config.yaml`. The daemon reloads providers when the file changes, so no restart is needed.
- `directorate provider test <id> --model <model>` sends one short completion through the daemon and reports the model's answer, the latency and the usage, or why it failed: no key in the environment, unreachable, unauthorized or unknown model.
- `directorate company model <slug> <provider/model> [--agent <handle>]` sets the company's default model or one agent's, and refuses a provider the daemon does not have. It writes `company.yaml` or the agent's file, commits it as the Board, and reloads the definition at once.

### The scenario

The v0.1 scenario is code, not a test: `apps/scenario`, a private workspace package. It is not shipped to users.

- **Running it.** `pnpm scenario --model <provider/model> [--config <config.yaml>] [--report <file>]` runs a daemon in-process in a throwaway home, creates a `software-studio` company, points every agent at the model, and drives the company through the API as the Board would.
- **Steps.** Each step waits for an outcome in the ledger, up to a limit of wakes and of wall time. It checks outcomes, never wording, so a real model can pass it.
  1. **Knowledge from the wiki.** The Board writes a page and asks a department head something the page answers. The step passes when the head replies citing the page.
  2. **Asking the experts.** The Board asks something nothing written answers. The step passes when a question is routed, answered and the head replies.
  3. **Reuse.** The Board asks a different agent the same thing. The step passes when it replies citing the answer, or the question, without asking anew.
  4. **A goal to closed.** The Board sets a goal that needs its sign-off. The step passes once the goal awaits sign-off with every task done and reviewed and its audits passed. The Board then signs off and the goal closes.
  5. **A hire through approvals.** The Board asks the CTO to hire. The step passes when the request reaches the Board after the CISO's review; the Board approves and the hire joins.
- **The report.** For each step: passed, failed or timed out, its duration, wakes, model calls, tokens, failed and denied tool calls and rejected entries. Overall: the same totals, the knowledge-reuse measures and the model used. It is written as JSON and printed as a table. The process exits non-zero if a step fails.
- **Measuring reuse.** Two measures come from the ledger:
  - **Reuse rate:** of the questions the scenario asks a second time, the share answered by citing what the company already knows, without a new `knowledge.ask`.
  - **Wiki answer rate:** of the questions the wiki answers, the share answered by citing the page.

  v0.1 needs both at 100% on the scenario's questions. The definition of done is "measurably", and these are the measures; larger samples come with later scenarios.
- **CI.** The CI workflow runs the scenario on `mock/scripted`, so it can never drift from what the demo model does.
- **The real-provider run.** A second workflow, `scenario.yml`, starts by hand with the model as input. By default it installs Ollama on the runner and runs an open model on its CPU, so no secret has to be added and nothing is paid for. It can instead use any OpenAI-compatible API, with the key in the `SCENARIO_API_KEY` secret. It uploads the report and the company folder, ledger included, as artifacts. The same command runs locally against Ollama, OpenAI or any other compatible server. Only the scenario's synthetic company is sent to the model.

  *Amended:* the run first used GitHub Models through the workflow's own token, but GitHub Models was retired on 2026-07-30: its endpoint now answers every request with a plain-text `OK`. The provider treats an answer that is not JSON as unavailable and not worth retrying, naming the status, content type and the start of the body. The scenario asks the model for one word before its steps, so a provider that cannot answer stops it at once. A model on a CPU is slow, so the scenario takes `--wake-seconds` and `--active-agents`, which it writes into the company's `runtime` and `concurrency` settings.

### Packaging and release

- **One package.** The CLI is published as one package, `directorate`. Rolldown, already in the toolchain through Vitest, bundles the CLI, the daemon and every workspace package into its `dist`. Its public dependencies (`better-sqlite3`, `ws`, `yaml`, `zod` and the like) stay as dependencies, so the native module installs as usual. The templates are copied into the package.
- **Finding templates.** The daemon looks in `DIRECTORATE_TEMPLATES`, then in `templates/` beside the bundle, then in the repository's.
- **The release workflow.** Pushing a `v*` tag runs the checks and the scenario on the demo model, packs the package, smoke-tests the tarball, and attaches it to a GitHub Release. The smoke test installs the tarball into a clean prefix, starts the daemon, creates a company and stops. The release notes come from that version's section of `CHANGELOG.md`.
- **Installing.** You install with `npm install -g --ignore-scripts <tarball URL>`. `better-sqlite3` ships prebuilt binaries for Linux, macOS and Windows on x64 and arm64, but its published manifest still runs a native build on install, which needs a C++ toolchain; the flag skips it. Publishing to the npm registry waits until the maintainers own the name and set up a token.
- **Versions.** Every package moves to `0.1.0` together. `CHANGELOG.md` follows Keep a Changelog.

### Phase 6 plan

1. **Design:** this ADR and the roadmap.
2. **Resilient model calls:** adapter retries, `requests_per_minute` pacing, and retried failed wakes.
3. **First-run commands:** `provider add|list|remove|test` with config reload, and `company model`.
4. **The scenario:** `apps/scenario`, its report and reuse measures, and its CI run on the demo model.
5. **The real-provider run:** `scenario.yml` on Ollama or an OpenAI-compatible API, and the fixes to prompts, context and tools it shows are needed.
6. **Packaging and release:** the bundled `directorate` package, the template lookup and the release workflow.
7. **v0.1.0:** `CHANGELOG.md`, README install and quickstart, the version bump and the tag.

### Deferred

- **npm registry publishing:** it needs the maintainers' npm account (see Installing above).
- **A TUI and other clients:** v0.1 is CLI only.
- **Further scenarios:** scenarios for other templates, for budgets on a real model, and for longer runs that sample reuse more widely.
- **Response caching** for cheaper repeat runs of the scenario.

## Consequences

- The definition of done becomes checkable: anyone can run the scenario on their own provider, and CI shows it on the demo model at every change.
- A real model will find weaknesses the demo model cannot, in prompts, context and tool descriptions. Step 5 is open-ended on purpose, and v0.1 ships once the scenario passes on one real provider, not on every model.
- Retries and pacing slow a wake down rather than failing it, so a busy provider shows up as longer wakes and fewer escalations. The wake deadline still bounds every wake.
- Bundling makes Rolldown a direct build-time dependency; it was already installed through Vitest, so the lockfile gains no packages. The workspace packages stay unbundled for development and tests, and only the release package is bundled.
- The real-provider run is slow on Ollama, since a runner has no GPU and only a small model fits, and it costs money on a hosted API. Either way it suits releases, not every change.

## Related

- [ADR-0023](0023-native-agent-loop-org-records-and-messaging.md): the agent loop and the scheduler.
- [ADR-0024](0024-openai-compatible-provider-and-install-config.md): the OpenAI-compatible provider and `config.yaml`.
- [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md): knowledge reuse.
- [ADR-0027](0027-governance-policy-approvals-budgets-and-hiring.md): approvals and the CISO's review.
- [ROADMAP](../ROADMAP.md): Phase 6 and the v0.1 definition of done.

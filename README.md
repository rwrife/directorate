# Directorate

> An autonomous-agent platform modeled on a real company: departments of agents, C-level directors, and shared institutional memory.

![Status: early development](https://img.shields.io/badge/status-early%20development-orange)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

**Status: early development.** Phases 1 to 5 are done: a local daemon and CLI create a company from the starter template and record its org and history in a signed, per-office ledger. **Agents wake to answer messages and to do the work**: the CEO plans the goals you set, department heads assign tasks, and work passes review gates and director audits, escalating when it stalls. **They share what they know**: a wiki kept in the company repo and curated by the CKO, search over everything the company has written (by meaning too, with an embedding model), and questions routed to whoever knows most. **They are governed like a company**: every tool call is checked against the autonomy level and the CISO's security rules, gated calls wait for the approvals they need and then run by themselves, token budgets per company, department, agent and goal pause work until you raise them, and directors hire into their departments, with the CISO reviewing risky tool grants. Agents run on the offline demo model or any OpenAI-compatible server you configure, local ones included. Next is Phase 6, the v0.1 release. Most of this README describes what Directorate *will* be; [Try it](#try-it) shows what works today, and the [roadmap](docs/ROADMAP.md) shows what comes next.

## What is Directorate?

Directorate is a local-first platform for running teams of AI agents the way a well-run company runs teams of people.

Most agent frameworks give you one assistant, or a swarm of interchangeable workers with no shared past. Directorate gives you an **organization**:

- **Departments** (Engineering, Design/UX, QA, Security, Documentation, Research, ...) that groups of agents belong to.
- **Directors** (CEO, CTO, CFO, CISO, CKO) who turn high-level instructions into plans, make sure work actually gets finished, and are the only ones who can **hire** new agents.
- **Shared institutional memory**: a common history every agent can search, plus the ability to **ask each other questions** to probe for knowledge instead of guessing.
- **Standards and review gates**: each department owns living standards (a design system, API conventions, a security baseline). Work is not "done" until the owning department signs off.
- **You as the Board**: you set the mission, approve the big decisions, and can step in anywhere. An autonomy dial controls how hands-on you want to be.

### Why a company?

Imagine you are building a suite of tools and want the UX and the backends to stay consistent across all of them. With isolated agents, every agent reinvents conventions and forgets yesterday's decisions. In Directorate, the Design department publishes the design system, Engineering publishes API conventions, and every agent working on any tool reads and is checked against them. When an agent is unsure why something was built a certain way, it asks the agent (or the knowledge base) that knows.

Real organizations solved coordination, accountability and knowledge-sharing long ago. Directorate borrows those solutions: hierarchy, escalation, standards, reviews, memos, meetings, decision records, budgets and retrospectives.

## Core ideas

| Idea | In one line |
|---|---|
| **Company** | An isolated instance with its own org, memory, budget and config. One install can host many companies. |
| **Org structure** | Three tiers: directors → department heads → individual contributors (ICs). |
| **Work model** | Goal → Initiative → Task, each with a written definition of done. |
| **Completion guarantees** | Definition of done, review gates, heartbeats and stall detection with escalation, director audit, optional human sign-off. |
| **Shared memory** | Private, department, company and project memory layers over an append-only event log, a git-versioned markdown wiki and a vector index. |
| **Knowledge probing** | Agents ask via the knowledge base, an expert directory, a department ask board, or direct messages. Answers become candidate knowledge that the CKO curates. |
| **Governance** | Autonomy dial, approval policies, tiered budgets enforced by the CFO, security review by the CISO, tamper-evident audit log. |
| **Local-first, provider-agnostic** | Runs on your machine with SQLite and plain files. Any LLM, including local models, via pluggable adapters. |
| **Roaming** | One company can span several of your machines (**offices**). Work is placed where it makes sense, offices come and go, and a signed, git-like ledger merges itself back together. |

## How it fits together

```mermaid
flowchart TD
    Board["Board (you)"]
    subgraph Directors
        CEO
        CTO
        CFO
        CISO
        CKO
    end
    Board --> CEO
    CEO --> CTO & CFO & CISO & CKO
    CTO --> Eng["Engineering head"] & Design["Design/UX head"] & QA["QA head"]
    CISO --> Sec["Security head"]
    CKO --> Docs["Documentation head"]
    CEO --> Res["Research head"]
    Eng --> E1["ICs"]
    Design --> D1["ICs"]
    QA --> Q1["ICs"]
    Sec --> S1["ICs"]
    Docs --> Do1["ICs"]
    Res --> R1["ICs"]
```

*Reporting lines shown are the proposed defaults of the starter "software studio" template; departments and reporting lines are defined in config.*

**A goal's life, end to end:**

1. You (the Board) give the CEO a goal.
2. The CEO decomposes it into initiatives, each with a definition of done, and assigns them to department heads.
3. Department heads break initiatives into tasks for their ICs. If a team lacks capacity or skills, a director hires (with your approval, depending on the autonomy dial).
4. ICs work, asking colleagues and the knowledge base when they need context. Everything is recorded in the event log.
5. Finished work passes **review gates** owned by the relevant departments (for example Design, QA, Security).
6. If work stalls, heartbeats trigger escalation up the chain of command.
7. Directors audit completed initiatives; you sign off on goals if configured to.
8. Retrospectives feed lessons back to the CKO, who curates them into the company wiki.

## Roaming across your machines

A company is not tied to one computer. Each machine you enroll becomes an **office**, and the offices of a company form a **mesh**:

- **Work follows capability.** Tasks can require an OS, a GPU, a repository, a secret that only one machine holds, or you being physically there. The CEO decides among eligible offices; a deterministic fallback places work when the CEO's machine is offline; you can pin work anywhere.
- **Offices come and go.** Each office keeps working while disconnected, within the leases and budget allowance it already holds. When it reconnects it syncs, re-validates what it did, and any conflicts resolve through a ladder: deterministic rules, then the owning agent (such as the department head or the CKO), then you.
- **A git-like ledger.** Every office writes its own signed log; the logs cross-link into a DAG and merge deterministically. The company's files travel in the ledger too, so every office has the same definition.
- **The Overseer.** A deterministic, LLM-free control plane runs on every office, above the CEO, handling membership, fenced leases, sync, checkpoints and conflict routing, so the mesh stays coherent even when LLMs or the CEO are unavailable.
- **No server required.** Offices sync over your LAN, a VPN you already run, or a private git remote, and everything on a relay is end-to-end encrypted.

A company on a single machine is simply a mesh of one. See [MESH](docs/MESH.md) for the full design. Offices can already pair and sync directly; [run a company on two machines](#run-a-company-on-two-machines) shows how.

## Try it

What works today: run the daemon, create a company from the `software-studio` template (its files are versioned with git and its org is recorded in the ledger), inspect its departments and agents, post messages as the Board and read channels and agent inboxes, set goals and follow them as initiatives and tasks, write wiki pages and search what the company knows (agents search and read the wiki too, propose changes that the CKO reviews in batches, and ask each other questions that reach whoever knows most, passed up the chain to you when nobody answers in time), see what it spent this month against its token caps and set caps for the company, a department, an agent or a goal (a scope that reaches its cap pauses the agents it covers, with their messages and work kept waiting, until you raise it or the month ends; your own messages and wakes still get through; the CFO is woken when a cap's warning or pause level is reached, rebalances department, agent and goal caps itself and asks you to change the company's), decide the approvals agents ask you for (directors ask the Board for decisions above their authority, actions the autonomy level gates, such as hiring, wait for your approval and run by themselves once you give it, and the agent is woken with your answer), hire individual contributors yourself or see directors hire them into their departments (each new agent's file is written into the company repo, and it introduces itself to its manager and buddy on its first wake), pause, resume and offboard agents (an offboarded agent's open tasks go to its manager with your handoff note), write security rules that refuse tools or send their calls to the CISO or you first (the CISO writes them too, asks you before removing one, and reviews hires that would get risky or unbuilt tools before you see them), change its autonomy level, and watch its event log. Agents wake by themselves when they get a direct message, are mentioned or have work waiting (a goal you set wakes the CEO), and the Board can wake one with `agent wake`; start the daemon with `--no-agents` to leave them asleep until you do. With a real model, the CEO plans a goal into initiatives for department heads, who break them into tasks for their teams; the work is reviewed at each department's gate, directors audit it before the goal closes, and the CKO writes up what was learned in the wiki. Out of the box every agent uses the offline demo model `mock/scripted`, which answers messages with a short scripted note citing what the wiki and past answers say (asking the experts when they say nothing) and walks work through the company with clearly labelled placeholder results: a goal you set is planned, assigned, submitted, reviewed and audited in moments, and a director you ask to hire proposes someone for the CISO and you to approve, so you can watch the flow before you [use a real model](#use-a-real-model) to do real work. You need **Node.js 24 or later** and **pnpm** (`npm install -g pnpm`).

```text
git clone https://github.com/rwrife/directorate.git
cd directorate
pnpm install
pnpm build

node apps/cli/dist/main.js daemon start --detach
node apps/cli/dist/main.js company create "Acme Studio"
node apps/cli/dist/main.js company show acme-studio
node apps/cli/dist/main.js agent list acme-studio
node apps/cli/dist/main.js agent show acme-studio ceo
node apps/cli/dist/main.js message post acme-studio ceo "What should we build first? Ask @cto."
node apps/cli/dist/main.js messages acme-studio ceo         # the CEO's reply arrives in a moment
node apps/cli/dist/main.js message post acme-studio "#company" "Welcome aboard, everyone."
node apps/cli/dist/main.js agent inbox acme-studio cfo
node apps/cli/dist/main.js agent wake acme-studio cfo
node apps/cli/dist/main.js goal set acme-studio "Ship the beta" --outcome "Customers can sign up." --dod "Sign-up works" --sign-off
node apps/cli/dist/main.js goal list acme-studio            # note the goal's id
node apps/cli/dist/main.js goal show acme-studio <goal-id>  # audited, awaiting your sign-off
node apps/cli/dist/main.js task list acme-studio
node apps/cli/dist/main.js wiki write acme-studio "Release schedule" --kind faq --body "We release on Fridays."
node apps/cli/dist/main.js wiki list acme-studio
node apps/cli/dist/main.js message post acme-studio eng-head "When do we release the beta?"
node apps/cli/dist/main.js messages acme-studio eng-head    # the reply cites the wiki page
node apps/cli/dist/main.js search acme-studio "sign-up"     # work, messages and answers, ranked
node apps/cli/dist/main.js question list acme-studio --board  # questions nobody else answered
node apps/cli/dist/main.js goal sign-off acme-studio <goal-id>
node apps/cli/dist/main.js budget show acme-studio          # tokens spent this month, by scope and by office
node apps/cli/dist/main.js budget set acme-studio "#engineering" 500k
node apps/cli/dist/main.js approval list acme-studio        # decisions agents asked you for
node apps/cli/dist/main.js approval approve acme-studio <approval-id> --note "Go ahead."
node apps/cli/dist/main.js agent hire acme-studio engineer-2 --name "Ada Two" --department engineering --like software-engineer --reason "The backlog is growing."
node apps/cli/dist/main.js agent offboard acme-studio engineer-2 --handoff "The API is half done; see the task notes."
node apps/cli/dist/main.js policy add acme-studio --effect review --tool wiki.write --department engineering --reason "Docs go through security."
node apps/cli/dist/main.js policy list acme-studio          # the security rules in force
node apps/cli/dist/main.js company autonomy acme-studio supervised
node apps/cli/dist/main.js events acme-studio --follow     # Ctrl+C to stop
node apps/cli/dist/main.js daemon stop
```

State lives in `~/.directorate` (or `$DIRECTORATE_HOME`); add `--home <dir>` to any command to use a throwaway folder instead. Each company is a folder of plain files under `companies/<slug>/`, with its ledger in `.directorate/state.db`. Its wiki pages are Markdown files in `wiki/`: edit one in your editor and the change is recorded as the Board's the next time the daemon starts. Run `node apps/cli/dist/main.js --help` for every command, and add `--json` for machine-readable output. To post to a channel, quote it (`"#engineering"`): an unquoted `#` starts a comment in bash, and `@` splats variables in PowerShell, which is why the examples use bare handles.

The daemon listens only on `127.0.0.1` (port 7357 by default) and requires a bearer token, which it writes to `daemon.json` in the home folder for the CLI to find.

### Watch governance offline

On the demo model you can follow a hire through its approvals and a budget pause from start to finish:

```text
node apps/cli/dist/main.js message post acme-studio cto "Please hire another engineer for #engineering."
node apps/cli/dist/main.js approval list acme-studio --board    # the CTO's hire, already reviewed by the CISO
node apps/cli/dist/main.js approval approve acme-studio <approval-id>
node apps/cli/dist/main.js messages acme-studio "#engineering"  # the new engineer says hello
node apps/cli/dist/main.js budget set acme-studio "#engineering" 1    # below what it spent, so it pauses
node apps/cli/dist/main.js goal set acme-studio "Ship the beta" --outcome "Customers can sign up." --dod "Sign-up works"
node apps/cli/dist/main.js goal show acme-studio <goal-id>      # planned, but engineering is paused
node apps/cli/dist/main.js budget set acme-studio "#engineering" 1m
node apps/cli/dist/main.js goal show acme-studio <goal-id>      # finished in moments
```

### Use a real model

Agents can use any server with the OpenAI chat completions API: OpenAI itself, a hosted service such as Azure AI Foundry or OpenRouter, or a local one such as Ollama, LM Studio, llama.cpp or vLLM. Add a provider, check that it answers, and point the company at one of its models as `<provider>/<model>`:

```text
node apps/cli/dist/main.js provider add ollama --base-url http://127.0.0.1:11434/v1
node apps/cli/dist/main.js provider test ollama --model llama3.1
node apps/cli/dist/main.js company model acme-studio ollama/llama3.1
```

API keys never go in a file: name the environment variable that holds the key with `--api-key-env`, and set it wherever the daemon starts. A model name may have a slash of its own, as on OpenRouter (`openrouter/openai/gpt-4.1-mini`); the provider is everything before the first one. On a service with a low rate limit, add `--requests-per-minute`:

```text
node apps/cli/dist/main.js provider add openai --base-url https://api.openai.com/v1 --api-key-env OPENAI_API_KEY
node apps/cli/dist/main.js provider test openai --model gpt-4.1-mini
node apps/cli/dist/main.js company model acme-studio openai/gpt-4.1-mini
```

`provider add` and `provider remove` edit `config.yaml` in the Directorate home (`~/.directorate/config.yaml` by default), and a running daemon picks the change up at once; you can also edit the file yourself. `provider list` shows what the daemon loaded and whether it has each key. The file looks like this:

```yaml
schema: 1
providers:
  ollama:
    kind: openai-compatible
    base_url: http://127.0.0.1:11434/v1
  openai:
    kind: openai-compatible
    base_url: https://api.openai.com/v1
    api_key_env: OPENAI_API_KEY
    requests_per_minute: 60 # optional: space requests out under a rate limit
```

Requests that fail for a moment (rate limits, server errors, dropped connections) are retried with backoff for up to a minute, waiting as long as the server's `Retry-After` asks. On a provider with a low rate limit, such as a hosted free tier, set `requests_per_minute` so requests are spaced out instead of refused.

`company model` sets the model of every agent that has none of its own; add `--tier directors` (or `heads`, `ics`) for one tier, or `--agent <handle>` for one agent. It writes `models` in `companies/<slug>/company.yaml` or `model:` in the agent's file, commits the change as the Board, and takes effect at the next wake. To search by meaning as well as by keyword, set an embedding model in `company.yaml`, such as `knowledge: { embedding_model: ollama/nomic-embed-text }`; only what everyone in the company may read is sent to it unless you also set `embed_restricted: true`. An agent whose model cannot be reached ends its wake as `failed`, with the reason in the daemon log and in the output of `agent wake`. If the provider was rate limited or unavailable, the agent is woken again for what it has not read after 30 seconds, then after a wait that doubles up to 15 minutes; a failure that waiting cannot fix, such as an unknown model or a missing key, waits for the next message or work instead. Agents use the tools their files grant them: they plan, assign, review and audit work, and search, write and curate the wiki. Results are text for now; workspaces for real deliverables come later.

### Run the scenario

`pnpm scenario` checks how well a model runs the company. In a throwaway home it creates a `software-studio` company, points every agent at the model and acts as the Board through five steps: a question the wiki answers, a question only an expert can answer, the same question put to someone else, a goal taken to closed with your sign-off, and a hire reviewed by the CISO and approved by you. Each step waits for its outcome in the ledger, never for particular wording, for up to 10 minutes and a set number of wakes. The report gives each step's result, time, wakes, model calls, tokens, and failed or denied tool calls, and two reuse rates: how often agents cited the wiki page that answers a question, and how often a question asked a second time was answered from what the company already knew instead of being asked again. CI runs it on the demo model at every change.

```text
pnpm build
pnpm scenario                     # on the demo model, in about 20 seconds
pnpm scenario --model openai/gpt-4.1-mini --config config.yaml --report report.json
pnpm scenario --model ollama/qwen2.5:7b --config config.yaml --wake-seconds 1800 --active-agents 1
```

`--config` takes a `config.yaml` like the one above, declaring the model's provider; its API key comes from the environment as usual. The scenario first asks the model for one word, so a provider that cannot answer stops it at once. A wake may take 120 seconds by default; for a slow model, such as one on a CPU, raise that with `--wake-seconds` and wake fewer agents at once with `--active-agents`. The home folder is kept (`--home <dir>` picks it), with `report.json`, the daemon's log, and the company with its git history and ledger. The command exits with 1 if a step fails or either rate is under 100%. Run `pnpm scenario --help` for every option.

The **Scenario** workflow runs it on a real model from the Actions tab (**Run workflow**). By default the model runs on the runner's CPU through Ollama (`qwen2.5:7b`): no secret and no cost, but a run takes hours. To use a hosted model instead, add its key as the repository secret `SCENARIO_API_KEY` and pick `openai-compatible`, with the API's base URL and the model. The table is in the run's summary, and the report, the logs and the company, ledger included, are uploaded as an artifact.

### Run a company on two machines

Each machine runs its own daemon and becomes an office of the company. The office that invites needs a port the other can reach, set in its `config.yaml` (read when the daemon starts, so restart it after editing):

```yaml
schema: 1
mesh:
  listen: 0.0.0.0:7420 # other offices connect here; the Board's API stays on 127.0.0.1
  advertise: [http://desk.local:7420] # optional: how others reach it, http://<hostname>:7420 by default
  relays: { acme-studio: git@github.com:me/acme-relay.git } # optional: a git repository to sync through too
office:
  labels: { gpu: rtx-4090, location: home-lan } # optional: what agents can ask an office to have
```

```text
# on the machine with the company
node apps/cli/dist/main.js office invite acme-studio --board  # --board: you will use the new machine too
# on the new machine, with its daemon running
node apps/cli/dist/main.js office join directorate-invite-...
node apps/cli/dist/main.js office list acme-studio          # both offices, what each can do, and when each was last heard from
node apps/cli/dist/main.js agent move acme-studio cfo <office>  # the CFO now works from that office
```

The code works once, for 15 minutes (`--ttl` changes that), and anyone holding it can join, so pass it on privately. Only offices that can act for the Board can invite, and without `--board` the new office runs agents and syncs but refuses your decisions, so a server cannot act for you if it is compromised; `board grant acme-studio <office>` lets it later, `board revoke` stops it, and `board list` shows which can. Hand edits on an office that cannot act for the Board wait there, shown by `company show`, until it can. A company made before Board keys that already has other offices needs `board adopt acme-studio` once, at the office that created it: it lists the Board decisions recorded without a Board key, and with `--confirm` (and `--exclude <id>` for any you did not make) lets that office act for the Board. The offices exchange ledger entries sealed to the office that receives them and signed by the one that sends them, every 30 seconds and within seconds of a change; a machine without `mesh.listen` syncs by reaching the others, and `office sync` syncs at once. Machines that cannot reach each other, or are rarely on together, can also sync through a git repository they can all push to, named under `mesh.relays`: a private repository on a git host, or a bare one on a shared drive (`git init --bare`). Git uses each machine's own credentials and never prompts, so set up an SSH key or credential helper first. Everything pushed there is sealed to the offices that should read it, so the host sees only ciphertext, and `office list` shows how syncing through it goes. Joining still needs the new machine to reach the inviting one once. Agents keep working from their home office (at first, the machine that created the company) until you move them, and only to an office that can host them: one that serves the agent's model and has what the `placement` block in its file asks for, such as `requires: { os: linux, tools: [docker], labels: { gpu: rtx-4090 } }`, `prefers: { labels: { location: home-lan } }` or `pin: Desk`. `agent show` lists the offices that can and why the others cannot, and `agent move --force` moves it anyway. An office nobody has heard from in an hour (`placement.away_minutes` in `company.yaml`) is away, which `office list` marks; offices pass on what they heard from each other as they sync, so one that only the server can reach still counts as there. When an office with agents goes away, the Overseer reports it and the CEO is woken to place its agents with `org.place` (which you approve in a supervised company); 30 minutes later (`placement.fallback_minutes`) the Overseer moves any still stranded to offices that can host them, unless you move them first. `office list` shows which agents are stranded and where and when they will go. With only two offices, neither can tell whether the other went away or it did, so they leave the moves to the CEO and you. If a machine is lost, `office revoke acme-studio <office>` on another office stops trusting it, and its agents move at once. Hand edits to the same lines of a company file at two offices apart are a conflict: one is kept everywhere, the other is saved under `.directorate/file-conflicts/` at the office that made it, and `conflict list acme-studio` lists it with who resolves it. `conflict show acme-studio <conflict>` shows both sides, and `conflict resolve acme-studio <conflict> --against <hash> --keep current|proposed --reason <why>` (or `--file <path>` for the two put together) settles it as the Board. Wiki pages edited apart merge the same way. Before a conflict reaches you, the agent it falls to (a department's head for its standards, the director who hired an agent for the agent's file, the CKO for a page) is woken to settle it with `conflict.resolve` or hand it to you, and `conflict list` marks those waiting for you. While offices are apart, each spends only its share of what is left of a budget, by how many agents it hosts, so together they do not spend it several times over (`allowances.apart_minutes`, 5 by default). This release speaks protocol 4, which offices on protocol 3 cannot sync with, so upgrade every machine, then run `board floor acme-studio 4`. After that, machines need not upgrade together: `office list` shows the protocol each office speaks, and once all of them speak a newer one, `board floor acme-studio <protocol>` makes it the company's minimum; an office left behind keeps syncing but only reads the company until it is upgraded.

## What it might look like

> Illustrative only. Apart from the commands in [Try it](#try-it), command names and output are not final and nothing here is implemented yet.

```text
$ directorate company create acme --template software-studio
$ directorate goal set "Ship v1 of the habit tracker with one consistent design system"
$ directorate status
$ directorate approvals            # hires, spend, risky actions waiting on you
$ directorate ask "Why did Engineering pick SQLite for the mobile cache?"
$ directorate office pair          # add another machine to the company
$ directorate placement why <task> # which office runs a task, and why
```

## Planned technology

- **TypeScript** on Node.js (current LTS), in a **pnpm monorepo**.
- A headless **daemon** with an HTTP + WebSocket API. Every client is a thin client of that API.
- **Clients**, in delivery order: CLI, TUI, web UI, Electron desktop app, then chat gateways (Slack, Discord, Telegram).
- **SQLite** via `better-sqlite3` behind storage ports, with an exact-scan vector store for semantic search (`sqlite-vec` once it supports every platform).
- A **mesh** for roaming: per-office signed event logs merged as a DAG, fenced leases, quorum checkpoints, and sync over LAN, overlay networks or a git remote, end-to-end encrypted.
- **Markdown** company repo (wiki, agent definitions, standards), automatically versioned with git.
- **MCP** client/server support, sandboxed tool execution, and a hybrid agent runtime (a native agent loop plus pluggable external workers such as Claude Code, Codex or Copilot CLI).
- **Vitest** for tests, **Biome** for lint and format.

See [ARCHITECTURE](docs/ARCHITECTURE.md) for the details and [ADRs](docs/adr/README.md) for why each choice was made.

## Documentation

| Document | Purpose |
|---|---|
| [VISION](docs/VISION.md) | The problem, the idea, goals and non-goals |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Components, data flow, storage, security, deployment |
| [MESH](docs/MESH.md) | Roaming across machines: offices, the Overseer, the ledger, leases, sync, conflicts |
| [DOMAIN-MODEL](docs/DOMAIN-MODEL.md) | Entities, state machines and the event catalog |
| [GLOSSARY](docs/GLOSSARY.md) | Shared vocabulary |
| [ROADMAP](docs/ROADMAP.md) | Phases, MVP scope and open design questions |
| [ADRs](docs/adr/README.md) | Architecture decision records |
| [CONTRIBUTING](CONTRIBUTING.md) | How to take part |
| [SECURITY](SECURITY.md) | Threat model summary and vulnerability reporting |
| [CODE_OF_CONDUCT](CODE_OF_CONDUCT.md) | Community expectations |

## Contributing

Directorate is public from day one and contributions are welcome. **Issues and discussions** that challenge the design are still the most valuable contributions; code contributions are welcome for work on the [roadmap](docs/ROADMAP.md) once it has been discussed. Read [CONTRIBUTING](CONTRIBUTING.md) first.

## Inspiration

Directorate is inspired by always-on personal-agent frameworks such as Hermes, OpenClaw and Grokbot, and extends the idea from one assistant to a whole organization with shared memory and accountability.

## License

[MIT](LICENSE)

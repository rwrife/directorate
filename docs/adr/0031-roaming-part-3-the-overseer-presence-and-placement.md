# ADR-0031: Roaming, part 3: the Overseer, presence and placement

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

[Part 1](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md) gave each agent a home office, where it wakes, and only the Board moves it there with `agent move`. [Part 2](0030-roaming-part-2-trust-between-offices.md) made offices trust each other only as far as the ledger says. Nothing yet decides where work should happen, or keeps work going when a machine leaves:

- **Offices do not say what they can do.** An agent whose model is served by Ollama on the desk can be moved to a laptop that has no Ollama, and nothing says why it then fails.
- **An office that leaves strands its agents.** When the laptop closes, the agents homed there stop waking. Messages to them wait, their tasks stall, and only the Board can move them.
- **The CEO cannot place work.** Coordinating where agents work is the Board's job alone.
- **Nothing sits above the CEO.** If the CEO, its office or its model provider is unavailable, nobody moves anything.

[ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md) names the missing piece, the **Overseer**: a deterministic control plane with no LLM, the same on every office, whose decisions are signed entries. [ADR-0018](0018-placement-and-capabilities.md) says how placement is decided: the Board's pin, then the CEO among eligible offices, then the Overseer's deterministic fallback. This ADR builds them for **where agents work**, and refines both ADRs where building them showed a simpler way.

Tasks are not placed on their own yet. A task is worked in its assignee's wakes, and agents have no tools with effects outside the ledger, so a task runs wherever its assignee works. Task placement, execution leases and failover with workspace branches arrive with workspaces, in the "money and work" part. Checkpoints and conflict records wait for the "repair" part.

## Decision

### What an office can do

- **Capabilities in the advertisement.** `office.advertised` gains `capabilities`:
  - `os` and `arch`, as Node reports them (`linux`, `darwin`, `win32`; `x64`, `arm64`);
  - `providers`: the ids of the model providers configured at the office;
  - `tools`: which of a fixed list of programs are on the office's `PATH` (`git`, `docker`, `node`, `python`, `go`, `cargo`, `dotnet`, `java`, `xcodebuild`, `gh`);
  - `labels`: free `key: value` pairs from `office.labels` in `config.yaml`, such as `location: home-lan` or `gpu: rtx-4090`.
- An office advertises again whenever any of them change: when it opens a company, when its configuration reloads, and when a provider is added or removed.
- They are **names only**. Secret names wait for a secret store.
- There is no separate `office.capabilities_advertised` with a time to live, as ADR-0018 planned. What an office says about itself is as fresh as the office is present, and presence (below) says that.

### Where an agent may work

- **A `placement` block in agent files**, which the Board owns like the rest of the file:

  ```yaml
  placement:
    requires: { os: darwin, tools: [xcodebuild], labels: { gpu: rtx-4090 } }
    prefers: { labels: { location: home-lan } }
    pin: Desk
  ```

- **An office is eligible for an agent** when:
  - it is enrolled, not revoked, retired or forked;
  - it speaks the protocol floor;
  - it is not away;
  - it serves the provider of the agent's model;
  - it meets every `requires`.
- A `pin` names the only office that can be eligible.
- **One function decides it.** `eligibility` in `core` is pure. For each office it says whether the office is eligible, and if not, why, such as "Laptop does not serve ollama" or "Server is not darwin".
- **`agent move` checks it.** The Board's move to an office that is not eligible is refused with the reasons, unless forced with `--force`, which already overrides moving away from an office that has not synced.
- **A new hire** records its home in the hire, as today. The office recording it picks itself when it is eligible, otherwise the office the fallback (below) would pick, and otherwise itself, reporting the new agent as stranded.
- **As built** (#135): an office that has not said what it can do, such as one on protocol 2, can host no agent, so moving one there needs `--force`. Programs are looked for once when the daemon starts, so one installed later counts from the next start. Labels in YAML may be any scalar and are kept as text, so `vram: 24` is `"24"`. `agent show` (`AgentDetail.offices`) lists every enrolled office with the reasons it cannot host the agent. Until presence (step 3), no office is away.

### Presence

- **Presence is observed, not recorded.** An office **hears from** another when it syncs with it, and when it takes an entry that office wrote, as of the entry's own timestamp. A late entry written long ago does not make its office look present.
- **Observations travel with sync.** Each office keeps, for every pair of offices, when the first last heard from the second itself, and sends that table with each sync request and response. The receiver keeps the latest time for each pair. It never stamps a time of its own on what it was told, and it treats a time ahead of its own clock as now. So in a mesh of three or more, a desk that cannot reach the laptop still learns that the server heard from it a minute ago, and a time nobody renews ages out.
- **An office's presence** is the latest time anyone heard from it. It is **away** when that is more than `placement.away_minutes` ago (`company.yaml`, default 60), and present again as soon as anyone hears from it.
- **Presence is a hint**, as ADR-0017 says. No office can tell a machine that is switched off from a network that is down. It decides only what an office proposes; the entries it leads to carry ledger evidence, and the projection checks the evidence, never presence. When it is wrong, the cost is an agent that moves when it did not have to.
- `agent move` keeps part 1's check that the agent's current office synced with this one directly and lately. What others say they heard does not show that its work reached here.
- **As built** (#136): rather than riding on every sync request, the table is exchanged once after each successful sync with an office, in a sealed request of its own (`POST /mesh/v1/companies/:id/presence`), and only pairs of enrolled offices are kept. An office also hears from one whose request opens at its mesh listener. The table lives in memory; when a company opens, the newest entry held from each office counts as hearing from it at that entry's time. An office nobody has heard from is away.

### The Overseer

- **A pure module in `core`.** Given the company state, the company definition, the observed presence and the time, it returns a report and the entries to write. Every office runs it after each sync round and once a minute.
- **Stranded agents** are agents that cannot work where they are:
  - their office is **away**, or **below the protocol floor**, which leaves it read-only;
  - their office was **revoked** or **retired**;
  - their office is present but **not eligible** for them any more, such as when it stopped serving their provider.
- **The report** lists each office's presence and capabilities, every stranded agent with why, the offices eligible for it, the fallback's choice and reason and when it will act, and the agents no office can host, with why.
- **The acting office.** Of the offices an office believes present and able to write (enrolled, not forked, at the floor), including itself, the one with the lowest id writes the Overseer's entries. If something it should have written is overdue by a further `placement.fallback_minutes`, any office that can write writes it. Duplicates are harmless (below), so the rule only keeps them rare. It takes the place of ADR-0017's `placement` lease for now (see the alternatives below).
- **Reporting an absence.** When the acting office finds an office away, or below the floor, with agents homed there, it records `office.away { office, lastHeard, reason }`, once for each absence. This is the evidence later moves cite. It wakes the CEO, and the Board sees it in `office list`, `company show` and the activity feed. The CEO's wake lists the office, its stranded agents, the offices eligible for each, and what the fallback would choose and when.
- **The CEO places agents.** The `org.place { agent, office, reason }` tool records `agent.rehomed` with the CEO as actor, among eligible offices only, and refuses pinned agents.
  - The tool is in the `plan` action class, so a supervised company needs the Board's approval. An approved move runs when it is approved, at the CEO's office then, and checks again that the office is eligible and that the agent has not moved meanwhile.
  - The CEO can use it whenever it wants, not only for failover, for example to move the iOS developer to the Mac.
  - The CEO also sees stranded agents whose office is present but not eligible, in its wakes, and moves them or asks the Board.
  - **As built** (#139):
    - An `office.away` the projection accepts leaves the CEO an `office_away` governance notice, which wakes it like its other governance notices. A CEO that works from the office that went away sees it once it is moved or its office returns.
    - That wake opens with the office and when it was last heard from, then lists each stranded agent: why, the offices that can host it, and what the fallback will do and when, or why it will not (the agent is pinned, no office can host it, its office is present, or this office hears from no other). Every other wake of the CEO lists them too, and they are dropped before the work lists when the context is too long. Only the CEO's wakes work them out.
    - `org.place` takes `agent`, `office` (a name, an id or a unique prefix of one), an optional `from`, and `reason`. It refuses anyone but the CEO, agents pinned to an office, the office the agent already works from, and an office that cannot host the agent as this office sees it, naming the ones that can. Agent files may give it only to directors, like `org.propose_hire`.
    - What an office observes of the others (away, forked, when last heard from) reaches each wake and each approved action as it runs, and the daemon's Overseer and the CEO's wakes build the Overseer's report from it the same way (`overseerInputOf`).
    - An approval request for a move records the office the agent worked from as `from`, so the approved move checks it again: if the agent was moved meanwhile, by anyone, the approved move fails, saying so, rather than undoing that move. Any tool can now say which arguments its approval requests record (`approvalArguments`).
    - On the demo model, a CEO woken this way moves each agent the fallback would move to where the fallback would, saying that no real judgement was made.
- **The fallback.** It moves an agent, with `agent.rehomed`, actor `system` and the reason, when:
  - the agent is still homed at an office reported away, `placement.fallback_minutes` (default 30) after the `office.away`;
  - or at once, when its office was revoked or retired, since that office will not come back.
- **The fallback's choice.** Among the eligible offices:
  1. the one that matches the most `prefers` labels;
  2. then the one with the fewest agents already working there;
  3. then the one with the lowest id.

  The fallback moves a stranded CEO like any other agent, so a company whose CEO was on the laptop gets its CEO back. With no eligible office it moves nothing, and the report says why.
- **Present but not eligible.** The fallback does not move agents whose office is present but not eligible. That office is up, so it can be fixed there, and nothing in the ledger shows the problem to every office alike.
- **As built** (#138):
  - **An office that hears from no other does not fail over.** A laptop on a train believes every other office is away and that it is the acting office, so as designed it would pull the company's agents onto itself, and in a company of two offices each side would take the other's. It cannot tell whether they went away or it did. So an office that hears from no other office that can write still reports absences, but its fallback moves no agent away from an office that is away. Agents of a revoked or retired office still move at once, since every office agrees on that. In a company of two offices, the CEO and the Board place the agents of the one that goes away.
  - A report covers an absence while it gives the same reason and, for an office that is away, nobody has heard from the office since the time the report says it was last heard from.
  - The fallback places stranded agents in order of id, counting each one it will move towards its new office, so several agents spread across the eligible offices rather than all going to the emptiest.
  - An office takes over a piece of the acting office's work, a report or a move, once it has seen it due for `fallback_minutes`; it remembers when it first saw it in memory, so a restart starts the wait again.
  - The daemon also runs the Overseer right after the Board revokes an office, and `office revoke` says which agents moved where and which stay.
  - `MeshView` carries `fallbackMinutes`, `overseer` (the acting office), `isolated`, and `stranded`, each with why, the offices that can host it, where the fallback would move it, and when.

### Who may move agents

`agent.rehomed` gains optional `from` (the office the mover expects the agent to work from), `reason`, and `away` (the `office.away` it relies on). The projection accepts a move:

- **From the Board**, as today. A move with `from` is rejected if the agent no longer works from `from`.
- **From the CEO**, which must be the company's CEO before the move and writes at its home office like its other entries. It needs `from`, and the agent must still work from it. The target must be enrolled and not below the floor.
- **From the system**, which needs `from`, and the agent must still work from it. Either `away` names an `office.away` about `from`, which the move has in its causal past and so is always folded before it, or `from` is revoked or retired at that point. The target must be enrolled and not below the floor.

So of two moves of one agent made apart, the first in fold order takes effect and the other is rejected as stale ("@cto no longer works from Laptop"). Nothing the away office wrote changes whether a move counts, wherever its entries sort, so a late entry from the partition cannot undo a failover. The projection checks only what the ledger holds: never presence, eligibility, pins or approvals. As with other gated tools, the office that acts checks those and records the outcome (ADR-0027).

- **Following moves.** The scheduler follows every change of an agent's home in the projection, whether a new move, a rewind, or a move voided by trust, not only new `agent.rehomed` entries.
- **Coming back.** An office that comes back syncs before it writes, as part 2 made it. It then sees its agents moved, and its scheduler drops them. Work it did while away counts where it sorts before the move. Moved agents stay where they were moved, and the CEO or the Board can move them back.
- **As built** (#137): the rules landed before the Overseer that uses them, so step 4 is two changes.
  - The Overseer's entries, `office.away` and its moves, name the `overseer` actor that the envelope already allows, rather than `system`, so feeds say "the Overseer".
  - `office.away` is refused from any other actor, about the office that writes it, or about an office that is not enrolled. `lastHeard` is in milliseconds since the epoch. Every report is kept on its office, oldest first (`OfficeRecord.awayReports`), so a move may cite any of them, including one that sorts before another office's report of the same absence.
  - A move by the CEO or the Overseer without `from` is refused ("Name the office the agent works from").
  - The scheduler keeps each agent's home as it last saw it and compares after each batch of entries, so new hires are not woken by it and an agent that moves here is woken for what it has not read.
  - The convergence simulation now hires a director at each office and, at random, has an office report another away and move its agent, or the Board move one, under the same faults. Invariant 10 holds on every trace.

### Compatibility

Part 3 changes how entries fold: advertisements carry capabilities, and the CEO and the system move agents. So the protocol rises to 3. Offices exchange messages only with offices on the same protocol, so the offices of a company upgrade together. New companies are founded with floor 3, and the Board raises an existing company's floor with `board floor <company> 3` once its offices have upgraded.

### Views

- `office list` shows each office's capabilities and when it was last heard from, marks away offices, and lists stranded agents with when the fallback will move them.
- `agent show` shows the agent's placement block, the offices eligible for it, and why the others are not.
- `GET /v1/companies/:slug/mesh` and `GET /v1/companies/:slug/agents/:ref` carry the same.

### Testing

- **Unit tests** cover:
  - eligibility for each condition, pins and the reasons;
  - merging observations, ageing them out, and clamping times ahead of the clock;
  - the acting office, and taking over from one that does not act;
  - the fallback's choice, whatever the order of the offices;
  - who may move agents, stale moves, and a late entry from the away office, in every arrival order.
- **The simulator** adds an office that goes dark while agents are homed there, and checks invariant 10: every move by the system takes an agent from the office it worked from at that point in fold order, and that office was reported away before it, or was revoked or retired.
- **Daemon tests** in `offices.test.ts` cover:
  - the laptop hosting the CTO goes away, the desk records `office.away`, and the CEO, scripted on the demo model, moves the CTO to the desk with `org.place`;
  - when the CEO does not act, the fallback moves the stranded agents after its timeout, and a pinned agent stays;
  - the laptop comes back, drops the agents that moved, and is present again.
- **As built** (#140):
  - The scenarios run three offices, the desk, the laptop and the server, since in a company of two the office left hears from no other and moves no one (#138). The CEO, at the desk on the demo model, moves the CTO where the fallback would: the server, the office with the fewest agents, rather than the desk.
  - The laptop is shut down while it is away, and every office runs on one clock that the test moves on, an hour for the report and half an hour more for the fallback. The Overseer runs after the sync rounds the test asks for.
  - Once the laptop is back, a message posted there to the CTO is answered from the server. The CFO, pinned to the laptop, is reported stranded but stays there, and no office sees an agent stranded once the laptop is present again.

### Phase 7, part 3 plan

1. **Design:** this ADR and the roadmap.
2. **Capabilities and eligibility:** protocol 3, detection, `office.labels`, capabilities in the advertisement, the agent `placement` block, `eligibility`, and its use by `agent move` and hires.
3. **Presence:** observations, carried in sync, `placement.away_minutes`, and `office list`.
4. **The Overseer:** the report, the acting office, `office.away`, the fallback, the projection's rules for moves, and the scheduler following every change of home.
5. **The CEO:** woken by `office.away`, the placement context, and `org.place`.
6. **Tests across offices:** the daemon scenarios above in CI.

## Consequences

- **Positive:**
  - Agents work where their models are served and their requirements are met, and every move says why.
  - An office that leaves no longer strands the company: the CEO is told and decides, and if it does not, the Overseer moves the agents.
  - All of it works with no model provider available.
- **Negative:**
  - Presence is a guess. During a partition each side may think the other is away and move agents, so both sides wake the same agents until it heals. Then one move takes effect and the work the other side did after it no longer counts.
  - Agents do not return to an office that comes back by themselves.
  - Capabilities are what an office says about itself. A compromised office can lie about them, though not about anything it signs for others.
- **Neutral:** a laptop that sleeps longer than `away_minutes` plus `fallback_minutes` hands its agents over each time. That is the point for a company that should keep working, and companies that would rather wait can raise both settings.

## Alternatives considered

- **Heartbeats in the ledger**, as an `office.present` every few minutes. Presence would be signed and replayable, but each office would write around a hundred entries a day to every company it hosts, forever, which every office syncs and every feed shows. A heartbeat still cannot tell a switched-off machine from a partition.
- **ADR-0017's `placement` coordination lease now**, with claims, renewals and epochs, so that only one office moves agents during a partition. A move names the office it expects the agent to work from, so of two moves only the first in fold order counts and nothing needs repair; a lease would add entries and states without changing any outcome. Leases come with actions that must not be repeated, such as task execution in workspaces.
- **Ending an absence with the away office's next entry in fold order**, and accepting system moves only during it. Entries the away office wrote during a partition can arrive late and sort between the report and the move, which would undo a failover, and the work done since, after the fact.
- **Placing tasks rather than agents.** A task is worked in its assignee's wakes, and agents have no workspaces yet. Seconding an agent to another office for one task would let two offices write for one agent at once.
- **Moving agents back when their office returns.** Agents would bounce with every unreliable connection, and the CEO can move them back when it is worth it.
- **Capability events with a time to live** (ADR-0018). They would need renewing, which brings back heartbeats in the ledger.
- **An LLM as the Overseer.** Rejected by ADR-0017: the Overseer must keep working when providers, budgets or the CEO are unavailable.

## Related

- [MESH: The Overseer](../MESH.md#7-the-overseer), [MESH: Placement and capabilities](../MESH.md#8-placement-and-capabilities)
- [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md), [ADR-0018](0018-placement-and-capabilities.md), [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md), [ADR-0030](0030-roaming-part-2-trust-between-offices.md)

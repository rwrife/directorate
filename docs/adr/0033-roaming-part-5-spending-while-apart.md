# ADR-0033: Roaming, part 5: spending while apart

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

Budgets cap the tokens a company, a department, an agent or a goal may spend in a period ([ADR-0027](0027-governance-policy-approvals-budgets-and-hiring.md)). Spend is counted from the `model.called` entries in the ledger, and an office wakes an agent only while every scope the wake spends against has room left before its pause point, less what its running wakes have reserved.

That works while offices can see each other's spend. Offices that are apart cannot: each counts what it holds, which is its own spend and what reached it before they separated. A desk and a laptop that separate with half the month's budget left can each spend that half, and three offices apart can spend three times what is left. Offices are apart often by design ([ADR-0019](0019-offline-authority-failover-and-budget-allowances.md)): a laptop travels, a desktop is off for the weekend, a server loses its network.

ADR-0019 chose **bounded counters**: the CFO, holding an `allowance` lease, carves each budget into allowances per office; an office pauses a scope at its allowance; unused allowance returns when it reconnects and the CFO rebalances. None of it is built. Coordination leases are not built either: part 3 found that it could choose its acting office without them ([ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)).

## Decision

Each office works out, from its ledger and from what it hears of the others, how much it may spend in a scope while other offices that spend in it are apart. No entry is written for it, so the protocol stays at 4. This refines ADR-0019's allowances.

### Spend by office

The budget projection also counts what each office's entries spent, per scope and period. An agent's wakes run at its home office, so the office that wrote a `model.called` is the one that spent it. Folding is otherwise unchanged: no entry is accepted or rejected differently.

### Who may spend in a scope

The offices that may spend in a scope are those trusted (not revoked, retired or forked) with active agents homed there whose spend counts toward it: every agent for the company and for a goal, a department's agents for the department, and the agent itself for its own scope. An office's **weight** in the scope is how many such agents it hosts. Offices with no such agents cannot spend in the scope and play no part in it.

### Apart

An office is **in touch** with another when it, or an office it syncs with, has heard from the other within `allowances.apart_minutes` (`company.yaml`, 5 by default), as presence passes on what offices hear of each other ([ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)). Otherwise the two are **apart**. The setting is far shorter than `placement.away_minutes`: an office that is apart may be working offline, spending where the others cannot see.

### What an office may spend

For a capped scope, an office's **group** is itself and the offices in touch with it, and the group's **share** is its members' weight over the weight of every office that may spend in the scope. The pause point is the cap times `pause_at`. The group may spend, between its members, its share of what the offices outside it have not spent:

```text
allowance(group) = floor(share(group) * (pause point - spent outside the group))
```

An office starts a wake that spends against the scope only while the group's spend, what its own running wakes have reserved, and the context the wake needs fit within the allowance. The wake's token limit is at most what is left of it. The company-wide check applies as before, and the tighter of the two limits wins. Spend outside the group is what the office holds of it, which stops growing while the others are apart.

When every office that may spend is in touch, the share is 1, nothing is outside the group, and the allowance is the pause point: the rule is the one companies already have. A company with one office never notices it.

Wakes that run whatever the budgets say still do: the Board's messages, governance notices and escalations ([ADR-0027](0027-governance-policy-approvals-budgets-and-hiring.md)).

### Why it holds

Suppose the offices separate into groups, each holding the same entries, and each group `G` has spent `S(G)`. A group that has spent less than its allowance stops at it; one that has spent more spends nothing more. Call the first kind `I` and the second `J`. Each group in `I` stops at `share(G) * (P - spend outside G)`, which is at most `share(G) * (P - S(J))`, since the groups in `J` are outside it. Summed over `I`, whose shares add up to at most 1, that is at most `P - S(J)`. With `J`'s own spend added, every group together spends at most the pause point `P`, plus what wakes that were already running had reserved.

So offices that are apart spend, between them, no more than what was left when they separated. Spending that had not yet reached the other offices when they separated can still take the total past the pause point, as can a change in the offices' weights while apart.

### What it does not bound

- **Spend that had not reached the others** when they separated, at most about a sync interval's worth while offices are in touch.
- **Moves while apart.** Moving an agent away from an office that is apart (`agent move --force`) moves its weight. If that office is still running the agent offline, its entries are rejected when they arrive, since the agent works elsewhere ([ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). Those tokens were spent, but they are not counted.
- **Offices that disagree about who is apart.** Presence is a hint, passed on as offices sync, so for a while one office may count another in touch while a third does not. The groups then overlap, and their allowances can add up to more than was left.
- **An office that is apart keeps its share** until it is in touch again or is revoked, so the others work within theirs meanwhile. An idle laptop that is switched off holds back its agents' share of every budget until it returns. Moving its agents elsewhere frees the share at once, at the risk above.

### The scheduler

The scheduler holds an agent back when a share stops it, as it does when a budget is paused. It tries again on new entries and at each heartbeat check, since an office coming back in touch writes nothing.

As built (#147): the budget projection keeps `spentBy`, by scope, period and office. `spendingWeights`, `apartShare` and `apartHeadroom` in `@directorate/core` work out the weights, a group's allowance and what is left of it; `apartViewOf` turns what an office observes (`OfficeObservation.lastHeard` and `forked`) into which offices it is in touch with. The scheduler looks again just before each wake runs and whenever it tries held agents again, which it now also does when it takes entries written by another office. Without an `offices` observation, as in tests, every office is in touch.

### Views

- `budget show` lists each capped scope's spend by office when more than one office has spent in it. While this office is apart from offices that may spend in a scope, it says from which offices, and what this office and those in touch with it may still spend.
- `GET /v1/companies/:slug/budgets` carries the same.

As built (#148): the route is `GET /v1/companies/:slug/budget`. Each scope has `byOffice`, what each office spent in the period, most first, and `apart`, null unless offices that may spend in it are apart from this one: the offices apart and the group in touch, by name, the group's share, what it spent, and what is left. `budget show` adds "Spent by office" for capped scopes more than one office spent in, and a table of the shares.

### Testing

- **Unit tests** cover:
  - spend counted by office, through a move and a rejected entry;
  - weights for each kind of scope, without revoked, forked or paused offices' agents;
  - the allowance when everyone is in touch, when one office is apart, and in groups;
  - wakes that run whatever the budgets say.
- **The simulator** has offices spend through wakes that follow the rule, across partitions. Offices holding the same entries count the same spend by office, and spend counted in a period stays within the pause point, plus the tokens each office's running wake had reserved and the spend not yet synced when a partition began.
- **Daemon tests** in `offices.test.ts`: a desk and a laptop with agents on the demo model and a small company budget are cut apart. Each stops at its share and the total stays within the budget. Once they are back in touch, the one with work left goes on.

As built (#149): the simulator's "spending while apart" runs twelve seeds of three offices weighted 1, 2 and 3 in the company and 0, 1 and 2 in a department, with caps on both. Agents wake only as the scheduler would let them, offices sync with those they can reach after every wake, and offices separate in pairs or all three apart only after syncing, so they separate holding the same entries; the office with the least weight spends most, so it often has spent more than its share when they do. Every time they meet, and at the end, each scope's spend is within its pause point, and once back in touch no office has a share. Dropping the share, giving a group all of what is left, or not taking away what the offices outside it spent each breaks the bound. The daemon test pauses the CFO, whom a threshold would wake whatever the budgets say, and moves five of the eleven other agents to the laptop; apart, the desk's CEO and CISO talk until the desk is held at its six elevenths, the laptop's one wake leaves most of its five elevenths, and once they sync the desk goes on within the company's budget. Unit tests cover spend by office with one office; the simulator's convergence check covers it with several.

### Phase 7, part 5 plan

1. **Design:** this ADR and the roadmap.
2. **Spending apart:** spend by office, weights, `allowances.apart_minutes`, the allowance in `core`, and the scheduler using it.
3. **Views:** `budget show` and the API.
4. **Tests across offices:** the simulator and the daemon scenario above in CI.

## Consequences

- **Positive:**
  - Offices that are apart can no longer each spend what the company had left. Between them they spend about what was left when they separated.
  - Nothing new is written or synced, so there is no protocol change, no lease and no rebalancing to get wrong. A company with one office, or whose offices are all in touch, behaves as before.
  - The rule works without an LLM, a CFO, or the offices agreeing on anything beyond the ledger.
- **Negative:**
  - The bound is close, not exact: spend that was not synced when offices separated, and moves made while apart, can take a period past its pause point.
  - An office that is apart holds its share until it returns or is revoked, so a switched-off laptop slows the others. Moving its agents frees the share.
  - Offices apart may stop short of what they could have spent: an office that spent more than its share before separating pauses at once, even if the others then spend little.
- **Neutral:** budget thresholds, warnings and pauses for the whole company are still worked out from the merged ledger, so the CFO and the Board hear about them as before, once the spend reaches them.

## Alternatives considered

- **Bounded counters**, as ADR-0019 planned: shares held by offices, moved only by the office that holds them, so the total never exceeds the cap. It needs new entries and a protocol change, a rebalancing loop that moves shares toward where agents work, and a way to free the share of an office that never returns. Like this rule, it strands the share of an office that is apart, and it bounds spend exactly only where this rule is already close. It stays possible later, if the remaining overshoot matters.
- **Fixed shares of the whole cap** for each office, by weight. An office that spent more than its share before separating leaves the others their whole shares, which together exceed what was left.
- **Shares of what was left when an office separated**, remembered by each office. That needs each office to record when it lost touch, and to agree on it. The spend an office holds of the others stops growing while they are apart, so it serves the same purpose without the bookkeeping.
- **Pausing every office that is apart from another** spends nothing beyond what was left, but stops a travelling laptop's agents entirely.
- **The CFO dividing budgets between offices**, as ADR-0019 proposed. It needs an LLM wake to spend safely, and a lease for the CFO to hold. The CFO still sets caps and asks the Board to raise them.

## Related

- [MESH: Budgets](../MESH.md#budgets-per-office-allowances)
- [ADR-0019](0019-offline-authority-failover-and-budget-allowances.md), [ADR-0027](0027-governance-policy-approvals-budgets-and-hiring.md), [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md), [ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)

# Mesh: roaming across offices

> **Status: design.** Nothing here is implemented. Items marked **(proposed)** fill gaps the design discussion did not settle and are tracked as [open questions](#17-open-questions). Decisions are recorded in [ADR-0015](adr/0015-mesh-of-offices-for-roaming.md) through [ADR-0022](adr/0022-sync-transports-workspaces-and-version-skew.md).

A Directorate company can run on **several of the Board's machines at once**. Each machine is an **office**. Work, memory and history stay in sync across offices; work can be placed at a specific office; and offices can disappear and come back at any time without anyone babysitting the merge.

This document extends [ARCHITECTURE](ARCHITECTURE.md). Where the two disagree on single-writer or single-daemon assumptions, this document wins; see [what changes](#4-what-changes-from-the-single-office-design).

## 1. Goals and non-goals

**Goals**

1. Run one company across several offices and keep all work, memory and history in sync.
2. Place work at specific offices because of what they have: hardware, repositories, secrets, location, or a human present.
3. Keep every office productive while disconnected, and converge automatically when it reconnects.
4. Resolve conflicts automatically wherever a rule can, with a clear escalation ladder when none can.
5. Need no central server. Work over a LAN, a VPN/overlay the user already runs, or a git remote.
6. Keep relays blind (they see only ciphertext) and make a lost office revocable.

**Non-goals for v1**

- More than about five offices (design for it, do not build for it; see [ADR-0015](adr/0015-mesh-of-offices-for-roaming.md)).
- Multiple human users or organization-level identity. One Board, several devices.
- A hosted relay operated by the project, self-hosted relay servers, or shared-folder sync (the transport port keeps them possible).
- Strong consistency for coordination decisions. We choose availability under partition and detect and repair divergence afterward ([section 7](#7-the-overseer)).
- Sharing secrets between offices by default.

## 2. Concepts

| Term | Meaning |
|---|---|
| **Office** | One machine running a Directorate daemon with its own replica of a company. Has a keypair, advertised capabilities and a status. |
| **Mesh** | The set of offices enrolled in one company. **One mesh per company**; each company chooses which offices take part. |
| **Overseer** | The deterministic, LLM-free control plane that runs identically on every office. It sits above the CEO operationally: it keeps the mesh coherent so the CEO can focus on judgement. |
| **Home office** | The office an agent normally wakes on. Can be changed by an explicit handoff. |
| **Lease** | A time-limited, fenced grant of authority over a scope (a task, an agent's wake, a coordination role). |
| **Fencing token (epoch)** | A number that increases each time a scope's lease changes hands. Actions cite it so stale holders can be recognized. |
| **Checkpoint** | A signed, quorum-co-signed marker after which history is never reordered. |
| **Late event** | An event written on an office that had not yet seen the latest checkpoint. Re-validated during reconcile. |
| **Reconcile first** | The state of an office that must pull and re-validate before it can write or hold leases again. |
| **Conflict record** | A first-class record of a divergence that rules could not resolve, kept until someone resolves it. |
| **Allowance** | A slice of a budget scope that an office may spend while disconnected. |
| **Capability** | A fact an office advertises (OS, GPU, repo present, secret held, human present). Tasks declare constraints against capabilities. |
| **Secondment** | A time-bounded visit of an agent to another office for one task, without re-homing it **(proposed)**. |

## 3. Topology

```mermaid
flowchart TB
    Board["Board (human)"]
    subgraph Mesh["Company mesh"]
        A["Office A<br/>laptop<br/>daemon + replica"]
        B["Office B<br/>desktop with GPU<br/>daemon + replica"]
        C["Office C<br/>home server<br/>daemon + replica"]
    end
    R[("Git remote<br/>encrypted bundles only")]
    Board --> A
    Board --> B
    A <-->|"LAN (mDNS)"| B
    B <-->|"overlay (Tailscale, WireGuard)"| C
    A <-.->|"store-and-forward"| R
    B <-.-> R
    C <-.-> R
```

- Every office runs the full daemon ([ADR-0003](adr/0003-headless-daemon-with-http-and-websocket-api.md), amended by [ADR-0015](adr/0015-mesh-of-offices-for-roaming.md)). Clients talk to an office's local API and see its replica.
- A company on a single machine is simply **a mesh of one**. The ledger fields described below are present from the first release so that adding offices later is not a migration.
- Offices need not be online at the same time. Direct transports are used when peers can reach each other; a git remote provides store-and-forward when they cannot.

## 4. What changes from the single-office design

| Single-office design | In the mesh |
|---|---|
| One daemon per install | One daemon per office; one mesh per company |
| One linear hash-chained event log, one writer ([ADR-0004](adr/0004-event-log-as-source-of-truth.md)) | Per-office signed logs forming a DAG, ordered by hybrid logical clocks, with quorum checkpoints ([ADR-0016](adr/0016-per-office-signed-event-dag-with-checkpoints.md)) |
| SQLite file per company ([ADR-0005](adr/0005-local-first-storage-with-better-sqlite3-behind-ports.md)) | SQLite file per company **per office**, each a replica and projection store |
| One active wake per agent via a local lease ([ADR-0007](adr/0007-hybrid-agent-runtime.md)) | Fenced, expiring leases; home offices make this unambiguous by construction ([ADR-0017](adr/0017-overseer-deterministic-control-plane-and-fenced-leases.md)) |
| Budgets enforced from one ledger ([ADR-0013](adr/0013-governance-autonomy-approvals-and-budgets.md)) | Per-office allowances while disconnected, global caps on the merged ledger ([ADR-0019](adr/0019-offline-authority-failover-and-budget-allowances.md)) |
| Security posture ([ADR-0012](adr/0012-security-posture.md)) | Adds office keys, Board keys, end-to-end encrypted relays and revocation ([ADR-0021](adr/0021-office-trust-enrollment-keys-and-revocation.md)) |
| Company repo in git ([ADR-0006](adr/0006-markdown-company-repo-versioned-with-git.md)) | Unchanged; git is also how markdown syncs and merges |

## 5. Identity and trust

### Keys

- **Office key.** Each office generates an Ed25519 signing keypair on first run and keeps the private key in the OS keychain (encrypted-file fallback). The office id is derived from the public key. Every event the office writes is signed with it.
- **Board key.** Each device the Board uses holds its **own Board key**, bound to the office that device runs. Board approvals are signed with it and recorded by that office. A new Board device is enrolled with approval from an existing Board device, and a server never needs one ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)).
- **Company data key.** Events and blobs in transit through relays are encrypted under a symmetric company key per **key epoch**. It is delivered to each enrolled office wrapped to that office's public key, and rotated when an office is revoked. Direct sync does not use it: each request is sealed to the receiving office's own box key ({A}).

### Trust list

The set of enrolled office keys and Board keys is **derived from the ledger** (`office.enrolled`, `office.revoked`, `board.enrolled`, `board.revoked`). An entry from a key not on the trust list in its causal past is rejected ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)).

### Enrolling an office

```mermaid
sequenceDiagram
    participant B as Board
    participant E as Existing office
    participant N as New office
    N->>N: generate office keypair
    B->>E: office invite (the Board's approval)
    E-->>B: short-lived single-use code
    B->>N: office join <code>
    N->>E: join request, proven with a key derived from the code
    E->>E: append office.enrolled
    E-->>N: company key sealed with the code's key, and E's identity
    N->>E: sync the ledger, then write the company files from it
    N->>N: verify trust list, ready
```

The pairing code is high-entropy (256 bits), single-use and short-lived. Both sides derive a key from it, prove they hold it, and seal the company key with it; it is never a long-term secret. Because it cannot be guessed, no password-authenticated key exchange is needed ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). Creating the invite is the Board's approval, and both offices show each other's fingerprint.

### Revoking an office

A lost laptop or suspected compromise:

1. A Board key signs `office.revoked`. Its **revocation frontier** is its causal past: the revoked office's entries that the revoking device had seen. It is a causal cut of the DAG, not a timestamp, because an offline office can backdate ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)).
2. Events from that office that are **not within the frontier** are void, whatever HLC they carry. Events within the frontier keep their effect.
3. Direct sync is sealed to each receiving office, so the revoked office cannot read the others' traffic. The company key, which the git relay uses, rotates to a new epoch that excludes the revoked office.
4. The CISO runs a **secrets-rotation checklist**: provider keys, git remote credentials and any secrets the office advertised holding.

See [SECURITY](../SECURITY.md) for the threat model.

## 6. The ledger

### 6.1 Per-office signed logs forming a DAG

Each office appends only to **its own log**, so a per-office chain needs no coordination. Offices cross-reference each other's latest entries, forming a DAG much like git commits.

```mermaid
flowchart LR
    subgraph A["Office A"]
        a1["a1"] --> a2["a2"] --> a3["a3"] --> a4["a4 (merge)"]
    end
    subgraph B["Office B"]
        b1["b1"] --> b2["b2"] --> b3["b3"]
    end
    a1 -.-> b2
    b2 -.-> a3
    b3 -.-> a4
```

*Solid arrows: an office's own chain. Dotted arrows: "seen by", recorded as `parents`. Here A and B wrote `a2` and `b2`, `b3` concurrently until they synced.*

Event envelope (extends the [single-office envelope](ARCHITECTURE.md#6-event-store-and-projections)):

| Field | Notes |
|---|---|
| `office` | author office id |
| `office_seq` | per-office counter; no gaps allowed |
| `id` | content hash of the canonical envelope |
| `hlc` | [hybrid logical clock](#62-ordering) timestamp |
| `parents[]` | ids of the author's previous entry and the latest entries it had seen from other offices |
| `key_epoch` | which company key epoch encrypts it in transit |
| `type`, `actor`, `subject`, `payload`, `causation_id`, `correlation_id` | as before |
| `board` | on the Board's entries: a Board key and its signature over the envelope without `board` and `sig` ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)) |
| `sig` | signature by the office key over the canonical envelope, `board` included |

This keeps ADR-0004's goals (append-only, tamper-evident, replayable) while allowing concurrent writers. It is still tamper-**evident**, not tamper-proof.

An office that signs two different entries at one `office_seq` has **forked**, as when a backup of it is restored while it still runs. Each office keeps the other branch beside the chain as evidence, so entries that name it as a parent are still accepted, and every office ends up holding both branches. None of the forked office's entries from the fork on count, on either branch, and `office list` shows it as forked so the Board can revoke it ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)). To keep an honest office from forking itself, a daemon that starts takes back any of its own entries that a reachable office holds and it lacks, before it writes.

### 6.2 Ordering

Offices order events by **hybrid logical clock**: physical time, a logical counter and the office id as the tiebreaker, then the office's sequence number and, for a forked office's branches, the entry id. This gives a total order consistent with causality even with imperfect clocks. An event whose HLC is further ahead of the receiver's clock than a configured tolerance is held and flagged rather than accepted blindly **(proposed: tolerance and default in [open questions](#17-open-questions))**.

### 6.3 Deterministic merge and projections

Current state is a deterministic fold over the merged DAG in `(hlc, office id, office_seq, id)` order. Two consequences:

- **A late event can sort before events already applied.** Projections must be **rewindable to the last checkpoint** and replayed. The cost of a rewind is therefore bounded by checkpoint cadence.
- **Validation happens at apply time.** Each event is checked against policy, the trust list, lease fencing, the task state machine and budget allowances in the state it reaches. An event that is invalid in that state stays in the ledger (history is never edited) but is marked `rejected` in projections, and a [conflict record](#10-conflicts) is opened where a person or agent should look at it.

### 6.4 Checkpoints and finality

> **Not built yet.** [ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md) found that quorum checkpoints are safe against a faulty office only if every two quorums share an honest office, and that deciding settled history needs the offices to agree on membership. Both wait for a later part. Until then a late entry can rewind the projection without a bound, and reconcile-first replays unsynced entries among the rest.

A **checkpoint** is a signed record of: its epoch number, the **frontier** (head of each office's log), a hash of the projected state, the trust list and the key epoch.

- Created by whichever office holds the `checkpoint` coordination lease.
- Becomes **final** when co-signed by a **quorum**: a majority of enrolled, non-retired offices **(proposed)**. Leases are available under partition; finality is deliberately not, because two sides of a partition must not each finalize a different history.
- At or before a final checkpoint, history is **never reordered** and projections are snapshotted.
- In a two-office mesh the quorum is both offices, so finality pauses while they are apart. Work does not pause.

**Reconcile first.** An office that missed a checkpoint rejoins like this:

```mermaid
flowchart TD
    S["Office reconnects"] --> P["Pull all entries and verify signatures, chain and trust list"]
    P --> C["Adopt latest final checkpoint state"]
    C --> R["Replay own unsynced entries as late events"]
    R --> V{"Valid in post-checkpoint state?<br/>authorization, lease epoch,<br/>state machine, allowance"}
    V -->|yes| K["Accept, keep original HLC as metadata"]
    V -->|no| X["Mark rejected, preserve content, open conflict record"]
    K --> D["Resume normal operation, re-acquire leases"]
    X --> D
```

This is the mesh's equivalent of `git rebase`: unsynced work is replayed on top of the agreed history, and nothing is silently dropped.

### 6.5 Markdown and git

The company repo ([ADR-0006](adr/0006-markdown-company-repo-versioned-with-git.md)) remains a git repo on each office, but as that office's local history, not a transport ([ADR-0029](adr/0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). Every change to a company file, whether Directorate made it or someone edited the file by hand, is recorded as a signed `file.written` or `file.removed` event naming the hash of the content it was made against. Values that have their own domain events, such as autonomy and budgets, are drawn into the files from those events instead. Every office folds those events into the same files: a concurrent change is merged with a deterministic line-based three-way merge, and a conflicting one keeps both sides until it is resolved. Wiki pages work the same way through their own revisions ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)). Each office then writes the files and commits them locally, so commit ids differ between offices and nothing depends on them.

## 7. The Overseer

The **Overseer** is a deterministic control plane: a pure state machine over the ledger plus local observations, identical on every office. It never calls an LLM, so it keeps working when providers are down, budgets are paused, or the CEO's office is offline.

### Responsibilities

| Duty | What it does |
|---|---|
| Membership and liveness | Tracks which offices are enrolled and which are reachable. Liveness is a **local observation** and a hint; decisions rest on lease TTLs, not on guesses about who is "up". |
| Lease management | Grants, renews and expires leases and assigns fencing tokens. |
| Sync and reconcile | Drives anti-entropy between offices and the reconcile-first procedure. |
| Deterministic placement fallback | Places work when the CEO is unreachable ([section 8](#8-placement-and-capabilities)). |
| Signed checkpointing | Proposes checkpoints and gathers quorum co-signatures. |
| Conflict detection and routing | Detects divergence, opens conflict records and routes them up the ladder. |
| Protocol and version checks | Enforces the [protocol floor](#11-versioning-and-skew). |
| Health alerts | Tells the Board about partitions, stale offices, stuck conflicts and failed syncs. |

Everything the Overseer decides is expressed as a **signed event**, so it is auditable and replayable like any other action.

### Leaderless leases

There is no permanent leader. Authority is granted by **fenced, expiring leases** per scope.

```mermaid
stateDiagram-v2
    [*] --> unclaimed
    unclaimed --> held: claim (epoch n)
    held --> held: renew before ttl
    held --> expired: ttl elapses without renewal
    expired --> held: any office claims (epoch n+1)
    held --> released: holder releases
    released --> unclaimed
```

Two kinds of scope:

1. **Home and task leases.** An agent's wake belongs to its home office. A task's execution lease is created by a single placement event ([section 8](#8-placement-and-capabilities)). The holder renews it itself and no coordination is needed while the holder is alive, so these are exclusive **by construction**.
2. **Coordination leases.** Contested roles: `placement` (per company or department), `checkpoint`, `allowance` (CFO rebalancing) and `membership`. Any online office may claim an unclaimed or expired lease by appending `lease.claimed` with `epoch = previous + 1`.

**Fencing.** Every action taken under a lease cites `(scope, epoch)`. After a merge:

- If two claims exist for the same scope and epoch (a partition), the deterministic winner is the lowest `(hlc, office id)`.
- The loser's actions under that epoch are re-validated. Those that do not conflict with the winner's are kept; the rest are rejected and routed as conflicts.

### What this does and does not guarantee

This is an **available-under-partition** design, not a consensus design. Leases provide *eventual* uniqueness, not mutual exclusion during a partition. So:

- Anything with an **irreversible external effect** (spend, outbound messages, destructive actions) must derive its authority from something exclusive by construction: a home or task lease, a per-office allowance, or a Board approval. At the default autonomy level most such actions already need Board approval ([ADR-0013](adr/0013-governance-autonomy-approvals-and-budgets.md)).
- Contested coordination leases may be doubly held during a partition. The cost is repair after the merge, not corruption.
- If you need linearizable coordination, that is a different system (a Raft-style leader); the minority side of a partition could not make progress. We rejected that trade-off for a roaming, often-offline fleet ([ADR-0017](adr/0017-overseer-deterministic-control-plane-and-fenced-leases.md)).

**First steps** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). The Overseer starts with where agents work. Presence is observed rather than leased: each office keeps when it last heard from the others, and sync carries those times between offices. Until there are actions that must not be repeated, the present office with the lowest id writes the Overseer's entries, instead of a `placement` lease holder. When an office is away with agents homed there, it records `office.away`, which wakes the CEO, and after `placement.fallback_minutes` it moves the agents still stranded.

## 8. Placement and capabilities

### Capabilities an office advertises

Each advertisement is a signed event with a TTL; a stale one is treated as unknown.

| Capability | Examples |
|---|---|
| OS and architecture | `windows/x64`, `darwin/arm64` |
| Installed tools and runtimes | `docker`, `xcode`, `node@22`, `python@3.12` |
| Hardware | GPU model, RAM, free disk |
| Network zone / location | `home-lan`, `office-vpn`, `cloud` |
| Data locality | which repositories and large files are present |
| Secrets and provider access held | **names only**, never values; for example `OPENAI_KEY`, `deploy-ssh-key` |
| Availability | on battery, quiet hours, typical uptime |
| Human presence | the Board is physically at this office (recent Board activity or an attached client) |

### Task constraints

Tasks and initiatives may declare placement requirements:

```yaml
placement:
  requires:               # hard: office must satisfy all
    os: windows
    tools: [docker]
    secrets: [deploy-ssh-key]
  prefers:                # soft: used for scoring
    location: home-lan
    hardware: { gpu: true }
  avoid: [laptop-on-battery]
  pin: null               # Board-only override, e.g. "desktop"
```

### Who decides

```mermaid
flowchart TD
    T["Task needs an office"] --> P{"Board pin?"}
    P -->|yes| W["Use the pinned office"]
    P -->|no| E["Compute eligible offices:<br/>enrolled, fresh capabilities,<br/>hard constraints met, allowance available"]
    E --> Z{"Any eligible?"}
    Z -->|no| H["Escalate: no office can run this"]
    Z -->|yes| C{"CEO reachable<br/>within timeout?"}
    C -->|yes| D["CEO chooses among eligible and records a reason"]
    C -->|no| F["Deterministic fallback scores and picks"]
    D --> G["task.placed grants the execution lease"]
    F --> G
    W --> G
```

1. The **Board's pin** always wins.
2. Otherwise the **eligible set** is computed deterministically.
3. The **CEO decides** among eligible offices through a `place` tool and records a reason.
4. If the CEO (or its office) is unreachable within a timeout, the Overseer's **deterministic fallback** picks: hard filter, then a score favoring data locality, the assignee's home office, availability and low load, then lowest office id as the final tiebreaker. Every placement carries a "why" the Placement view can show.
5. The result is a single `task.placed` event, which also grants the task's execution lease.

### Agents and offices

- Each agent has a **home office** and is woken there by default. A **handoff event** with a handoff note re-homes it.
- An agent can opt in to **roaming**: any office may wake it under a per-wake contested lease with fencing. Its private memory replicates (encrypted) to the offices allowed to host it.
- If a task needs capabilities the assignee's home lacks, there are three options: assign it to an agent homed elsewhere, re-home the agent, or **second** the agent to the other office for that task **(proposed)**.

**First steps** ([ADR-0031](adr/0031-roaming-part-3-the-overseer-presence-and-placement.md)). Until tasks run in workspaces, work is placed by where its agents work. Offices advertise their OS and architecture, model providers, tools on `PATH` and labels from `config.yaml` in `office.advertised`. An agent file's `placement` block requires, prefers or pins them, and an office is eligible for an agent only if it also serves the agent's model provider. The Board's `agent move`, the CEO's `org.place` and the Overseer's fallback all choose among eligible offices.

## 9. Working while apart

### Offline authority

At the default settings a disconnected office may:

| Allowed | Blocked until it reconnects |
|---|---|
| Continue work it already holds a lease for | Hiring or firing agents |
| Start new tasks from its local ready queue, within its leased scope | Closing goals |
| Spend within its local budget allowance | Changing company standards |
| Message and ask questions among agents homed on that office | Anything needing a Board approval, unless a Board key is present on that office |
| Write private notes and knowledge candidates | Promoting knowledge into the shared wiki, unless the CKO is homed there |
| | Outbound communications and destructive actions that need approval |

A Board approval signed on any Board device is valid on every office once the signed event arrives.

### Failover when an office goes dark

```mermaid
sequenceDiagram
    participant A as Office A (holds task lease)
    participant M as Mesh and ledger
    participant CEO
    participant B as Office B
    A->>M: heartbeats, pushes workspace branch
    Note over A: goes offline
    Note over M: lease TTL expires, task becomes reassignable
    M->>CEO: task.reassignable
    CEO->>B: place(task), or deterministic fallback
    B->>B: recover work in progress from the workspace branch and continue
    Note over A: comes back online
    A->>M: reconcile first
    M-->>A: lease lapsed, task reassigned
    A->>M: submit its work as a contribution
```

- **Leases expire** after a configurable timeout. Once expired, the task is **reassignable** and the CEO or the deterministic fallback reassigns it.
- **Work in progress is recovered** from the workspace branches the office pushed ([section 12](#12-secrets-workspaces-and-artifacts)). Whatever it never pushed is lost if the machine is lost.
- **Duplicate work (proposed).** The returning office may have kept working under a lapsed lease. Its output is accepted as a **contribution** to the task: the owning department head reviews it and either merges it or discards it. Artifacts are preserved either way. There is one effective assignee epoch per task, so completion is never counted twice.

### Budgets: per-office allowances

Disconnected offices cannot see global spend, so budgets work as **bounded counters**:

- The CFO, holding the `allowance` coordination lease, **carves allowances** per `(scope, office)` out of each budget scope.
- An office accounts spend locally and **pauses** that scope at its allowance (escalation and approval handling still run).
- On reconnect, unused allowance returns to the pool and the CFO rebalances.
- The 80% warning and 100% pause are evaluated on the **merged ledger**. The worst-case overshoot of a global cap is the sum of in-flight reservations, because the scheduler reserves an estimate before each wake.
- A newly enrolled office gets an equal share of unallocated budget by default **(proposed)**.

**First steps** ([ADR-0033](adr/0033-roaming-part-5-spending-while-apart.md)). Allowances are worked out rather than carved: no entry moves them and no lease is held. While offices that spend in a scope are apart, each office and those in touch with it spend only their share of what the others have not spent, weighted by the agents homed at each, so between them they spend about what was left when they separated. Spend that had not synced when they separated, and moves made while apart, can still take a scope past its cap.

## 10. Conflicts

Most data never conflicts: messages and events are a set union. Real conflicts come from a small number of places.

### Conflict classes and rules

| Data | Deterministic rule | If rules cannot resolve it |
|---|---|---|
| Events and messages | Set union; no conflicts | n/a |
| Task and initiative status | Replay in `(hlc, office id)` order; a transition invalid from the state reached so far is not applied | Conflict record to the owning department head |
| Placement and assignment | Single winner by fencing token; the loser's work becomes a contribution | Department head reviews contribution |
| Wiki pages | Three-way merge of page versions in the ledger ([ADR-0026](adr/0026-knowledge-wiki-search-questions-and-curation.md)); non-overlapping hunks merge automatically | Conflict record; **CKO** resolves |
| Standards | Git three-way merge | Department head resolves; changing standards is still approval-gated |
| Agent definitions | Git three-way merge | The hiring director resolves |
| Company and department config | Git three-way merge | Board |
| Approvals | Idempotent; the earliest valid Board-signed decision wins | A contradictory later decision is flagged to the Board |
| Budgets | Bounded counters; no conflict by construction | CFO rebalances |
| Duplicate hire proposals | Deterministic agent ids from the proposal id; both proposals are visible | CEO flags "possible duplicate hire" to the Board |

### The ladder

1. **Deterministic rule** (above). Automatic and silent, though always visible in the audit trail.
2. **Conflict record.** A `conflict.opened` event preserving **both sides**. The owning agent resolves it: the department head, the CKO for wiki content, the hiring director for agent definitions, the CFO for budgets. The resolution is a `conflict.resolved` event with a rationale.
3. **The Board.** Unresolved after a time limit, or any conflict touching Board-level decisions.

Resolved conflicts feed the CKO as lessons. Open conflicts show in the conflict queue ([section 14](#14-clients-and-observability)).

**First steps** ([ADR-0032](adr/0032-roaming-part-4-conflicts-and-the-resolution-ladder.md)). The ladder starts with company files and wiki pages. A conflict is found by the fold rather than written as `conflict.opened`, so every office holding the same entries has the same conflicts, keyed by the entry that lost. Page revisions name the snapshot they read and merge like files when only their bodies differ. The owner, worked out from the org, is woken and resolves with `conflict.resolved`, bound to what it saw, choosing a whole side or, for pages, writing merged text; the Board resolves anything, and sees what its owner hands it or leaves for `conflicts.escalate_minutes`. Other entries that the state makes invalid are still rejected.

## 11. Versioning and skew

Machines will not upgrade at the same time.

- Every office advertises its **protocol and event-schema versions** in the sync handshake.
- The ledger carries a **protocol floor**: the minimum version the mesh requires, recorded by the Board with `protocol.raised` and by a new company when it is founded. Raising it is a deliberate act, taken only once all enrolled offices support it. Each entry is judged by the floor in its causal past: it is void if a floor there is above the protocol its author last advertised, except `office.advertised` itself ([ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md)).
- An office **below** the floor is **read-only and "reconcile first"**: it can pull and read but cannot write or hold leases until upgraded.
- Offices **above** the floor keep working with the common subset. New event types and behaviors are gated behind the floor, so older offices are never handed events they cannot understand.
- Event schemas are versioned with upcasters, as in [ARCHITECTURE](ARCHITECTURE.md#6-event-store-and-projections).

## 12. Secrets, workspaces and artifacts

### Secrets

Secrets **never sync by default**. Each office uses its own OS keychain. An office advertises only the **names** of the secrets it holds, and a task can `require` a secret, which constrains placement to offices that have it. A Board-approved, explicit, end-to-end encrypted transfer event is possible for cases where moving a secret is the right call.

### Workspaces and deliverables

Agents produce real artifacts, and these move in two ways:

- **Code and other git repositories** sync over normal git remotes. The ledger records references: `workspace.ref_updated { repo, branch, commit }`. To make failover possible, an office periodically pushes a **workspace branch** per task, named `directorate/<task-id>/<office-id>`. Cadence is configurable. An office that cannot reach a remote cannot push, which is a known recovery risk.
- **Non-git artifacts** (documents, datasets, build outputs) go in a **content-addressed store** keyed by SHA-256, chunked, fetched **lazily** and encrypted under the company key epoch (and per-document keys for ACL-protected items). Events reference them by hash.

## 13. Sync and transports

### Anti-entropy

Sync is **transport-agnostic**. Two peers exchange **frontiers** (for each office, the highest `office_seq` and its head), request what they are missing, and receive **bundles** of signed entries and referenced blobs. It is idempotent, resumable and order-independent. For a forked office the frontier also says where it forked and lists the newest entry of each branch: peers holding the same branches exchange nothing for it, and otherwise read and write it on every branch from before the fork, by sequence number and id, going further back while entries still lack an earlier entry of their own office (an entry waiting behind one that waits for another office's entry lacks nothing, and the next page brings it). Every entry is validated (signature, per-office chain, trust list, key epoch, protocol version) **before** it is accepted into the local store.

### v1 transports

| Transport | Use |
|---|---|
| **LAN discovery** (mDNS) with direct connections | Offices on the same network find each other with no configuration. |
| **Direct over an overlay** the user already runs (Tailscale, WireGuard) | Offices on different networks. |
| **Git remote as store-and-forward** (for example a private GitHub repo) | When peers are never online together. |

Offices prefer a direct connection and fall back to the git remote.

### Git remote as a relay

- Each office pushes **encrypted bundle files** under a ref of its own (`refs/directorate/<company-id>/<office-id>`), so offices never write to the same ref and **never conflict**.
- Bundles are **end-to-end encrypted** and signed, so the remote and anyone with access to it see **only ciphertext**. They are sealed to the box keys of the offices they are for rather than the company key, so revoking an office needs no key rotation ([ADR-0034](adr/0034-roaming-part-6-the-git-relay.md)).
- Offices pull everyone else's refs and ingest bundles through the normal validation path.
- Each office names the relay in its own `config.yaml` (`mesh.relays`), and the daemon syncs with it after each round of direct syncs. The layout of a ref and of a bundle is in ADR-0034.
- Each office compacts its own ref, dropping bundles that every office it pushes for holds by its own state ([ADR-0035](adr/0035-roaming-part-7-compacting-the-relay.md)).

### Deferred transports

Self-hosted relay servers, shared-folder sync and a hosted relay are out of scope for v1. The transport interface is a port in `core`, so they can be added without touching the ledger.

## 14. Clients and observability

Clients connect to an office's local daemon and see **its replica**, which is eventually consistent. Every view shows a **sync status** (last sync per office, pending entries, open conflicts), so the user knows how stale a view may be.

Illustrative commands (not final):

```text
$ directorate office list
$ directorate office pair              # show a pairing code on this office
$ directorate office enroll <code>     # run on the new office
$ directorate office revoke <office>
$ directorate placement why <task>
$ directorate conflicts
```

**Mesh views** (all projections of the ledger):

| View | Shows |
|---|---|
| Office map | Status, last seen and sync lag per office |
| Lease holders | Who holds which lease, at which epoch, and when it expires |
| Conflict queue | Open conflicts, whose turn it is, age |
| Partition / offline indicator | Which offices cannot currently see each other |
| Per-office cost and activity | Spend, allowance remaining, running work |
| Placement view | What is running where and **why** it was placed there |

## 15. Failure walkthroughs

| Scenario | What happens |
|---|---|
| **Laptop lid closes mid-task** | Heartbeats stop. After the lease TTL the task is reassignable; the CEO or fallback reassigns it to another office, which recovers from the pushed workspace branch. When the laptop reopens it reconciles; its extra work is submitted as a contribution. |
| **Two offices partition and both make progress** | Each keeps working under its own home and task leases and allowances. Contested leases may be held on both sides. On reconnect the DAG merges; fenced actions are re-validated; conflicts open where needed. A checkpoint cannot finalize across the gap without quorum. |
| **Board approves on the desktop while the laptop is offline** | The approval is signed by that device's Board key and propagates. When the laptop reconnects it sees the approval and may proceed. Until then the action stays blocked there. |
| **Office offline for a week, then returns** | It pulls everything, adopts the latest final checkpoint and replays its unsynced entries as late events, re-validating each. Invalid ones are rejected and preserved with conflict records. |
| **Clock skew** | HLC keeps ordering consistent with causality. Events with implausible future timestamps are held and flagged. |
| **Lost laptop** | The Board revokes the office from another device. A checkpoint seals the revocation frontier, the key epoch rotates, the CISO runs the rotation checklist. |
| **CEO's office offline** | Placement falls back to the deterministic scorer after the timeout; the rest of the company continues. |
| **Relay (git remote) compromised** | The attacker sees only ciphertext and cannot forge entries because offices verify signatures against the trust list. They can withhold or delete bundles, which delays sync but does not corrupt history. |

## 16. Testing the mesh

A mesh is only trustworthy if its failure modes are testable offline, so the test strategy in [ARCHITECTURE](ARCHITECTURE.md#15-testing-strategy) extends to:

- A **deterministic network simulator** with a virtual clock that injects partitions, delay, reordering, duplication, drops, crashes in the middle of a sync, and clock skew.
- **Property-based convergence tests:** for any delivery order of the same set of entries, every office computes the same projections.
- **Whole-mesh scenario tests:** scripted multi-office company runs (the failure walkthroughs above) with assertions on the merged ledger.
- **Invariant checks** run on every simulated trace:
  1. No entry is accepted without a valid signature from a trusted key.
  2. History at or before a final checkpoint never changes (once checkpoints exist).
  3. A task is never counted `done` twice.
  4. Offices that separate holding the same entries, and spend only as their shares allow, spend no more than each capped scope's pause point between them ([ADR-0033](adr/0033-roaming-part-5-spending-while-apart.md); checked by a simulation of its own, as the general one does not spend).
  5. After a merge, at most one claim per `(scope, epoch)` is effective.
  6. A revoked office's post-frontier entries are never applied.
  7. A forked office's entries from its fork on, on any branch, are never applied.
  8. In a company with Board keys, the Board's entries are applied only with a valid signature by a Board key enrolled for their office, and never beyond that key's revocation frontier. In a company that adopted Board keys, an unsigned one may be applied if it is in the adoption's causal past and not excluded.
  9. No entry is applied with a floor raise in its causal past above the protocol its author last advertised before it, except `office.advertised`.
  10. Every move by the Overseer takes an agent from the office it worked from at that point in fold order, and that office was reported away (`office.away`) before it, or was revoked or retired.
  11. A conflict is resolved at most once, and never before the entry that lost, in fold order.
- **Record/replay** of real model calls still applies, so mesh scenarios run offline in CI.

## 17. Open questions

These continue the numbering in the [ROADMAP](ROADMAP.md#open-design-questions).

22. **Checkpoint quorum.** Is a majority of enrolled, non-retired offices right? What does "retired" mean, and how does the Board retire an office that is gone for good? With two offices, finality pauses during any partition; is that acceptable? [ADR-0030](adr/0030-roaming-part-2-trust-between-offices.md) defers checkpoints; its alternatives explain why.
23. **Lease TTLs and clock tolerance.** Default lease lengths, renewal cadence and the HLC future-drift tolerance.
24. **Duplicate work.** Is the "contribution reviewed by the department head" rule right, or should some work kinds be discarded automatically?
25. **Honest events from a revoked office.** Entries a lost laptop wrote before revocation but never synced are rejected. Is there a review-and-readmit path if the laptop is found?
26. **Secondment mechanics.** How an agent's memory and context reach the visited office, and what limits apply.
27. **Git relay layout.** Bundle format and compaction are settled ([ADR-0034](adr/0034-roaming-part-6-the-git-relay.md), [ADR-0035](adr/0035-roaming-part-7-compacting-the-relay.md)); rate limits on a git host remain open.
28. **Content-addressed store.** Garbage collection, and key management for per-document ACL encryption.
29. **Transport selection and reach.** Preference order when several transports work, and NAT traversal beyond a LAN or overlay.
30. **Private agent memory placement.** Which offices may hold an agent's private memory, and how it is encrypted for them.
31. **Roaming wake cost.** The cost of context re-assembly when a roaming agent wakes on a different office.
32. **Human presence.** How "the Board is physically at this office" is detected reliably and privately.

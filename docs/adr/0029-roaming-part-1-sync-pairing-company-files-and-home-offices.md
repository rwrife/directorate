# ADR-0029: Roaming, part 1: sync, pairing, company files and home offices

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

Phase 7 builds the [mesh](../MESH.md): one company on several machines, called offices, kept in step by a signed ledger. ADRs 0015 to 0022 set the design. Phase 1 built its foundations, so a company on one machine is already a mesh of one:

- Every event carries the mesh fields (`office`, `officeSeq`, `hlc`, `parents`, `keyEpoch`) and is signed with the office's Ed25519 key.
- `Ledger.ingest` validates entries from other offices. It checks the signature, the per-office chain, parents, equivocation and clock drift, and defers entries it cannot place yet. Projections fold in `(hlc, office, officeSeq)` order and rewind when a late entry sorts earlier.
- `office.enrolled`, `office.revoked` and `office.retired` maintain the trust list. Every agent has a home office, and only its home office wakes it.
- An in-memory network simulator shows replicas converging under partitions, loss, reordering and clock skew.

What is missing is everything between two real machines:

- **No transport.** Entries move only inside the simulator. The daemon listens on localhost with the Board's token, which no other office has.
- **No way to join.** Nothing creates an `office.enrolled` for a new machine, and nothing hands it the company.
- **Company files do not sync.** Some Board changes are ledger events mirrored into files (autonomy, budgets, policy, wiki pages, hires), but others only change files: `company model`, departments, standards, the charter and agent personas edited by hand. A second office could not even open the company, because definitions are loaded from files.
- **Agents cannot move.** Nothing changes an agent's home office after it is hired, and only stalls and escalations check which office wrote them.

The rest of the mesh is large: leases and failover, placement and capabilities, checkpoints with a quorum, conflict records, budget allowances, the git relay and the mesh views. It would take too long to land as one design. This ADR covers part 1, the first useful milestone: **one company on two or more machines, synced directly, with each agent working at its home office.** Later parts get their own ADRs.

## Decision

### Who may act for the Board

In part 1 every enrolled office may record the Board's decisions, as every office does today on a single machine. Each is a machine the Board owns and drives through its local API, and the Board should be able to approve on the laptop as well as the desktop. The cost is that a compromised office can act as the Board until it is revoked. Part 2 narrows this with a Board key per device ([ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md)).

### The sync engine

Anti-entropy ([ADR-0022](0022-sync-transports-workspaces-and-version-skew.md)) is implemented once, in `core`, behind a transport port:

```ts
interface MeshPeer {
  frontier(): Promise<Frontier>;                         // the peer's head per office
  read(from: Cursor, limit: number): Promise<Page>;      // entries after a per-office cursor
  write(entries: SignedEvent[]): Promise<WriteResult>;   // entries the peer lacks
}
```

- `syncWith(ledger, peer)` reads the peer's frontier, pulls what it lacks in pages and ingests them, then pushes what the peer lacks in pages. Either side can start a sync, so an office that others cannot reach, such as a laptop behind NAT, still sends and receives.
- **Forks.** A frontier names each office's head by `officeSeq` and event id. Where the two sides hold different lengths of an office's log, the shorter head is compared with the longer log's entry at the same position, so a fork is found at any height. A fork is equivocation: the entries are refused and the sync with that peer stops with a security error. [ADR-0030](0030-roaming-part-2-trust-between-offices.md) replaces this: both branches are kept and exchanged, and the office is cut off at the fork.
- **Paging and progress.** A page advances the sync's own cursor, not the frontier: entries the ledger defers (an unknown office, a gap, a missing parent) wait in its pending set and are retried as later entries arrive. A sync ends when both sides have no more to send. Deferred entries never stop it, and they are reported in the sync status.
- Every step is idempotent. An interrupted sync loses nothing, and the next one continues from the frontiers.

The simulator's offices sync through the same engine, over an in-memory `MeshPeer` that can duplicate, drop, reorder and interrupt. Every simulated trace is checked against the [mesh invariants](../MESH.md#16-testing-the-mesh) that part 1 can break: an entry is accepted only with a valid signature from a key the company trusts, a task is never counted done twice, and a revoked office's entries that sort after its revocation are never applied (beyond its frontier, from part 2). The others join as their features land.

### The mesh listener

Offices talk over HTTP, on a **second listener** that serves only mesh routes (`/mesh/v1/...`). The Board's API stays on localhost behind its token. The mesh listener is off until `config.yaml` turns it on:

```yaml
mesh:
  listen: 0.0.0.0:7420          # where other offices reach this one; off when absent
  advertise:                    # optional: how others should address it (default http://<hostname>:<port>)
    - http://desktop.tail1234.ts.net:7420
  peers:                        # optional: addresses to try besides those in the ledger
    - http://laptop.local:7420
  sync_seconds: 30              # optional: how often to sync with each office
```

- **The company key.** 32 random bytes, made when the company is founded, or when the mesh first starts for an older company. It is epoch 1, and it is stored beside the office key (`office/companies/<company-id>.key`, mode 0600).
- **Each message is sealed and signed.** A message has a header and a body:
  - The header is canonical JSON: protocol version, company, sending office, receiving office, key epoch, method, path with its query, a random request id and a timestamp. A response also carries the request's id and its status.
  - The body is encrypted with AES-256-GCM, using the header as associated data. The key is derived from the company key with HKDF, separately for each sending office and direction. Each message has a random 96-bit nonce. Since each key belongs to one sender, the number of messages any key encrypts stays far below the limit for random nonces.
  - The sender signs the header and the sealed body with its office key.
- **Checks before decrypting.** The receiver checks four things. The message must name it. The sender must be enrolled in the company and not revoked. The signature must hold. The timestamp must be within five minutes of its own clock. A response must also answer the request it was sent for. Every operation is idempotent, so a replayed message changes nothing, and the time window limits replays anyway.
- **Revocation.** Revoking an office stops its requests from being accepted. It does not stop it decrypting traffic it captures on the network, because it still holds the company key. Part 2 rotates the key when an office is revoked.
- **Addresses in the ledger.** Each office records how to reach it in an `office.advertised` event (`addresses`, protocol version), which its Overseer appends when its listener starts or its addresses change. Every office therefore learns how to reach every other one through any peer it can reach. An office's `office.advertised` is accepted only from that office.
- **The protocol version** is in every header. An office refuses a major version it does not know, with a clear error, until part 2 adds the protocol floor.

### Pairing

The Board adds a machine in two commands:

```text
directorate office invite <company>      # on an office in the company: prints a pairing code
directorate office join <code>           # on the new machine, whose daemon is running
```

- **The invite.** `office invite` makes a single-use invite that expires after 15 minutes (`--ttl`) and is kept only in the daemon's memory. The code holds a protocol version, the invite id, the company id, the inviting office's id and addresses, and a 256-bit secret. The code is `directorate-invite-` followed by those fields as base64url canonical JSON. Because it has high entropy, it authenticates the exchange directly: no password-authenticated key exchange is needed, which amends [ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md). Both sides derive two keys from the secret with HKDF-SHA256, salted with the company and invite ids: one for the HMACs and one to seal the company key. The exchange is one plain JSON request to `POST /mesh/v1/pair` on the inviting office's mesh listener, since the new office has no company key yet. A daemon restart forgets its invites.
- **The join request.** The new office sends its office id, public key, name, addresses and a fresh nonce. It proves the pairing key with an HMAC over a canonical transcript, and it signs the transcript and HMAC with its office key to prove it holds that key. The transcript is the whole request except its HMAC and signature (protocol version, invite id, company id, the new office's id, public key, name, addresses and nonce) with the role (`join`) and the inviting office's id added.
- **The reply.** The inviting office checks the invite, the HMAC and the signature. It then appends `office.enrolled` for that key as the Board. Consuming the invite and recording the enrollment happen together. Its reply holds the company key sealed with AES-256-GCM, bound to the invite, the company, both offices and both nonces, and the trust anchors: the founding office's id and key, and the genesis event's id. It proves the pairing key over a transcript of the whole reply with the role `welcome` and the request's office, key and nonce, and it is signed with the inviting office's key, which must match the office named in the code.
- **Retrying.** If the reply is lost, the same office may retry with the same invite until it expires, and it receives the same reply without a second enrollment. Any other key is refused.
- **Making the company.** The new office opens the company with both trust anchors. It syncs the whole ledger from the inviting office. Before hosting the company, it checks that the ledger's history enrolls both the inviting office and itself. It then writes the company files from the ledger (below) and hosts the company under the same slug. It refuses a slug it already uses unless given `--slug`. All of this happens in a staging folder that is renamed into place only once the company checks out; a join that fails leaves nothing behind, and can be tried again with a new code. The new office needs no mesh listener of its own: an office nobody can reach syncs by reaching the others. A join through any enrolled office works the same way, not only through the founder.
- **Fingerprints.** The invite is the Board's approval: the Board created it, and the code is a bearer secret for its lifetime. `office join` prints the inviting office's id, which is a fingerprint of its key; the inviting office logs the new office's, and `office list` shows every office's, so a mistake can be revoked.
- **Revoking.** `office revoke <company> <office>` appends `office.revoked` as the Board, with an optional `--reason`. Other offices stop accepting the office's requests and its entries that sort after the revocation, and it cannot join again. An office cannot revoke itself, and the last office cannot be revoked. The command lists the agents whose home it was, which no office wakes until the Board moves them; moving an agent away from a revoked office needs no `--force`. An office that backdates entries can still slip them in before it until part 2 records a revocation frontier ([MESH](../MESH.md#revoking-an-office)), which [ADR-0030](0030-roaming-part-2-trust-between-offices.md) does.

### Company files in the ledger

Company files sync as ledger events instead of through git. This amends [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md) ("markdown stays in git; the ledger records commit ids") and the markdown rule of [ADR-0020](0020-conflict-resolution-ladder.md), as [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md) already did for wiki pages.

**Events and paths**

- **The events.** `file.written { path, content, base, resolves }` and `file.removed { path, base, resolves }`. `base` is the SHA-256 of the bytes the change was made against, or null where there was no file. File changes are therefore signed and attributable like every other change.
- **An allowlist.** Only the company's definition is covered: `company.yaml`, `charter.md`, `departments/<name>/department.yaml` and other `.md` files in a department, and agent files under `agents/`, archived ones included. Each must be UTF-8 text up to 256 KiB. Nothing else in the folder is synced, including secrets and anything machine-specific. Wiki pages are not covered by file events because they have their own.
- **Path rules.** A path must be relative, use `/` and be in Unicode NFC. It must not contain `.` or `..` segments, and it must not differ from another covered path by case alone. The rules are checked when an event is accepted and again before writing. Writing never follows a symbolic link or Windows reparse point.

**The merge**

A `files` projection holds each path's current content, or a tombstone, and every content it has seen, by hash: recorded contents and merge results computed during the fold. It applies events in ledger order:

| The change | When | Result |
|---|---|---|
| A write or removal | Its `base` is the current content's hash | Applied. |
| A write | Its `base` is a known content, but not the current one | Three-way merge of the base, the current content and the write. If it merges cleanly, the result is the new content. If it conflicts, the current content stays and a conflict is kept with both sides. |
| A removal | Its `base` is not the current content | A conflict: the current content stays. |
| A write with base null | The path holds a tombstone or nothing | Creates the file. |
| A write with base null | The path holds a file | A conflict: the current content stays. |
| Any change | Its `base` is not a known content | A conflict: the current content stays. |

The merge is line-based, pure and deterministic, and so is the set of known contents. Offices that hold the same events therefore fold them to the same files and the same conflicts, whatever order they arrived in and however often a projection rewound. Content stays in the ledger whichever side wins. A conflict is settled by a later change to the path that names it in `resolves`, so only an office that has seen a conflict can settle it. Part 4 turns conflicts into records with owners.

**Values owned by domain events**

A value that has a domain event belongs to that event, never to file events.

- `autonomy` and the company's `budget` in `company.yaml` are drawn into the file by every office from its projected state.
- An edit to one of them, by hand or by merge, is turned into its domain event, as budget reconciliation already does, never into a file event.
- Wiki pages stay with their own revisions.
- A hire's agent file is first written from the hire's definition by the office that recorded the hire, which records it as a file event. Other offices write it from that file event.

Every value outside the wiki therefore has one source of truth across the mesh.

**Recording and applying**

- **Serialized per company.** The daemon scans, ingests and writes a company's files one at a time.
- **A persisted baseline.** It keeps, in its state folder (`.directorate/file-exports.json`), the hash of what it last wrote or recorded for each path, and the ledger content that corresponds to, which is the base of its next change there. A scan compares the disk with that baseline, not with the projection, so a crash between ingesting and writing never turns stale files into new edits. This is how the wiki mirror already tells its own writes from edits.
- **When it scans.** The daemon records a file event after each of its own commits, when it opens a company, and before each sync. An edit made by hand on any office therefore reaches the others within one sync. A company created before this change records every covered file as new the first time it opens.
- **Applying changes from other offices.** The daemon first records any unrecorded local edit, so that edit is merged rather than overwritten. It then writes the projected files, commits them to its own git repository with the event in a trailer, updates the baseline and reloads the company definition. Git stays each office's local history of its files. Commit ids differ between offices, and nothing depends on them.
- **Invalid definitions.** If the merged files do not load, for example because the YAML is invalid or a field is out of range, the company keeps running on its last valid definition, which is kept in the state folder so it survives a restart. The error is shown in `office list` and the company's status until a change fixes it.
- **Lost changes stay at hand.** When this office's change loses a conflict, its text is also saved to `.directorate/file-conflicts/`.

### Home offices

- **Moving an agent.** `agent.rehomed { agent, office }` moves an agent to another enrolled office. Only the Board records it, with `directorate agent move <company> <agent> <office>`.
- **The fence.** Part 1 adds the fence that leases will later replace. An agent's entries must be written by its home office, in the state they reach: its wakes (`agent.woke` and the events of the wake) and everything they write, which includes its task updates, submissions and reviews. Anything else is rejected and kept. Today only stalls and escalations check the office.
- **The scheduler follows the projection.** When an agent's home moves away from an office, that office drops the agent's queued wakes and aborts its running wake. Anything the wake writes after the move is then rejected by the fence. When an agent's home moves to an office, that office wakes it for whatever it has not read. This also happens after a rewind changes which office is home.
- **Offline moves.** `agent move` refuses when the agent's home is another office that has not synced with this one in the last `sync_seconds` × 4, unless given `--force`. A forced move lets the old home keep waking the agent until it syncs; that work counts only where it sorts before the move. Agents have no tools with effects outside the ledger yet, so nothing is done twice outside it. That changes with workspaces, and leases arrive before then.

### Sync loop and status

- Each hosted company syncs with every enrolled office it has an address for, from the office's own `office.advertised` or from `mesh.peers`: every `sync_seconds`, and two seconds after new entries, debounced. Entries from another office count too, so they travel on to offices that have not seen them. An unreachable office is retried after 5 seconds, doubling to 5 minutes. Each round first records edits to the company's files, so they travel with it.
- Liveness is local: the last successful sync with each office. As [ADR-0017](0017-overseer-deterministic-control-plane-and-fenced-leases.md) intends, it is a hint, not a decision.
- `GET /v1/companies/:slug/mesh` and `directorate office list <company>` show each office's name and id (which is derived from its key), status, addresses, agents, last sync and last error, and how many entries were taken from it and given to it. They also show deferred entries, file conflicts and an invalid definition. `directorate office sync <company>` runs a round at once, trying unreachable offices too.

### Testing

- **Unit tests** cover the engine, the message format, pairing, path rules and the merge. The merge tests run every arrival order of their events, and rewinds.
- **The simulator** runs its convergence properties through the engine.
- **Daemon tests** run several daemons in one process, with mesh listeners on `127.0.0.1:0`, each advertising a link the test can cut and heal (`offices.test.ts`). They pair, including a join through an office other than the founder while the founder is unreachable. They sync, move agents, and edit the same files on both sides. They also crash between ingesting and writing, and partition and heal.
- **The package smoke test** installs the packed CLI and pairs two daemon processes with `office invite` and `office join`, then syncs a message between them, on every CI platform.
- Like every other test, they run offline on the demo model.

### Phase 7, part 1 plan

1. **Design:** this ADR and the roadmap.
2. **The sync engine:** `MeshPeer` and anti-entropy in `core`, the simulator syncing through it with duplicated and interrupted delivery, and the first invariant checks.
3. **Company files in the ledger:** `file.written` and `file.removed`, path rules, the three-way merge, values owned by domain events, recording against a baseline, applying remote changes and reloading.
4. **Home offices:** `agent.rehomed`, `agent move`, the office fence on wakes and work, and the scheduler following moves.
5. **Direct sync:** the company key, the mesh listener with sealed and signed messages, `office.advertised`, peers, the sync loop and `office list`.
6. **Pairing:** `office invite`, `office join` and `office revoke`.
7. **Two offices in CI:** daemons pair, sync both ways, work at their agents' home offices, edit the same files and converge, including after a partition.

### Later parts

Each part gets its own ADR. The order follows the [roadmap](../ROADMAP.md), which may change it:

- **Part 2, trust and finality:** a Board key per device, key rotation on revocation (company keys wrapped to each office), revocation frontiers, checkpoints with a quorum, reconcile-first, and the protocol floor.
- **Part 3, the Overseer:** capabilities, task leases and failover, placement by the CEO with the deterministic fallback, coordination leases, and `placement why`.
- **Part 4, repair and money:** conflict records and the resolution ladder, including file conflicts; contributions from lapsed leases; and per-office budget allowances.
- **Part 5, reach and views:** the git relay with encrypted bundles, LAN discovery, and the office map, lease, conflict and cost views.

## Consequences

- **What a Board can do after part 1.** Run one company on a desktop and a laptop, put agents where it wants them, and keep working on either machine while the other is off. The machines catch up when they meet.
- **One sync path.** Every change that shapes the company, including hand edits to its definition, is a signed entry in the ledger. Git becomes a local history and inspection tool, not a transport, so there is one sync path to secure and test.
- **Cost of file history.** The `files` projection keeps every content it has seen, which costs memory and disk. Company definitions are small and change rarely. Checkpoints in part 2 let old contents go.
- **Trust is broad until part 2.**
  - Any enrolled office can act as the Board.
  - A revoked office keeps the company key.
  - Revocation is ordered by HLC, so it can be dodged by backdating. Part 2 closes this ([ADR-0030](0030-roaming-part-2-trust-between-offices.md)).

  Board keys, key rotation and revocation frontiers close these gaps.
- **Contention while apart.** Without leases, two offices can both act on the same thing while apart: an agent moved by force while its old home was offline, or a budget spent on both sides. The office fence keeps each agent's wakes and work to one office in the merged ledger. Overspending is bounded by what the offices spend while apart. Parts 3 and 4 fix both.
- **A new network exposure.** The mesh listener is off by default, serves only mesh routes, accepts only signed messages from enrolled offices, and encrypts every body. Users should still prefer an overlay such as Tailscale or WireGuard to an open port.

## Related

- [MESH](../MESH.md): the design this builds.
- [ADR-0015](0015-mesh-of-offices-for-roaming.md) to [ADR-0022](0022-sync-transports-workspaces-and-version-skew.md): the roaming decisions.
- [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md): wiki revisions in the ledger, the model for company files.
- [ROADMAP](../ROADMAP.md): Phase 7.
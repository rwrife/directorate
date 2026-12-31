# ADR-0034: Roaming, part 6: the git relay

- **Status:** Accepted (refined by [ADR-0035](0035-roaming-part-7-compacting-the-relay.md): offices compact their own refs)
- **Date:** 2027-01-01
- **Deciders:** project maintainers

## Context

Offices sync only by reaching each other: one listens (`mesh.listen`) and the other connects ([ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). A laptop that is only on while the desk is off, or two machines on networks that cannot reach each other without a VPN, never sync. MESH chose a **git remote as store-and-forward** for that case ([ADR-0022](0022-sync-transports-workspaces-and-version-skew.md)): offices push bundles of entries to a repository they can all reach, such as a private GitHub repository or a bare repository on a NAS or a USB drive, and pull each other's. MESH planned to encrypt bundles under the company key and rotate that key when an office is revoked.

Since then, part 2 stopped using the company key to seal traffic ([ADR-0030](0030-roaming-part-2-trust-between-offices.md)). Each request is sealed to the receiving office's box key, so an office that is revoked, or that only sees the traffic, cannot read it. Pairing still hands the company key over, but nothing uses it.

## Decision

Each company can have a **relay**: a git repository that its offices push sealed bundles of entries to and fetch from. A bundle is sealed to the box keys of the offices it is for, not the company key, so revoking an office needs no key rotation: once an office hears of a revocation, it seals nothing more to the revoked office. Entries from the relay go through the ledger's normal checks, as entries from a direct sync do. Nothing in the ledger changes, so the protocol stays at 4.

### Setting it up

`config.yaml` names a relay for each company under `mesh.relays`, by slug: `mesh: { relays: { acme: git@github.com:me/acme-relay.git } }`. The URL is anything `git push` accepts, including a path. It lives in each office's own config rather than in the company's files, because the URL can differ between machines (a USB drive is mounted at different paths) and git's credentials are each machine's own. Offices with no relay keep syncing directly. Offices with one sync both ways, and the relay is how offices that never meet still converge.

Git does the transport. Its credentials (SSH keys, credential helpers) are the relay's first line of defence: the host sees only sealed bundles, but whoever can write to the relay can delete it. The daemon keeps a bare mirror of the relay under the company's `.directorate/relay.git`, and runs `git fetch` and `git push` with the user's git.

### Layout

One repository can carry several companies. Each office writes only its own ref, `refs/directorate/<company id>/<office id>`, so offices never push to the same ref. Its commits hold:

- `office.json`: the office's id, its box key and its signature over them with its office key, as `GET /mesh/v1/office` answers. Readers check the signature against the office's key in the ledger.
- `state.sealed`: the office's frontier (the newest entry it holds from each office, and where any office forked) and when it wrote it, sealed like a bundle.
- `bundles/<time>-<hash>.sealed`: sealed bundles, each at most 1,000 entries, named by when they were made and a hash of their contents.

Each push adds a commit on the office's ref. Two devices with one office's keys, as after a restore, can push to the same ref. If a push is refused because the ref moved, the office fetches it and commits again on top of what is there, keeping every file on both sides; names include a hash, so they never collide. The ledger then cuts the forked office off, as it does for a fork arriving by any other route.

### Sealing

A bundle or a state file is a list of signed entries, or a frontier, encrypted once with AES-256-GCM under a fresh content key. That key is wrapped for each recipient with X25519 between a fresh key for the bundle and the recipient's box key, through HKDF-SHA256 bound to the company, the pushing office, the file's name and the recipient. The pushing office signs the header and the ciphertext with its office key. A reader skips files it cannot open: those not sealed to it, and those whose signature fails or whose office is not enrolled. It opens the rest and hands their entries to the ledger.

An office seals to every office it knows to be enrolled, not revoked or retired and not forked, whose box key it has from `office.json` or from syncing with it directly, and always to itself, so a restored device can read what it pushed.

As built (#151): `sealRelayFile` and `openRelayFile` in `@directorate/core`. A file is JSON (`relaySealedSchema`): the company, the office, the name, the fresh key (`box`), the content key wrapped for each recipient (`keys`, each a nonce, the key and its tag), and the nonce, body and signature. The body's associated data is everything but those last three, which the signature also covers, so a file cannot be moved to another name or ref, or lose a recipient, without its signature failing. A file signed by its office that does not unwrap with this office's box key was sealed to a box key it had before, so it is skipped as not sealed to it rather than as forged. Bundles are named by their time and a hash of their entries with a random salt, so two devices with one office's keys never pick the same name.

### A sync round with the relay

1. **Fetch** every office's ref for the company.
2. **Take** each office's new bundles: those this office has not read, opened, their entries passed to `ledger.ingest`. Offices it hears from this way count as heard from as of their entries' own time, as with entries from a direct sync ([ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)). The relay itself is not an office, so it tells nobody that an office is present.
3. **Push** what others lack. For each other office with a state file sealed to this one, the entries this office holds beyond that office's frontier, worked out as a direct sync works them out, less those this office already sealed to it since it wrote that frontier. If any office lacks anything, it pushes one bundle holding them all, sealed to every office it can seal to, then its own state file and `office.json`. An office that has never written to the relay gets nothing until it does, since nobody knows what it holds or can seal to it.

As built (#151): `runRelayRound` in `@directorate/core` runs a round against a `RelayStore` port (`fetch`, `read`, `push`), with what the office remembers between rounds in `RelayMemory`: the bundles it has taken, and for each office the state file it last pushed for and its own frontier then. It opens bundles oldest first, waiting for the projection after each one that adds entries, so a revocation in one bundle counts before the next opens. A bundle from an office it has not heard of waits for the rest of the round, which may enroll it; one from an office that is revoked or retired, or that is malformed or forged, is skipped for good and reported. A bundle whose entries still wait in the ledger, as for clock drift, is taken again next round. `entriesBeyond` works out what an office lacks from its frontier, as a sync's push would; when their heads differ and neither side knows where the office's log forked, it gives that office's whole log, since no answer says what still waits, and once the other office holds both branches its state says so. Bundles hold entries in the ledger's order, so none names an entry a later bundle holds. The state file is pushed again when the office's frontier or the offices it seals to change, or when it is missing from the relay; if bundles this office pushed are gone, as from a relay made afresh, it forgets what it pushed and starts over.

Every office pushes what any office it can see lacks, including entries other offices wrote, so a desk that syncs directly with a server passes the server's entries on to a laptop that only reaches the relay. Two offices may push the same entries; the ledger keeps one.

The daemon runs a round with the relay alongside each direct round: every `mesh.sync_seconds`, soon after new entries, and with `office sync`. A round that fails, because git or the network did, backs off as an unreachable office does.

As built (#152): `GitRelay` in the daemon is the store. It keeps a bare mirror of the relay in the company's `.directorate/relay.git` and fetches `+refs/directorate/<company>/*` into it with `--prune`, so a ref removed from the relay, as when it is made afresh, is gone from the mirror too. It lists each ref's files once per commit and reads them with `cat-file`. A push builds a commit on the office's ref with `hash-object`, `update-index` and `write-tree` against a temporary index, so the mirror needs no working tree, and pushes it; when the relay refuses it because another device with the office's keys pushed first, it fetches and builds again on what that device pushed, up to four times, so neither side is lost and the later state file wins. Git runs with `GIT_TERMINAL_PROMPT=0`, `protocol.ext.allow=never`, no `autocrlf` and no commit signing, and a minute to finish; `mesh.relays` refuses a URL that starts with `-`. `RelayMemory` is kept in `.directorate/relay.json` with the URL it is for, written to a temporary file and renamed, and an office pointed at another relay starts afresh. The relay round runs after the direct syncs of each round, so it passes on what they brought, with its own backoff. Opening a company runs a round with the relay alone, waiting up to 15 seconds for it, so a restored office takes back what it pushed there before it writes again.

### Revocation

The relay keeps everything ever pushed, so a revoked office that still has the relay's credentials can read what was sealed to it before its revocation, as it could hold those entries anyway. It cannot read bundles sealed after the other offices heard of the revocation. Entries it pushes after its revocation are rejected as they are from any route. Removing its access to the repository stops it from deleting the relay. The company key is no longer needed to seal anything, so nothing needs rotating. Pairing still hands it over, in case later parts need a shared secret.

### Views

- `office list` shows each company's relay: its URL, when this office last fetched and pushed, the last error, and for each office how many bundles it has on the relay and when it last pushed.
- `office sync` syncs with the relay too, and says what it took and pushed.
- `GET /v1/companies/:slug/mesh` carries the same as `MeshView.relay`.

As built (#153): `MeshView.relay` is null without a relay. Otherwise it carries the URL, when a round last synced and last tried, the last error, rounds failed in a row and when the next is due, the entries taken and pushed since the daemon started and by the last round that worked, and the files skipped for good since then, with how many may be forged or tampered with (the daemon's log names them). For each office with files on the relay it gives the office's name, how many bundles it has there, when it made the newest, and when it last wrote its state, if that is sealed to this office. `office list` and `office sync` print a line on how syncing through the relay goes, or why it fails and when it tries again, then a table of each office's bundles.

### Testing

- **Unit tests** cover sealing and opening, including a file not sealed to the reader, a forged signature, an office that is not enrolled, and a revoked office left off later bundles. They also cover what a round pushes for frontiers, forks and offices with no state file.
- **The simulator** gets a relay as a shared in-memory store. Offices that never reach each other directly converge through it, and so do offices with a mix of direct links and the relay, under partitions, restores and revocations. The usual invariants hold.

As built (#151): `MemoryRelay` and `SimulatedNetwork.relayRound`, with `offRelay` for offices that cannot reach it. "The git relay (simulated)" runs twelve seeds of four offices that write entries, company files and pages, split their direct links in several ways and lose and regain the relay, while the Board may revoke the fourth office and a device restored from its backup may write beside it. Then only the relay is left, and the offices take rounds with it until nothing moves: the first three converge, and so does the fourth unless it was revoked or forked, when only its own entries that nobody else held may still wait. Unit tests cover sealing and opening, what a round pushes and when, revoked and forked offices, bundles taken again, files skipped, an office heard of within a round and a relay made afresh.
- **Daemon tests** use a bare repository in a temporary directory as the relay. A desk and a laptop that never connect directly converge through it, including company files and wiki pages. A revoked office cannot open bundles pushed after its revocation. Two devices with one office's keys push to the same ref without losing either side.

As built (#152, #153, #154): "Offices with a git relay" in `offices.test.ts` runs whole daemons with their direct links cut and a bare repository as the relay. A desk and a laptop exchange messages through it, each office has a ref of its own, and no object on the relay holds a message in the clear. `office sync` reports what each round took and pushed and each office's bundles, and a relay that is moved away fails, backs off and recovers. A hand edit to the charter and pages written at either office reach the other. Once the desk revokes the laptop, the server hears of it through the relay, and every bundle holding what the desk wrote afterwards opens for the server and is not sealed to the laptop. A laptop restored from a backup takes back from the relay what it wrote after the backup before it writes again, so it does not fork. Two devices pushing to one ref are covered at the store (`relay-git.test.ts`): the second push is refused, fetches and builds again, and both bundles stay.

### Phase 7, part 6 plan

1. **Design:** this ADR and the roadmap.
2. **Sealed bundles and relay rounds in `core`:** sealing, and a round against a relay store port, with an in-memory store and the simulator.
3. **The git relay in the daemon:** `mesh.relays`, the bare mirror, fetch and push, rounds with direct syncs, `office sync`.
4. **Views:** `office list` and `MeshView.relay`.
5. **Tests across offices:** the daemon scenarios above in CI.

## Consequences

- **Positive:**
  - Offices that are never online together, or that cannot reach each other, still converge, through any git host the user already has.
  - The host sees only ciphertext, plus refs that name the company and its offices.
  - Revoking an office needs no key rotation, and no change to the ledger or the protocol.
- **Negative:**
  - The relay only grows. Compaction is left for later (MESH open question 27), and comes in [ADR-0035](0035-roaming-part-7-compacting-the-relay.md).
  - Each bundle carries a wrapped key per office, so a company with many offices pays a little per bundle.
  - An office must push once before others can seal to it, so a new office that only reaches the relay waits for its first round, and the others' next ones, before it hears anything beyond what pairing gave it.
  - Whoever can write to the relay can delete it or hold back pushes; offices then fall back to direct syncs. Nobody can forge entries, which are signed.
- **Neutral:** offices that already sync directly behave as before.

## Alternatives considered

- **Sealing bundles under the company key**, as MESH planned. Every office could read every bundle, and revoking one would mean making a new key, handing it to every other office, including those that only reach the relay, and agreeing which new key wins when two offices revoke at once apart. Sealing to box keys gives revocation for free.
- **One ref, or one branch of bundles, for all offices.** Offices pushing at once would be refused and retry; separate refs never conflict.
- **Pushing only the entries an office wrote itself.** Offices that sync directly with the desk but not the relay would never reach a laptop that only has the relay.
- **Putting the relay's URL in `company.yaml`.** Machines reach the same relay by different URLs, and an office might not want to use it at all.
- **Git LFS or release assets for bundles.** Plain blobs work on every git host and with a bare repository on a drive.

## Related

- [MESH: Git remote as a relay](../MESH.md#git-remote-as-a-relay)
- [ADR-0022](0022-sync-transports-workspaces-and-version-skew.md), [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md), [ADR-0030](0030-roaming-part-2-trust-between-offices.md), [ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)

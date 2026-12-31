# ADR-0035: Roaming, part 7: compacting the relay

- **Status:** Accepted
- **Date:** 2027-01-01
- **Deciders:** project maintainers

## Context

Offices that cannot reach each other sync through a git relay ([ADR-0034](0034-roaming-part-6-the-git-relay.md)). Each office pushes to a ref of its own: its `office.json`, its frontier in `state.sealed`, and bundles of up to 1,000 entries sealed to the offices it can seal to. Nothing is ever removed, so the relay only grows. A company that syncs every 30 seconds pushes a bundle for most rounds with a change, so a busy office adds thousands of small files a week. Every office lists and remembers all of them, and git hosts cap repository size.

Most of those bundles are no longer needed. A bundle is only useful to an office that has not taken its entries yet, and each office's state file says which entries it holds. MESH left compaction as an open question (27).

## Decision

Each office **compacts its own ref**: it drops the bundles that every office it pushes for already holds, by rewriting the ref as a single commit without them. Nobody touches another office's ref, so compaction needs no agreement between offices, and the ledger and the protocol do not change.

### When a bundle can go

A bundle this office pushed can be dropped once, for **each office this office pushes for**, the office's own state file on the relay says it holds every entry in the bundle. An office pushes for another when it can seal to it and has read its state. A state "holds" an entry when its frontier's head for the entry's office is at or past the entry's sequence number.

It must be the office's own state, not what this office assumes it holds. After pushing, an office assumes the others will take what it pushed and does not push those entries again until their state changes ([ADR-0034](0034-roaming-part-6-the-git-relay.md)). If it dropped a bundle that an office had not yet taken, that office would never get those entries through the relay.

A bundle is kept when:

- any office it is pushed for has no state that this office can read, or its state is behind;
- it holds an entry from an office that has forked, since a frontier does not say which branch an office holds;
- this office cannot open it, as when another device with the office's keys pushed it before this one knew its box key. It is kept until the next round can.

Offices that are enrolled but have never written to the relay do not hold anything back. Once they write a state, the others push what they lack, as they do today. A revoked office is not pushed for, so it holds nothing back either.

### Its own entries stay

A device restored from a backup takes back from the relay what its office wrote since the backup, before it writes again ([ADR-0034](0034-roaming-part-6-the-git-relay.md)). The others cannot push those entries for it: the state on its office's ref, written before the restore, says it holds them. So when an office drops bundles, it keeps the entries it wrote itself that they held, in new bundles sealed to itself alone, of up to 1,000 entries each. A full bundle of its own entries alone is never dropped. The rest are merged again at the next compaction, so its own entries end up in a few full bundles. Other offices cannot open those bundles, and take them as not sealed to them. The relay then holds about what offices still need, plus each office's own entries once.

### When to compact

A round compacts when at least **16 bundles** on its ref can be dropped. Compacting rewrites the ref, so doing it for every bundle would rewrite it every round. The threshold is an option of the round, so tests can lower it.

To know what each of its bundles holds, an office remembers, for each bundle it pushed, the highest sequence number it holds from each office (`RelayMemory.bundles`). For bundles it does not remember, such as those pushed before an upgrade or by another device with its keys, it opens them, since they are sealed to itself.

### How

The round passes the names to drop to the store with the files it pushes, its own entries from them included (`RelayStore.push(files, { drop })`). The git store builds a commit with **no parent**, holding the ref's files without the dropped ones plus the new ones, and pushes it with `--force-with-lease` on the commit it built from. If the ref moved, because another device with the office's keys pushed, the push is refused. The store fetches and builds again on what is there, dropping the same names and keeping the other device's new bundles, as a refused push does today.

The old commits are then unreachable. A git host removes them when it next collects garbage. A bare repository on a drive keeps them until someone runs `git gc --prune=now` there.

Other offices see the bundles gone at their next fetch. They forget the names they had taken from that ref but which are no longer on it, so what each office remembers stays bounded too. Another device with the same office's keys sees its own taken bundles gone, which today means the relay was made afresh. It then starts over: it takes every bundle again, which the ledger ignores as duplicates, and pushes what the others lack by their states. That costs a round but loses nothing, and two devices with one office's keys only run at once after a restore.

As built (#156): `runRelayRound` takes `compactAt` (16 by default, `RELAY_COMPACT_MIN`) and reports `pushed.dropped` and `pushed.repacked`. Offices this office pushes for are those in `RelayMemory.sent` and those whose state it read this round; one in `sent` whose state it cannot read now keeps every bundle. A bundle holds back nothing when, for every office in it, the office has not forked as this office sees it and the other office's head is at or past its sequence number without a fork. `RelayMemory.bundles` keeps, for each bundle on its ref, the highest sequence number from each office and how many entries it holds; the round fills it when it pushes and by opening bundles it does not know, and forgets bundles no longer on the ref. Other offices forget the names they took from a ref once they are no longer on it. The daemon's `GitRelay` drops files by committing the ref's tree without them and with no parent, removing each with a mode-0 index entry, and pushes with `--force-with-lease=<ref>:<commit it built on>`; a refused lease fetches and builds again. `MemoryRelay` drops them in memory and counts compactions. The simulator compacts at thresholds of one to four in the random phase and two at the end, and the twelve seeds still converge.

### Views

`office list` and `MeshView.relay` show how many bundles this office has dropped since the daemon started and when it last compacted. Each office's bundle count already shows what is left.

As built (#157): `MeshView.relay` has `dropped` and `lastCompacted`, and `office list` adds "Dropped N bundles every office had taken from this office's ref, last at …" once it has. The daemon logs each compaction at debug level. A test-only daemon option, `relayCompactAt`, lowers the threshold.

### Testing

- **Unit tests** cover which bundles can be dropped: when every office's state covers them; when one office's state is behind, missing, or assumed but not written; when a bundle holds a forked office's entries; and bundles pushed by another device. They also cover the threshold, and other offices forgetting the names they had taken.
- **The simulator** compacts at a low threshold in "the git relay (simulated)". Offices that come back after a long time away, with their bundles compacted meanwhile, still converge, with the usual invariants.
- **Store tests** cover a compacting push that drops files, one refused because another device pushed, and old commits no longer reachable from the ref.
- **Daemon tests**: a desk and a laptop that only share a bare relay sync for many rounds. The desk's ref ends with few bundles and nothing that the laptop lacks is lost.

As built (#156, #157): the unit tests above, with a restored device taking back the entries its office wrote after compaction; the store tests in `relay-git.test.ts`; and "compact their refs as they go" in `offices.test.ts`. There, a desk and a laptop with their direct links cut and a threshold of 3 exchange six messages through a bare relay. The desk drops at least three bundles and its ref holds fewer commits and bundles than it pushed, then the laptop's next message still reaches the desk and both hold the same entries.

### Phase 7, part 7 plan

1. **Design:** this ADR and the roadmap.
2. **Compaction in `core`:** which bundles can go, `RelayMemory.bundles`, `RelayStore.push` with `drop`, the in-memory store and the simulator.
3. **Compaction in the daemon:** the git store's rewrite with `--force-with-lease`, the views, and tests across daemons.

## Consequences

- **Positive:**
  - The relay holds about what offices still need, not everything ever pushed, so a busy company stays within a git host's limits.
  - Each office remembers less, and lists fewer files on each fetch.
  - No coordination: each office decides for its own ref.
- **Negative:**
  - An office that stays away holds back every bundle pushed since its last state. Retiring or revoking it lets the others compact.
  - Rewriting a ref needs force-pushes, which a git host must allow for `refs/directorate/*`. Branch protection does not cover those refs.
  - A device restored from a backup starts over after the other device compacts, costing one round.
  - The relay's history no longer shows every bundle ever pushed. The ledger keeps every entry, so nothing is lost.
- **Neutral:** offices with no relay are unaffected.

## Alternatives considered

- **A commit that deletes the files.** The ref keeps the old commits as history, so the repository never shrinks.
- **Dropping bundles older than a fixed age.** An office away for longer would miss entries, since the others assume it will take what they pushed.
- **Compacting every round.** Each round would rewrite the ref and force-push, for little gain over waiting for 16 bundles.
- **Merging bundles into fewer, larger ones.** It shrinks the file count but not what the relay holds, and it needs the offices that took the originals to tell the new ones apart.
- **One office compacting the whole relay.** It would need write access to every ref and agreement on which office does it.

## Related

- [ADR-0034](0034-roaming-part-6-the-git-relay.md)
- [MESH: Git remote as a relay](../MESH.md#git-remote-as-a-relay), open question 27

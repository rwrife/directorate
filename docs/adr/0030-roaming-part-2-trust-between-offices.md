# ADR-0030: Roaming, part 2: trust between offices

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

[Part 1](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md) runs one company on several machines. Offices pair with a code, sync directly over sealed and signed messages, and the Board can revoke a lost machine. Part 1 left gaps that it named, and one more that it did not:

- **Backdating.** An office's entries take effect if they sort before its revocation, and the sort key is a timestamp the office chose itself. A stolen laptop can write entries dated before the revocation and they count, including Board decisions.
- **Every office is the Board.** Any enrolled office may record the Board's decisions. A compromised office, such as a server reachable from the internet, can enroll a rogue office, revoke honest ones, approve its own requests and raise budgets.
- **A revoked office can still read.** Every message between offices is sealed with the one company key, and a revoked office keeps it, so it can read sync traffic it captures.
- **Forks split the mesh.** An office that signs two different entries at one position (equivocation) is caught, but each office keeps whichever entry arrived first and refuses the other. Offices that received different branches stop syncing with each other and fold different histories.
- **No protocol floor.** Offices running different versions may fold the same entries differently, with nothing to stop them.

This ADR closes these gaps. It refines [ADR-0021](0021-office-trust-enrollment-keys-and-revocation.md) (keys and revocation) and [ADR-0022](0022-sync-transports-workspaces-and-version-skew.md) (the protocol floor). Three things wait for later parts:

- **Settled history.** A late entry can still sort before any amount of applied history, so the projection rewinds. Saying when history is settled needs the offices to agree on who belongs to the company at each point, which is consensus. MESH's signed checkpoints ([ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md)) wait for the same part (see the alternatives below).
- **Leases, placement and failover** remain part 3.
- **Rotating the company key** moves to part 5, with the git relay that needs it.

## Decision

### The fault model

Offices crash, lose their network and fall behind. Any office may be **compromised**: whoever holds its office key can sign anything, including backdated entries, forks and withheld entries. The guarantees below hold against all of that, **as long as the compromised office holds no Board key**.

A compromised **Board device** is the Board, and these guarantees do not hold against it. Directorate cannot tell a person from a person's stolen laptop. Keeping Board keys off servers is what makes the difference.

### Trust follows causality

Every entry names its parents: the author's previous entry and the newest entries it had seen from other offices. The ledger accepts an entry only when its parents are present and its timestamp is later than theirs. An entry's **causal past** is therefore complete and fixed when it is accepted.

- **The newest entry of an office in a past.** An office's entries form a chain, so an entry of office X is in another entry's past exactly when its sequence number is at most that of X's newest entry in that past. Directorate finds that entry by walking back from the later entry, newest first, and stopping at the first entry of X. An entry is later than its parents and X's entries are in timestamp order, so nothing older can lead to a newer one. Trust needs this only for trust facts and an office's first entries, so it is asked rarely and the answers are kept. Forks are the exception, and they are handled below.
- **Trust facts** are the entries that enroll and revoke offices and Board keys: `office.enrolled`, `office.revoked`, `board.enrolled` and `board.revoked`. Only the Board records them.
- **An office is trusted at an entry** if an accepted enrollment of it is in the entry's past, and no accepted revocation of it excludes the entry.
- **A revocation's frontier is its causal past.** When office X is revoked by entry `r`, X's entries in `r`'s past keep their effect. X's other entries are **void**, however early their timestamps: X wrote them after the last entry the revoking device had seen. Nothing in the payload names the frontier, because the entry's parents fix it and nobody can change them. Revoking a Board key works the same way for the entries that key signed.
- **Void entries are kept**, listed as rejected with the reason "written by <office> after it was revoked".

This replaces part 1's rule, in which an office's entries counted if they sorted before its revocation.

### Deciding trust

Trust is decided in two passes. Each depends only on which entries are present, never on the order they arrived in.

1. **Trust facts, in fold order.** A trust fact is accepted if its author and its Board key are trusted at it, judged by the facts accepted before it, and its signatures hold. A fact that would leave the company with no office or no Board key is not accepted. An accepted fact stays accepted: a revocation that sorts later voids none of the trust facts before it.
2. **Every other entry**, against the accepted trust facts. An entry takes effect only if its author is trusted at it, judged by all the accepted facts, wherever they sort. A revocation reaches back over every ordinary entry beyond its frontier.

The first pass gives conflicts between Board devices exactly one outcome:

- Two Board devices that revoke each other without seeing the other's revocation resolve in fold order. The first revocation is accepted, so its target is revoked and its own revocation is not accepted.
- Three devices revoking each other in a ring resolve the same way, one fact at a time.
- Because a revocation does not reach back over the trust facts before it, this is the one place a timestamp still decides something.

Only Board devices write trust facts, so only a Board device can exploit this. A stolen Board device can backdate a revocation of the others. This is why a stolen Board device is outside the guarantees, and why a company has one Board device unless the Board grants more.

When new entries change either pass, the projection rewinds to before the earliest entry whose effect changed and replays. Trust facts are rare, so redoing the first pass is cheap.

### Forks

A **fork** is two valid signatures by one office on different entries at the same sequence number.

- **Both branches are kept.** The ledger keeps an office's entries beyond its fork as evidence, beside its chain, so entries from other offices that name them as parents can still be accepted. Sync exchanges both branches instead of stopping, so every office ends up holding the same entries. Once two peers disagree about a forked office, a sequence number no longer says what each is missing. So a frontier also gives where the office forked and the newest entry of each branch: peers with the same branches hold the same entries and exchange none. Otherwise they read and write the office on every branch from before the fork, paging by sequence number and then id, and go further back, doubling the distance, while entries still lack an earlier entry of their own office that the receiver does not hold, even among entries waiting with them. An entry waiting behind one that waits for another office's entry lacks nothing; the next page brings it. Vectors stay sequence numbers, because below the fork there is one chain. The global order breaks a tie between two branches, which can share a timestamp, by entry id.
- **A fork removes its office at the fork.** Its entries from the forked sequence number onward, on both branches, are void, wherever they sort. Below the fork its chain is single, so the newest entry still decides what is in a past.
- **The Board is told.** `office list` shows the office as forked, and the Board should revoke it.
- **Restoring from a backup** could fork an honest office: it would write again at sequence numbers it had already used. So after it starts, an office pulls its own entries from the peers it can reach before it writes. It waits only a few seconds for each, because a peer that is down would otherwise hold up every start; a backup restored while no peer can be reached still forks, and is cut off.

### Board keys

The Board is the human. It acts through devices, and a server is not one of them. Each device the Board uses gets a **Board key**, separate from the office key, so a machine can be an office without being able to act for the Board.

- **Keys.** Every office generates an Ed25519 Board key on first run, beside its office key (`office/board.key`, mode 0600), and advertises its public key in `office.advertised`. A Board key has no authority until it is enrolled.
- **Events.** `board.enrolled { key, office, name }` and `board.revoked { key }`. A Board key belongs to one office. When a company is founded, the founding office's Board key is enrolled with it, signed by that key. It is the company's only Board device until the Board grants another.
- **Signatures.** Every entry whose actor is `board` carries a second signature, `board: { key, sig }`. The Board key signs the canonical entry without its signatures, and the office key then signs the whole entry, the Board signature included. Such an entry takes effect only if:
  - its author is the office the key belongs to;
  - the key is trusted at the entry;
  - the signature holds.
  Otherwise it is void: "Not signed by a Board key", or "Signed by the Board key of <office> before it was enrolled" or "… after it was revoked".
- **Which entries are the Board's** is decided by event type as well as by the actor label: an entry needs a Board signature if its actor is `board`, or if its type is one only the Board records (`BOARD_EVENT_TYPES`), whatever actor it names. Those types are the trust facts, the floor, `autonomy.changed`, `department.config_loaded`, and changes to company files. Everything recorded through the Board API has the actor `board`, wiki pages the Board writes included. Entries Directorate writes on its own, such as an agent's work, wakes and `office.advertised`, do not need one. Directorate's own file writes at startup record hand edits, so they are Board entries too.
- **Enrolling offices.** An invite is made at a Board device, and that device enrolls the joining office, Board-signed, when it joins.
- **Granting and revoking.** `office invite --board` makes an invite that also enrolls the new office's Board key when it joins. `board grant <company> <office>` enrolls the key an office advertised, for an office that has already joined. `board revoke <company> <office>` revokes that office's Board key and leaves it enrolled as an office. Revoking an office revokes its Board key too. `board list <company>` shows which offices can act for the Board.
- **Offices without Board authority** sync, run their agents' wakes and serve the mesh. Every Board action through their API is refused with `403`: "This office cannot act for the Board; grant it with `directorate board grant <company> <office>` at an office that can". The files and wiki mirrors leave hand edits on such an office unrecorded, and do not write the ledger's changes over them, and `company show` reports them as edits waiting for a Board device. Directorate's own entries (actor `system`, or an agent) need no Board key, except its writes to company files, which are the Board's. So the file of an agent hired at such an office waits there too, and Board devices write and record the files for hires and offboardings they hear of from other offices; the identical file then settles the waiting edit.
- **Companies made before Board keys.** Their ledgers hold Board decisions without Board signatures, recorded by any office, and Directorate cannot tell which ones the Board made. So the Board says so, at the office that founded the company:
  - `board adopt <company>` lists the unsigned Board decisions in that office's history, by office, and the Board may exclude any of them with `--exclude <id>`.
  - It then records `board.enrolled` for the founding office's Board key, with the excluded ids, signed by the key it enrolls, as the genesis entry is.
  - An adoption is accepted only if its author founded the company, it enrolls that office's own key, and no Board key is enrolled in its past. If the founding office's history holds more than one, the first that the projection accepts in fold order is the adoption. Afterwards, unsigned decisions count only if they are in its causal past and not excluded, trust facts included, however early they sort; the judge tries each candidate adoption in pass 1, and in pass 2 an office's unsigned entries count up to its newest one in the adoption's past.
  - Until a company is adopted, its unsigned decisions count as they did in part 1, a `board.enrolled` without an adoption is rejected with "Run `board adopt` at the office that founded this company", and its offices refuse new Board actions with "This company was made before Board keys; adopt them with `directorate board adopt <company>`", followed at other offices by "at the office that founded it, <name>". Hand edits wait at every office until then, as at offices without Board authority; once it is adopted, the founding office records them, the org of a company made before org records, and the files of hires made elsewhere.
  - A company in which no other office was ever enrolled is adopted when it is opened, because every decision in it is its founder's own.
  - A company whose founding office was revoked cannot be adopted. Pairing is new and Directorate is unreleased, so such companies are rare, and the Board founds a new one.

### Sealing to the receiving office

- **Box keys.** Every office with a mesh listener generates an X25519 box key on first run (`office/box.key`). `GET /mesh/v1/office` serves its public key signed with the office key, and a caller checks that signature against the office key enrolled in the ledger.
- **Sealing.** For each request the caller makes a fresh X25519 key. The request is sealed with a key derived by HKDF-SHA256 from the secret between that key and the receiver's box key, bound to the company, both office ids and the request header. The response is sealed with the same secret in the other direction. Messages are still signed with the sender's office key.
- **Revocation** therefore also ends a revoked office's view of traffic between the others: it never holds their box keys or the callers' fresh keys. It keeps what it already had, and offices refuse its requests once they know it is revoked.
- **The company key** no longer seals traffic between offices. Pairing still hands it over, unchanged, because part 5's git relay needs a key every office shares. Rotating it on revocation is part 5's job.
- **The envelope** names the caller's fresh key in its header (`box`), in place of the company key's epoch, so the mesh protocol becomes 2 with sealing. An office on protocol 1 is refused with a message naming both versions. A caller keeps each office's box key between rounds, and fetches it again after a request sealed to it is refused.

### The protocol floor

- **The protocol version** rises to 2 with this part. Offices already advertise their protocol.
- **The floor** is recorded by the Board with `protocol.raised { floor }`, and it takes effect if it is higher than every floor in its past. The Board API refuses to record one unless every trusted office has advertised a protocol at or above it. A new company records the current protocol as its floor when it is founded.
- **Entries are judged by the floor in their causal past.** An entry is void if its past holds a floor above the protocol its author last advertised in that past. An office that had not yet heard of a raise loses nothing, because its entries do not have the raise in their past. `office.advertised` itself is exempt, so an office that upgrades can say so, and an office advertises before it writes anything else. A Board device refuses to enroll an office whose join request names a protocol below the floor.
- **Below the floor** an office is read-only. Once it learns of the floor, it refuses to write, and its Board API refuses changes with "This company needs Directorate protocol <n>; upgrade this office". It keeps pulling, so it is current when it upgrades, and `office list` shows it as behind.
- Directorate is not released yet, so part 2 changes how existing ledgers fold without raising a floor. From v0.1 on, any change to how entries fold is gated behind a floor raise.
- **As built:** `protocol.raised` is a trust fact, so pass 1 judges it with the other facts and checks each fact against the floors accepted before it. A new company records the founding office's `office.advertised` and then its floor right after the genesis entry, and an office advertises when it opens a company, before anything else it writes; without a mesh listener it keeps the addresses it advertised before. The Board raises the floor with `directorate board floor <company> <protocol>`. Below the floor the ledger's write hook refuses everything but `office.advertised`, and the scheduler wakes no agent.

### Testing

- **Unit tests** cover:
  - causal pasts and trust;
  - both passes under every arrival order, including Board devices revoking each other in pairs and in a ring;
  - forks and their evidence;
  - Board signatures, which event types need them, and adoption;
  - sealing;
  - the floor.
- **The simulator** adds a revoked office that backdates its entries, an office that forks and shows each branch to different offices, and Board devices revoking each other. On every trace it checks invariant 6 (a revoked office's entries beyond the frontier never take effect), invariant 7 (a forked office's entries from the fork on never take effect) and that offices holding the same entries fold the same state.
- **Daemon tests** in `offices.test.ts` cover the following:
  - A server office without Board authority is refused Board actions and leaves hand edits unrecorded.
  - A revoked laptop's backdated entries never count anywhere.
  - A revoked office cannot open traffic between the others.
  - A forking office is cut off at the fork at every office.
  - An office below the floor turns read-only.
- **As built,** the daemon tests run whole daemons that reach each other through links a test can cut. A revoked laptop's entries written before its revocation but unseen by the revoking office are void at both other offices, though one of them took them before it heard of the revocation. The bytes between two offices are captured and opened: the receiving office's box key opens each request and its response, and the revoked office's keys open none. An office can be started speaking another protocol in the ledger (`protocol` in the daemon's options, for tests only; the mesh's messages still use `MESH_PROTOCOL`), standing for an upgraded or older release: an office rolled back while the floor is raised elsewhere keeps what it wrote before it heard, then only reads until it is upgraded.

### Phase 7, part 2 plan

1. **Design:** this ADR and the roadmap.
2. **Causal trust:** causal pasts, the two passes, frontiers, voiding with rewinds, Board devices revoking each other, and the simulator's backdating office.
3. **Forks:** evidence beside the chain, exchanging it in sync by entry id, voiding from the fork, and pulling an office's own entries before it writes.
4. **Board keys:** keys and their events, Board signatures checked by event type, enrolling at a Board device, offices without Board authority, `office invite --board`, and `board grant`, `board revoke`, `board list` and `board adopt`.
5. **Sealing:** box keys, signed in `/mesh/v1/office`, and sealing each request to the receiver.
6. **The protocol floor:** protocol 2, `protocol.raised`, judging by the causal past, and read-only offices.
7. **Tests across offices:** the daemon scenarios above in CI.

## Consequences

- **Positive:**
  - A revoked office cannot reach back into history.
  - A machine can serve a company without being able to act for the Board.
  - A revoked office cannot read the others' traffic.
  - A forking office is cut off instead of splitting the mesh.
  - Mixed versions stop instead of diverging.
- **Negative:**
  - Deciding trust walks back through history from every trust fact once, and the ledger checks a second signature on Board entries.
  - Trust facts still take effect in timestamp order among themselves, so Board devices can race each other. One Board device by default avoids it.
  - Late entries still rewind the projection without a bound, until settled history arrives.
  - A single laptop that is lost with the only Board key leaves the company without a Board until a backup is restored.
  - Companies from before Board keys with more than one office need `board adopt` at their founding office.
- **Neutral:** a stolen Board device is the Board until another Board device revokes it, and it can win a race against that revocation.

## Alternatives considered

- **Settled history now, by causal stability.** An entry would settle once every trusted office had it in its past. Two reviews found this unsound without agreement on membership:
  - Revoking an office drops it from the offices that must hold an entry, and a concurrent revocation can undo that revocation, so a settled entry becomes unsettled.
  - Settling an entry does not settle the entries that sort before it.
  - Offices that each held a different branch of a fork can both settle.
  It waits for a part that can make membership changes final.
- **Quorum checkpoints with a proposer and votes** (the design in MESH). Two checkpoints can be final at one height unless every two quorums share an honest office. With one faulty office, that means a quorum of more than half plus one, which is every office when there are three or fewer. Taking over from an absent proposer needs consensus rounds with locking rules that are easy to get wrong. They wait with settled history.
- **Frontiers for trust facts too.** A revocation would void its target's trust facts beyond its frontier, wherever they sort. Then revocations of each other's authors, two Board devices revoking each other or three in a ring, have no consistent outcome or several. Taking trust facts in fold order always has exactly one, and only Board devices can exploit it.
- **A frontier as a sequence number in the revocation.** It could disagree with the entry's parents. Deriving it from the parents leaves nothing to check.
- **Rotating the company key on revocation now.** Concurrent rotations on two sides of a partition can each give the new key to the office the other side revoked. Sealing to the receiver protects direct traffic with nothing to rotate.
- **Box keys in the ledger.** Two offices enrolled before part 2 could only publish their box keys in their own entries, and could not sync to learn each other's. Serving the key, signed, from `/mesh/v1/office` needs no bootstrap, and a caller needs only a fresh key.
- **Converting Ed25519 office keys to X25519** instead of adding box keys. It would avoid a key, but Node has no conversion built in, and hand-rolled curve arithmetic is a risk this project should not take.
- **One Board key held only by the CLI.** It would protect the daemon's machine too, but every Board action would then need the CLI, which breaks the web client and the API. A per-device key in the office's home keeps the API simple, and servers simply do not get one.

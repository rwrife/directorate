# ADR-0032: Roaming, part 4: conflicts and the resolution ladder

- **Status:** Accepted
- **Date:** 2026-12-31
- **Deciders:** project maintainers

## Context

The Board wants offices that work apart to settle their differences on their own ([ADR-0020](0020-conflict-resolution-ladder.md)). Parts 1 to 3 made offices sync, trust each other only as far as the ledger says, and move agents away from an office that leaves. When two offices change the same thing while apart, though, little is settled:

- **File conflicts never end.** Two changes to the same lines of a company file keep the content that sorts first and record the other as a conflict ([ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md)). A later `file.written` can name the conflicts it `resolves`, but nothing writes one. Conflicts pile up as a count in `company show`. The losing text is saved under `.directorate/file-conflicts/` and nobody is told.
- **Wiki edits are lost.** A page revision names the revision it was made against. One made against an older revision is rejected ("The page changed since you read it"), even when the two edits touch different paragraphs. The curator writing at the desk and the Board editing a file on the laptop lose one of the two edits, which then shows only in the count of rejected entries.
- **Nobody owns a conflict.** ADR-0020 names an owner for each kind of conflict, the CKO for wiki content, a department head for its standards, the hiring director for an agent's file, and the Board after a time limit, but none of them is told or can act.
- **Nobody can resolve one.** Only the Board and the system write company files, and no command or tool settles a conflict.

## Decision

### Conflicts are found by the fold

A conflict is a change the fold could not apply because another change got there first. Every office folds the same entries in the same order, so every office finds the same conflicts, and finds them again the same way when a late entry rewinds the fold. So no office writes a `conflict.opened`. The projections record each conflict as they fold, keyed by the entry that lost, with the content it was made against (the base), what it would have written (proposed) and what stayed (present). This amends ADR-0020, which planned `conflict.opened` as an entry. Its purpose, preserving both sides, is served by the ledger itself, which keeps every entry.

The losing entry stays in the ledger, as it does today. It is not rejected: it counts, and is a conflict until someone resolves it.

### What becomes a conflict

| Data | The rule | A conflict when |
|---|---|---|
| Company files | A change made against the present content applies; one made against older content seen in the ledger is merged line by line (part 1) | The base is unknown, the file was created, removed or changed so the change cannot apply, or both changed the same lines |
| Wiki pages | New: a revision made against an older version of the page is merged line by line, if only the bodies differ | The base is unknown; the title, kind, department or readers differ between the base, the present page and the revision; the revision promotes candidates; the page was archived meanwhile; or both changed the same lines |

**Pages merge like files.** A revision names the revision it was made against, and a revision id alone does not say what the writer read: once a revision is merged with another office's, the page under that id is no longer the page its writer wrote. So from protocol 4 a revision also names the snapshot it read, `baseHash`, a hash of its title, kind, department, readers and body, as a file change names the hash of the content it was made against. The knowledge projection keeps every snapshot it sees, written or merged, so a later revision made against any of them merges against exactly what its writer read, and offices holding the same entries merge the same way.

**Only bodies merge.** Taking the body from one side and the readers from the other could publish text to readers its writer never meant it for, so a revision whose settings differ from the base's or the present page's is a conflict. So is one that promotes candidates, since its promotions belong with its text. A revision without `baseHash`, written by an earlier release, is folded as before: applied if made against the present revision, otherwise rejected.

Other entries are still rejected when the state they reach makes them invalid, as ADR-0020's deterministic rules say. A task transition that another office made impossible is rejected, not a conflict, since retrying it would make no sense. Rejected entries keep their reasons, and listing them is left to a later part.

### The owner

Every conflict has an owner, who resolves it. The owner is worked out from the org as it is, so a conflict moves to a new CKO when one is hired.

| Conflict on | Owner | Without one |
|---|---|---|
| A wiki page | The curator: the CKO, or the CEO without one | The Board |
| `departments/<d>/standards.md` | The head of department `<d>` | The CEO, then the Board |
| `agents/<h>.md` | The director who hired `@h` | The CEO, then the Board |
| `agents/<ceo>.md` | The Board | |
| `company.yaml`, `charter.md`, `departments/<d>/department.yaml`, and any other file | The Board | |

An owner must be an active agent; when it is not, or there is none, the next in the row owns the conflict. The CEO owns the files of the agents it hired, as any director does. These follow [MESH section 10](../MESH.md#10-conflicts), except that department settings in `department.yaml` (reviewers and gates) stay with the Board, like the company's settings.

### Resolving

The owner, or the Board, records `conflict.resolved { conflict, against, keep, content?, reason }`. `against` names what the resolver saw as present: the hash of the file's content, or of the page's snapshot.

- `keep: 'current'` keeps what is there. The content does not change.
- `keep: 'proposed'` makes the file or page exactly what the change that lost would have written: the whole content or snapshot, not that change merged into the present one.
- `keep: 'merged'` writes `content`: for a file, its whole text; for a page, its body, keeping the present title and settings.

**A resolution is bound to what its resolver saw.** If the present content is no longer `against` when the resolution folds, because a late entry rewound the fold and the change lost to a different one, or the file or page changed meanwhile, the resolution is rejected as stale and the conflict stays open. The owner is shown it again as it now is. A resolution is never merged or rebased into a later change: the result could be a file nobody wrote or approved as a whole, such as an agent's file combining tools from two versions. Of two resolutions of one conflict, the first in fold order applies and the other is rejected.

Who may resolve what:

- **The Board** resolves any conflict, in any way.
- **The owner** resolves its own conflicts. For a company file, it chooses a side: both sides were written by the Board or by Directorate on its behalf, so the owner chooses between whole versions the Board already accepted, and agents still do not write company files. It cannot choose a side that removes a file. The curator may also write merged text for a page, as it writes pages anyway.
- Choosing a page's proposed side publishes it as a revision would: its department and readers must still exist, and neither its sources nor the candidates the losing revision would have promoted may widen who can see what they cite. Those candidates stay pending, for the curator. A page archived meanwhile can only keep what is there.
- The projection checks who resolves at the point the resolution folds, as it checks other entries: a resolution by an agent that does not own the conflict then is rejected. An agent's entries are still written only at its home office.

### Handing a conflict to the Board

The owner can hand a conflict to the Board with `conflict.escalated { conflict, reason }`, when it cannot decide. A conflict also waits for the Board once `conflicts.escalate_minutes` (`company.yaml`, 1440 by default) have passed since the later of the entry that lost and the entry that wrote what was present when it was found, by the time each says it was written; and the conflicts the Board owns wait for it from the start. Waiting is a view, worked out at each office from its own clock and the setting as it is: no office writes anything when the time passes, and nothing that folds depends on it. The Board sees what waits in `conflict list` and `company show`. The owner can still resolve a conflict that waits for the Board, until the Board does.

### Waking the owner

An open conflict leaves its owner a `conflict` notice, as `office.away` leaves the CEO one, which wakes it. Notices follow ownership: when a conflict closes, or its owner changes because an agent is hired, paused, archived or moved to another department, the old owner's notice is dropped and the new owner gets one. The wake shows the conflict:

- the file or the page, why the two changes conflicted, and when each was made, by whom, at which office;
- what each side changed from the base they share, as line diffs, cut to fit the context budget, and the hash of what is present, to name as `against`;
- the tools: `conflict.resolve { conflict, against, keep, content?, reason }` and `conflict.escalate { conflict, reason }`.

Only the owner's wakes list its open conflicts, and they are dropped before the work lists when the context is too long. Agent files may give the tools to directors and department heads, and the `software-studio` template gives them to every director and head, so whoever a conflict falls to can resolve it. `conflict.resolve` is in the `standards` action class when it resolves a department's standards, and in `plan` otherwise, so a supervised company approves resolutions as it approves plans; an approved resolution is checked again when it runs, like any other entry. On the demo model, the owner keeps what is there and says that no real judgement was made.

### Compatibility

The two new entries, and `baseHash` on page revisions, change how entries fold, so the protocol rises to 4. As with protocol 3, the offices of a company upgrade together, new companies are founded with floor 4, and the Board raises an existing company's floor with `board floor <company> 4`. Revisions made by earlier releases carry no `baseHash` and fold as they did, so the history of an existing company does not change.

### Views

- `directorate conflict list <company>` lists open conflicts: what, the owner, the reason, and whether each waits for the Board. `--all` adds the resolved ones, with who resolved them, how and why.
- `directorate conflict show <company> <conflict>` shows the base, both sides, what each changed, and the hash of what is present now.
- `directorate conflict resolve <company> <conflict> --against <hash> --keep current|proposed --reason <why>`, or `--file <path>` to write merged text, resolves as the Board. `--against` takes the hash `conflict show` printed, or a unique prefix of it, so the Board resolves only what it reviewed: if the file or page changed since, the command refuses and says to look again.
- `company show` counts open conflicts and those waiting for the Board, and the activity feed shows resolutions and escalations.
- `GET /v1/companies/:slug/conflicts`, `GET /v1/companies/:slug/conflicts/:id` and `POST /v1/companies/:slug/conflicts/:id/resolve` serve the same.
- **As built** (#142), for company files:
  - A file conflict records who made the change that lost and when, the entry that wrote what stayed, and the later of the two times. Resolved conflicts stay in the projection with their resolution, for `conflict list --all`. A conflict closed by a later `file.written` naming it in `resolves` (ADR-0029) closes as before, without a resolution; nothing writes one yet.
  - A conflict is named by its id or a unique prefix of 8 or more characters, and `--against` takes 8 or more characters of the hash, or `none` where there is no file.
  - Before the Board resolves, the daemon records hand edits, so an edit made since `conflict show` counts as a change and the resolution is refused. Afterwards each office writes what the resolution keeps to disk, as it does for other offices' file changes.
  - `office list` counts open conflicts and those waiting for the Board, as `company show` does. The event log shows resolutions and escalations as it shows other entries.
- **As built** (#143), for pages:
  - Each revision records the page's snapshot once it applied, merged or not, so the wiki mirror and `wiki.write` name the snapshot of the revision their writer read. Bodies merge with a final newline added, then trimmed.
  - A merged revision adds its sources, as any revision does. Taking a revision that lost adds its sources, checked with its candidates so neither widens who can read what they cite; merged text adds none.
  - The curator's `wiki.write` refuses a change that would only be kept as a conflict, and asks it to read the page again, so an office never records a conflict with itself; it says when a change was merged. The Board's revisions through the API still carry no `baseHash`, and are refused when stale.
  - The wiki mirror records a hand edit made against an older revision with that revision's snapshot, so it merges or becomes a conflict rather than a candidate; it is still a candidate when the snapshot is unknown or the page was archived.
  - `conflict show` shows a page as its title, department and readers, then its body, and `conflict resolve --file` gives the page a new body.
- **As built** (#144), for the owners:
  - Notices are not entries. An open conflict that its owner has not escalated is a notice for the owner until a wake of the owner shows it with what is present now; each wake records what it showed in `agent.slept.conflicts`, so a notice returns when what is present changes and follows a change of owner without any entry naming it. A conflict that waits for the Board because time passed still leaves its owner a notice, since nothing that folds depends on the clock.
  - The scheduler looks for owners with notices when it starts and after file, page, resolution and org entries, and takes a conflict trigger after messages and governance and before work. A trigger whose conflict was shown meanwhile wakes nobody, and one over the hourly limit is dropped as `trigger.dropped`.
  - A wake lists up to five other conflicts, with up to 40 changed lines a side. Where this office does not have the base, it shows what the change that lost would change from what is present.
  - `conflict.resolve` keeps a whole side of a company file, and refuses merged text or a removal there, both left to the Board. Since standards need the Board in balanced companies too, a head resolving its standards in one asks the Board first.
  - Validation refuses the two tools to individual contributors, and the `software-studio` template gives them to every director and head.

### Testing

- **Unit tests** cover:
  - page merges, including a revision whose base was itself merged (an office writes A then B on A while apart, and A merges with another office's edit), and a revision changing the body while the other changed the readers;
  - each way to resolve, a stale resolution after the change lost to a different one, two resolutions of one conflict, and a trust void or fork on either side;
  - the owner of each kind of conflict, notices following a change of owner, and who may resolve what;
  - the time after which a conflict waits for the Board.
- **The simulator** has offices edit the same files and pages apart, and owners resolve the conflicts at random. A new invariant: offices holding the same entries have the same files and pages, the same open and resolved conflicts, the same rejected resolutions, and the same notices.
- **Daemon tests** in `offices.test.ts` cover:
  - the curator at the desk and the Board at the laptop edit one page apart, the edits merge, and edits to the same lines become a conflict that the CKO, on the demo model, resolves;
  - a conflict on an agent's file goes to the director who hired the agent, and one on `company.yaml` to the Board, who resolves it from the CLI;
  - a conflict nobody resolves waits for the Board.
- **As built** (#145):
  - The simulator's three offices edit the charter and an agent's file, owned by the Board and by the CEO, and revise a page that the CKO owns, the CKO from the office it works from and the Board from any. Owners wake and are shown the conflicts that wait for them, and resolve or escalate them; the Board resolves any, keeping either side or writing the two together. Agents move meanwhile, so an owner's resolution from an office it no longer works from is rejected, as is one made against what has changed since. Besides identical projections, offices holding the same entries give each agent the same notices, and invariant 11 holds: a conflict is resolved at most once, and never before the entry that lost, in fold order.
  - In the daemon tests the Board edits the page by hand at both offices, standing in for the curator at the desk. Edits to different paragraphs merge, and edits to the same paragraph become a conflict that the CKO, at the desk on the demo model, resolves by keeping what is there. In the second scenario no agents run: the CTO, who hired the writer, owns the writer's file, the CKO the page, and the Board `company.yaml`, which the Board resolves at the laptop, writing the page's two edits together too; the desk writes both as soon as the resolutions reach it. A day on, the writer's file waits for the Board at both offices.
  - The tests found that a hand edit to a page file made against its current revision named no snapshot, so when another office had revised the page meanwhile it was refused as stale rather than merged. The wiki mirror now names the snapshot of the revision a file was exported from, current or not.

### Phase 7, part 4 plan

1. **Design:** this ADR and the roadmap.
2. **Conflict records:** conflicts and their owners, `conflict.resolved` and `conflict.escalated` from the Board, protocol 4, and `conflict list|show|resolve`.
3. **Pages that merge:** `baseHash`, the snapshots, and page revisions merged or kept as conflicts.
4. **The owners:** the `conflict` notice, the wake, `conflict.resolve` and `conflict.escalate` for agents, and the demo model.
5. **Tests across offices:** the daemon scenarios above in CI.

## Consequences

- **Positive:**
  - Edits made apart are no longer lost: they merge, or both sides wait for the one agent qualified to choose.
  - Conflicts end. Each has an owner, a way to be resolved, and a reason recorded when it is.
  - The Board sees only the conflicts that are its own or that nobody settled.
- **Negative:**
  - Owners can choose badly. Both sides stay in the ledger, every resolution says why, and the Board can resolve again by writing the file.
  - An owner of a company file can only choose a whole side, so changes made since the conflict are replaced if it chooses the side that lost; it sees them in the diff before it does. Merging two changes to an agent's file by hand is left to the Board.
  - A resolution made while the file or page changes again is rejected, and its resolver must look again.
  - Conflicts cost wakes and tokens, bounded by the owners' budgets.
- **Neutral:** the time after which a conflict waits for the Board counts from when its sides were written, so a change that arrives days late waits for the Board at once. The owner is still woken and can still resolve it.

## Alternatives considered

- **`conflict.opened` as an entry**, as ADR-0020 planned. Some office would have to write it, once, which needs an acting office as the Overseer has, and a rewind could leave it describing a conflict the fold no longer finds. The fold already finds every conflict, the same way at every office.
- **An agent reviewing every merge.** ADR-0020 rejected it: merges that apply cleanly need no judgement, and both sides of every merge stay in the ledger.
- **Letting owners write company files.** An owner writing an agent's file could grant tools the Board never approved. Choosing between versions the Board accepted gives the same outcome for most conflicts.
- **Merging a chosen side into later changes, and opening a new conflict when that fails.** The merged result is a version nobody chose as a whole, each failed attempt would open another conflict and restart its clock, and the chain would need linking for the audit trail. A stale resolution is rare and cheap to make again.
- **Merging page settings when only one side changed them.** It can combine one side's text with the other side's readers.
- **Turning page merges on with the floor**, as the fold reaches `protocol.raised` to 4. A revision written by an earlier release, before its office heard of the raise, could still sort after it and be merged though its writer expected otherwise. `baseHash` turns merging on for exactly the revisions written to be merged.
- **Escalating with an entry when the time passes.** An office would have to write it, and nothing changes for the Board, who sees the same list either way.

## Related

- [MESH: Conflicts](../MESH.md#10-conflicts)
- [ADR-0020](0020-conflict-resolution-ladder.md), [ADR-0026](0026-knowledge-wiki-search-questions-and-curation.md), [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md), [ADR-0031](0031-roaming-part-3-the-overseer-presence-and-placement.md)

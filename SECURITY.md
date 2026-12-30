# Security Policy

## Reporting a vulnerability

Directorate is in its design phase and has no released versions, so there is no supported release yet. Security feedback on the *design* is still very welcome.

- **Do not** open a public issue for a vulnerability or an exploitable design flaw.
- Use GitHub's **private vulnerability reporting** (the repository's *Security* tab, then *Report a vulnerability*).
- Include what you found, why it matters, and a suggested mitigation if you have one.

We aim to acknowledge reports within a few days. Because there is no released software, fixes at this stage are design changes recorded in an [ADR](docs/adr/README.md).

## Why security matters here

Directorate runs autonomous agents that can read and write files, run commands, browse the web, spend money on model calls, and message the outside world. Those agents also read content from untrusted sources. The security model has to assume that an agent can be confused or manipulated, and limit the damage when it is.

## Threat model summary

**Assets**

- The user's files, credentials and API keys.
- The company repo (wiki, standards, agent definitions) and the event log.
- The user's budget (model spend).
- The user's outward reputation (anything sent by email, chat or posts).
- The company's keys: each office's signing key, the Board keys and the company data key (see [MESH](docs/MESH.md#5-identity-and-trust)).

**Actors**

- *Malicious or poisoned content:* web pages, documents, tool output, and messages from outside the company that try to steer an agent (prompt injection).
- *A confused or misaligned agent:* acting beyond its role through error rather than malice.
- *A malicious tool or MCP server.*
- *Another local user or process* on the same machine as the daemon.
- *A lost, stolen or compromised office* in a roaming company.
- *A compromised relay or network attacker* between offices, for example the host of a git remote used for store-and-forward sync.

**Key threats and planned mitigations**

| Threat | Mitigation (planned) |
|---|---|
| Prompt injection via web/tool content | All tool and web content is treated as untrusted data, never as instructions. Untrusted content is labeled with provenance and cannot grant permissions. Side-effecting actions following untrusted input go through policy checks. |
| Agent exceeds its role | Per-role tool allowlists. Tool grants reviewed by the CISO. Least-privilege defaults. |
| Destructive or exfiltrating commands | Sandboxed execution (Docker or OS-level), network egress allowlists, and human approval for destructive shell and filesystem actions at default autonomy. |
| Runaway spend | Tiered budgets (warn at 80%, pause at 100%) at company, department, goal/initiative and agent scope, enforced by the CFO. |
| Unreviewed outward communication | Outbound external messages (email, posts) require human approval at default autonomy. |
| Tampering with history | Append-only, signed and hash-linked per-office logs cross-linked into a DAG, so edits or deletions are detectable. |
| Secrets leakage | Secrets live in the OS keychain with an encrypted-file fallback. They are never written to the wiki, event log or prompts. Redaction applies to logs and recorded model calls. Secrets never sync between offices by default; offices advertise only the *names* of secrets they hold. |
| Unauthorized access to the daemon | The client API binds to localhost by default and requires a local auth token. Office-to-office sync uses a separate authenticated, encrypted channel. Remote exposure of the client API is out of scope until server mode is designed. |
| Sensitive knowledge spread | Memory is default-open inside a company with per-document ACLs for sensitive items (for example, Security findings). ACL-protected documents stay encrypted and only offices with access can read them. |
| Lost, stolen or compromised office | The Board signs a revocation at a causal frontier, a checkpoint seals it, entries from that office outside the frontier are rejected, earlier ones are flagged for review, the company key rotates to a new epoch, and the CISO runs a secrets-rotation checklist. |
| Rogue office joining the mesh | Enrollment authenticates a key exchange with a short-lived, single-use pairing code (a PAKE), and the Board approves only after seeing the new office's fingerprint. |
| Compromised relay or network attacker | Entries are signed and end-to-end encrypted, so a relay or git remote sees only ciphertext and cannot forge entries. It can withhold or delete bundles, which delays sync but does not corrupt history. |
| Replayed, backdated or forged entries | Per-office chains with no sequence gaps, signature checks against the trust list, hybrid logical clocks with a drift tolerance, and checkpoints that seal history. |
| Split-brain actions during a partition | Irreversible external effects derive authority from home or task leases, per-office budget allowances or Board approvals, never from a contested coordination lease alone. Fencing tokens let stale actions be recognized and rejected after a merge. |

## Design commitments

1. Security-relevant actions are always recorded in the audit log.
2. The autonomy dial can only loosen approval requirements, never remove sandboxing or the audit log.
3. Hiring, spending above thresholds, destructive actions, outbound comms, goal closure and standards changes require human approval at the default autonomy level.
4. Model-call recordings (for tests) are scrubbed of secrets before they are stored.
5. Every ledger entry is signed by an enrolled office, and entries from keys not on the trust list are rejected.
6. Secret values never leave an office unless the Board approves an explicit, end-to-end encrypted transfer.
7. Relays and git remotes only ever see ciphertext.
8. Sandboxing and the audit log cannot be disabled by any autonomy setting, on any office.

## Known limitations (by design)

- The ledger is **tamper-evident, not tamper-proof**. Someone with full control of an office can rewrite that office's own log. Other offices detect inconsistencies when they sync, but only for entries they have seen.
- Local-first means each office is a trust boundary. In a mesh, a compromised office can read everything replicated to it, and revocation stops its future entries but cannot un-read the past. Multi-user or hosted deployment will need its own threat model.
- Entries a lost office wrote honestly before revocation but never synced are rejected; whether there is a review-and-readmit path is an [open question](docs/MESH.md#17-open-questions).
- Leases are *eventually* exclusive, not mutually exclusive, during a partition (see [MESH](docs/MESH.md#7-the-overseer)).
- A relay can observe traffic metadata (sizes, timing, which offices sync) even though it cannot read content.
- No sandbox is perfect. Sandbox choice per operating system is an [open question](docs/ROADMAP.md#open-design-questions).

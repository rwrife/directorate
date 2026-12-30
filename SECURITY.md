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

**Actors**

- *Malicious or poisoned content:* web pages, documents, tool output, and messages from outside the company that try to steer an agent (prompt injection).
- *A confused or misaligned agent:* acting beyond its role through error rather than malice.
- *A malicious tool or MCP server.*
- *Another local user or process* on the same machine as the daemon.

**Key threats and planned mitigations**

| Threat | Mitigation (planned) |
|---|---|
| Prompt injection via web/tool content | All tool and web content is treated as untrusted data, never as instructions. Untrusted content is labeled with provenance and cannot grant permissions. Side-effecting actions following untrusted input go through policy checks. |
| Agent exceeds its role | Per-role tool allowlists. Tool grants reviewed by the CISO. Least-privilege defaults. |
| Destructive or exfiltrating commands | Sandboxed execution (Docker or OS-level), network egress allowlists, and human approval for destructive shell and filesystem actions at default autonomy. |
| Runaway spend | Tiered budgets (warn at 80%, pause at 100%) at company, department, goal/initiative and agent scope, enforced by the CFO. |
| Unreviewed outward communication | Outbound external messages (email, posts) require human approval at default autonomy. |
| Tampering with history | Append-only, hash-chained audit log, so edits or deletions are detectable. |
| Secrets leakage | Secrets live in the OS keychain with an encrypted-file fallback. They are never written to the wiki, event log or prompts. Redaction applies to logs and recorded model calls. |
| Unauthorized access to the daemon | Binds to localhost by default and requires a local auth token. Remote exposure is out of scope until server mode is designed. |
| Sensitive knowledge spread | Memory is default-open inside a company with per-document ACLs for sensitive items (for example, Security findings). |

## Design commitments

1. Security-relevant actions are always recorded in the audit log.
2. The autonomy dial can only loosen approval requirements, never remove sandboxing or the audit log.
3. Hiring, spending above thresholds, destructive actions, outbound comms, goal closure and standards changes require human approval at the default autonomy level.
4. Model-call recordings (for tests) are scrubbed of secrets before they are stored.

## Known limitations (by design)

- The hash-chained log is **tamper-evident, not tamper-proof**. Someone with full control of the machine can rewrite the chain.
- Local-first means the user's machine is the trust boundary. Multi-user or hosted deployment will need its own threat model.
- No sandbox is perfect. Sandbox choice per operating system is an [open question](docs/ROADMAP.md#open-design-questions).

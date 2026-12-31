# ADR-0021: Office trust: enrollment, keys and revocation

- **Status:** Accepted (amended by [ADR-0029](0029-roaming-part-1-sync-pairing-company-files-and-home-offices.md): the high-entropy pairing code authenticates the exchange directly, without a PAKE, and the invite is the Board's approval)
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Offices exchange a ledger that can contain sensitive company data, possibly through a relay the user does not fully control (for example a private GitHub repo). Offices must be authenticated, a new machine must be joined deliberately, the Board must be able to act from any device, and a lost machine must be cut off.

## Decision

- **Office keys.** Each office generates an Ed25519 signing keypair on first run, held in the OS keychain (encrypted-file fallback). The office id derives from the public key. Every event is signed.
- **Board keys.** Each Board device holds its **own Board key**; approvals are signed locally and valid on any office. A new Board device is enrolled with approval from an existing Board device.
- **Trust list.** The enrolled office and Board keys are derived from the ledger (`office.enrolled`, `office.revoked`, `board_key.enrolled`) and sealed by checkpoints.
- **Enrollment.** A pairing code is shown on an existing office and entered on the new one. It authenticates a key exchange (a PAKE such as SPAKE2); it is high-entropy, single-use and short-lived. The Board sees the new office's fingerprint and approves. The company key, wrapped to the new office, is then delivered.
- **Relay privacy.** Events and blobs are **signed and end-to-end encrypted** under a per-epoch company key. Relays, including git remotes, see only ciphertext.
- **Revocation.** A Board-signed `office.revoked` records a **revocation frontier** (a causal cut, not a timestamp). A checkpoint seals it. Entries from that office outside the frontier are rejected; entries inside are kept and flagged for review. The company key rotates to exclude the office, and the CISO runs a **secrets-rotation checklist**.
- **Secrets** never sync by default. Offices advertise secret names only; tasks can require them, constraining placement. An explicit, Board-approved, end-to-end encrypted transfer is possible.

## Consequences

- A compromised relay can withhold or delete data but cannot read or forge it.
- A stolen office can be cut off, but anything it held (provider keys, secrets, replicated data) must be rotated; the checklist makes that a defined process.
- Entries a lost laptop wrote honestly before revocation but never synced are rejected; a review-and-readmit path is an [open question](../MESH.md#17-open-questions).
- Key management (rotation, wrapping, recovery if all Board devices are lost) adds real complexity and needs careful implementation and review by the CISO function.
- This extends, and does not replace, the posture in [ADR-0012](0012-security-posture.md).

## Related

- [MESH: Identity and trust](../MESH.md#5-identity-and-trust)
- [SECURITY](../../SECURITY.md), [ADR-0012](0012-security-posture.md), [ADR-0016](0016-per-office-signed-event-dag-with-checkpoints.md)

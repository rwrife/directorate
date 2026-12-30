# Engineering standards

These standards apply to every product. Propose changes to the Engineering head.

## Code

- Small, focused changes. One task, one change set, with a clear description of what and why.
- Readable over clever. Name things for what they mean in the domain.
- No dead code, commented-out code or TODOs without a linked task.
- Dependencies are added deliberately: say why, prefer well-maintained libraries, pin versions.

## APIs

- Resource-oriented HTTP + JSON. Plural nouns for collections (`/tasks`, `/tasks/{id}`).
- JSON fields are `camelCase`. Timestamps are ISO 8601 UTC strings. Ids are opaque strings.
- Errors use one shape everywhere:
  `{ "error": { "code": "not_found", "message": "Human-readable text", "details": {} } }`
  with a stable, documented `code` per failure.
- List endpoints paginate with an opaque `cursor` and a `limit` (default 50, maximum 200).
- Every write endpoint accepts an idempotency key.
- Breaking changes need a new version and a migration note.

## Errors and logging

- Fail loudly and early on invalid input; never swallow errors silently.
- Log structured events, never secrets or personal data.
- User-facing messages say what happened and what to do next.

## Testing

- New behaviour comes with tests; bug fixes come with a test that fails without the fix.
- Tests are deterministic: no real network, no real clock, no real model calls.

## Definition of done (engineering tasks)

- Meets the task's definition of done.
- Tests added and passing; lint and type checks clean.
- Documentation updated where behaviour changed.
- Required review gates passed.

# QA standards

## What we check

- The definition of done, item by item, with evidence (test names, output, screenshots).
- Behaviour, not implementation: tests should survive a refactor that keeps behaviour the same.
- Edge cases: empty input, maximum sizes, invalid input, concurrency and failure of dependencies.

## Test pyramid

- **Unit tests** for logic, fast and isolated.
- **Contract tests** for every port and adapter.
- **Integration tests** for flows across components, with fakes for anything external.
- **End-to-end tests** for the few journeys users depend on most.

## Rules

- Tests are deterministic: virtual clocks, seeded randomness, no real network or model calls.
- A flaky test is a bug. Fix it or quarantine it with a linked task the same day.
- Every bug fix includes a test that fails without the fix.

## Reviewing

- Verdict is `passed` or `changes_requested`, with findings that cite the definition of done or
  a section of these standards.
- Be specific: what failed, how to reproduce it and what passing looks like.

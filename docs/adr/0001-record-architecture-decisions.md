# ADR-0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

Directorate is a design-heavy project with many interacting decisions (storage, security, agent runtime, governance). Design intent is easily lost between discussions, pull requests and chat. New contributors need to see not only what was chosen but what was rejected and why.

## Decision

We will record each significant architecture decision as a short ADR in `docs/adr/`, using the [template](0000-template.md) and the process in the [ADR index](README.md). Decisions that affect architecture, data formats, security or the public API require an ADR.

## Consequences

- Decisions are reviewable, linkable and versioned alongside the docs and code.
- Changing a decision means writing a superseding ADR, which keeps history honest.
- There is a small overhead per decision; minor choices do not need an ADR.

## Related

- [CONTRIBUTING](../../CONTRIBUTING.md)

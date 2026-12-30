# ADR-0014: Tooling: Biome, Vitest and Conventional Commits

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

We want fast, low-configuration tooling across a TypeScript monorepo, and a commit history that is easy to read and can drive changelogs and releases later.

## Decision

- **Lint and format:** [Biome](https://biomejs.dev/) (instead of ESLint + Prettier).
- **Tests:** [Vitest](https://vitest.dev/). Tests run offline using the mock LLM provider ([ADR-0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md)).
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/), scoped by package or area (`core`, `daemon`, `cli`, `storage`, `runtime`, `docs`, `adr`).
- **License:** MIT.
- **Open-source posture:** public from day one. During the design phase, issues and discussions are the most useful contributions, and significant changes arrive as ADR pull requests.

## Consequences

- One fast tool for lint and format, with minimal configuration.
- Biome has fewer plugins than the ESLint ecosystem. If we need a rule it lacks, we can revisit this with a superseding ADR.
- Structured commit messages enable automated changelogs later.
- Contributors need to learn the commit convention; CONTRIBUTING documents it.

## Related

- [CONTRIBUTING](../../CONTRIBUTING.md)
- [ADR-0002](0002-typescript-monorepo-with-pnpm.md)

# Contributing to Directorate

Thanks for your interest. Directorate is public from day one and contributions are welcome. The project is in its **design phase**, so how you can help depends on what you want to do.

## Where to start (design phase)

1. **Read** the [README](README.md), [VISION](docs/VISION.md) and [ARCHITECTURE](docs/ARCHITECTURE.md).
2. **Open an issue or discussion** to challenge, extend or question the design. This is the most useful contribution right now. Good topics:
   - a gap or contradiction in the docs,
   - a failure mode we have not considered (runaway loops, deadlocks, cost blowups, prompt injection),
   - an open question listed in the [ROADMAP](docs/ROADMAP.md),
   - a real-world organizational practice we should borrow (or avoid).
3. **Propose a significant change as a pull request** that adds or amends an [ADR](docs/adr/README.md). Small doc fixes can go straight to a PR.

Please do not open large code pull requests before the relevant design is accepted. The repository will be scaffolded in [Phase 1](docs/ROADMAP.md).

## How decisions are made

- Decisions that affect architecture, data formats, security or the public API are recorded as **ADRs** in `docs/adr/`.
- An ADR starts as a pull request with status `Proposed`. Discussion happens on the PR. The maintainers merge it as `Accepted` or close it as `Rejected`.
- An accepted ADR is not edited to change history. Write a new ADR that supersedes it and update the old one's status.

## Design principles to respect

Proposals and code should be consistent with these (see [ARCHITECTURE](docs/ARCHITECTURE.md) for the reasoning):

1. **Events are the source of truth.** Every state change is an event in the append-only log. Other state is a projection that can be rebuilt.
2. **Markdown first.** Human-meaningful artifacts (wiki, standards, agent definitions, ADRs, memos) are plain files in the company repo, versioned with git.
3. **Ports and adapters.** Domain logic in `core` depends on interfaces, never on a specific database, LLM provider, tool host or UI.
4. **Thin clients.** CLI, TUI, web and desktop talk to the daemon API and contain no business rules.
5. **Local-first, server-ready.** Nothing in the design may assume a single machine in a way that blocks a later server deployment.
6. **Deterministic testability.** Anything an LLM touches must be runnable against the mock provider so behavior can be tested without network access.
7. **Least privilege.** Agents get the minimum tools, budget and memory access for their role. Tool and web content is untrusted input.
8. **Assume offices come and go.** Design for disconnection, reordering and duplicate delivery. State must converge by deterministic merge, never depend on a central coordinator for correctness, and be testable under the network simulator.

## Development setup (planned)

The tooling below is decided; scripts will exist once the repo is scaffolded.

| Concern | Choice |
|---|---|
| Runtime | Node.js, current LTS |
| Package manager | pnpm (workspaces) |
| Language | TypeScript (strict) |
| Tests | Vitest |
| Lint and format | Biome |
| Commits | Conventional Commits |

Expected workflow once code exists:

```text
pnpm install
pnpm lint        # biome check
pnpm test        # vitest
pnpm build
```

These commands are placeholders and may change when the scaffold lands.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
feat(core): add task state machine
fix(storage): handle hash-chain gap on crash recovery
docs(adr): propose ADR-0013 for meeting protocol
```

Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`. Use the package or area as the scope (`core`, `daemon`, `cli`, `storage`, `runtime`, `docs`, `adr`).

## Pull requests

- Keep PRs focused: one logical change.
- Describe the problem, the change and how you verified it.
- Link the related issue, discussion or ADR.
- Update docs when behavior or design changes. A PR that changes the design without updating the docs or ADRs will be asked to do so.
- Code PRs must include tests. Tests must run offline using the mock LLM provider; they must never call a real model API or depend on the network.
- Be kind in review. See the [Code of Conduct](CODE_OF_CONDUCT.md).

## Documentation style

- Plain, direct sentences. Prefer concrete examples over abstractions.
- Use the terms in the [GLOSSARY](docs/GLOSSARY.md). If you need a new term, add it there.
- Diagrams use Mermaid fenced code blocks so they render on GitHub.
- Mark anything not yet decided as **proposed** or list it under open questions. Do not describe unbuilt features as if they work.

## Security

Do not open public issues for vulnerabilities. See [SECURITY](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).

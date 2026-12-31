# Contributing to Directorate

Thanks for your interest. Directorate is public from day one and contributions are welcome. The project is in **early development**: the design is written down and Phase 1, the walking skeleton, is built. How you can help depends on what you want to do.

## Where to start

1. **Read** the [README](README.md), [VISION](docs/VISION.md) and [ARCHITECTURE](docs/ARCHITECTURE.md).
2. **Open an issue or discussion** to challenge, extend or question the design. This is still the most useful contribution. Good topics:
   - a gap or contradiction in the docs,
   - a failure mode we have not considered (runaway loops, deadlocks, cost blowups, prompt injection),
   - an open question listed in the [ROADMAP](docs/ROADMAP.md),
   - a real-world organizational practice we should borrow (or avoid).
3. **Propose a significant change as a pull request** that adds or amends an [ADR](docs/adr/README.md). Small doc fixes can go straight to a PR.
4. **Pick up code** from the current [roadmap](docs/ROADMAP.md) phase. Open an issue first for anything larger than a bug fix, so the approach can be agreed before you write it.

Please do not open large code pull requests for designs that have not been accepted.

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

## Development setup

| Concern | Choice |
|---|---|
| Runtime | Node.js 24 or later (CI runs 24 and 26 on Linux and Windows) |
| Package manager | pnpm 11 with workspaces (`npm install -g pnpm`) |
| Language | TypeScript (strict, ESM) |
| Tests | Vitest |
| Lint and format | Biome |
| Commits | Conventional Commits |

```text
pnpm install
pnpm format      # biome check --write: format and apply safe fixes
pnpm lint        # biome check
pnpm typecheck   # tsc over every package's sources and tests
pnpm test        # vitest run (pnpm test:watch while developing)
pnpm build       # tsc -b: emits each package's dist/
pnpm check       # lint, typecheck, test and build, as CI does
pnpm scenario    # after a build: the v0.1 scenario on the demo model (README, "Run the scenario")
pnpm package     # after a build: bundles the directorate package and packs it into release/
pnpm smoke release/directorate-<version>.tgz   # installs a packed tarball into a clean prefix and tries it, on two offices
```

Tests import workspace packages from source, so they do not need a build first. To try the daemon and CLI by hand, build and then use a throwaway home (`.directorate-dev/` is git-ignored) so your real `~/.directorate` is untouched:

```text
pnpm build
node apps/cli/dist/main.js daemon start --home .directorate-dev --port 0
node apps/cli/dist/main.js company create "Test Co" --home .directorate-dev
```

### Repository layout

| Path | What it holds |
|---|---|
| `packages/shared` | Schemas and types shared by everything: ids, the signed event envelope, event payloads, company file formats and the `/v1` API contract. |
| `packages/core` | Domain logic with no I/O: hybrid logical clock, office keys, the ledger, projections (company, org, messaging, wakes), company definitions and the LLM port. Test helpers live in `@directorate/core/testing`. |
| `packages/storage-sqlite` | The SQLite event store (`better-sqlite3`). |
| `packages/providers` | LLM provider adapters: the deterministic mock, the offline demo script and OpenAI-compatible servers. |
| `packages/runtime` | The native agent loop: context assembly, tools, the bounded wake and the scheduler that decides who wakes. |
| `packages/daemon` | `directoratd`: the composition root, HTTP and WebSocket API. |
| `apps/cli` | `directorate`: the command-line client and a typed API client. |
| `apps/scenario` | The v0.1 scenario: drives a company through the API on any model and reports each step. Not shipped. |
| `scripts/` | Release tooling: bundling and packing the `directorate` package, its smoke test, and release notes from `CHANGELOG.md`. |
| `templates/` | Company templates; see [templates/README.md](templates/README.md). |
| `docs/` | Design documents and [ADRs](docs/adr/README.md). |

### Code conventions

- **Dependency rules** ([ARCHITECTURE section 4](docs/ARCHITECTURE.md#4-layers-and-packages-proposed)): `core` imports only `shared` and does no I/O; adapters depend on `core` and `shared`; only `daemon` wires adapters together; apps talk to the daemon over its API and never import `core`. `core` also does not depend on `zod` directly; use the helpers `shared` exports.
- **ESM with NodeNext resolution:** relative imports end in `.js`.
- **Tests sit next to the code** as `*.test.ts`. An adapter proves itself by running the matching contract suite from `@directorate/core/testing` (for example `describeEventStoreContract`).
- **Deterministic by default:** use `VirtualClock`, `seededRandom`, `SimulatedNetwork` and `MockProvider` rather than real time, randomness, networks or models.
- **Adding a package:** give it `package.json` exports pointing at `dist/`, a `tsconfig.json` with `composite` and references to the packages it uses, add it to `tsconfig.build.json`, then run `pnpm install`. A library package is bundled into the `directorate` package automatically; its third-party dependencies become the package's, so packages must agree on each one's version range.
- **The lockfile stays registry-neutral:** `pnpm-lock.yaml` must not record `tarball:` URLs, or CI's `pnpm install --frozen-lockfile` fails. If your npm registry is a mirror, run `pnpm install --config.registry=https://registry.npmjs.org/` or commit only the changes that are not tarball URLs.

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
- Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for a change users will notice. A release renames that section to its version, and its release notes come from it.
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

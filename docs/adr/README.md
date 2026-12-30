# Architecture Decision Records

An **ADR** records one significant decision: the context, the choice, and its consequences. ADRs capture *why* the project is the way it is, so future contributors do not have to rediscover it.

Company-level decisions made by agents inside a running Directorate company are different. Those are *decision records* in the company wiki (see the [glossary](../GLOSSARY.md)). ADRs are about building Directorate itself.

## Process

1. Copy [`0000-template.md`](0000-template.md) to `NNNN-short-title.md` using the next free number.
2. Open a pull request with status `Proposed`. Discuss on the PR.
3. Maintainers merge it as `Accepted`, or close it as `Rejected`.
4. Do not rewrite an accepted ADR to change history. Write a new ADR that supersedes it and update the old one's status to `Superseded by ADR-NNNN`.

Statuses: `Proposed`, `Accepted`, `Rejected`, `Deprecated`, `Superseded by ADR-NNNN`.

## Index

| ADR | Title | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |

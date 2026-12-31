# Company templates

A template is a starter company: its departments, standards, directors and first agents. Creating a
company from a template copies these files into a new company repo, names the company and gives each
agent an id.

| Template | Contents |
|---|---|
| [`software-studio`](software-studio/) | Engineering, Design/UX, QA, Security, Research and Documentation under the five standard directors, with Design, QA and Security review gates. |

## Layout

```text
<template>/
  template.yaml               template id, name, version, description (not copied)
  company.yaml                autonomy, models, budget and concurrency defaults
  charter.md                  mission, values and operating rules
  departments/<id>/
    department.yaml           id, name, head, sponsor, review gate
    standards.md              the department's living standards
  agents/<handle>.md          YAML frontmatter + persona
```

Any other files (for example `wiki/` seed pages) are copied as they are.

## Files

**`template.yaml`**: `schema: 1`, `id` (lowercase handle), `name`, `version` (`x.y.z`) and
`description`.

**`company.yaml`**: `schema: 1`; `autonomy` (`supervised`, `balanced` or `autonomous`);
`models.default` plus optional `models.directors`, `models.heads` and `models.ics`, each a
`<provider>/<model>` reference; `budget` with `tokens_per_month` (or `null` for unlimited), `warn_at`
and `pause_at` as fractions; `concurrency.max_active_agents`. A company's `company.yaml` also has
`name`, `slug` and `template`, which are filled in at creation.

**`department.yaml`**: `schema: 1`; `id` (must match the folder name); `name`; `description`;
`head`, the handle of its tier 2 agent; `sponsor`, the handle of the director it reports to;
`review_gate`, either `null` or `checks` (what the gate verifies) and `applies_to` (kinds of work);
optional `autonomy_override`.

**Agent frontmatter**: `handle` (must match the file name); `name`; `role`; `tier` (1 director,
2 department head, 3 individual contributor); `department` (`null` for directors); `reports_to`
(a handle, or `board` for the CEO only); optional `model`; `tools` (the allowlist); `skills` (what the
agent knows about, which the expert directory uses to route questions); optional `autonomy_override`; optional `placement`, the offices it may work from (`requires` `os`, `arch`, `tools` and `labels`; `prefers` `labels`; `pin`, one office's name or id). Templates never set `id`; companies always do. The text after the frontmatter is
the agent's persona and standing instructions.

## Rules

Templates and companies are validated when loaded. Among other things:

- There is exactly one CEO, a director who reports to the Board; nobody else reports to the Board.
- Directors have no department and report to a director. Everyone else belongs to an existing
  department; individual contributors report to someone in their own department.
- Every department's head is a tier 2 agent of that department who reports to the department's
  sponsor, and the sponsor is a director. Every tier 2 agent heads its department.
- Reporting lines never loop.
- Only directors may hold `org.propose_hire` and `org.place`: only directors can hire, and only
  the CEO places agents.
- Only directors and department heads may hold `conflict.resolve` and `conflict.escalate`:
  conflicts fall to the heads of departments, the directors who hired agents, the curator and
  the CEO.
- Every department has a non-empty `standards.md`.

The template format is a first cut; see the open design step "Company template format" in the
[roadmap](../docs/ROADMAP.md#next-design-steps).

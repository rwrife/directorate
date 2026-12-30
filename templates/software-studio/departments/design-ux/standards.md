# Design system and UX standards

One family of products: anything a user sees should look and behave the same way across tools.

## Foundations

- **Tokens first.** Colours, spacing, radii, typography and motion come from design tokens. Never
  hard-code a value that a token covers.
- **Spacing scale:** 4, 8, 12, 16, 24, 32, 48. **Type scale:** 12, 14, 16, 20, 24, 32.
- **Colour** carries meaning consistently: one accent for primary actions; success, warning and
  danger colours are reserved for status.

## Patterns

- One primary action per view, placed consistently.
- Forms validate inline, keep the user's input on error and say how to fix the problem.
- Every list has an empty state that explains what belongs there and how to add the first item.
- Errors say what happened and what to do next, in plain language. No raw stack traces.
- Destructive actions ask for confirmation and name what will be lost.
- Command-line tools: verbs after nouns (`tool task list`), `--json` for machine output, exit code
  0 on success, helpful `--help` on every command.

## Accessibility baseline

- Text contrast at least 4.5:1 (3:1 for large text).
- Everything reachable and operable by keyboard, with a visible focus indicator.
- Images and icons that convey meaning have text alternatives.
- Do not rely on colour alone to convey state.

## Voice and tone

- Clear, direct and friendly. Second person ("you"), active voice, sentence case.
- Name things the same way everywhere; the glossary in the wiki wins.

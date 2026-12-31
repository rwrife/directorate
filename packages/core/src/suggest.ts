import type { OrgState } from './org.js';

/**
 * Hints for names that match nothing, so whoever wrote them, often a model, can correct them in
 * one step: the close matches if there are any, else every valid name.
 */

/** Names shown at most. */
const SHOWN_MAX = 20;

/** The options `written` may mean: those containing it, or contained in it, ignoring case. */
export function closeMatches(written: string, options: readonly string[]): string[] {
  const lower = written.trim().replace(/^[@#]/, '').toLowerCase();
  if (!lower) return [];
  return options.filter((option) => {
    const candidate = option.toLowerCase();
    return candidate.includes(lower) || lower.includes(candidate);
  });
}

/** "Did you mean …?", or the valid names; empty if there are none. */
export function nameHint(
  written: string,
  options: readonly string[],
  sigil: '@' | '#',
  plural: string,
): string {
  const sorted = [...options].sort();
  const close = closeMatches(written, sorted);
  const shown = close.length > 0 ? close : sorted;
  if (shown.length === 0) return '';
  const names = shown.slice(0, SHOWN_MAX).map((name) => `${sigil}${name}`);
  const more = shown.length > SHOWN_MAX ? ` and ${shown.length - SHOWN_MAX} more` : '';
  if (close.length === 1) return `Did you mean ${names[0]}?`;
  if (close.length > 1) return `Did you mean ${names.join(', ')}${more}?`;
  return `The ${plural} are ${names.join(', ')}${more}.`;
}

/** `reason`, then which department `written` may have meant. */
export function withDepartmentHint(org: OrgState, reason: string, written: string): string {
  const hint = nameHint(written, Object.keys(org.departments), '#', 'departments');
  return hint ? `${reason}. ${hint}` : reason;
}

/** `reason`, then which active agent `written` may have meant, among `among` if given. */
export function withAgentHint(
  org: OrgState,
  reason: string,
  written: string,
  among: (handle: string) => boolean = () => true,
  plural = 'agents',
): string {
  const handles = Object.values(org.agents)
    .filter((a) => a.status !== 'archived' && among(a.handle))
    .map((a) => a.handle);
  const hint = nameHint(written, handles, '@', plural);
  return hint ? `${reason}. ${hint}` : reason;
}

/** The department `written` names, ignoring case and a leading `#`; undefined if none. */
export function findDepartment(org: OrgState, written: string): string | undefined {
  const name = written.trim().replace(/^#/, '');
  if (org.departments[name]) return name;
  const lower = name.toLowerCase();
  return org.departments[lower] ? lower : undefined;
}

/** The agent id `written` names, ignoring case and a leading `@`; undefined if none. */
export function findHandle(org: OrgState, written: string): string | undefined {
  const name = written.trim().replace(/^@/, '');
  return org.handles[name] ?? org.handles[name.toLowerCase()];
}

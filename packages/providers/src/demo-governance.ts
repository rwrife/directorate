import type { ModelRequest } from '@directorate/core';
import { type DemoCall, directory, type Member } from './demo-work.js';

/**
 * How the offline demo model handles governance (ADR-0027): a director asked to hire proposes a
 * hire, and a reviewer approves the requests that reach it, saying that no real check was made. A
 * CEO woken because an office went away moves its agents where the Overseer would (ADR-0031).
 */

const REVIEW_WAKE = /^You were woken to review approval (apr_[0-9A-HJKMNP-TV-Z]{26}), asked by /m;
const HIRE_ASK = /\bhire\b/i;
const DEPARTMENT_REF = /#([a-z0-9-]+)/g;
const ASK_QUOTED = 300;

export const DEMO_REVIEW_NOTE =
  'Reviewed by the offline demo model, which approves what reaches it: no real check was made. Configure a model provider in config.yaml in your Directorate home for real reviews.';

/** A reviewer woken for a request approves it, or null if this is no review wake. */
export function demoReview(request: ModelRequest, content: string): DemoCall[] | null {
  const approval = REVIEW_WAKE.exec(content)?.[1];
  if (!approval || !offers(request, 'approval.review')) return null;
  return [
    {
      name: 'approval.review',
      arguments: { approval, verdict: 'approved', note: DEMO_REVIEW_NOTE },
    },
  ];
}

/** The first line of the CEO's wake about an office reported away. */
const AWAY_WAKE =
  /^You were woken because the Overseer reported (.+?) (?:away|below the protocol floor):/m;
/** An agent the wake says the Overseer's fallback will move, with its office and where to. */
const FALLBACK_MOVE =
  /^- @([a-z0-9-]+) works from (.+?), which is (?:away|below the protocol floor)\. .*?the Overseer moves it to (.+?) at \d{4}-/gm;
const DEMO_MOVES_MAX = 5;

export const DEMO_PLACE_REASON =
  "Moved by the offline demo model, which follows the Overseer's choice rather than waiting for it: no real judgement was made. Configure a model provider in config.yaml in your Directorate home for real placement.";

/**
 * A CEO woken because an office went away moves the agents the Overseer would move, to where it
 * would; null if this is no such wake or the agent cannot place agents.
 */
export function demoPlace(request: ModelRequest, content: string): DemoCall[] | string | null {
  const office = AWAY_WAKE.exec(content)?.[1];
  if (!office || !offers(request, 'org.place')) return null;
  const calls = [...content.matchAll(FALLBACK_MOVE)].slice(0, DEMO_MOVES_MAX).map((m) => ({
    name: 'org.place',
    arguments: {
      agent: `@${m[1] as string}`,
      office: m[3] as string,
      from: m[2] as string,
      reason: DEMO_PLACE_REASON,
    },
  }));
  return calls.length > 0
    ? calls
    : `Left the agents of ${office} where they are: the Overseer would move none of them now.`;
}

/** What the CEO notes once it placed agents. */
export function placeOutcome(result: { readonly [key: string]: unknown }, raw: string): string {
  if (result.pending === true && typeof result.approval === 'string') {
    const waits = typeof result.waits_for === 'string' ? result.waits_for : 'the Board';
    return `Asked to move the agents; approval ${result.approval} waits for ${waits}.`;
  }
  if (result.ok === true && typeof result.moved === 'string') {
    return `Moved ${result.moved} to ${String(result.to)}.`;
  }
  return `Could not move the agents: ${raw.replace(/^Error: /, '')}`;
}

export type DemoHire = { readonly calls: DemoCall[] } | { readonly note: string };

/**
 * A director asked to hire proposes an individual contributor like the first member of the
 * department the message names (else of the largest department), as `<their handle>-2`, or the
 * next number that is free. Null if the message asks for no hire or the agent cannot hire.
 */
export function demoHire(request: ModelRequest, asked: string, author: string): DemoHire | null {
  if (!HIRE_ASK.test(asked) || !offers(request, 'org.propose_hire')) return null;
  const people = directory(request);
  const named = [...asked.matchAll(DEPARTMENT_REF)]
    .map((m) => m[1] as string)
    .find((d) => people.some((p) => p.department === d));
  const department = named ?? largestDepartment(people);
  const like = people.find((p) => p.department === department && !p.heads && !p.you);
  if (!department || !like) {
    return {
      note: `I cannot hire for ${department ? `#${department}` : 'us'} offline: the demo model only hires someone like a member of the department, and it has none.`,
    };
  }
  const taken = new Set(directory(request, true).map((p) => p.handle));
  let n = 2;
  while (taken.has(`${like.handle}-${n}`)) n++;
  const quoted = asked
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/@(?=[a-z0-9])/gi, '');
  const clipped = quoted.length > ASK_QUOTED ? `${quoted.slice(0, ASK_QUOTED - 1)}…` : quoted;
  return {
    calls: [
      {
        name: 'org.propose_hire',
        arguments: {
          handle: `${like.handle}-${n}`,
          name: `${title(like.role)} ${n}`,
          department: `#${department}`,
          like: `@${like.handle}`,
          reason: `${author === 'board' ? 'The Board' : author.replace(/^@/, '')} asked: "${clipped}"`,
        },
      },
    ],
  };
}

/** What the director tells whoever asked, once the hire was proposed or refused. */
export function hireOutcome(result: { readonly [key: string]: unknown }, raw: string): string {
  if (result.pending === true && typeof result.approval === 'string') {
    const waits = typeof result.waits_for === 'string' ? result.waits_for : 'the Board';
    return `I proposed the hire; it is approval ${result.approval}, waiting for ${waits}.`;
  }
  if (result.ok === true && typeof result.hired === 'string') {
    return `I hired ${result.hired} into ${String(result.department)}.`;
  }
  return `I could not propose the hire: ${raw.replace(/^Error: /, '')}`;
}

function largestDepartment(people: readonly Member[]): string | null {
  const sizes = new Map<string, number>();
  for (const p of people) {
    if (p.department) sizes.set(p.department, (sizes.get(p.department) ?? 0) + 1);
  }
  return [...sizes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

function title(role: string): string {
  return role
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => `${w[0]?.toUpperCase()}${w.slice(1)}`)
    .join(' ');
}

function offers(request: ModelRequest, tool: string): boolean {
  return request.tools?.some((t) => t.name === tool) ?? false;
}

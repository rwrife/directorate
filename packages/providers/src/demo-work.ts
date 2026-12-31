import type { ModelRequest, ToolCall } from '@directorate/core';

/**
 * How the offline demo model handles work wakes: each agent takes the next step on the item that
 * woke it, so a goal the Board sets is planned, assigned, done, reviewed and audited without a real
 * model. Everything it writes says it is a placeholder. It reads only what the context shows: the
 * work item that woke it (see the runtime's work context) and the org directory.
 */

const WORK_WAKE = /^You were woken because there is work for you: (.+) \(.+ at [^)]+\)\.$/m;
const WORK_ITEM =
  /<work id="((?:gol|ini|tsk)_[0-9A-Z]{26})" kind="(?:goal|initiative|task)">\n([\s\S]*?)\n<\/work>/;
const DIRECTORY_LINE =
  /^- @([a-z0-9-]+): .* \(([^,()]+), (?:(heads )?#([a-z0-9-]+)|directors)\)( \(you\))?( \[[a-z_]+\])?$/;

const PLACEHOLDER =
  'This is a placeholder from the offline demo model: no real work was done. Configure a model provider in config.yaml in your Directorate home to put agents to work.';

export type DemoCall = Omit<ToolCall, 'id'>;

export interface Member {
  readonly handle: string;
  readonly role: string;
  readonly department: string | null;
  readonly heads: boolean;
  readonly you: boolean;
}

interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

/** The tool calls for a work wake, or a note if the agent lacks the tools for its next step. */
export function demoWork(request: ModelRequest, content: string): DemoCall[] | string | null {
  const reason = WORK_WAKE.exec(content)?.[1];
  if (!reason) return null;
  const agent = request.metadata?.agent ?? 'an agent';
  const item = workItem(content);
  const calls = item ? nextStep(reason, item, directory(request)) : [];
  const tools = new Set(request.tools?.map((t) => t.name) ?? []);
  if (calls.length === 0 || calls.some((c) => !tools.has(c.name))) {
    return `${agent} has work, but the offline demo model cannot do this step. Configure a model provider in config.yaml in your Directorate home.`;
  }
  return calls;
}

function nextStep(reason: string, item: WorkItem, people: readonly Member[]): DemoCall[] {
  if (
    reason.startsWith('the Board set a goal') ||
    reason.includes('gaps in a goal') ||
    reason.includes('did not sign off')
  ) {
    const owner = planOwner(people);
    if (!owner) return [];
    const initiative = {
      title: item.title,
      scope: field(item.text, 'Outcome') ?? item.title,
      dod: definitionOfDone(item.text),
      owner: `@${owner}`,
    };
    return [{ name: 'goal.plan', arguments: { goal: item.id, initiatives: [initiative] } }];
  }
  if (
    reason.includes('so the goal needs your audit') ||
    reason.includes('so it needs your audit')
  ) {
    const notes = 'Audited by the offline demo model: every part of it is finished.';
    return [{ name: 'work.audit', arguments: { item: item.id, verdict: 'passed', notes } }];
  }
  if (reason.includes('owner of an initiative') || reason.includes('gaps in an initiative')) {
    const assignee = taskAssignee(people);
    if (!assignee) return [];
    const task = {
      initiative: item.id,
      title: item.title,
      description: field(item.text, 'Scope') ?? item.title,
      dod: definitionOfDone(item.text),
      assignee: `@${assignee}`,
    };
    return [{ name: 'task.assign', arguments: task }];
  }
  const submit = {
    name: 'review.request',
    arguments: {
      task: item.id,
      summary: 'A placeholder from the offline demo model.',
      result: PLACEHOLDER,
    },
  };
  if (
    reason.includes('you were assigned a task') ||
    reason.includes('handed over to you') ||
    reason.includes('requested changes') ||
    reason.includes('nobody has worked')
  ) {
    const begin = {
      name: 'task.update',
      arguments: {
        task: item.id,
        status: 'in_progress',
        note: 'Started by the offline demo model.',
      },
    };
    return /^Task ".*" \(ready\)$/m.test(item.text) ? [begin, submit] : [submit];
  }
  if (reason.includes('submitted for your review')) {
    return [
      { name: 'review.submit', arguments: { task: item.id, verdict: 'passed', findings: [] } },
    ];
  }
  return [];
}

/** The CEO gives a goal to the head of the largest department, the first by id on a tie. */
function planOwner(people: readonly Member[]): string | null {
  const sizes = new Map<string, number>();
  for (const p of people)
    if (p.department) sizes.set(p.department, (sizes.get(p.department) ?? 0) + 1);
  const heads = people
    .filter((p) => p.heads && p.department)
    .sort(
      (a, b) =>
        (sizes.get(b.department as string) ?? 0) - (sizes.get(a.department as string) ?? 0) ||
        ((a.department as string) < (b.department as string) ? -1 : 1),
    );
  return heads[0]?.handle ?? null;
}

/** A head gives a task to the first member of its department, or takes it itself. */
function taskAssignee(people: readonly Member[]): string | null {
  const me = people.find((p) => p.you);
  if (!me?.department) return null;
  const member = people.find((p) => !p.you && !p.heads && p.department === me.department);
  return member?.handle ?? me.handle;
}

function workItem(content: string): WorkItem | null {
  const match = WORK_ITEM.exec(content);
  if (!match) return null;
  const [, id, text] = match as unknown as [string, string, string];
  const title = /^(?:Goal|Initiative|Task) "(.*)" \(/.exec(text)?.[1] ?? id;
  return { id, title, text };
}

/** Active colleagues from the org directory in the system message; with `all`, paused ones too. */
export function directory(request: ModelRequest, all = false): Member[] {
  const system = request.messages[0]?.content ?? '';
  const start = system.indexOf('# Organization\n');
  if (start < 0) return [];
  const section = system.slice(start).split('\n\n')[1] ?? '';
  return section.split('\n').flatMap((line) => {
    const match = DIRECTORY_LINE.exec(line);
    if (!match || (match[6] && !all)) return [];
    return [
      {
        handle: match[1] as string,
        role: match[2] as string,
        department: match[4] ?? null,
        heads: Boolean(match[3]),
        you: Boolean(match[5]),
      },
    ];
  });
}

/** The text of a field that runs up to the definition of done, such as "Outcome: …". */
function field(text: string, name: string): string | null {
  const at = text.indexOf(`\n${name}: `);
  const end = text.indexOf('\nDefinition of done:', at);
  if (at < 0 || end < 0) return null;
  return text.slice(at + name.length + 3, end).trim() || null;
}

function definitionOfDone(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf('Definition of done:');
  const items: string[] = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (!line.startsWith('- ')) break;
    items.push(line.slice(2));
  }
  return items.length > 0 ? items : ['It is done'];
}

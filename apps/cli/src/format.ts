import type {
  AgentDetail,
  AgentSummary,
  ChannelInfo,
  CompanyDetail,
  CompanySummary,
  EventRecord,
  MessageInfo,
  OrgProblemInfo,
  WakeSummary,
} from '@directorate/shared';

/** Left-aligned columns separated by two spaces, with an upper-case header row. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const all = [headers.map((h) => h.toUpperCase()), ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((row) => (row[i] ?? '').length)));
  return all
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/** `key  value` lines with the keys padded to one width. */
export function fields(entries: readonly (readonly [string, string])[], indent = '  '): string {
  const width = Math.max(...entries.map(([key]) => key.length));
  return entries.map(([key, value]) => `${indent}${key.padEnd(width)}  ${value}`).join('\n');
}

export function companyRows(companies: readonly CompanySummary[]): string {
  return table(
    ['slug', 'name', 'autonomy', 'offices', 'events'],
    companies.map((c) => [c.slug, c.name, c.autonomy, String(c.offices), String(c.events)]),
  );
}

export function companyCard(company: CompanyDetail): string {
  const offices = company.officeList
    .map((o) => `${o.name} (${o.id})${o.status === 'enrolled' ? '' : ` [${o.status}]`}`)
    .join(', ');
  const lines = [
    `${company.name} (${company.slug})`,
    fields([
      ['id', company.id],
      ['template', company.template ?? '(none)'],
      ['autonomy', company.autonomy],
      ['created', company.createdAt],
      ['events', String(company.events)],
      ['offices', offices],
      ['folder', company.repo.path],
      ['commit', company.repo.head ? company.repo.head.slice(0, 12) : '(not versioned)'],
      ...(company.rejected > 0
        ? ([['rejected', `${company.rejected} ledger entries`]] as const)
        : []),
    ]),
    '',
    'Departments',
    indent(
      table(
        ['id', 'name', 'head', 'sponsor', 'review gate'],
        company.departments.map((d) => [
          d.id,
          d.name,
          d.head,
          d.sponsor,
          d.reviewGate ? 'yes' : 'no',
        ]),
      ),
    ),
    '',
    'Agents',
    indent(agentRows(company.agents)),
  ];
  if (company.orgProblems.length > 0) lines.push('', orgProblems(company.orgProblems));
  return lines.join('\n');
}

export function agentRows(agents: readonly AgentSummary[]): string {
  return table(
    ['handle', 'name', 'tier', 'department', 'reports to', 'status', 'model'],
    agents.map((a) => [
      a.handle,
      a.name,
      String(a.tier),
      a.department ?? '-',
      a.reportsTo,
      a.awake ? `${a.status}, awake` : a.status,
      a.model,
    ]),
  );
}

export function orgProblems(problems: readonly OrgProblemInfo[]): string {
  return ['Problems', ...problems.map((p) => `  ${p.message}`)].join('\n');
}

export function agentCard(agent: AgentDetail): string {
  const lines = [
    `${agent.name} (@${agent.handle})`,
    fields([
      ['id', agent.id],
      ['role', agent.role],
      ['tier', `${agent.tier} (${TIERS[agent.tier]})`],
      ['department', agent.department ?? '-'],
      ['reports to', agent.reportsTo],
      ['status', agent.awake ? `${agent.status}, awake now` : agent.status],
      ['home office', agent.homeOffice],
      ['model', agent.model],
      ['tools', agent.tools.length > 0 ? agent.tools.join(', ') : '(none)'],
      ['skills', agent.skills.length > 0 ? agent.skills.join(', ') : '(none)'],
      ['file', agent.definitionPath ?? '(missing)'],
      [
        'hired',
        `${agent.source === 'template' ? 'from the template' : 'by the Board'} (${agent.hiredBy.slice(0, 12)})`,
      ],
      ['activity', activity(agent.activity)],
    ]),
  ];
  const persona = agent.persona.trim();
  if (persona) lines.push('', indent(persona));
  return lines.join('\n');
}

const TIERS = { 1: 'director', 2: 'department head', 3: 'individual contributor' } as const;

function activity(a: AgentDetail['activity']): string {
  if (a.wakes === 0) return 'never woken';
  const usage = `${count(a.wakes, 'wake')}, ${count(a.modelCalls, 'model call')}, ${count(a.inputTokens + a.outputTokens, 'token')}`;
  const last = a.lastWokeAt ? `; last woke ${minute(a.lastWokeAt)}` : '';
  return `${usage}${last}${a.lastOutcome ? ` (${a.lastOutcome})` : ''}`;
}

/** What a wake did, then the messages it posted. */
export function wakeLines(summary: WakeSummary): string {
  const how =
    summary.outcome === 'failed'
      ? `failed: ${summary.error ?? 'unknown error'}`
      : summary.outcome === 'limit'
        ? `stopped at the ${summary.limit?.replace('_', ' ')} limit`
        : 'done';
  const lines = [
    `@${summary.handle} woke and went back to sleep (${how}): ${count(summary.modelCalls, 'model call')}, ${count(summary.inputTokens + summary.outputTokens, 'token')}, read ${count(summary.read, 'message')}.`,
  ];
  if (summary.posted.length === 0) lines.push('It posted nothing.');
  else lines.push('', messageLines(summary.posted, { channel: true }));
  return lines.join('\n');
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
}

export function channelRows(channels: readonly ChannelInfo[]): string {
  return table(
    ['channel', 'messages', 'last message', 'id'],
    channels.map((c) => [
      c.name,
      String(c.messages),
      c.lastMessageAt ? minute(c.lastMessageAt) : '-',
      c.id,
    ]),
  );
}

/** Messages as aligned lines: id prefix, time, [channel,] author and body. */
export function messageLines(
  messages: readonly MessageInfo[],
  options: { channel?: boolean } = {},
): string {
  const author = Math.max(...messages.map((m) => m.authorName.length));
  const channel = Math.max(...messages.map((m) => m.channelName.length));
  return messages
    .map((m) => {
      const head = [
        m.id.slice(0, MESSAGE_ID_PREFIX),
        minute(m.postedAt),
        ...(options.channel ? [m.channelName.padEnd(channel)] : []),
        m.authorName.padEnd(author),
      ].join('  ');
      const pad = ' '.repeat(head.length + 2);
      const [first, ...rest] = m.body.split('\n');
      return [`${head}  ${first}`, ...rest.map((line) => `${pad}${line}`)].join('\n').trimEnd();
    })
    .join('\n');
}

/** Enough of a message id to reply to it. */
export const MESSAGE_ID_PREFIX = 10;

function minute(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

const PAYLOAD_PREVIEW = 100;

export function eventLine(record: EventRecord): string {
  const { event } = record;
  let payload = JSON.stringify(event.payload);
  if (payload.length > PAYLOAD_PREVIEW) payload = `${payload.slice(0, PAYLOAD_PREVIEW - 1)}…`;
  return [
    String(record.seq).padStart(5),
    new Date(event.ts).toISOString(),
    event.type.padEnd(24),
    event.actor.padEnd(6),
    payload,
  ].join('  ');
}

function indent(text: string, prefix = '  '): string {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

import type { CompanyDetail, CompanySummary, EventRecord } from '@directorate/shared';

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
    indent(
      table(
        ['handle', 'name', 'tier', 'department', 'reports to', 'model'],
        company.agents.map((a) => [
          a.handle,
          a.name,
          String(a.tier),
          a.department ?? '-',
          a.reportsTo,
          a.model,
        ]),
      ),
    ),
  ];
  return lines.join('\n');
}

const PAYLOAD_PREVIEW = 100;

export function eventLine(record: EventRecord): string {
  const { event } = record;
  let payload = JSON.stringify(event.payload);
  if (payload.length > PAYLOAD_PREVIEW) payload = `${payload.slice(0, PAYLOAD_PREVIEW - 1)}…`;
  return [
    String(record.seq).padStart(5),
    new Date(event.ts).toISOString(),
    event.type.padEnd(18),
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

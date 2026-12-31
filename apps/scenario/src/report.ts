import type { SignedEvent } from '@directorate/shared';

export const STEP_IDS = ['wiki', 'experts', 'reuse', 'goal', 'hire'] as const;
export type StepId = (typeof STEP_IDS)[number];

export type StepStatus = 'passed' | 'failed' | 'timed_out' | 'skipped';

/** What a step cost, counted from the entries it added to the ledger. */
export interface Usage {
  wakes: number;
  /** Wakes that ended because the model failed. */
  failedWakes: number;
  /** Wakes that ended at a limit on model calls, tokens or time. */
  limitedWakes: number;
  modelCalls: number;
  /** Model calls the provider retried after a transient failure. */
  retriedCalls: number;
  inputTokens: number;
  outputTokens: number;
  failedToolCalls: number;
  deniedToolCalls: number;
  /** Entries the ledger kept but that had no effect because they were invalid. */
  rejected: number;
}

export interface StepReport {
  id: StepId;
  title: string;
  status: StepStatus;
  /** What happened: the outcome when it passed, or why it did not. */
  detail: string;
  durationMs: number;
  usage: Usage;
}

/** A share of the scenario's questions; `rate` is null when there were none. */
export interface Rate {
  count: number;
  of: number;
  rate: number | null;
}

export interface ScenarioReport {
  scenario: 'v0.1';
  model: string;
  /** Every step passed and both rates are 100%. */
  passed: boolean;
  startedAt: string;
  durationMs: number;
  /** The daemon's home, and the company's folder with its ledger. */
  home: string;
  companyDir: string;
  steps: StepReport[];
  totals: Usage;
  /** Questions asked a second time that were answered from what the company already knew. */
  reuse: Rate;
  /** Questions the wiki answers that were answered citing the page. */
  wikiAnswers: Rate;
}

export function emptyUsage(): Usage {
  return {
    wakes: 0,
    failedWakes: 0,
    limitedWakes: 0,
    modelCalls: 0,
    retriedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    failedToolCalls: 0,
    deniedToolCalls: 0,
    rejected: 0,
  };
}

/** Counts what these entries cost; `rejected` comes from the projection, not the entries. */
export function usageOf(events: readonly SignedEvent[], rejected: number): Usage {
  const usage = emptyUsage();
  usage.rejected = rejected;
  for (const event of events) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    switch (event.type) {
      case 'agent.woke':
        usage.wakes++;
        break;
      case 'agent.slept':
        if (payload.outcome === 'failed') usage.failedWakes++;
        if (payload.outcome === 'limit') usage.limitedWakes++;
        break;
      case 'model.called':
        usage.modelCalls++;
        if (typeof payload.attempts === 'number' && payload.attempts > 1) usage.retriedCalls++;
        usage.inputTokens += Number(payload.inputTokens ?? 0);
        usage.outputTokens += Number(payload.outputTokens ?? 0);
        break;
      case 'tool.called':
        if (payload.ok === false) usage.failedToolCalls++;
        break;
      case 'tool.denied':
        usage.deniedToolCalls++;
        break;
    }
  }
  return usage;
}

export function addUsage(a: Usage, b: Usage): Usage {
  const sum = emptyUsage();
  for (const key of Object.keys(sum) as (keyof Usage)[]) sum[key] = a[key] + b[key];
  return sum;
}

export function rate(count: number, of: number): Rate {
  return { count, of, rate: of === 0 ? null : count / of };
}

const STATUS_LABELS: Record<StepStatus, string> = {
  passed: 'passed',
  failed: 'FAILED',
  timed_out: 'TIMED OUT',
  skipped: 'skipped',
};

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function percent(r: Rate): string {
  return r.rate === null ? 'n/a' : `${r.count}/${r.of} (${Math.round(r.rate * 100)}%)`;
}

/** The report as a table, the steps' outcomes and the measures, for a terminal. */
export function formatReport(report: ScenarioReport): string {
  const header = [
    'Step',
    'Result',
    'Time',
    'Wakes',
    'Model calls',
    'Tokens in',
    'Tokens out',
    'Failed tools',
    'Denied tools',
    'Rejected',
  ];
  const row = (label: string, status: string, ms: number, u: Usage) => [
    label,
    status,
    seconds(ms),
    String(u.wakes),
    String(u.modelCalls),
    String(u.inputTokens),
    String(u.outputTokens),
    String(u.failedToolCalls),
    String(u.deniedToolCalls),
    String(u.rejected),
  ];
  const rows = [
    header,
    ...report.steps.map((s, i) =>
      row(`${i + 1}. ${s.title}`, STATUS_LABELS[s.status], s.durationMs, s.usage),
    ),
    row(
      'Total',
      report.passed ? 'passed' : 'FAILED',
      report.steps.reduce((ms, s) => ms + s.durationMs, 0),
      report.totals,
    ),
  ];
  const widths = header.map((_, c) => Math.max(...rows.map((r) => (r[c] as string).length)));
  const line = (r: string[]) =>
    r
      .map((cell, c) =>
        c < 2 ? cell.padEnd(widths[c] as number) : cell.padStart(widths[c] as number),
      )
      .join('  ')
      .trimEnd();
  const lines = [
    `Scenario ${report.scenario} on ${report.model}`,
    '',
    line(rows[0] as string[]),
    ...rows.slice(1, -1).map(line),
    widths.map((w) => '-'.repeat(w)).join('  '),
    line(rows.at(-1) as string[]),
    '',
    ...report.steps.map((s, i) => `${i + 1}. ${STATUS_LABELS[s.status]}: ${s.detail}`),
    '',
    `Reuse rate: ${percent(report.reuse)}`,
    `Wiki answer rate: ${percent(report.wikiAnswers)}`,
  ];
  const { failedWakes, limitedWakes, retriedCalls } = report.totals;
  if (failedWakes + limitedWakes + retriedCalls > 0) {
    lines.push(
      `Failed wakes: ${failedWakes}, wakes at a limit: ${limitedWakes}, retried model calls: ${retriedCalls}`,
    );
  }
  lines.push(
    '',
    `${report.passed ? 'Passed' : 'Failed'} in ${seconds(report.durationMs)}. The company is in ${report.companyDir}`,
  );
  return `${lines.join('\n')}\n`;
}

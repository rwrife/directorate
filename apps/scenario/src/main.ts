#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createLogger } from '@directorate/daemon';
import { formatReport, seconds } from './report.js';
import { runScenario } from './scenario.js';

const USAGE = `Usage: pnpm scenario [options]

Runs the v0.1 scenario (ADR-0028) on one model and reports every step.

Options:
  --model <provider/model>  The model every agent uses (default: mock/scripted)
  --config <file>           A config.yaml declaring the model's provider
  --home <dir>              The daemon's home (default: a new temporary folder)
  --report <file>           Also write the JSON report here
  --step-timeout <seconds>  Most time a step may take (default: 600)
  --wake-seconds <seconds>  Most time one wake may take (default: the template's, 120);
                            raise it for a slow model, such as one on a CPU
  --active-agents <n>       Agents awake at once (default: the template's, 4)
  --verbose                 Print the daemon's log
  -h, --help                Show this help
`;

async function main(): Promise<number> {
  let values: ReturnType<typeof parse>;
  try {
    values = parse();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const timeout = Number(values['step-timeout'] ?? 600);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    process.stderr.write('--step-timeout must be a positive number of seconds\n');
    return 2;
  }
  const counts: { wakeSeconds?: number; activeAgents?: number } = {};
  for (const [flag, key] of [
    ['wake-seconds', 'wakeSeconds'],
    ['active-agents', 'activeAgents'],
  ] as const) {
    const value = values[flag];
    if (value === undefined) continue;
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      process.stderr.write(`--${flag} must be a positive whole number\n`);
      return 2;
    }
    counts[key] = n;
  }
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const model = values.model ?? 'mock/scripted';
  process.stdout.write(`Running the scenario on ${model}\n`);
  const report = await runScenario({
    model,
    ...(values.config ? { config: await readFile(values.config, 'utf8') } : {}),
    ...(values.home ? { home: resolve(values.home) } : {}),
    stepTimeoutMs: timeout * 1000,
    ...counts,
    ...(values.verbose
      ? { logger: createLogger({ write: (line) => process.stderr.write(`${line}\n`) }) }
      : {}),
    signal: controller.signal,
    onStep: (step, index) =>
      process.stdout.write(
        `  ${index + 1}. ${step.title}: ${step.status.replace('_', ' ')} (${seconds(step.durationMs)})\n`,
      ),
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(join(report.home, 'report.json'), json);
  if (values.report) await writeFile(values.report, json);
  process.stdout.write(`\n${formatReport(report)}`);
  return report.passed ? 0 : 1;
}

function parse() {
  return parseArgs({
    options: {
      model: { type: 'string' },
      config: { type: 'string' },
      home: { type: 'string' },
      report: { type: 'string' },
      'step-timeout': { type: 'string' },
      'wake-seconds': { type: 'string' },
      'active-agents': { type: 'string' },
      verbose: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  }).values;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`scenario: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);

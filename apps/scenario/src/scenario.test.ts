import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { silentLogger } from '@directorate/daemon';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatReport } from './report.js';
import { runScenario } from './scenario.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'directorate-scenario-test-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const fast = { git: false, settleMs: 300, pollMs: 10, logger: silentLogger } as const;

describe('the v0.1 scenario', () => {
  it('passes on the demo model, with every question reused', async () => {
    const report = await runScenario({ model: 'mock/scripted', home, ...fast });

    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['wiki', 'passed'],
      ['experts', 'passed'],
      ['reuse', 'passed'],
      ['goal', 'passed'],
      ['hire', 'passed'],
    ]);
    expect(report).toMatchObject({
      scenario: 'v0.1',
      model: 'mock/scripted',
      passed: true,
      home,
      reuse: { count: 1, of: 1, rate: 1 },
      wikiAnswers: { count: 1, of: 1, rate: 1 },
    });
    const [wiki, experts, reuse, goal, hire] = report.steps;
    expect(wiki?.detail).toMatch(/^@eng-head cited pag_/);
    expect(experts?.detail).toMatch(/^@eng-head asked experts \(qst_\w+\)/);
    expect(reuse?.detail).toMatch(/^@qa-head cited qst_\w+ without asking again$/);
    expect(goal?.detail).toBe('1 initiative and 1 task done, audited by @ceo; closed on sign-off');
    expect(hire?.detail).toBe(
      '@cto proposed @software-engineer-2, @ciso approved, then the Board; @software-engineer-2 joined',
    );
    // The demo model's wakes, as in the daemon's offline tests: the asker wakes again for the
    // answer, and the hire to introduce itself. It makes no mistakes.
    expect(report.steps.map((s) => s.usage.wakes)).toEqual([1, 3, 1, 7, 4]);
    expect(report.totals).toMatchObject({
      wakes: 16,
      failedWakes: 0,
      limitedWakes: 0,
      failedToolCalls: 0,
      deniedToolCalls: 0,
      rejected: 0,
    });
    expect(report.totals.modelCalls).toBeGreaterThan(report.totals.wakes);
    const table = formatReport(report);
    expect(table).toContain('Reuse rate: 1/1 (100%)');
    expect(table).toContain('Wiki answer rate: 1/1 (100%)');
    expect(table).toMatch(/^Total +passed/m);
  }, 60_000);

  it('stops at a step that runs out of wakes, and skips the rest', async () => {
    const report = await runScenario({
      model: 'mock/scripted',
      home,
      ...fast,
      wakeLimits: { experts: 1 },
      wakeSeconds: 900,
      activeAgents: 1,
    });

    expect(report.steps.map((s) => [s.id, s.status])).toEqual([
      ['wiki', 'passed'],
      ['experts', 'failed'],
      ['reuse', 'skipped'],
      ['goal', 'skipped'],
      ['hire', 'skipped'],
    ]);
    expect(report.steps[1]?.detail).toMatch(
      /^Went over 1 wake waiting for a question to be answered/,
    );
    expect(report.steps[2]?.detail).toBe(
      'Step 2 did not finish, so its agents may still be working',
    );
    expect(report).toMatchObject({ passed: false, reuse: { count: 0, of: 0, rate: null } });
    expect(formatReport(report)).toContain('Reuse rate: n/a');
    // The company started with the runtime settings asked for.
    const config = await readFile(join(report.companyDir, 'company.yaml'), 'utf8');
    expect(config).toMatch(/max_active_agents: 1\n/);
    expect(config).toMatch(/runtime:\n {2}max_seconds_per_wake: 900\n/);
  }, 60_000);

  it('stops before the first step when the model does not answer', async () => {
    // Like a retired service: every request gets a plain-text OK.
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('OK\r\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const config = `schema: 1\nproviders:\n  gone:\n    kind: openai-compatible\n    base_url: http://127.0.0.1:${port}/v1\n`;
      await expect(
        runScenario({ model: 'gone/some-model', config, home, ...fast }),
      ).rejects.toThrow(
        "gone/some-model did not answer: The server answered with something not JSON (HTTP 200, text/plain): OK; check the provider's base_url",
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

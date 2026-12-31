#!/usr/bin/env node
// Installs a packed `directorate` tarball into a clean prefix and checks that it works: the daemon
// starts, a company is created from the bundled templates, a second office on this machine joins it
// and syncs a message back, and both daemons stop.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tarball = process.argv[2];
if (!tarball) {
  process.stderr.write('Usage: node scripts/smoke.mjs <directorate-x.y.z.tgz>\n');
  process.exit(2);
}

const version = /directorate-(.+)\.tgz$/.exec(tarball)?.[1];
if (!version) throw new Error(`Expected a directorate-<version>.tgz, not ${tarball}`);
const prefix = await mkdtemp(join(tmpdir(), 'directorate-smoke-'));
const home = join(prefix, 'home');
const laptop = join(prefix, 'laptop');
const run = (command) => {
  process.stdout.write(`$ ${command}\n`);
  const output = execSync(command, { encoding: 'utf8', cwd: prefix });
  process.stdout.write(output);
  return output;
};
const bin =
  process.platform === 'win32'
    ? join(prefix, 'directorate.cmd')
    : join(prefix, 'bin', 'directorate');
const directorate = (args, at = home) => run(`"${bin}" --home "${at}" ${args}`);
const expect = (output, text) => {
  if (!output.includes(text))
    throw new Error(`Expected the output to include ${JSON.stringify(text)}`);
};

// Each office serves its company's other offices on a port of its own.
for (const dir of [home, laptop]) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'config.yaml'), 'schema: 1\nmesh:\n  listen: 127.0.0.1:0\n');
}

const started = new Set();
try {
  // As the README says to install: better-sqlite3 ships prebuilt binaries, but npm would still run
  // its native build, which needs a C++ toolchain.
  run(
    `npm install --global --ignore-scripts --no-audit --no-fund --prefix "${prefix}" "${resolve(tarball)}"`,
  );
  expect(run(`"${bin}" --version`), version);
  expect(directorate('daemon start --detach --port 0 --office-name Desk'), 'Daemon started');
  started.add(home);
  expect(directorate('company create "Smoke Test"'), 'smoke-test');
  expect(directorate('agent list smoke-test'), 'eng-head');

  expect(
    directorate('daemon start --detach --port 0 --office-name Laptop', laptop),
    'Daemon started',
  );
  started.add(laptop);
  // With --board, the laptop can act for the Board too, as posting the message below does.
  const { code } = JSON.parse(directorate('office invite smoke-test --board --json'));
  expect(directorate(`office join ${code}`, laptop), 'It can act for the Board.');
  directorate('message post smoke-test "#company" "Hello from the laptop"', laptop);
  directorate('office sync smoke-test', laptop);
  expect(directorate('messages smoke-test "#company"'), 'Hello from the laptop');
  expect(directorate('office list smoke-test'), 'Laptop');

  for (const at of [laptop, home]) {
    directorate('daemon stop', at);
    started.delete(at);
  }
  process.stdout.write('The package works.\n');
} catch (error) {
  for (const at of [home, laptop]) {
    const log = join(at, 'daemon.log');
    if (existsSync(log)) process.stderr.write(`${log}:\n${readFileSync(log, 'utf8')}\n`);
  }
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  for (const at of started) {
    try {
      directorate('daemon stop', at);
    } catch {}
  }
  await rm(prefix, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

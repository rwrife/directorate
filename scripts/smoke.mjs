#!/usr/bin/env node
// Installs a packed `directorate` tarball into a clean prefix and checks that it works: the daemon
// starts, a company is created from the bundled templates, and the daemon stops.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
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
const directorate = (args) => run(`"${bin}" --home "${home}" ${args}`);
const expect = (output, text) => {
  if (!output.includes(text))
    throw new Error(`Expected the output to include ${JSON.stringify(text)}`);
};

let started = false;
try {
  // As the README says to install: better-sqlite3 ships prebuilt binaries, but npm would still run
  // its native build, which needs a C++ toolchain.
  run(
    `npm install --global --ignore-scripts --no-audit --no-fund --prefix "${prefix}" "${resolve(tarball)}"`,
  );
  expect(run(`"${bin}" --version`), version);
  expect(directorate('daemon start --detach --port 0'), 'Daemon started');
  started = true;
  expect(directorate('company create "Smoke Test"'), 'smoke-test');
  expect(directorate('agent list smoke-test'), 'eng-head');
  directorate('daemon stop');
  started = false;
  process.stdout.write('The package works.\n');
} catch (error) {
  const log = join(home, 'daemon.log');
  if (existsSync(log)) process.stderr.write(`daemon.log:\n${readFileSync(log, 'utf8')}\n`);
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (started) {
    try {
      directorate('daemon stop');
    } catch {}
  }
  await rm(prefix, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

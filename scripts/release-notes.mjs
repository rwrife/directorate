#!/usr/bin/env node
// Prints the release notes for a tag (`v0.1.0`): that version's section of CHANGELOG.md, which
// follows Keep a Changelog (`## [0.1.0] - 2027-01-15`). Fails if there is none.

import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const version = tag.replace(/^v/, '');
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const lines = changelog.split(/\r?\n/);
const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
if (!version || start === -1) {
  process.stderr.write(`CHANGELOG.md has no section for ${version || '(no version given)'}\n`);
  process.exit(1);
}
const end = lines.findIndex((line, i) => i > start && /^## /.test(line));
const notes = lines
  .slice(start + 1, end === -1 ? undefined : end)
  .filter((line) => !/^\[[^\]]+\]: /.test(line))
  .join('\n')
  .trim();
process.stdout.write(`${notes}\n`);

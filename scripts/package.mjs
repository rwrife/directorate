#!/usr/bin/env node
// Builds the `directorate` package (ADR-0028) from the built workspace (`pnpm build` first): one
// bundle of the CLI and the daemon with every workspace package inlined, the templates beside it,
// and the third-party dependencies left as dependencies. Packs it into `release/`.

import { execSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const root = fileURLToPath(new URL('..', import.meta.url));
const release = join(root, 'release');
const out = join(release, 'directorate');

const readJson = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'));

/** The workspace packages in the bundle: every library, and the CLI. The scenario is not shipped. */
const workspaces = [
  ...(await readdir(join(root, 'packages'))).map((name) => `packages/${name}`),
  'apps/cli',
];

/** Third-party dependencies of the bundled packages, which must agree on each range. */
const dependencies = {};
for (const dir of workspaces) {
  const manifest = await readJson(`${dir}/package.json`);
  for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
    if (range.startsWith('workspace:')) continue;
    if (dependencies[name] && dependencies[name] !== range) {
      throw new Error(`${dir} wants ${name}@${range}, another package ${dependencies[name]}`);
    }
    dependencies[name] = range;
  }
}
const external = Object.keys(dependencies);

const cli = await readJson('apps/cli/package.json');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const bundle = await rolldown({
  input: {
    directorate: join(root, 'apps/cli/dist/main.js'),
    directoratd: join(root, 'packages/daemon/dist/main.js'),
  },
  platform: 'node',
  external: (id) => external.some((name) => id === name || id.startsWith(`${name}/`)),
});
// One flat folder: the bundle finds `../package.json`, `../templates/` and `./directoratd.js`.
await bundle.write({
  dir: join(out, 'dist'),
  format: 'esm',
  entryFileNames: '[name].js',
  chunkFileNames: '[name]-[hash].js',
});
await bundle.close();

await cp(join(root, 'templates'), join(out, 'templates'), { recursive: true });
await cp(join(root, 'README.md'), join(out, 'README.md'));
await cp(join(root, 'LICENSE'), join(out, 'LICENSE'));
const manifest = {
  name: 'directorate',
  version: cli.version,
  description:
    'A local-first platform where AI agents work like a company: departments, directors, shared knowledge and governance.',
  license: 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/rwrife/directorate.git' },
  homepage: 'https://github.com/rwrife/directorate#readme',
  type: 'module',
  bin: { directorate: 'dist/directorate.js', directoratd: 'dist/directoratd.js' },
  files: ['dist', 'templates'],
  engines: { node: '>=24' },
  dependencies: Object.fromEntries(
    Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)),
  ),
};
await writeFile(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const packed = execSync('npm pack --pack-destination ..', { cwd: out, encoding: 'utf8' })
  .trim()
  .split('\n')
  .at(-1);
process.stdout.write(`${join(release, packed)}\n`);

import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packagesDir = fileURLToPath(new URL('./packages/', import.meta.url));

// Tests import workspace packages (and their `/testing` helpers) from source, so no build is
// needed before running them.
const alias = readdirSync(packagesDir)
  .filter((name) => existsSync(`${packagesDir}${name}/src/index.ts`))
  .flatMap((name) => [
    {
      find: new RegExp(`^@directorate/${name}/testing$`),
      replacement: `${packagesDir}${name}/src/testing/index.ts`,
    },
    {
      find: new RegExp(`^@directorate/${name}$`),
      replacement: `${packagesDir}${name}/src/index.ts`,
    },
  ]);

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
    environment: 'node',
    // Integration tests run a real daemon and spawn git, which is slow on Windows CI runners.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});

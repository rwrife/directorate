import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { OFFICE_TOOLS, type OfficeCapabilities } from '@directorate/shared';

/** What this office says it can do (ADR-0031). */
export function officeCapabilities(input: {
  providers: readonly string[];
  tools: readonly string[];
  labels: Readonly<Record<string, string>>;
}): OfficeCapabilities {
  return {
    os: process.platform,
    arch: process.arch,
    providers: [...new Set(input.providers)].sort(),
    tools: [...input.tools],
    labels: Object.fromEntries(Object.entries(input.labels).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/** Programs some systems install under another name. */
const ALIASES: Readonly<Record<string, readonly string[]>> = { python: ['python3', 'python'] };

const detected = new Map<string, Promise<string[]>>();

/**
 * Which of `OFFICE_TOOLS` are on the `PATH`, in that order. It looks once per `PATH`, so a tool
 * installed later counts from the next start.
 */
export function detectTools(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const key = `${env.PATH ?? env.Path ?? ''}\0${env.PATHEXT ?? ''}`;
  let tools = detected.get(key);
  if (!tools) {
    tools = scan(env);
    detected.set(key, tools);
  }
  return tools;
}

async function scan(env: NodeJS.ProcessEnv): Promise<string[]> {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter((dir) => dir !== '');
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((ext) => ext !== '')
      : [''];
  const found = await Promise.all(
    OFFICE_TOOLS.map((tool) => {
      const names = ALIASES[tool] ?? [tool];
      return anyExecutable(
        dirs.flatMap((dir) =>
          names.flatMap((name) =>
            extensions.map((ext) => join(dir, `${name}${ext.toLowerCase()}`)),
          ),
        ),
      );
    }),
  );
  return OFFICE_TOOLS.filter((_, i) => found[i]);
}

async function anyExecutable(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return true;
    } catch {
      // Not here.
    }
  }
  return false;
}

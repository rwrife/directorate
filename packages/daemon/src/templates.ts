import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HANDLE_REGEX,
  parseYaml,
  type TemplateSummary,
  templateManifestSchema,
  validate,
} from '@directorate/shared';

/**
 * The templates shipped with the `directorate` package, in `templates/` beside its `dist/` bundle,
 * else the repository's `templates/` folder, found relative to this file in `src/` or `dist/`.
 */
export const DEFAULT_TEMPLATES_DIR = defaultTemplatesDir();

function defaultTemplatesDir(): string {
  const packaged = fileURLToPath(new URL('../templates/', import.meta.url));
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(new URL('../../../templates/', import.meta.url));
}

/** Reads every file under a directory as text, keyed by POSIX-style relative path, with LF line endings. */
export async function readTree(
  dir: string,
  skip: (relativePath: string) => boolean = () => false,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const path = relative(dir, full).split(sep).join('/');
      if (skip(path)) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile())
        files.set(path, (await readFile(full, 'utf8')).replace(/\r\n/g, '\n'));
    }
  };
  await walk(dir);
  return files;
}

export class TemplateLibrary {
  constructor(readonly dir: string = DEFAULT_TEMPLATES_DIR) {}

  async list(): Promise<TemplateSummary[]> {
    const summaries: TemplateSummary[] = [];
    let entries: string[];
    try {
      entries = (await readdir(this.dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
    for (const id of entries.sort()) {
      const manifest = await this.#manifest(id);
      if (manifest) summaries.push(manifest);
    }
    return summaries;
  }

  /** The template's files, or undefined if there is no such template. */
  async files(id: string): Promise<Map<string, string> | undefined> {
    if (!HANDLE_REGEX.test(id) || !(await this.#manifest(id))) return undefined;
    return readTree(join(this.dir, id));
  }

  async #manifest(id: string): Promise<TemplateSummary | undefined> {
    if (!HANDLE_REGEX.test(id)) return undefined;
    let text: string;
    try {
      text = await readFile(join(this.dir, id, 'template.yaml'), 'utf8');
    } catch {
      return undefined;
    }
    const yaml = parseYaml(text);
    if (!yaml.ok) return undefined;
    const manifest = validate(templateManifestSchema, yaml.value);
    if (!manifest.ok || manifest.value.id !== id) return undefined;
    const { name, version, description } = manifest.value;
    return { id, name, version, description };
  }
}

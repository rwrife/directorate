import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  type BoxKeys,
  type Clock,
  COMPANY_KEY_BYTES,
  type CompanyKey,
  exportBoxKeys,
  exportPrivateKey,
  generateBoxKeys,
  generateCompanyKey,
  generateOfficeKeys,
  importBoxKeys,
  importPrivateKey,
  type OfficeKeys,
} from '@directorate/core';
import { MESH_PROTOCOL, type OfficeInfo } from '@directorate/shared';
import type { HomePaths } from './paths.js';

export interface Office {
  readonly keys: OfficeKeys;
  /**
   * The key this machine signs the Board's entries with. It has authority in a company only once
   * the company enrolls it, at founding or with `board grant` (ADR-0030).
   */
  readonly boardKeys: OfficeKeys;
  /** The key other offices seal their requests to, served signed by the mesh listener (ADR-0030). */
  readonly boxKeys: BoxKeys;
  readonly name: string;
  readonly createdAt: string;
  /**
   * The Directorate protocol this office speaks in its companies' ledgers (ADR-0030): what it
   * advertises, and what it compares a company's protocol floor with. `MESH_PROTOCOL`, unless a test
   * stands in for an office that was upgraded or rolled back.
   */
  readonly protocol: number;
  /** Where the key of each company this office belongs to is kept (ADR-0029). */
  readonly companyKeysDir: string;
}

export function officeInfo(office: Office): OfficeInfo {
  return { id: office.keys.officeId, name: office.name, publicKey: office.keys.publicKey };
}

/**
 * Loads this machine's office identity, creating it on first run (docs/MESH.md section 5). The
 * private key is kept in a file readable only by the user; OS keychain storage comes later.
 */
export async function loadOrCreateOffice(
  paths: HomePaths,
  options: { name?: string; clock: Clock; protocol?: number },
): Promise<Office> {
  const protocol = options.protocol ?? MESH_PROTOCOL;
  const existing = await readIfExists(paths.officeKey);
  if (existing !== undefined) {
    const keys = importPrivateKey(existing.trim());
    const info = JSON.parse((await readIfExists(paths.officeInfo)) ?? '{}') as Partial<
      OfficeInfo & Office
    >;
    if (info.id !== undefined && info.id !== keys.officeId) {
      throw new Error(
        `${paths.officeInfo} describes ${info.id}, but the key belongs to ${keys.officeId}`,
      );
    }
    return {
      keys,
      boardKeys: await loadOrCreateBoardKeys(paths),
      boxKeys: await loadOrCreateBoxKeys(paths),
      name: info.name ?? defaultName(),
      createdAt: info.createdAt ?? new Date(0).toISOString(),
      protocol,
      companyKeysDir: paths.companyKeysDir,
    };
  }

  await mkdir(paths.officeDir, { recursive: true, mode: 0o700 });
  const keys = generateOfficeKeys();
  const office: Office = {
    keys,
    boardKeys: await loadOrCreateBoardKeys(paths),
    boxKeys: await loadOrCreateBoxKeys(paths),
    name: (options.name ?? defaultName()).trim().slice(0, 120) || 'office',
    createdAt: new Date(options.clock.now()).toISOString(),
    protocol,
    companyKeysDir: paths.companyKeysDir,
  };
  // `wx` fails if another process created the key first, rather than overwriting it.
  await writeFile(paths.officeKey, `${exportPrivateKey(keys)}\n`, { mode: 0o600, flag: 'wx' });
  await writeFile(
    paths.officeInfo,
    `${JSON.stringify({ ...officeInfo(office), createdAt: office.createdAt }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return office;
}

/** The Board key, made on first run, or by the first daemon after an upgrade that added it. */
function loadOrCreateBoardKeys(paths: HomePaths): Promise<OfficeKeys> {
  return loadOrCreateKey(paths, paths.boardKey, {
    generate: generateOfficeKeys,
    export: exportPrivateKey,
    import: importPrivateKey,
  });
}

/** The box key, made on first run, or by the first daemon after an upgrade that added it. */
function loadOrCreateBoxKeys(paths: HomePaths): Promise<BoxKeys> {
  return loadOrCreateKey(paths, paths.boxKey, {
    generate: generateBoxKeys,
    export: exportBoxKeys,
    import: importBoxKeys,
  });
}

async function loadOrCreateKey<K>(
  paths: HomePaths,
  path: string,
  kind: { generate: () => K; export: (keys: K) => string; import: (text: string) => K },
): Promise<K> {
  const existing = await readIfExists(path);
  if (existing !== undefined) return kind.import(existing.trim());
  await mkdir(paths.officeDir, { recursive: true, mode: 0o700 });
  const keys = kind.generate();
  try {
    // `wx` fails if another process created the key first, rather than overwriting it.
    await writeFile(path, `${kind.export(keys)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return kind.import(((await readIfExists(path)) ?? '').trim());
  }
  return keys;
}

/** A company's key as this office keeps it, or undefined if it has none (ADR-0029). */
export async function readCompanyKey(
  office: Office,
  company: string,
): Promise<CompanyKey | undefined> {
  const path = companyKeyPath(office, company);
  const text = await readIfExists(path);
  return text === undefined ? undefined : parseCompanyKey(text, path);
}

/**
 * Makes the key of a company this office founded, readable only by the user, unless it has one.
 * An office that joins a company is given its key instead.
 */
export async function createCompanyKey(office: Office, company: string): Promise<CompanyKey> {
  const existing = await readCompanyKey(office, company);
  if (existing) return existing;
  await mkdir(office.companyKeysDir, { recursive: true, mode: 0o700 });
  const key = generateCompanyKey();
  try {
    await writeFile(companyKeyPath(office, company), keyText(key), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return (await readCompanyKey(office, company)) as CompanyKey;
  }
  return key;
}

/** Keeps the key of a company this office joined, replacing any it had (ADR-0029). */
export async function saveCompanyKey(
  office: Office,
  company: string,
  key: CompanyKey,
): Promise<void> {
  await mkdir(office.companyKeysDir, { recursive: true, mode: 0o700 });
  const path = companyKeyPath(office, company);
  await writeFile(`${path}.tmp`, keyText(key), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export async function removeCompanyKey(office: Office, company: string): Promise<void> {
  await rm(companyKeyPath(office, company), { force: true });
}

function keyText(key: CompanyKey): string {
  return `${JSON.stringify({ epoch: key.epoch, secret: Buffer.from(key.secret).toString('base64url') })}\n`;
}

function companyKeyPath(office: Office, company: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(company)) throw new Error(`"${company}" is not a company id`);
  return join(office.companyKeysDir, `${company}.key`);
}

function parseCompanyKey(text: string, path: string): CompanyKey {
  try {
    const value = JSON.parse(text) as { epoch?: unknown; secret?: unknown };
    const secret = typeof value.secret === 'string' ? Buffer.from(value.secret, 'base64url') : null;
    if (
      typeof value.epoch === 'number' &&
      Number.isInteger(value.epoch) &&
      value.epoch >= 1 &&
      secret?.length === COMPANY_KEY_BYTES
    ) {
      return { epoch: value.epoch, secret: new Uint8Array(secret) };
    }
  } catch {}
  throw new Error(`${path} is not a company key`);
}

function defaultName(): string {
  return hostname() || 'office';
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import {
  canonicalJson,
  meshOfficeInfoSchema,
  RELAY_BUNDLE_MAX,
  RELAY_BUNDLE_REGEX,
  RELAY_FORMAT,
  RELAY_OFFICE_FILE,
  RELAY_STATE_FILE,
  type RelaySealed,
  relayBundleSchema,
  relaySealedSchema,
  relayStateSchema,
  type SignedEvent,
} from '@directorate/shared';
import type { OfficeRecord } from './company.js';
import { compareEventOrder } from './events.js';
import { type OfficeKeys, signBytes, verifyBytes } from './keys.js';
import type { Ledger } from './ledger.js';
import { type BoxKeys, meshOfficeInfo, sharedSecret, verifiedBoxKey } from './mesh-message.js';
import {
  entriesBeyond,
  type Frontier,
  type FrontierHead,
  type SyncRejection,
  toFrontier,
} from './sync.js';

/**
 * The git relay (ADR-0034): offices that never reach each other sync through a repository they
 * can all reach. Each office pushes to a ref of its own its `office.json`, its frontier, and
 * bundles of the entries other offices lack, sealed to the box keys of the offices it knows to be
 * enrolled, not the company key, so revoking an office needs no key rotation. Readers open what is
 * sealed to them and hand the entries to the ledger, which checks them as it checks any others.
 */

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SIGNED_PREFIX = Buffer.from(`directorate relay v${RELAY_FORMAT}\n`);

/** An office a file is sealed to, and its box key. */
export interface RelayRecipient {
  readonly office: string;
  readonly boxKey: string;
}

/** Seals a payload to each recipient's box key and signs it as this office. Returns the file's text. */
export function sealRelayFile(input: {
  readonly company: string;
  readonly name: string;
  readonly payload: unknown;
  readonly recipients: readonly RelayRecipient[];
  readonly keys: OfficeKeys;
}): string {
  const { company, name, keys } = input;
  const recipients = new Map(input.recipients.map((r) => [r.office, r.boxKey]));
  if (recipients.size === 0) throw new Error('A file is sealed to at least one office');
  const fresh = generateKeyPairSync('x25519');
  const box = fresh.publicKey.export({ format: 'jwk' }).x as string;
  const content = randomBytes(KEY_BYTES);
  const wrapped = [...recipients]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([to, boxKey]) => {
      const secret = sharedSecret(fresh.privateKey, boxKey);
      if (!secret) throw new Error(`The box key of ${to} is not a usable X25519 key`);
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(
        'aes-256-gcm',
        wrapKey(secret, company, keys.officeId, name, to, box),
        nonce,
      );
      const key = Buffer.concat([
        nonce,
        cipher.update(content),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return { to, key: key.toString('base64url') };
    });
  const header = {
    v: RELAY_FORMAT as typeof RELAY_FORMAT,
    company,
    office: keys.officeId,
    name,
    box,
    keys: wrapped,
  };
  const aad = Buffer.from(canonicalJson(header));
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', content, nonce);
  cipher.setAAD(aad);
  const plain = Buffer.from(JSON.stringify(input.payload) ?? 'null');
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString(
    'base64url',
  );
  const nonceText = nonce.toString('base64url');
  const file: RelaySealed = {
    ...header,
    nonce: nonceText,
    body,
    sig: signBytes(keys, signed(aad, nonceText, body)),
  };
  return JSON.stringify(file);
}

/**
 * Why a file did not open: it is malformed; it is not sealed to this office; its office is not one
 * this office knows to be enrolled; or it is forged, tampered with or moved.
 */
export type RelayOpenFailure = 'malformed' | 'not-sealed' | 'unknown-office' | 'forged';

export type RelayOpenResult =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly failure: RelayOpenFailure; readonly reason: string };

export interface RelayOpenContext {
  readonly company: string;
  /** The office whose ref holds the file, and the file's name there. */
  readonly office: string;
  readonly name: string;
  /** This office, and its box keys. */
  readonly self: string;
  readonly box: BoxKeys;
  /** The office key of an enrolled office; undefined for any other. */
  readonly publicKeyFor: (office: string) => string | undefined;
}

/**
 * Checks a file from the relay and opens it: it must be sealed by the office whose ref holds it,
 * under its name there, for this company; that office must be enrolled and its signature hold;
 * and it must be sealed to this office's box key.
 */
export function openRelayFile(text: string, context: RelayOpenContext): RelayOpenResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return failed('malformed', 'The file is not JSON');
  }
  const parsed = relaySealedSchema.safeParse(json);
  if (!parsed.success) return failed('malformed', 'The file is malformed');
  const { nonce, body, sig, ...header } = parsed.data;
  if (header.company !== context.company) {
    return failed('malformed', 'The file is for another company');
  }
  if (header.office !== context.office || header.name !== context.name) {
    return failed('forged', 'The file was sealed for another place on the relay');
  }
  const publicKey = context.publicKeyFor(header.office);
  if (!publicKey) return failed('unknown-office', `${header.office} is not an enrolled office`);
  const aad = Buffer.from(canonicalJson(header));
  if (!verifyBytes(publicKey, signed(aad, nonce, body), sig)) {
    return failed('forged', `The signature of ${header.office} does not hold`);
  }
  const mine = header.keys.find((k) => k.to === context.self);
  if (!mine) return failed('not-sealed', 'The file is not sealed to this office');
  const secret = sharedSecret(context.box.privateKey, header.box);
  if (!secret) return failed('forged', 'The file is not sealed with a usable key');
  let content: Buffer;
  try {
    const wrapped = Buffer.from(mine.key, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      wrapKey(secret, header.company, header.office, header.name, context.self, header.box),
      wrapped.subarray(0, NONCE_BYTES),
    );
    decipher.setAuthTag(wrapped.subarray(wrapped.length - TAG_BYTES));
    content = Buffer.concat([
      decipher.update(wrapped.subarray(NONCE_BYTES, wrapped.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    // Signed by its office, so sealed to another box key this office had, not forged.
    return failed('not-sealed', "The file is not sealed to this office's box key");
  }
  const sealed = Buffer.from(body, 'base64url');
  let plain: Buffer;
  try {
    if (content.length !== KEY_BYTES || sealed.length < TAG_BYTES) throw new Error('truncated');
    const decipher = createDecipheriv('aes-256-gcm', content, Buffer.from(nonce, 'base64url'));
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    plain = Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()]);
  } catch {
    return failed('forged', 'The file does not open with its content key');
  }
  try {
    return { ok: true, payload: JSON.parse(plain.toString('utf8')) };
  } catch {
    return failed('forged', 'The file does not hold JSON');
  }
}

/** The box key an `office.json` names, if it is that office's and its office key signed it. */
export function relayBoxKey(text: string, office: string, publicKey: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const info = meshOfficeInfoSchema.safeParse(json);
  if (!info.success || info.data.office !== office) return null;
  return verifiedBoxKey(info.data, publicKey);
}

/**
 * A bundle's name: when it was made, and a hash of its entries and a random salt, so two devices
 * with one office's keys never pick the same name.
 */
export function relayBundleName(now: number, entries: readonly SignedEvent[]): string {
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${entry.id}\n`);
  hash.update(randomBytes(16));
  const time = String(Math.min(Math.max(0, Math.floor(now)), 9_999_999_999_999)).padStart(13, '0');
  return `bundles/${time}-${hash.digest('base64url').slice(0, 22)}.sealed`;
}

/** When a bundle was made, by its name. */
export function relayBundleTime(name: string): number | null {
  return RELAY_BUNDLE_REGEX.test(name) ? Number(name.slice(8, 21)) : null;
}

/**
 * The relay as one office sees it: a transport port, which the daemon implements with git and
 * tests in memory. Each office writes only its own ref.
 */
export interface RelayStore {
  /** Fetches the relay, and lists the files on each office's ref, by office id. */
  fetch(): Promise<ReadonlyMap<string, readonly string[]>>;
  /** A file on an office's ref as of the last fetch; null if it is not there. */
  read(office: string, name: string): Promise<string | null>;
  /**
   * Adds files to this office's ref, replacing those with the same names, and pushes it. Files
   * named in `drop` are removed, and the ref rewritten so they are no longer reachable from it
   * (ADR-0035).
   */
  push(
    files: ReadonlyMap<string, string>,
    options?: { readonly drop?: readonly string[] },
  ): Promise<void>;
}

/** Bundles on its own ref an office can drop before a round compacts it (ADR-0035). */
export const RELAY_COMPACT_MIN = 16;

/** What a bundle an office pushed holds: the highest sequence number from each office, and how many. */
export interface RelayBundleSummary {
  heads: Record<string, number>;
  entries: number;
}

/** What an office remembers between rounds with a relay. Plain data, kept by the caller. */
export interface RelayMemory {
  /** Bundles it has taken, or skipped for good, by the office whose ref holds them. */
  taken: Record<string, string[]>;
  /**
   * By office: a hash of the state file of theirs it last pushed for, and its own frontier then,
   * which that office will hold once it takes what was pushed.
   */
  sent: Record<string, { state: string; heads: Frontier }>;
  /** A hash of the state it last pushed: its frontier and who it sealed it to. */
  state: string | null;
  /** The `office.json` it last pushed. */
  info: string | null;
  /** What each bundle on its own ref holds, by name, so it knows which it can drop (ADR-0035). */
  bundles: Record<string, RelayBundleSummary>;
}

export function emptyRelayMemory(): RelayMemory {
  return { taken: {}, sent: {}, state: null, info: null, bundles: {} };
}

/** The offices this office knows: each one's office key and status. */
export type RelayRoster = Readonly<Record<string, Pick<OfficeRecord, 'publicKey' | 'status'>>>;

export interface RelayRoundOptions {
  readonly ledger: Ledger;
  readonly keys: OfficeKeys;
  readonly box: BoxKeys;
  readonly store: RelayStore;
  /** Updated in place as the round goes, so a round that fails part way keeps what it did. */
  readonly memory: RelayMemory;
  /** The company's offices as this office knows them now; read again as entries arrive. */
  readonly offices: () => RelayRoster;
  /** Settles once `offices` reflects every entry in the ledger. */
  readonly idle?: () => Promise<void>;
  /** Box keys of other offices, checked against their office keys; the round adds those it reads. */
  readonly boxKeys: Map<string, string>;
  readonly now: number;
  /** Entries per bundle. Default 1,000. */
  readonly bundleSize?: number;
  /** Bundles on its own ref it can drop before it compacts the ref. Default 16. */
  readonly compactAt?: number;
}

/** A file the round skipped for good. */
export interface RelaySkip {
  readonly office: string;
  readonly name: string;
  readonly reason: string;
  /** Whether it may be forged or tampered with. */
  readonly security: boolean;
}

/** Each office's files on the relay, as this office saw them. */
export interface RelayOfficeFiles {
  readonly office: string;
  readonly bundles: number;
  /** When its newest bundle was made, by its name. */
  readonly newest: number | null;
  /** When its state file says it was written, if it is sealed to this office. */
  readonly stateAt: number | null;
}

export interface RelayReport {
  /** Bundles opened, and what the ledger made of their entries. */
  readonly took: {
    bundles: number;
    accepted: number;
    duplicates: number;
    deferred: number;
    rejected: SyncRejection[];
  };
  /** Files skipped for good this round, other than those not sealed to this office. */
  readonly skipped: RelaySkip[];
  /**
   * Bundles and entries pushed, the offices they were sealed to besides this one, and files in
   * all; and when it compacted its ref, the bundles it dropped and those it sealed to itself
   * holding its own entries from them.
   */
  readonly pushed: {
    bundles: number;
    entries: number;
    to: string[];
    files: number;
    dropped: number;
    repacked: number;
  };
  readonly offices: RelayOfficeFiles[];
}

/**
 * One round with the relay (ADR-0034): fetches; takes the bundles this office has not, opening
 * those sealed to it and passing their entries to the ledger; then, for each office whose state
 * it can open, works out what that office lacks, as a sync would, less what this office already
 * pushed for it since that state, and pushes all of it as bundles sealed to every office it can
 * seal to, with its own state and `office.json`. A bundle whose entries still wait in the ledger
 * is taken again next round.
 */
export async function runRelayRound(options: RelayRoundOptions): Promise<RelayReport> {
  const { ledger, keys, box, store, memory, now } = options;
  const self = keys.officeId;
  const company = ledger.company;
  const idle = options.idle ?? (async () => {});
  const bundleSize = options.bundleSize ?? RELAY_BUNDLE_MAX;
  if (!Number.isInteger(bundleSize) || bundleSize < 1 || bundleSize > RELAY_BUNDLE_MAX) {
    throw new RangeError(`A bundle holds from 1 to ${RELAY_BUNDLE_MAX} entries`);
  }
  const report: RelayReport = {
    took: { bundles: 0, accepted: 0, duplicates: 0, deferred: 0, rejected: [] },
    skipped: [],
    pushed: { bundles: 0, entries: 0, to: [], files: 0, dropped: 0, repacked: 0 },
    offices: [],
  };
  const compactAt = options.compactAt ?? RELAY_COMPACT_MIN;
  if (!Number.isInteger(compactAt) || compactAt < 1) {
    throw new RangeError('A ref is compacted once at least one bundle can go');
  }

  const listing = await store.fetch();
  await idle();
  const mine = new Set(listing.get(self) ?? []);
  if ((memory.taken[self] ?? []).some((name) => !mine.has(name))) {
    // Bundles this office pushed are gone, as when the relay was made afresh: start over.
    memory.taken = {};
    memory.sent = {};
    memory.state = null;
    memory.info = null;
    memory.bundles = {};
  }
  // Forget bundles no longer on the relay, so what an office remembers stays bounded.
  for (const office of Object.keys(memory.taken)) {
    if (office === self) continue;
    const listed = new Set(listing.get(office) ?? []);
    const kept = (memory.taken[office] ?? []).filter((name) => listed.has(name));
    if (kept.length > 0) memory.taken[office] = kept;
    else delete memory.taken[office];
  }
  const taken = new Map(Object.entries(memory.taken).map(([o, names]) => [o, new Set(names)]));
  const changed = new Set<string>();
  const take = (office: string, name: string) => {
    const names = taken.get(office) ?? new Set<string>();
    taken.set(office, names);
    names.add(name);
    changed.add(office);
  };
  const remember = () => {
    for (const office of changed) memory.taken[office] = [...(taken.get(office) ?? [])];
    changed.clear();
  };
  const enrolledKey = (office: string) => {
    const record = options.offices()[office];
    return record?.status === 'enrolled' ? record.publicKey : undefined;
  };
  const open = (text: string, office: string, name: string) =>
    openRelayFile(text, { company, office, name, self, box, publicKeyFor: enrolledKey });

  let waiting = [...listing]
    .flatMap(([office, names]) =>
      names
        .filter((name) => RELAY_BUNDLE_REGEX.test(name) && !taken.get(office)?.has(name))
        .map((name) => ({ office, name })),
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.office < b.office ? -1 : 1));
  const opened: { office: string; name: string; ids: string[] }[] = [];
  let pending = new Set<string>();
  let progress = true;
  while (progress && waiting.length > 0) {
    progress = false;
    const later: typeof waiting = [];
    for (const file of waiting) {
      const text = await store.read(file.office, file.name);
      if (text === null) continue;
      const result = open(text, file.office, file.name);
      if (!result.ok) {
        // An office this office has not heard of yet may be enrolled by entries still to come.
        if (result.failure === 'unknown-office' && !options.offices()[file.office]) {
          later.push(file);
          continue;
        }
        take(file.office, file.name);
        if (result.failure !== 'not-sealed') {
          report.skipped.push({
            ...file,
            reason: result.reason,
            security: result.failure === 'forged',
          });
        }
        continue;
      }
      const bundle = relayBundleSchema.safeParse(result.payload);
      if (!bundle.success) {
        take(file.office, file.name);
        report.skipped.push({ ...file, reason: 'The bundle is malformed', security: true });
        continue;
      }
      const ingested = await ledger.ingest(bundle.data.entries);
      report.took.bundles++;
      report.took.accepted += ingested.accepted.length;
      report.took.duplicates += ingested.duplicates.length;
      report.took.rejected.push(...ingested.rejected);
      // Every ingest retries the entries waiting from before, so the last one lists them all.
      pending = new Set(ingested.deferred.map((d) => d.id));
      opened.push({ ...file, ids: entryIds(bundle.data.entries) });
      progress = true;
      // They may enroll or revoke the office of a bundle still to open.
      if (ingested.accepted.length > 0) await idle();
    }
    waiting = later;
  }
  report.took.deferred = pending.size;
  for (const file of opened) {
    if (!file.ids.some((id) => pending.has(id))) take(file.office, file.name);
  }
  remember();

  await idle();
  const offices = options.offices();
  for (const [office, names] of listing) {
    const record = offices[office];
    if (office === self || !record || !names.includes(RELAY_OFFICE_FILE)) continue;
    const text = await store.read(office, RELAY_OFFICE_FILE);
    const boxKey = text === null ? null : relayBoxKey(text, office, record.publicKey);
    if (boxKey) options.boxKeys.set(office, boxKey);
  }
  const forks = await ledger.forks();
  const recipients: RelayRecipient[] = [{ office: self, boxKey: box.publicKey }];
  for (const [office, record] of Object.entries(offices)) {
    if (office === self || record.status !== 'enrolled' || forks.has(office)) continue;
    const boxKey = options.boxKeys.get(office);
    if (boxKey) recipients.push({ office, boxKey });
  }
  const sealTo = new Set(recipients.map((r) => r.office));
  for (const office of Object.keys(memory.sent)) {
    if (!sealTo.has(office)) delete memory.sent[office];
  }

  const heads = ledger.frontier();
  const ours = toFrontier(heads, forks);
  const lacking = new Map<string, SignedEvent>();
  const stamps = new Map<string, string>();
  /** The frontier each office this office can seal to wrote in its own state. */
  const written = new Map<string, Frontier>();
  for (const [office, names] of [...listing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const times = names.map(relayBundleTime).filter((t): t is number => t !== null);
    let stateAt: number | null = null;
    const text = names.includes(RELAY_STATE_FILE)
      ? await store.read(office, RELAY_STATE_FILE)
      : null;
    const result = text === null ? null : open(text, office, RELAY_STATE_FILE);
    const state = result?.ok ? relayStateSchema.safeParse(result.payload) : null;
    if (text !== null && state?.success) {
      stateAt = state.data.at;
      if (office !== self && sealTo.has(office)) {
        const stamp = createHash('sha256').update(text).digest('base64url');
        const sent = memory.sent[office];
        const theirs =
          sent?.state === stamp
            ? assumedFrontier(state.data.frontier, sent.heads)
            : state.data.frontier;
        for (const entry of await entriesBeyond(ledger, theirs, { heads, forks })) {
          lacking.set(entry.id, entry);
        }
        stamps.set(office, stamp);
        written.set(office, state.data.frontier);
      }
    }
    report.offices.push({
      office,
      bundles: times.length,
      newest: times.length > 0 ? Math.max(...times) : null,
      stateAt,
    });
  }

  const files = new Map<string, string>();
  const entries = [...lacking.values()].sort(compareEventOrder);
  const bundles: string[] = [];
  for (let i = 0; i < entries.length; i += bundleSize) {
    const chunk = entries.slice(i, i + bundleSize);
    const name = relayBundleName(now, chunk);
    files.set(
      name,
      sealRelayFile({ company, name, payload: { entries: chunk }, recipients, keys }),
    );
    bundles.push(name);
    memory.bundles[name] = summarize(chunk);
  }

  // Compacting its ref (ADR-0035): bundles every office it pushes for holds, by its own state, go;
  // its own entries in them stay, sealed to itself, so a device restored from a backup can take
  // them back. Bundles of its own entries alone that are full stay as they are.
  const holders = new Set([...Object.keys(memory.sent), ...stamps.keys()]);
  const ownBundles = [...mine].filter((name) => RELAY_BUNDLE_REGEX.test(name));
  for (const name of Object.keys(memory.bundles)) {
    if (!mine.has(name) && !files.has(name)) delete memory.bundles[name];
  }
  const ownHeld = new Map<string, SignedEvent[]>();
  const openOwn = async (name: string): Promise<SignedEvent[] | null> => {
    const known = ownHeld.get(name);
    if (known) return known;
    const text = await store.read(self, name);
    const result = text === null ? null : open(text, self, name);
    const bundle = result?.ok ? relayBundleSchema.safeParse(result.payload) : null;
    if (!bundle?.success) return null;
    const held = bundle.data.entries as SignedEvent[];
    ownHeld.set(name, held);
    return held;
  };
  for (const name of ownBundles) {
    if (memory.bundles[name]) continue;
    const held = await openOwn(name);
    if (held) memory.bundles[name] = summarize(held);
  }
  const holds = (summary: RelayBundleSummary, frontier: Frontier | undefined) =>
    frontier !== undefined &&
    Object.entries(summary.heads).every(([office, seq]) => {
      const head = frontier[office];
      return (
        !forks.has(office) &&
        head !== undefined &&
        head.forkedAt === undefined &&
        head.officeSeq >= seq
      );
    });
  const droppable = ownBundles.filter((name) => {
    const summary = memory.bundles[name];
    if (!summary) return false;
    const own = Object.keys(summary.heads).every((office) => office === self);
    if (own && summary.entries >= bundleSize) return false;
    return [...holders].every((office) => holds(summary, written.get(office)));
  });
  const drop: string[] = [];
  if (droppable.length >= compactAt) {
    const own = new Map<string, SignedEvent>();
    for (const name of droppable) {
      const held = await openOwn(name);
      if (!held) continue;
      for (const entry of held) if (entry.office === self) own.set(entry.id, entry);
      drop.push(name);
    }
    const mineAlone = [{ office: self, boxKey: box.publicKey }];
    const repack = [...own.values()].sort(compareEventOrder);
    for (let i = 0; i < repack.length; i += bundleSize) {
      const chunk = repack.slice(i, i + bundleSize);
      const name = relayBundleName(now, chunk);
      files.set(
        name,
        sealRelayFile({ company, name, payload: { entries: chunk }, recipients: mineAlone, keys }),
      );
      bundles.push(name);
      memory.bundles[name] = summarize(chunk);
      report.pushed.repacked++;
    }
  }
  const stateKey = createHash('sha256')
    .update(
      canonicalJson({
        frontier: ours,
        to: recipients.map((r) => `${r.office} ${r.boxKey}`).sort(),
      }),
    )
    .digest('base64url');
  if (stateKey !== memory.state || !mine.has(RELAY_STATE_FILE)) {
    files.set(
      RELAY_STATE_FILE,
      sealRelayFile({
        company,
        name: RELAY_STATE_FILE,
        payload: { at: now, frontier: ours },
        recipients,
        keys,
      }),
    );
  }
  const info = JSON.stringify(meshOfficeInfo(keys, box));
  if (info !== memory.info || !mine.has(RELAY_OFFICE_FILE)) files.set(RELAY_OFFICE_FILE, info);

  if (files.size > 0 || drop.length > 0) {
    await store.push(files, drop.length > 0 ? { drop } : undefined);
  }
  for (const name of bundles) take(self, name);
  if (drop.length > 0) {
    const gone = new Set(drop);
    taken.set(self, new Set([...(taken.get(self) ?? [])].filter((name) => !gone.has(name))));
    changed.add(self);
    for (const name of drop) delete memory.bundles[name];
  }
  remember();
  for (const [office, state] of stamps) memory.sent[office] = { state, heads: ours };
  if (files.has(RELAY_STATE_FILE)) memory.state = stateKey;
  memory.info = info;
  report.pushed.bundles = bundles.length - report.pushed.repacked;
  report.pushed.entries = entries.length;
  report.pushed.dropped = drop.length;
  report.pushed.to = recipients.map((r) => r.office).filter((office) => office !== self);
  report.pushed.files = files.size;
  return report;
}

/**
 * What an office holds once it takes what this office pushed for it: its frontier, raised to this
 * office's as of the push wherever that went further, unless the office has since seen a fork
 * this office had not.
 */
function assumedFrontier(theirs: Frontier, sent: Frontier): Frontier {
  const assumed: Record<string, FrontierHead> = { ...theirs };
  for (const [office, head] of Object.entries(sent)) {
    const their = theirs[office];
    if (their?.forkedAt !== undefined && head.forkedAt === undefined) continue;
    if (head.forkedAt !== undefined || !their || head.officeSeq > their.officeSeq) {
      assumed[office] = head;
    }
  }
  return assumed;
}

function summarize(entries: readonly SignedEvent[]): RelayBundleSummary {
  const heads: Record<string, number> = {};
  for (const entry of entries) {
    heads[entry.office] = Math.max(heads[entry.office] ?? 0, entry.officeSeq);
  }
  return { heads, entries: entries.length };
}

function entryIds(entries: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const entry of entries) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/** A key per company, sealing office, file, recipient and fresh key, to wrap the content key with. */
function wrapKey(
  secret: Uint8Array,
  company: string,
  office: string,
  name: string,
  to: string,
  box: string,
): Buffer {
  const info = `directorate relay v${RELAY_FORMAT} ${office} ${name} ${to} ${box}`;
  return Buffer.from(hkdfSync('sha256', secret, Buffer.from(company), info, KEY_BYTES));
}

function signed(aad: Buffer, nonce: string, body: string): Buffer {
  return Buffer.concat([SIGNED_PREFIX, aad, Buffer.from(`\n${nonce}\n${body}`)]);
}

function failed(failure: RelayOpenFailure, reason: string): RelayOpenResult {
  return { ok: false, failure, reason };
}

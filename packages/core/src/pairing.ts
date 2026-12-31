import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  canonicalJson,
  type JoinRequest,
  joinRequestSchema,
  PAIRING_CODE_PREFIX,
  PAIRING_PROTOCOL,
  type PairingInvite,
  pairingInviteSchema,
  type Welcome,
  welcomeSchema,
} from '@directorate/shared';
import { type OfficeKeys, officeIdFromPublicKey, signBytes, verifyBytes } from './keys.js';
import { COMPANY_KEY_BYTES, type CompanyKey } from './mesh-message.js';

/**
 * Pairing an office with a company (ADR-0029). The invite code carries a 256-bit secret, so both
 * sides prove they hold it with an HMAC over everything they send, and each signs with its office
 * key. The inviting office's answer carries the company key, encrypted under a key derived from
 * the same secret, and the anchors the new office trusts the ledger by.
 */

export type PairingCheck<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string; readonly security: boolean };

/** What the new office trusts the company's ledger by. */
export interface TrustAnchors {
  readonly foundingOffice: string;
  readonly foundingKey: string;
  readonly genesis: string;
}

export interface OpenedWelcome {
  readonly companyKey: CompanyKey;
  readonly anchors: TrustAnchors;
  /** The inviting office, proven by its signature. */
  readonly inviter: { readonly office: string; readonly publicKey: string; readonly name: string };
}

/** A new single-use invite from this office. */
export function createInvite(input: {
  readonly company: string;
  readonly office: string;
  readonly addresses: readonly string[];
}): PairingInvite {
  return {
    v: PAIRING_PROTOCOL,
    invite: randomBytes(16).toString('base64url'),
    company: input.company,
    office: input.office,
    addresses: [...input.addresses],
    secret: randomBytes(32).toString('base64url'),
  };
}

export function encodePairingCode(invite: PairingInvite): string {
  return PAIRING_CODE_PREFIX + Buffer.from(canonicalJson(invite)).toString('base64url');
}

export function decodePairingCode(code: string): PairingCheck<PairingInvite> {
  const text = code.trim();
  if (!text.startsWith(PAIRING_CODE_PREFIX)) {
    return refused(`This is not an invite code; they start with ${PAIRING_CODE_PREFIX}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(text.slice(PAIRING_CODE_PREFIX.length), 'base64url').toString(),
    );
  } catch {
    return refused('The invite code is damaged; copy all of it again');
  }
  if ((parsed as { v?: unknown } | null)?.v !== PAIRING_PROTOCOL) {
    return refused('The invite code comes from a version of Directorate this one does not know');
  }
  const checked = pairingInviteSchema.safeParse(parsed);
  if (!checked.success) return refused('The invite code is damaged; copy all of it again');
  return { ok: true, value: checked.data };
}

/** The new office's request to join, proving it holds the invite and its office key. */
export function buildJoinRequest(
  invite: PairingInvite,
  keys: OfficeKeys,
  input: {
    readonly name: string;
    readonly addresses: readonly string[];
    /** The office's Board key, signed into the request (ADR-0030). */
    readonly boardKey?: string | undefined;
    /** The protocol the office speaks, which the company's floor must not be above (ADR-0030). */
    readonly protocol: number;
  },
): JoinRequest {
  const body: Omit<JoinRequest, 'mac' | 'sig'> = {
    v: PAIRING_PROTOCOL,
    invite: invite.invite,
    company: invite.company,
    office: keys.officeId,
    publicKey: keys.publicKey,
    name: input.name,
    addresses: [...input.addresses],
    ...(input.boardKey && { boardKey: input.boardKey }),
    protocol: input.protocol,
    nonce: randomBytes(32).toString('base64url'),
  };
  const transcript = joinTranscript(invite, body);
  const mac = hmac(pairingKeys(invite).mac, transcript);
  return { ...body, mac, sig: signBytes(keys, signed(transcript, mac)) };
}

/** Checks a join request against the invite it names. */
export function checkJoinRequest(input: unknown, invite: PairingInvite): PairingCheck<JoinRequest> {
  const parsed = joinRequestSchema.safeParse(input);
  if (!parsed.success) return refused('The join request is malformed');
  const { mac, sig, ...body } = parsed.data;
  if (body.invite !== invite.invite || body.company !== invite.company) {
    return refused('The join request is for another invite');
  }
  if (officeIdFromPublicKey(body.publicKey) !== body.office) {
    return refused('The public key does not match the office', true);
  }
  const transcript = joinTranscript(invite, body);
  if (!sameMac(hmac(pairingKeys(invite).mac, transcript), mac)) {
    return refused('The join request does not prove the invite code', true);
  }
  if (!verifyBytes(body.publicKey, signed(transcript, mac), sig)) {
    return refused('The join request is not signed by the office it names', true);
  }
  return { ok: true, value: parsed.data };
}

/** The inviting office's answer to a request it accepted. */
export function buildWelcome(
  invite: PairingInvite,
  request: JoinRequest,
  input: {
    readonly keys: OfficeKeys;
    readonly name: string;
    readonly companyKey: CompanyKey;
    readonly anchors: TrustAnchors;
  },
): Welcome {
  if (input.keys.officeId !== invite.office) throw new Error('Only the inviting office welcomes');
  const nonce = randomBytes(32).toString('base64url');
  const keys = pairingKeys(invite);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.seal, iv);
  cipher.setAAD(keyAad(invite, request, nonce));
  const plain = Buffer.from(
    JSON.stringify({
      epoch: input.companyKey.epoch,
      secret: Buffer.from(input.companyKey.secret).toString('base64url'),
    }),
  );
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const body: Omit<Welcome, 'mac' | 'sig'> = {
    v: PAIRING_PROTOCOL,
    invite: invite.invite,
    company: invite.company,
    office: input.keys.officeId,
    publicKey: input.keys.publicKey,
    name: input.name,
    nonce,
    key: { nonce: iv.toString('base64url'), sealed: sealed.toString('base64url') },
    anchors: { ...input.anchors },
  };
  const transcript = welcomeTranscript(request, body);
  const mac = hmac(keys.mac, transcript);
  return { ...body, mac, sig: signBytes(input.keys, signed(transcript, mac)) };
}

/** Checks the answer to this office's own request and opens the company key it carries. */
export function openWelcome(
  input: unknown,
  invite: PairingInvite,
  request: JoinRequest,
): PairingCheck<OpenedWelcome> {
  const parsed = welcomeSchema.safeParse(input);
  if (!parsed.success) return refused('The answer is malformed');
  const { mac, sig, ...body } = parsed.data;
  if (body.invite !== invite.invite || body.company !== invite.company) {
    return refused('The answer is for another invite');
  }
  if (body.office !== invite.office || officeIdFromPublicKey(body.publicKey) !== invite.office) {
    return refused('The answer does not come from the office that made the invite', true);
  }
  const keys = pairingKeys(invite);
  const transcript = welcomeTranscript(request, body);
  if (!sameMac(hmac(keys.mac, transcript), mac)) {
    return refused('The answer does not prove the invite code', true);
  }
  if (!verifyBytes(body.publicKey, signed(transcript, mac), sig)) {
    return refused('The answer is not signed by the office that made the invite', true);
  }
  let secret: Uint8Array;
  let epoch: number;
  try {
    const sealed = Buffer.from(body.key.sealed, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      keys.seal,
      Buffer.from(body.key.nonce, 'base64url'),
    );
    decipher.setAAD(keyAad(invite, request, body.nonce));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
    const key = JSON.parse(plain.toString()) as { epoch?: unknown; secret?: unknown };
    if (!Number.isInteger(key.epoch) || (key.epoch as number) < 1) throw new Error('epoch');
    epoch = key.epoch as number;
    secret = new Uint8Array(Buffer.from(String(key.secret), 'base64url'));
    if (secret.length !== COMPANY_KEY_BYTES) throw new Error('length');
  } catch {
    return refused('The company key in the answer cannot be opened', true);
  }
  return {
    ok: true,
    value: {
      companyKey: { epoch, secret },
      anchors: { ...body.anchors },
      inviter: { office: body.office, publicKey: body.publicKey, name: body.name },
    },
  };
}

const SIGNED_PREFIX = Buffer.from(`directorate pairing v${PAIRING_PROTOCOL}\n`);

function pairingKeys(invite: PairingInvite): { mac: Buffer; seal: Buffer } {
  const derived = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(invite.secret, 'base64url'),
      Buffer.from(`${invite.company} ${invite.invite}`),
      Buffer.from(`directorate pairing v${PAIRING_PROTOCOL}`),
      64,
    ),
  );
  return { mac: derived.subarray(0, 32), seal: derived.subarray(32) };
}

function joinTranscript(invite: PairingInvite, body: Omit<JoinRequest, 'mac' | 'sig'>): Buffer {
  return Buffer.from(canonicalJson({ role: 'join', inviter: invite.office, ...body }));
}

function welcomeTranscript(request: JoinRequest, body: Omit<Welcome, 'mac' | 'sig'>): Buffer {
  return Buffer.from(
    canonicalJson({
      role: 'welcome',
      request: { office: request.office, publicKey: request.publicKey, nonce: request.nonce },
      ...body,
    }),
  );
}

/** Binds the sealed company key to the exchange it was sent in. */
function keyAad(invite: PairingInvite, request: JoinRequest, nonce: string): Buffer {
  return Buffer.from(
    canonicalJson({
      role: 'company-key',
      invite: invite.invite,
      company: invite.company,
      inviter: invite.office,
      joiner: request.office,
      request: request.nonce,
      nonce,
    }),
  );
}

function hmac(key: Buffer, data: Buffer): string {
  return createHmac('sha256', key).update(data).digest('base64url');
}

function sameMac(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function signed(transcript: Buffer, mac: string): Buffer {
  return Buffer.concat([SIGNED_PREFIX, transcript, Buffer.from(`\n${mac}`)]);
}

function refused(reason: string, security = false): PairingCheck<never> {
  return { ok: false, reason, security };
}

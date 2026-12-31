import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
  canonicalJson,
  MESH_CLOCK_SKEW_MS,
  MESH_PROTOCOL,
  type MeshEnvelope,
  type MeshHeader,
  meshEnvelopeSchema,
  meshHeaderSchema,
} from '@directorate/shared';
import { type OfficeKeys, signBytes, verifyBytes } from './keys.js';

/**
 * Sealed and signed messages between offices (ADR-0029). The body is encrypted with AES-256-GCM
 * under a key derived from the company key for the sending and receiving office, with the header
 * as associated data, and the sender signs the header, nonce and sealed body with its office key.
 */

/** A company's shared secret, which every enrolled office holds. */
export interface CompanyKey {
  /** 1 until keys are rotated (part 2). */
  readonly epoch: number;
  readonly secret: Uint8Array;
}

export const COMPANY_KEY_BYTES = 32;

export function generateCompanyKey(): CompanyKey {
  return { epoch: 1, secret: new Uint8Array(randomBytes(COMPANY_KEY_BYTES)) };
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SIGNED_PREFIX = Buffer.from(`directorate mesh v${MESH_PROTOCOL}\n`);

/** A header for a request from this office to another. */
export function meshRequestHeader(input: {
  readonly company: string;
  readonly from: string;
  readonly to: string;
  readonly epoch: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly now: number;
}): MeshHeader {
  return {
    v: MESH_PROTOCOL,
    kind: 'request',
    company: input.company,
    from: input.from,
    to: input.to,
    epoch: input.epoch,
    method: input.method,
    path: input.path,
    id: randomBytes(16).toString('base64url'),
    re: null,
    status: null,
    ts: input.now,
  };
}

/** The header of the response to `request`, sent back by the office it reached. */
export function meshResponseHeader(request: MeshHeader, status: number, now: number): MeshHeader {
  return {
    ...request,
    kind: 'response',
    from: request.to,
    to: request.from,
    id: randomBytes(16).toString('base64url'),
    re: request.id,
    status,
    ts: now,
  };
}

/** Seals `body` (any JSON value) under the company key and signs it as this office. */
export function sealMeshMessage(
  header: MeshHeader,
  body: unknown,
  key: CompanyKey,
  keys: OfficeKeys,
): MeshEnvelope {
  if (header.from !== keys.officeId) {
    throw new Error('A message is sealed by the office that sends it');
  }
  if (header.epoch !== key.epoch) throw new Error('The header names another key epoch');
  const aad = Buffer.from(canonicalJson(header));
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', messageKey(key, header), nonce);
  cipher.setAAD(aad);
  const plain = Buffer.from(JSON.stringify(body) ?? 'null');
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const nonceText = nonce.toString('base64url');
  const bodyText = sealed.toString('base64url');
  return {
    header,
    nonce: nonceText,
    body: bodyText,
    sig: signBytes(keys, signed(aad, nonceText, bodyText)),
  };
}

export interface MeshOpenContext {
  readonly company: string;
  /** This office. */
  readonly self: string;
  readonly key: CompanyKey;
  /** The public key of an enrolled office that is not revoked; undefined for any other. */
  readonly publicKeyFor: (office: string) => string | undefined;
  readonly now: number;
  /** A request this office serves at a method and path, or the response to its own request. */
  readonly expect:
    | { readonly kind: 'request'; readonly method: string; readonly path: string }
    | { readonly kind: 'response'; readonly request: MeshHeader };
}

export type MeshOpenResult =
  | { readonly ok: true; readonly header: MeshHeader; readonly body: unknown }
  | {
      readonly ok: false;
      readonly reason: string;
      /** Whether the message may be forged or tampered with, rather than stale or misdirected. */
      readonly security: boolean;
    };

/**
 * Checks a message and opens it. It must name this company and office, come from an enrolled office
 * whose signature holds, be dated within five minutes of this office's clock, and be what the
 * caller expects; only then is its body decrypted.
 */
export function openMeshMessage(envelope: unknown, context: MeshOpenContext): MeshOpenResult {
  const shape = meshEnvelopeSchema.safeParse(envelope);
  if (!shape.success) return refused('The message is malformed');
  const version = (shape.data.header as { v?: unknown } | null)?.v;
  if (version !== MESH_PROTOCOL) {
    return refused(
      `The message uses mesh protocol ${JSON.stringify(version) ?? 'none'}; this office speaks version ${MESH_PROTOCOL}`,
    );
  }
  const parsed = meshHeaderSchema.safeParse(shape.data.header);
  if (!parsed.success) return refused('The message header is malformed');
  const header = parsed.data;
  const { nonce, body, sig } = shape.data;
  if (header.company !== context.company) return refused('The message is for another company');
  if (header.to !== context.self) return refused('The message is for another office');
  const publicKey = context.publicKeyFor(header.from);
  if (!publicKey) return refused(`${header.from} is not an enrolled office`, true);
  const aad = Buffer.from(canonicalJson(header));
  if (!verifyBytes(publicKey, signed(aad, nonce, body), sig)) {
    return refused(`The signature of ${header.from} does not hold`, true);
  }
  if (Math.abs(context.now - header.ts) > MESH_CLOCK_SKEW_MS) {
    return refused("The message's time is more than five minutes from this office's clock");
  }
  const expected = context.expect;
  if (expected.kind === 'request') {
    if (header.kind !== 'request' || header.re !== null || header.status !== null) {
      return refused('Expected a request', true);
    }
    if (header.method !== expected.method || header.path !== expected.path) {
      return refused('The message was sealed for another request', true);
    }
  } else {
    const { request } = expected;
    if (header.kind !== 'response' || header.status === null) {
      return refused('Expected a response', true);
    }
    if (
      header.re !== request.id ||
      header.from !== request.to ||
      header.method !== request.method ||
      header.path !== request.path
    ) {
      return refused('The response answers another request', true);
    }
  }
  if (header.epoch !== context.key.epoch) {
    return refused(
      `The message is sealed with key epoch ${header.epoch}, not ${context.key.epoch}`,
    );
  }
  const sealed = Buffer.from(body, 'base64url');
  if (sealed.length < TAG_BYTES) return refused('The message body is truncated', true);
  let plain: Buffer;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      messageKey(context.key, header),
      Buffer.from(nonce, 'base64url'),
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    plain = Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()]);
  } catch {
    return refused('The message does not open with the company key', true);
  }
  try {
    return { ok: true, header, body: JSON.parse(plain.toString('utf8')) };
  } catch {
    return refused('The message body is not JSON', true);
  }
}

/** A key per company, sending office and receiving office. */
function messageKey(key: CompanyKey, header: MeshHeader): Buffer {
  const info = `directorate mesh v${MESH_PROTOCOL} ${header.from} to ${header.to}`;
  return Buffer.from(hkdfSync('sha256', key.secret, Buffer.from(header.company), info, 32));
}

function signed(aad: Buffer, nonce: string, body: string): Buffer {
  return Buffer.concat([SIGNED_PREFIX, aad, Buffer.from(`\n${nonce}\n${body}`)]);
}

function refused(reason: string, security = false): MeshOpenResult {
  return { ok: false, reason, security };
}

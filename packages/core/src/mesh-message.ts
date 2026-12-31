import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from 'node:crypto';
import {
  canonicalJson,
  fromBase64Url,
  MESH_CLOCK_SKEW_MS,
  MESH_PROTOCOL,
  type MeshEnvelope,
  type MeshHeader,
  type MeshOfficeInfo,
  meshEnvelopeSchema,
  meshHeaderSchema,
  toBase64Url,
} from '@directorate/shared';
import { type OfficeKeys, signBytes, verifyBytes } from './keys.js';

/**
 * Sealed and signed messages between offices (ADR-0029, ADR-0030). A request is sealed to the
 * receiving office's box key: the caller makes a fresh X25519 key for it, named in the header, and
 * the secret between the two keys seals the request one way and its response the other. Bodies are
 * encrypted with AES-256-GCM under keys derived from that secret by HKDF-SHA256, bound to the
 * company, the direction and the request's header, with the header as associated data. The sender
 * signs the header, nonce and sealed body with its office key.
 */

/**
 * A company's shared secret, which every enrolled office holds. Pairing hands it over; it no
 * longer seals traffic between offices (ADR-0030).
 */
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
const BOX_KEY_PREFIX = 'directorate box key\n';

/** An office's X25519 key pair, which other offices seal their requests to (ADR-0030). */
export interface BoxKeys {
  /** Raw 32-byte X25519 public key, base64url. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

export function generateBoxKeys(): BoxKeys {
  return boxKeysFrom(generateKeyPairSync('x25519').privateKey);
}

/** PKCS#8 DER, base64url. For a file only the user can read; never log or sync this value. */
export function exportBoxKeys(keys: BoxKeys): string {
  return toBase64Url(keys.privateKey.export({ format: 'der', type: 'pkcs8' }));
}

export function importBoxKeys(pkcs8: string): BoxKeys {
  return boxKeysFrom(
    createPrivateKey({ key: Buffer.from(fromBase64Url(pkcs8)), format: 'der', type: 'pkcs8' }),
  );
}

function boxKeysFrom(privateKey: KeyObject): BoxKeys {
  if (privateKey.asymmetricKeyType !== 'x25519') throw new TypeError('Box keys must be X25519');
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new TypeError('Could not export the public key');
  return { publicKey: jwk.x, privateKey };
}

/** What `GET /mesh/v1/office` answers: this office, and its box key signed with its office key. */
export function meshOfficeInfo(keys: OfficeKeys, box: BoxKeys): MeshOfficeInfo {
  return {
    office: keys.officeId,
    protocol: MESH_PROTOCOL,
    boxKey: box.publicKey,
    sig: signBytes(keys, boxKeyStatement(keys.officeId, box.publicKey)),
  };
}

/** The box key an office's info names, if the office key `publicKey` signed it; null otherwise. */
export function verifiedBoxKey(info: MeshOfficeInfo, publicKey: string): string | null {
  if (!info.boxKey || !info.sig) return null;
  return verifyBytes(publicKey, boxKeyStatement(info.office, info.boxKey), info.sig)
    ? info.boxKey
    : null;
}

function boxKeyStatement(office: string, boxKey: string): Buffer {
  return Buffer.from(`${BOX_KEY_PREFIX}${office}\n${boxKey}`);
}

/** The secret a request and its response are sealed with; never log or send it. */
export type MeshSecret = Uint8Array;

/** A request from this office to another, before it is sealed. */
export type MeshRequestDraft = Omit<MeshHeader, 'box'>;

/** The header of a request from this office to another, without the key `sealMeshRequest` adds. */
export function meshRequestHeader(input: {
  readonly company: string;
  readonly from: string;
  readonly to: string;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly now: number;
}): MeshRequestDraft {
  return {
    v: MESH_PROTOCOL,
    kind: 'request',
    company: input.company,
    from: input.from,
    to: input.to,
    method: input.method,
    path: input.path,
    id: randomBytes(16).toString('base64url'),
    re: null,
    status: null,
    ts: input.now,
  };
}

/**
 * Seals a request to the receiving office's box key with a fresh X25519 key, and signs it as this
 * office. Keep the secret to open the response.
 */
export function sealMeshRequest(
  draft: MeshRequestDraft,
  body: unknown,
  boxKey: string,
  keys: OfficeKeys,
): { envelope: MeshEnvelope; secret: MeshSecret } {
  const fresh = generateKeyPairSync('x25519');
  const secret = sharedSecret(fresh.privateKey, boxKey);
  if (!secret) throw new Error('The box key is not a usable X25519 key');
  const box = fresh.publicKey.export({ format: 'jwk' }).x as string;
  const header: MeshHeader = { ...draft, box };
  return { envelope: seal(header, body, messageKey(secret, header, 'request'), keys), secret };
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

/** Seals the response to `request` with the request's secret, and signs it as this office. */
export function sealMeshResponse(
  header: MeshHeader,
  body: unknown,
  request: MeshHeader,
  secret: MeshSecret,
  keys: OfficeKeys,
): MeshEnvelope {
  return seal(header, body, messageKey(secret, request, 'response'), keys);
}

function seal(header: MeshHeader, body: unknown, key: Buffer, keys: OfficeKeys): MeshEnvelope {
  if (header.from !== keys.officeId) {
    throw new Error('A message is sealed by the office that sends it');
  }
  const aad = Buffer.from(canonicalJson(header));
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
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
  /** The public key of an enrolled office that is not revoked; undefined for any other. */
  readonly publicKeyFor: (office: string) => string | undefined;
  readonly now: number;
  /**
   * A request this office serves at a method and path, opened with its box key, or the response
   * to its own request, opened with that request's secret.
   */
  readonly expect:
    | {
        readonly kind: 'request';
        readonly method: string;
        readonly path: string;
        readonly box: BoxKeys;
      }
    | { readonly kind: 'response'; readonly request: MeshHeader; readonly secret: MeshSecret };
}

export type MeshOpenResult =
  | {
      readonly ok: true;
      readonly header: MeshHeader;
      readonly body: unknown;
      /** For a request, the secret to seal its response with. */
      readonly secret: MeshSecret;
    }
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
  let secret: MeshSecret;
  let key: Buffer;
  if (expected.kind === 'request') {
    if (header.kind !== 'request' || header.re !== null || header.status !== null) {
      return refused('Expected a request', true);
    }
    if (header.method !== expected.method || header.path !== expected.path) {
      return refused('The message was sealed for another request', true);
    }
    const shared = sharedSecret(expected.box.privateKey, header.box);
    if (!shared) return refused('The message is not sealed with a usable key', true);
    secret = shared;
    key = messageKey(secret, header, 'request');
  } else {
    const { request } = expected;
    if (header.kind !== 'response' || header.status === null) {
      return refused('Expected a response', true);
    }
    if (
      header.re !== request.id ||
      header.from !== request.to ||
      header.method !== request.method ||
      header.path !== request.path ||
      header.box !== request.box
    ) {
      return refused('The response answers another request', true);
    }
    secret = expected.secret;
    key = messageKey(secret, request, 'response');
  }
  const sealed = Buffer.from(body, 'base64url');
  if (sealed.length < TAG_BYTES) return refused('The message body is truncated', true);
  let plain: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'));
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    plain = Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()]);
  } catch {
    return refused(
      expected.kind === 'request'
        ? "The message is not sealed to this office's box key"
        : 'The response is not sealed with the secret of its request',
      true,
    );
  }
  try {
    return { ok: true, header, body: JSON.parse(plain.toString('utf8')), secret };
  } catch {
    return refused('The message body is not JSON', true);
  }
}

/** The X25519 secret between a private key and a public one; null if the public key is unusable. */
export function sharedSecret(privateKey: KeyObject, publicKey: string): MeshSecret | null {
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'X25519', x: publicKey },
      format: 'jwk',
    });
    return new Uint8Array(diffieHellman({ privateKey, publicKey: key }));
  } catch {
    return null;
  }
}

/** A key per company, direction and request; the request names both offices and the fresh key. */
function messageKey(secret: MeshSecret, request: MeshHeader, kind: MeshHeader['kind']): Buffer {
  const bound = createHash('sha256').update(canonicalJson(request)).digest('base64url');
  const info = `directorate mesh v${MESH_PROTOCOL} ${kind} ${bound}`;
  return Buffer.from(hkdfSync('sha256', secret, Buffer.from(request.company), info, 32));
}

function signed(aad: Buffer, nonce: string, body: string): Buffer {
  return Buffer.concat([SIGNED_PREFIX, aad, Buffer.from(`\n${nonce}\n${body}`)]);
}

function refused(reason: string, security = false): MeshOpenResult {
  return { ok: false, reason, security };
}

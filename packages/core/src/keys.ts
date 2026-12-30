import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import { fromBase64Url, toBase64Url, toCrockford32 } from '@directorate/shared';

/**
 * Every office has an Ed25519 signing keypair. Its id is derived from the public key, so an office
 * cannot claim another office's id without its private key.
 */
export interface OfficeKeys {
  readonly officeId: string;
  /** Raw 32-byte Ed25519 public key, base64url. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

const OFFICE_ID = /^ofc_[0-9A-HJKMNP-TV-Z]{26}$/;
// DER prefix of a PKCS#8 Ed25519 private key; the 32-byte seed follows.
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export function isOfficeId(value: unknown): value is string {
  return typeof value === 'string' && OFFICE_ID.test(value);
}

export function officeIdFromPublicKey(publicKey: string): string {
  const raw = fromBase64Url(publicKey);
  if (raw.length !== 32) throw new TypeError('Ed25519 public keys are 32 bytes');
  const digest = createHash('sha256').update(raw).digest();
  return `ofc_${toCrockford32(digest).slice(0, 26)}`;
}

export function generateOfficeKeys(): OfficeKeys {
  return fromPrivateKey(generateKeyPairSync('ed25519').privateKey);
}

/** Deterministic keys from a 32-byte seed. For tests and simulations only. */
export function officeKeysFromSeed(seed: Uint8Array): OfficeKeys {
  if (seed.length !== 32) throw new RangeError('Ed25519 seeds are 32 bytes');
  const der = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  der.set(PKCS8_ED25519_PREFIX);
  der.set(seed, PKCS8_ED25519_PREFIX.length);
  return fromPrivateKey(createPrivateKey({ key: Buffer.from(der), format: 'der', type: 'pkcs8' }));
}

/** PKCS#8 DER, base64url. For storage in a secret store; never log or sync this value. */
export function exportPrivateKey(keys: OfficeKeys): string {
  return toBase64Url(keys.privateKey.export({ format: 'der', type: 'pkcs8' }));
}

export function importPrivateKey(pkcs8: string): OfficeKeys {
  return fromPrivateKey(
    createPrivateKey({ key: Buffer.from(fromBase64Url(pkcs8)), format: 'der', type: 'pkcs8' }),
  );
}

function fromPrivateKey(privateKey: KeyObject): OfficeKeys {
  if (privateKey.asymmetricKeyType !== 'ed25519')
    throw new TypeError('Office keys must be Ed25519');
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new TypeError('Could not export the public key');
  return { officeId: officeIdFromPublicKey(jwk.x), publicKey: jwk.x, privateKey };
}

export function signBytes(keys: OfficeKeys, message: Uint8Array): string {
  return toBase64Url(nodeSign(null, message, keys.privateKey));
}

export function verifyBytes(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: publicKey },
      format: 'jwk',
    });
    return nodeVerify(null, message, key, fromBase64Url(signature));
  } catch {
    return false;
  }
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

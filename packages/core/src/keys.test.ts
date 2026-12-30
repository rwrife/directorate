import { fromBase64Url, fromHex, toHex, utf8 } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  exportPrivateKey,
  generateOfficeKeys,
  importPrivateKey,
  isOfficeId,
  officeIdFromPublicKey,
  officeKeysFromSeed,
  signBytes,
  verifyBytes,
} from './keys.js';

// RFC 8032, section 7.1, TEST 1.
const RFC_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_SIGNATURE =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

describe('office keys', () => {
  it('derives the RFC 8032 public key and signature from a seed', () => {
    const keys = officeKeysFromSeed(fromHex(RFC_SEED));
    expect(toHex(fromBase64Url(keys.publicKey))).toBe(RFC_PUBLIC);
    expect(toHex(fromBase64Url(signBytes(keys, new Uint8Array())))).toBe(RFC_SIGNATURE);
  });

  it('derives a stable office id from the public key', () => {
    const keys = officeKeysFromSeed(fromHex(RFC_SEED));
    expect(isOfficeId(keys.officeId)).toBe(true);
    expect(officeIdFromPublicKey(keys.publicKey)).toBe(keys.officeId);
    expect(generateOfficeKeys().officeId).not.toBe(keys.officeId);
  });

  it('verifies signatures and rejects tampering', () => {
    const keys = generateOfficeKeys();
    const other = generateOfficeKeys();
    const message = utf8('hello office');
    const signature = signBytes(keys, message);
    expect(verifyBytes(keys.publicKey, message, signature)).toBe(true);
    expect(verifyBytes(keys.publicKey, utf8('hello offic3'), signature)).toBe(false);
    expect(verifyBytes(other.publicKey, message, signature)).toBe(false);
    expect(verifyBytes(keys.publicKey, message, 'not-a-signature')).toBe(false);
    expect(verifyBytes('garbage', message, signature)).toBe(false);
  });

  it('round-trips the private key through PKCS#8', () => {
    const keys = generateOfficeKeys();
    const restored = importPrivateKey(exportPrivateKey(keys));
    expect(restored.officeId).toBe(keys.officeId);
    expect(verifyBytes(keys.publicKey, utf8('x'), signBytes(restored, utf8('x')))).toBe(true);
  });

  it('rejects malformed input', () => {
    expect(() => officeKeysFromSeed(new Uint8Array(31))).toThrow(RangeError);
    expect(() => officeIdFromPublicKey('AAAA')).toThrow(TypeError);
    expect(isOfficeId('ofc_short')).toBe(false);
  });
});

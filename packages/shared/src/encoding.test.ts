import { describe, expect, it } from 'vitest';
import { fromBase64Url, fromHex, toBase64Url, toCrockford32, toHex, utf8 } from './encoding.js';

describe('encodings', () => {
  const bytes = new Uint8Array([0, 1, 127, 128, 250, 251, 254, 255]);

  it('round-trips hex', () => {
    expect(toHex(bytes)).toBe('00017f80fafbfeff');
    expect(fromHex('00017F80fafbfeff')).toEqual(bytes);
    expect(() => fromHex('abc')).toThrow(TypeError);
    expect(() => fromHex('zz')).toThrow(TypeError);
  });

  it('round-trips base64url without padding', () => {
    expect(toBase64Url(bytes)).toBe('AAF_gPr7_v8');
    expect(fromBase64Url('AAF_gPr7_v8')).toEqual(bytes);
    for (let len = 0; len < 6; len++) {
      const sample = bytes.slice(0, len);
      expect(fromBase64Url(toBase64Url(sample))).toEqual(sample);
    }
    expect(() => fromBase64Url('a+b')).toThrow(TypeError);
  });

  it('encodes Crockford base32', () => {
    expect(toCrockford32(new Uint8Array([]))).toBe('');
    expect(toCrockford32(new Uint8Array([0xff]))).toBe('ZW');
    expect(toCrockford32(utf8('foobar'))).toBe('CSQPYRK1E8');
  });
});

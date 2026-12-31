import { MESH_CLOCK_SKEW_MS, MESH_PROTOCOL, type MeshEnvelope } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  type BoxKeys,
  generateBoxKeys,
  type MeshOpenContext,
  type MeshRequestDraft,
  meshOfficeInfo,
  meshRequestHeader,
  meshResponseHeader,
  openMeshMessage,
  sealMeshRequest,
  sealMeshResponse,
  verifiedBoxKey,
} from './mesh-message.js';
import { testOfficeKeys } from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);
const boxB = generateBoxKeys();
const boxC = generateBoxKeys();
const COMPANY = 'cmp_01ARYZ6S41TSV4RRFFQ69G5FAV';
const NOW = Date.UTC(2026, 0, 1);
const enrolled: Record<string, string> = {
  [A.officeId]: A.publicKey,
  [B.officeId]: B.publicKey,
  [C.officeId]: C.publicKey,
};

const draft = (overrides: Partial<MeshRequestDraft> = {}): MeshRequestDraft => ({
  ...meshRequestHeader({
    company: COMPANY,
    from: A.officeId,
    to: B.officeId,
    method: 'POST',
    path: '/mesh/v1/read',
    now: NOW,
  }),
  ...overrides,
});

/** How B opens what A sends it, with the box key `box`. */
const atB = (box: BoxKeys = boxB, overrides: Partial<MeshOpenContext> = {}): MeshOpenContext => ({
  company: COMPANY,
  self: B.officeId,
  publicKeyFor: (office) => enrolled[office],
  now: NOW,
  expect: { kind: 'request', method: 'POST', path: '/mesh/v1/read', box },
  ...overrides,
});

const reason = (envelope: unknown, context = atB()) => {
  const opened = openMeshMessage(envelope, context);
  return opened.ok ? 'opened' : `${opened.security ? 'security: ' : ''}${opened.reason}`;
};

describe('mesh messages', () => {
  it('carries a request to the box key of the office it is for, and the response back', () => {
    const body = { from: { [A.officeId]: 3 }, limit: 500 };
    const { envelope: sent, secret } = sealMeshRequest(draft(), body, boxB.publicKey, A);
    expect(sent.body).not.toContain('limit');
    const received = openMeshMessage(JSON.parse(JSON.stringify(sent)), atB());
    expect(received).toMatchObject({ ok: true, header: sent.header, body });
    if (!received.ok) throw new Error(received.reason);
    expect(received.secret).toEqual(secret);

    const header = meshResponseHeader(sent.header, 200, NOW + 10);
    const reply = sealMeshResponse(header, [1, 2], sent.header, received.secret, B);
    expect(reply.header).toMatchObject({ from: B.officeId, to: A.officeId, re: sent.header.id });
    const atA = atB(boxB, {
      self: A.officeId,
      expect: { kind: 'response', request: sent.header, secret },
    });
    expect(openMeshMessage(reply, atA)).toMatchObject({ ok: true, body: [1, 2] });
    // A reply to another request, even from the right office, is refused.
    const other = sealMeshRequest(draft(), body, boxB.publicKey, A);
    expect(
      reason(reply, {
        ...atA,
        expect: { kind: 'response', request: other.envelope.header, secret },
      }),
    ).toBe('security: The response answers another request');
  });

  it('opens a request only with its box key, and a response only with its request’s secret', () => {
    const { envelope: sent, secret } = sealMeshRequest(draft(), { limit: 1 }, boxB.publicKey, A);
    // An enrolled office that sees the traffic holds neither B's box key nor A's fresh key.
    expect(reason(sent, atB(boxC))).toBe(
      "security: The message is not sealed to this office's box key",
    );
    const opened = openMeshMessage(sent, atB());
    if (!opened.ok) throw new Error(opened.reason);
    const reply = sealMeshResponse(
      meshResponseHeader(sent.header, 200, NOW),
      { entries: [] },
      sent.header,
      opened.secret,
      B,
    );
    const other = sealMeshRequest(draft(), {}, boxC.publicKey, A).secret;
    const atA = (s: Uint8Array) =>
      atB(boxB, {
        self: A.officeId,
        expect: { kind: 'response', request: sent.header, secret: s },
      });
    expect(reason(reply, atA(other))).toBe(
      'security: The response is not sealed with the secret of its request',
    );
    expect(reason(reply, atA(secret))).toBe('opened');
    // Each request has a fresh key, so the same body seals differently.
    expect(sealMeshRequest(draft(), { limit: 1 }, boxB.publicKey, A).envelope.header.box).not.toBe(
      sent.header.box,
    );
  });

  it('refuses messages that are tampered with, forged or replayed elsewhere', () => {
    const { envelope: sent } = sealMeshRequest(draft(), { limit: 1 }, boxB.publicKey, A);
    const tamper = (change: (e: MeshEnvelope) => MeshEnvelope) =>
      reason(change(structuredClone(sent)));
    expect(tamper((e) => ({ ...e, header: { ...e.header, path: '/mesh/v1/write' } }))).toBe(
      `security: The signature of ${A.officeId} does not hold`,
    );
    expect(
      tamper((e) => ({ ...e, header: { ...e.header, box: generateBoxKeys().publicKey } })),
    ).toBe(`security: The signature of ${A.officeId} does not hold`);
    const flipped = sent.body.startsWith('A') ? `B${sent.body.slice(1)}` : `A${sent.body.slice(1)}`;
    expect(tamper((e) => ({ ...e, body: flipped }))).toMatch(/^security: The signature/);
    // Sealed and signed for one route, it does not serve another.
    const elsewhere = atB(boxB, {
      expect: { kind: 'request', method: 'POST', path: '/x', box: boxB },
    });
    expect(reason(sent, elsewhere)).toBe('security: The message was sealed for another request');
    // An office that is not enrolled is refused before anything else.
    const stranger = sealMeshRequest(draft({ from: C.officeId }), {}, boxB.publicKey, C);
    const without = { ...enrolled };
    delete without[C.officeId];
    expect(reason(stranger.envelope, atB(boxB, { publicKeyFor: (o) => without[o] }))).toBe(
      `security: ${C.officeId} is not an enrolled office`,
    );
    // Responses are not requests.
    const reply = sealMeshResponse(
      meshResponseHeader({ ...sent.header, from: B.officeId, to: A.officeId }, 200, NOW),
      {},
      sent.header,
      new Uint8Array(32),
      A,
    );
    expect(reason(reply)).toBe('security: Expected a request');
  });

  it('refuses messages for another company, office, time or protocol', () => {
    const seal = (overrides: Partial<MeshRequestDraft>) =>
      sealMeshRequest(draft(overrides), {}, boxB.publicKey, A).envelope;
    expect(reason(seal({ company: 'cmp_other' }))).toBe('The message is for another company');
    expect(reason(seal({ to: C.officeId }))).toBe('The message is for another office');
    expect(reason(seal({ ts: NOW - MESH_CLOCK_SKEW_MS - 1 }))).toBe(
      "The message's time is more than five minutes from this office's clock",
    );
    expect(reason(seal({ ts: NOW + MESH_CLOCK_SKEW_MS }))).toBe('opened');
    const old = seal({});
    expect(reason({ ...old, header: { ...old.header, v: 1 } })).toBe(
      `The message uses mesh protocol 1; this office speaks version ${MESH_PROTOCOL}`,
    );
    expect(reason({ nonce: 'x' })).toBe('The message is malformed');
  });

  it('serves an office’s box key signed with its office key', () => {
    const info = meshOfficeInfo(B, boxB);
    expect(info).toMatchObject({
      office: B.officeId,
      protocol: MESH_PROTOCOL,
      boxKey: boxB.publicKey,
    });
    expect(verifiedBoxKey(info, B.publicKey)).toBe(boxB.publicKey);
    // Another office cannot pass its box key off as B's, nor B's as its own.
    expect(verifiedBoxKey({ ...info, boxKey: boxC.publicKey }, B.publicKey)).toBeNull();
    expect(verifiedBoxKey(info, C.publicKey)).toBeNull();
    expect(verifiedBoxKey({ office: B.officeId, protocol: 1 }, B.publicKey)).toBeNull();
  });
});

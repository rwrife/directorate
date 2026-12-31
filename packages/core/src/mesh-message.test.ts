import { MESH_CLOCK_SKEW_MS, type MeshEnvelope, type MeshHeader } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  type CompanyKey,
  type MeshOpenContext,
  meshRequestHeader,
  meshResponseHeader,
  openMeshMessage,
  sealMeshMessage,
} from './mesh-message.js';
import { testOfficeKeys } from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);
const COMPANY = 'cmp_01ARYZ6S41TSV4RRFFQ69G5FAV';
const NOW = Date.UTC(2026, 0, 1);
const key: CompanyKey = { epoch: 1, secret: new Uint8Array(32).fill(7) };
const enrolled: Record<string, string> = { [A.officeId]: A.publicKey, [B.officeId]: B.publicKey };

const request = (overrides: Partial<MeshHeader> = {}): MeshHeader => ({
  ...meshRequestHeader({
    company: COMPANY,
    from: A.officeId,
    to: B.officeId,
    epoch: 1,
    method: 'POST',
    path: '/mesh/v1/read',
    now: NOW,
  }),
  ...overrides,
});

/** How B opens what A sends it. */
const atB = (overrides: Partial<MeshOpenContext> = {}): MeshOpenContext => ({
  company: COMPANY,
  self: B.officeId,
  key,
  publicKeyFor: (office) => enrolled[office],
  now: NOW,
  expect: { kind: 'request', method: 'POST', path: '/mesh/v1/read' },
  ...overrides,
});

const reason = (envelope: unknown, context = atB()) => {
  const opened = openMeshMessage(envelope, context);
  return opened.ok ? 'opened' : `${opened.security ? 'security: ' : ''}${opened.reason}`;
};

describe('mesh messages', () => {
  it('carries a request and its response between two offices', () => {
    const body = { from: { [A.officeId]: 3 }, limit: 500 };
    const sent = sealMeshMessage(request(), body, key, A);
    expect(sent.body).not.toContain('limit');
    const received = openMeshMessage(JSON.parse(JSON.stringify(sent)), atB());
    expect(received).toEqual({ ok: true, header: sent.header, body });

    const reply = sealMeshMessage(meshResponseHeader(sent.header, 200, NOW + 10), [1, 2], key, B);
    expect(reply.header).toMatchObject({ from: B.officeId, to: A.officeId, re: sent.header.id });
    const atA = atB({ self: A.officeId, expect: { kind: 'response', request: sent.header } });
    expect(openMeshMessage(reply, atA)).toMatchObject({ ok: true, body: [1, 2] });
    // A reply to another request, even from the right office, is refused.
    const other = request();
    expect(reason(reply, { ...atA, expect: { kind: 'response', request: other } })).toBe(
      'security: The response answers another request',
    );
  });

  it('refuses messages that are tampered with, forged or replayed elsewhere', () => {
    const sent = sealMeshMessage(request(), { limit: 1 }, key, A);
    const tamper = (change: (e: MeshEnvelope) => MeshEnvelope) =>
      reason(change(structuredClone(sent)));
    expect(tamper((e) => ({ ...e, header: { ...e.header, path: '/mesh/v1/write' } }))).toBe(
      `security: The signature of ${A.officeId} does not hold`,
    );
    const flipped = sent.body.startsWith('A') ? `B${sent.body.slice(1)}` : `A${sent.body.slice(1)}`;
    expect(tamper((e) => ({ ...e, body: flipped }))).toMatch(/^security: The signature/);
    // Sealed and signed for one route, it does not serve another.
    expect(reason(sent, atB({ expect: { kind: 'request', method: 'POST', path: '/x' } }))).toBe(
      'security: The message was sealed for another request',
    );
    // An enrolled office without the company key cannot seal what others open.
    const wrongKey = sealMeshMessage(request(), {}, { epoch: 1, secret: new Uint8Array(32) }, A);
    expect(reason(wrongKey)).toBe('security: The message does not open with the company key');
    // An office that is not enrolled is refused before anything else.
    const stranger = sealMeshMessage(request({ from: C.officeId }), {}, key, C);
    expect(reason(stranger)).toBe(`security: ${C.officeId} is not an enrolled office`);
    // Responses are not requests.
    const reply = sealMeshMessage(
      meshResponseHeader(request({ from: B.officeId, to: A.officeId }), 200, NOW),
      {},
      key,
      A,
    );
    expect(reason(reply)).toBe('security: Expected a request');
  });

  it('refuses messages for another company, office, time, key or protocol', () => {
    const seal = (overrides: Partial<MeshHeader>, k = key) =>
      sealMeshMessage(request({ epoch: k.epoch, ...overrides }), {}, k, A);
    expect(reason(seal({ company: 'cmp_other' }))).toBe('The message is for another company');
    expect(reason(seal({ to: C.officeId }))).toBe('The message is for another office');
    expect(reason(seal({ ts: NOW - MESH_CLOCK_SKEW_MS - 1 }))).toBe(
      "The message's time is more than five minutes from this office's clock",
    );
    expect(reason(seal({ ts: NOW + MESH_CLOCK_SKEW_MS }))).toBe('opened');
    expect(reason(seal({}, { epoch: 2, secret: key.secret }))).toBe(
      'The message is sealed with key epoch 2, not 1',
    );
    const future = seal({});
    expect(reason({ ...future, header: { ...future.header, v: 2 } })).toBe(
      'The message uses mesh protocol 2; this office speaks version 1',
    );
    expect(reason({ nonce: 'x' })).toBe('The message is malformed');
  });
});

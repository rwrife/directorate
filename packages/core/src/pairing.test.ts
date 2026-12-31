import { MESH_PROTOCOL, PAIRING_CODE_PREFIX } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import type { CompanyKey } from './mesh-message.js';
import {
  buildJoinRequest,
  buildWelcome,
  checkJoinRequest,
  createInvite,
  decodePairingCode,
  encodePairingCode,
  openWelcome,
} from './pairing.js';
import { testOfficeKeys } from './testing/index.js';

const DESK = testOfficeKeys(1);
const LAPTOP = testOfficeKeys(2);
const STRANGER = testOfficeKeys(3);
const COMPANY = 'cmp_01ARYZ6S41TSV4RRFFQ69G5FAV';
const companyKey: CompanyKey = { epoch: 1, secret: new Uint8Array(32).fill(7) };
const anchors = { foundingOffice: DESK.officeId, foundingKey: DESK.publicKey, genesis: 'evt_1' };

const invite = () =>
  createInvite({ company: COMPANY, office: DESK.officeId, addresses: ['http://desk.local:7420'] });
const welcome = (i = invite(), request = buildJoinRequest(i, LAPTOP, joiner)) => ({
  invite: i,
  request,
  welcome: buildWelcome(i, request, { keys: DESK, name: 'Desk', companyKey, anchors }),
});
const joiner = {
  name: 'Laptop',
  addresses: ['http://laptop.local:7420'],
  protocol: MESH_PROTOCOL,
};

describe('pairing', () => {
  it('carries an invite in a code, and says what is wrong with a bad one', () => {
    const made = invite();
    const code = encodePairingCode(made);
    expect(code.startsWith(PAIRING_CODE_PREFIX)).toBe(true);
    expect(decodePairingCode(`  ${code}\n`)).toEqual({ ok: true, value: made });
    expect(decodePairingCode('hello')).toMatchObject({ ok: false, reason: /not an invite code/ });
    expect(decodePairingCode(`${code.slice(0, -6)}`)).toMatchObject({ reason: /damaged/ });
    const later = PAIRING_CODE_PREFIX + Buffer.from(JSON.stringify({ v: 2 })).toString('base64url');
    expect(decodePairingCode(later)).toMatchObject({ reason: /version/ });
  });

  it('joins an office that holds the code, and hands it the company key and anchors', () => {
    const { invite: made, request, welcome: answer } = welcome();
    expect(checkJoinRequest(request, made)).toEqual({ ok: true, value: request });
    expect(openWelcome(answer, made, request)).toEqual({
      ok: true,
      value: {
        companyKey,
        anchors,
        inviter: { office: DESK.officeId, publicKey: DESK.publicKey, name: 'Desk' },
      },
    });
    // The key travels encrypted.
    expect(JSON.stringify(answer)).not.toContain(
      Buffer.from(companyKey.secret).toString('base64url'),
    );
  });

  it('refuses a request without the code, changed on the way, or signed by another office', () => {
    const made = invite();
    const request = buildJoinRequest(made, LAPTOP, joiner);
    const guessed = buildJoinRequest({ ...made, secret: invite().secret }, LAPTOP, joiner);
    expect(checkJoinRequest(guessed, made)).toMatchObject({ ok: false, security: true });
    expect(checkJoinRequest({ ...request, name: 'Server' }, made)).toMatchObject({
      reason: 'The join request does not prove the invite code',
      security: true,
    });
    const other = buildJoinRequest(made, STRANGER, joiner);
    expect(checkJoinRequest({ ...request, sig: other.sig }, made)).toMatchObject({
      reason: 'The join request is not signed by the office it names',
    });
    expect(checkJoinRequest({ ...request, publicKey: STRANGER.publicKey }, made)).toMatchObject({
      reason: 'The public key does not match the office',
    });
    expect(checkJoinRequest(request, invite())).toMatchObject({ security: false });
    expect(checkJoinRequest({ ...request, mac: undefined }, made)).toMatchObject({
      reason: 'The join request is malformed',
    });
  });

  it('refuses an answer changed on the way, from another office, or to another request', () => {
    const { invite: made, request, welcome: answer } = welcome();
    const forged = { ...answer, anchors: { ...anchors, genesis: 'evt_2' } };
    expect(openWelcome(forged, made, request)).toMatchObject({
      reason: 'The answer does not prove the invite code',
      security: true,
    });
    const impostor = { ...answer, office: STRANGER.officeId, publicKey: STRANGER.publicKey };
    expect(openWelcome(impostor, made, request)).toMatchObject({
      reason: 'The answer does not come from the office that made the invite',
    });
    const resent = buildJoinRequest(made, LAPTOP, joiner);
    expect(openWelcome(answer, made, resent)).toMatchObject({ ok: false, security: true });
    expect(() =>
      buildWelcome(made, request, { keys: LAPTOP, name: 'Laptop', companyKey, anchors }),
    ).toThrow('Only the inviting office welcomes');
  });
});

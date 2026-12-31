import { EVENT_TYPES, type EventDraft, type JsonValue } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.js';
import {
  type CompanyState,
  companyProjection,
  enrolledOffices,
  foundCompany,
  openCompany,
} from './company.js';
import { KeyDirectory } from './key-directory.js';
import type { OfficeKeys } from './keys.js';
import { MemoryEventStore } from './memory-event-store.js';
import { ProjectionRunner } from './projection.js';
import { buildChain, testBoardKeys, testOfficeKeys } from './testing/index.js';

const A = testOfficeKeys(1);
const B = testOfficeKeys(2);
const C = testOfficeKeys(3);

const enroll = (
  keys: OfficeKeys,
  name: string,
  actor: EventDraft['actor'] = 'board',
): EventDraft => ({
  type: EVENT_TYPES.officeEnrolled,
  actor,
  subject: keys.officeId,
  payload: { office: keys.officeId, publicKey: keys.publicKey, name },
});

const remove = (type: string, keys: OfficeKeys): EventDraft => ({
  type,
  actor: 'board',
  subject: keys.officeId,
  payload: { office: keys.officeId, reason: 'laptop lost' },
});

async function founded(clock = new VirtualClock()) {
  const store = new MemoryEventStore();
  const result = await foundCompany({
    keys: A,
    store,
    clock,
    name: 'Acme Studio',
    slug: 'acme-studio',
    officeName: 'Desktop',
    template: 'software-studio',
  });
  const runner = new ProjectionRunner(store, companyProjection);
  runner.follow(result.ledger);
  const state = async (): Promise<CompanyState> => {
    await runner.idle();
    return runner.state;
  };
  return { ...result, store, clock, runner, state };
}

describe('foundCompany', () => {
  it('writes the genesis entry with this office as the first member', async () => {
    const { company, genesis, state, clock } = await founded();
    expect(genesis).toMatchObject({
      company,
      office: A.officeId,
      officeSeq: 1,
      type: 'company.created',
      actor: 'board',
      subject: company,
    });
    expect(company).toMatch(/^cmp_/);
    const current = await state();
    expect(current.company).toEqual({
      id: company,
      name: 'Acme Studio',
      slug: 'acme-studio',
      template: 'software-studio',
      autonomy: 'balanced',
      foundingOffice: A.officeId,
      createdAt: clock.now(),
      genesis: genesis.id,
      boardSince: null,
      adoption: null,
      floor: null,
    });
    expect(current.boards).toEqual({});
    expect(current.offices).toEqual({
      [A.officeId]: {
        id: A.officeId,
        name: 'Desktop',
        publicKey: A.publicKey,
        status: 'enrolled',
        enrolledBy: genesis.id,
        removedBy: null,
        addresses: [],
        protocol: null,
        capabilities: null,
        boardKey: null,
        awayReports: [],
      },
    });
    expect(current.rejected).toEqual([]);
  });

  it('enrolls the founding office’s Board key, which signs the genesis entry', async () => {
    const board = testBoardKeys(1);
    const store = new MemoryEventStore();
    const { genesis } = await foundCompany({
      keys: A,
      boardKeys: board,
      store,
      clock: new VirtualClock(),
      name: 'Acme Studio',
      slug: 'acme-studio',
      officeName: 'Desktop',
    });
    expect(genesis.board?.key).toBe(board.publicKey);
    const state = await new ProjectionRunner(store, companyProjection).rebuild();
    expect(state.company?.boardSince).toBe(genesis.id);
    expect(state.offices[A.officeId]?.boardKey).toBe(board.publicKey);
    expect(state.boards).toEqual({
      [board.publicKey]: {
        key: board.publicKey,
        office: A.officeId,
        name: 'Desktop',
        status: 'enrolled',
        enrolledBy: genesis.id,
        removedBy: null,
      },
    });
  });

  it('validates settings before writing anything', async () => {
    const store = new MemoryEventStore();
    await expect(
      foundCompany({
        keys: A,
        store,
        clock: new VirtualClock(),
        name: 'X',
        slug: 'Not A Slug',
        officeName: 'D',
      }),
    ).rejects.toThrow(/Invalid payload at slug/);
    expect(await store.count()).toBe(0);
  });

  it('refuses a store that already holds a ledger', async () => {
    const { store } = await founded();
    await expect(
      foundCompany({
        keys: A,
        store,
        clock: new VirtualClock(),
        name: 'X',
        slug: 'x',
        officeName: 'D',
      }),
    ).rejects.toThrow('already holds');
  });
});

describe('companyProjection', () => {
  it('enrolls, changes autonomy and retires offices', async () => {
    const { ledger, state } = await founded();
    await ledger.append([
      enroll(B, 'Laptop'),
      enroll(C, 'Server'),
      { type: EVENT_TYPES.autonomyChanged, actor: 'board', payload: { autonomy: 'autonomous' } },
      remove(EVENT_TYPES.officeRetired, C),
    ]);
    const current = await state();
    expect(current.company?.autonomy).toBe('autonomous');
    expect(enrolledOffices(current).map((o) => o.name)).toEqual(['Desktop', 'Laptop']);
    expect(current.offices[C.officeId]?.status).toBe('retired');
    expect(current.rejected).toEqual([]);
  });

  it('records where an office says it can be reached, only from that office', async () => {
    const { ledger, state } = await founded();
    const advertise = (
      office: string,
      addresses: string[],
      actor: EventDraft['actor'] = 'system',
    ): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor,
      payload: { office, addresses, protocol: 1 },
    });
    await ledger.append([
      enroll(B, 'Laptop'),
      advertise(A.officeId, ['http://desktop.local:7420']),
      advertise(B.officeId, ['http://attacker.example:7420']),
      advertise(A.officeId, ['http://elsewhere:7420'], 'board'),
      advertise(A.officeId, ['http://desktop.local:7420/mesh']),
    ]);
    const current = await state();
    expect(current.offices[A.officeId]).toMatchObject({
      addresses: ['http://desktop.local:7420'],
      protocol: 1,
    });
    expect(current.offices[B.officeId]).toMatchObject({ addresses: [], protocol: null });
    expect(current.rejected.map((r) => r.reason)).toEqual([
      'An office advertises only itself',
      'Offices advertise themselves as the system',
      'Invalid payload at addresses.0: Give only the scheme, host and port',
    ]);
  });

  it('records the Board key an office advertises, until it advertises another', async () => {
    const { ledger, state } = await founded();
    const board = testBoardKeys(2);
    const advertise = (boardKey?: string): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      payload: {
        office: A.officeId,
        addresses: [],
        protocol: 1,
        ...(boardKey ? { boardKey } : {}),
      },
    });
    await ledger.append(advertise(board.publicKey));
    expect((await state()).offices[A.officeId]?.boardKey).toBe(board.publicKey);
    // An office that does not name one keeps the one it named.
    await ledger.append(advertise());
    expect((await state()).offices[A.officeId]?.boardKey).toBe(board.publicKey);
    expect((await state()).rejected).toEqual([]);
  });

  it('records what an office says it can do, until it says something else', async () => {
    const { ledger, state } = await founded();
    const capabilities = {
      os: 'linux',
      arch: 'x64',
      providers: ['mock'],
      tools: ['git'],
      labels: { gpu: 'rtx-4090' },
    };
    const advertise = (more: Record<string, JsonValue> = {}): EventDraft => ({
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      payload: { office: A.officeId, addresses: [], protocol: 3, ...more },
    });
    await ledger.append(advertise({ capabilities }));
    expect((await state()).offices[A.officeId]?.capabilities).toEqual(capabilities);
    // An office of an older release does not say, and keeps what it said.
    await ledger.append(advertise());
    expect((await state()).offices[A.officeId]?.capabilities).toEqual(capabilities);
    await ledger.append(advertise({ capabilities: { ...capabilities, tools: [] } }));
    expect((await state()).offices[A.officeId]?.capabilities?.tools).toEqual([]);
    // Labels that do not fit are refused with the rest of the entry.
    await ledger.append(
      advertise({ capabilities: { ...capabilities, labels: { 'Bad Key': 'x' } } }),
    );
    const after = await state();
    expect(after.offices[A.officeId]?.capabilities?.labels).toEqual({ gpu: 'rtx-4090' });
    expect(after.rejected).toHaveLength(1);
  });

  it('keeps invalid entries in the ledger but rejects them', async () => {
    const { ledger, state, store } = await founded();
    const written = await ledger.append([
      enroll(B, 'Laptop', 'system'),
      {
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        payload: { office: B.officeId, publicKey: C.publicKey, name: 'Spoof' },
      },
      { type: EVENT_TYPES.autonomyChanged, actor: 'board', payload: { autonomy: 'chaos' } },
      enroll(A, 'Again'),
      remove(EVENT_TYPES.officeRevoked, A),
      remove(EVENT_TYPES.officeRevoked, B),
      { type: EVENT_TYPES.companyCreated, actor: 'board', payload: {} },
      { type: 'task.created', actor: 'board', payload: {} },
    ]);
    expect(await store.count()).toBe(9);
    const reasons = (await state()).rejected.map((r) => [r.id, r.reason]);
    expect(reasons).toEqual([
      [written[0]?.id, 'Only the Board can enroll an office'],
      [written[1]?.id, 'Public key does not match the office'],
      [written[2]?.id, expect.stringMatching(/^Invalid payload at autonomy/)],
      [written[3]?.id, 'Office is already enrolled'],
      [written[4]?.id, 'Cannot remove the last enrolled office'],
      [written[5]?.id, 'Office is not enrolled'],
      [written[6]?.id, 'The company already exists'],
    ]);
  });

  it('rejects everything before the genesis entry', () => {
    const [event] = buildChain(A, 1);
    const state = companyProjection.apply(
      companyProjection.initial(),
      event as NonNullable<typeof event>,
    );
    expect(state.rejected).toEqual([
      {
        id: event?.id,
        type: 'test.happened',
        office: A.officeId,
        reason: 'The company does not exist yet',
      },
    ]);
  });

  it('rejects entries from offices that are revoked or were never enrolled', async () => {
    const a = await founded();
    const join = async (keys: OfficeKeys) => {
      const store = new MemoryEventStore();
      const clock = new VirtualClock(a.clock.now());
      const opened = await openCompany({
        keys,
        store,
        clock,
        company: a.company,
        bootstrap: [{ office: A.officeId, publicKey: A.publicKey }],
      });
      return { ...opened, store, clock };
    };
    const b = await join(B);
    const c = await join(C);

    // B is enrolled properly; C's enrollment is not made by the Board.
    await a.ledger.append([enroll(B, 'Laptop'), enroll(C, 'Rogue', 'system')]);
    const fromA = await a.store.readSince(0, 100);
    await b.ledger.ingest(fromA.map((s) => s.event));
    await c.ledger.ingest(fromA.map((s) => s.event));
    const [fromB1] = await b.ledger.append({ type: 'test.noted', actor: 'system', payload: {} });
    const [fromC] = await c.ledger.append({ type: 'test.noted', actor: 'system', payload: {} });

    a.clock.advance(10);
    await a.ledger.ingest([fromB1, fromC]);
    await a.ledger.append(remove(EVENT_TYPES.officeRevoked, B));
    b.clock.advance(20);
    const [fromB2] = await b.ledger.append({ type: 'test.noted', actor: 'system', payload: {} });
    await a.ledger.ingest([fromB2]);

    const current = await a.state();
    expect(current.offices[B.officeId]?.status).toBe('revoked');
    expect(current.rejected.map((r) => [r.id, r.reason])).toEqual([
      [expect.any(String), 'Only the Board can enroll an office'],
      [fromC?.id, 'Office is not enrolled'],
      [fromB2?.id, 'Office is revoked'],
    ]);
  });
});

describe('openCompany', () => {
  it('reopens a company from its store and continues the chain', async () => {
    const { company, store, clock, genesis } = await founded();
    const reopened = await openCompany({ keys: A, store, clock });
    expect(reopened.company).toBe(company);
    const [next] = await reopened.ledger.append(enroll(B, 'Laptop'));
    expect(next).toMatchObject({ officeSeq: 2, parents: [genesis.id] });
    expect(reopened.directory.publicKeyFor(B.officeId)).toBe(B.publicKey);
  });

  it('needs the company id to join with an empty store, and refuses another company', async () => {
    const clock = new VirtualClock();
    await expect(openCompany({ keys: B, store: new MemoryEventStore(), clock })).rejects.toThrow(
      'empty',
    );
    const { store } = await founded();
    await expect(
      openCompany({ keys: A, store, clock, company: 'cmp_01ARYZ6S410000000000000009' }),
    ).rejects.toThrow('not cmp_01ARYZ6S410000000000000009');
  });
});

describe('KeyDirectory', () => {
  it('only accepts the key an office id was derived from', () => {
    const directory = new KeyDirectory();
    expect(() => directory.add(A.officeId, B.publicKey)).toThrow('does not belong');
    expect(() => directory.add(A.officeId, 'nope')).toThrow('Invalid public key');
    directory.add(A.officeId, A.publicKey);
    expect(directory.publicKeyFor(A.officeId)).toBe(A.publicKey);
  });

  it('learns keys from genesis and enrollment entries, including when rebuilt from a store', async () => {
    const { ledger, store } = await founded();
    await ledger.append([
      enroll(B, 'Laptop'),
      {
        type: EVENT_TYPES.officeEnrolled,
        actor: 'board',
        payload: { office: C.officeId, publicKey: B.publicKey, name: 'Mismatch' },
      },
    ]);
    const loaded = await KeyDirectory.load(store, [], 1);
    expect(loaded.publicKeyFor(A.officeId)).toBe(A.publicKey);
    expect(loaded.publicKeyFor(B.officeId)).toBe(B.publicKey);
    expect(loaded.publicKeyFor(C.officeId)).toBeUndefined();
    expect(loaded.size).toBe(2);
  });

  it('lets a joining office accept a newly enrolled office within the same sync', async () => {
    const a = await founded();
    await a.ledger.append(enroll(C, 'Server'));
    const c = await openCompany({
      keys: C,
      store: new MemoryEventStore(),
      clock: new VirtualClock(a.clock.now()),
      company: a.company,
      bootstrap: [{ office: A.officeId, publicKey: A.publicKey }],
    });
    const [fromC] = await c.ledger.append({ type: 'test.noted', actor: 'system', payload: {} });

    const b = await openCompany({
      keys: B,
      store: new MemoryEventStore(),
      clock: new VirtualClock(a.clock.now()),
      company: a.company,
      bootstrap: [{ office: A.officeId, publicKey: A.publicKey }],
    });
    const everything = [fromC, ...(await a.store.readSince(0, 10)).map((s) => s.event)];
    const report = await b.ledger.ingest(everything);
    expect(report.accepted).toHaveLength(3);
    expect(report.deferred).toEqual([]);
  });
});

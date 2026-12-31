import { type Actor, dmChannel, EVENT_TYPES } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import {
  draftMessage,
  inboxOf,
  type MessageRequest,
  markRead,
  resolveRecipient,
} from './messaging.js';
import { foundTestCompany, type TestCompany } from './testing/index.js';

/** The mini template: @ceo sponsors the eng department, led by @eng-head, with @dev. */
async function company() {
  const test = await foundTestCompany();
  const { handles } = (await test.model()).org;
  type AgentId = `agt_${string}`;
  const ids = {
    ceo: handles.ceo as AgentId,
    head: handles['eng-head'] as AgentId,
    dev: handles.dev as AgentId,
  };
  return { test, ids };
}

async function post(test: TestCompany, request: Omit<MessageRequest, 'hops'> & { hops?: number }) {
  const model = await test.model();
  const drafted = draftMessage(model.org, model.messaging, { hops: 0, ...request });
  if (!drafted.ok) throw new Error(drafted.reason);
  const [event] = await test.ledger.append(drafted.draft);
  return event?.id as string;
}

/** Appends a message entry directly, as another office might, bypassing the checks in draftMessage. */
async function raw(test: TestCompany, actor: Actor, payload: Record<string, unknown>) {
  await test.ledger.append({
    type: EVENT_TYPES.messagePosted,
    actor,
    payload: { mentions: [], replyTo: null, hops: 0, body: 'Hello', ...payload },
  });
  const model = await test.model();
  return model.rejected.at(-1)?.reason;
}

describe('posting', () => {
  it('lets the Board post anywhere and resolves mentions when posting', async () => {
    const { test, ids } = await company();
    await post(test, { author: 'board', to: '#company', body: 'Welcome, @dev and @ceo.' });
    await post(test, { author: 'board', to: '#eng', body: 'Eng sync at 10.' });
    await post(test, { author: 'board', to: '@dev', body: 'How is it going?' });
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(Object.keys(model.messaging.channels).sort()).toEqual(
      ['company', 'dept:eng', dmChannel('board', ids.dev)].sort(),
    );
    const [welcome] = Object.values(model.messaging.messages);
    expect(welcome).toMatchObject({
      channel: 'company',
      author: 'board',
      body: 'Welcome, @dev and @ceo.',
      mentions: [ids.dev, ids.ceo],
      seq: 0,
    });
    expect(model.messaging.mentions[ids.dev]).toEqual([welcome?.id]);
  });

  it('lets agents post in company, their department, sponsored departments and their DMs', async () => {
    const { test, ids } = await company();
    const allowed: [Actor, string][] = [
      [ids.dev, '#company'],
      [ids.dev, '#eng'],
      [ids.dev, 'board'],
      [ids.dev, '@ceo'],
      [ids.ceo, '#eng'],
    ];
    for (const [author, to] of allowed) await post(test, { author, to, body: 'Hi' });
    const model = await test.model();
    expect(model.rejected).toEqual([]);
    expect(model.messaging.count).toBe(allowed.length);
  });

  it('refuses messages that break the rules before they are written', async () => {
    const { test, ids } = await company();
    const model = await test.model();
    const attempt = (request: Omit<MessageRequest, 'hops'>) => {
      const result = draftMessage(model.org, model.messaging, { hops: 0, ...request });
      return result.ok ? 'ok' : result.reason;
    };
    expect(attempt({ author: ids.dev, to: dmChannel(ids.ceo, ids.head), body: 'Hi' })).toBe(
      '@dev is not part of this conversation',
    );
    expect(attempt({ author: ids.head, to: '#company', body: 'Ask @nobody' })).toBe(
      'Unknown mention: @nobody. The agents are @ceo, @dev, @eng-head.',
    );
    expect(attempt({ author: ids.dev, to: '#company', body: '   ' })).toContain('body');
    expect(attempt({ author: 'board', to: '@dev', body: 'Hi', replyTo: 'f'.repeat(64) })).toBe(
      'The message being answered is not in that channel',
    );
    expect(attempt({ author: 'system', to: '#company', body: 'Hi' })).toBe(
      'Only the Board and agents post messages',
    );
  });

  it('rejects entries that break the rules if they arrive anyway', async () => {
    const { test, ids } = await company();
    const sales = await test.ledger.append({
      type: EVENT_TYPES.departmentConfigLoaded,
      actor: 'board',
      payload: { department: 'sales', name: 'Sales', head: 'ceo', sponsor: 'ceo' },
    });
    expect(sales).toHaveLength(1);
    expect(await raw(test, ids.dev, { channel: 'dept:sales' })).toBe(
      '@dev may only post in its own department and the departments it sponsors',
    );
    expect(await raw(test, ids.dev, { channel: 'dept:nope' })).toBe(
      'There is no department "nope"',
    );
    expect(await raw(test, ids.dev, { channel: dmChannel('board', ids.head) })).toBe(
      '@dev is not part of this conversation',
    );
    expect(
      await raw(test, 'board', {
        channel: 'company',
        mentions: ['agt_01ARYZ6S41TSV4RRFFQ69G5FAV'],
      }),
    ).toContain('not hired');
    expect(await raw(test, 'board', { channel: 'company', replyTo: 'a'.repeat(64) })).toBe(
      'Replies to a message that does not exist',
    );
    const first = await post(test, { author: 'board', to: '#eng', body: 'Question?' });
    expect(await raw(test, 'board', { channel: 'company', replyTo: first })).toBe(
      'Replies to a message in another channel',
    );
    const model = await test.model();
    expect(model.rejected).toHaveLength(6);
    expect(model.messaging.count).toBe(1);
  });
});

describe('recipients', () => {
  it('resolves handles, board, departments and channel ids', async () => {
    const { test, ids } = await company();
    const { org } = await test.model();
    expect(resolveRecipient(org, 'board', '@dev')).toEqual({
      ok: true,
      channel: dmChannel('board', ids.dev),
    });
    expect(resolveRecipient(org, ids.dev, 'board')).toEqual({
      ok: true,
      channel: dmChannel('board', ids.dev),
    });
    expect(resolveRecipient(org, ids.dev, '@ceo')).toEqual({
      ok: true,
      channel: dmChannel(ids.ceo, ids.dev),
    });
    expect(resolveRecipient(org, ids.dev, '#eng')).toEqual({ ok: true, channel: 'dept:eng' });
    expect(resolveRecipient(org, ids.dev, 'company')).toEqual({ ok: true, channel: 'company' });
    expect(resolveRecipient(org, 'board', 'ceo')).toEqual({
      ok: true,
      channel: dmChannel('board', ids.ceo),
    });
    expect(resolveRecipient(org, 'board', 'board')).toMatchObject({
      ok: false,
      reason: 'You cannot message yourself',
    });
    expect(resolveRecipient(org, ids.dev, '@dev')).toMatchObject({ ok: false });
    expect(resolveRecipient(org, 'board', '@ghost')).toMatchObject({
      ok: false,
      reason: 'There is no agent @ghost. The agents are @ceo, @dev, @eng-head.',
    });
    expect(resolveRecipient(org, 'board', '#sales')).toMatchObject({ ok: false });
    expect(resolveRecipient(org, 'board', 'random')).toMatchObject({ ok: false });
    // Models write names loosely: the Board by any common name, and any case.
    for (const board of ['@board', 'Board', 'the board', '@Board']) {
      expect(resolveRecipient(org, ids.dev, board)).toEqual({
        ok: true,
        channel: dmChannel('board', ids.dev),
      });
    }
    expect(resolveRecipient(org, ids.dev, '@CEO')).toEqual({
      ok: true,
      channel: dmChannel(ids.ceo, ids.dev),
    });
    expect(resolveRecipient(org, ids.dev, '#Eng')).toEqual({ ok: true, channel: 'dept:eng' });
    expect(resolveRecipient(org, ids.dev, '#engineering')).toMatchObject({
      reason: 'There is no department "engineering". Did you mean #eng?',
    });
    expect(resolveRecipient(org, ids.dev, '@head')).toMatchObject({
      reason: 'There is no agent @head. Did you mean @eng-head?',
    });
  });
});

describe('inbox', () => {
  it('holds unread messages from the agent’s channels and mentions, oldest first', async () => {
    const { test, ids } = await company();
    const company1 = await post(test, { author: 'board', to: '#company', body: 'All hands' });
    const eng = await post(test, { author: ids.head, to: '#eng', body: 'Standup' });
    await post(test, { author: ids.dev, to: '#eng', body: 'My own update' });
    const dm = await post(test, { author: 'board', to: '@dev', body: 'Private' });
    await post(test, { author: 'board', to: '@ceo', body: 'Not for dev' });
    const mention = await post(test, { author: 'board', to: '@ceo', body: 'Loop in @dev' });

    const { org, messaging } = await test.model();
    expect(inboxOf(org, messaging, ids.dev).map((m) => m.id)).toEqual([company1, eng, dm, mention]);
    // The CEO sponsors eng, so it reads that channel too.
    expect(inboxOf(org, messaging, ids.ceo).map((m) => m.body)).toEqual([
      'All hands',
      'Standup',
      'My own update',
      'Not for dev',
      'Loop in @dev',
    ]);

    const read = markRead(messaging, ids.dev, [company1, dm, 'f'.repeat(64)]);
    expect(inboxOf(org, read, ids.dev).map((m) => m.id)).toEqual([eng, mention]);
    expect(markRead(messaging, ids.dev, [])).toBe(messaging);
  });
});

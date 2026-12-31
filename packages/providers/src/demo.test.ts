import type { ModelRequest } from '@directorate/core';
import { describe, expect, it } from 'vitest';
import { createDemoProvider } from './demo.js';

const send = { name: 'message.send', description: 'Send.', parameters: { type: 'object' } };

function request(content: string, extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: 'mock/scripted',
    messages: [
      { role: 'system', content: 'You are @dev.' },
      { role: 'user', content },
    ],
    metadata: { agent: 'dev', purpose: 'wake' },
    tools: [send],
    ...extra,
  };
}

const argumentsOf = async (req: ModelRequest) =>
  (await createDemoProvider().complete(req)).message.toolCalls[0]?.arguments;

describe('the demo model', () => {
  it('answers whoever woke the agent, without mentioning anyone', async () => {
    const dm = await argumentsOf(
      request(
        'You were woken because @ceo sent you a direct message (message 0123456789ab in your direct messages with @ceo):\n\n<message>',
      ),
    );
    expect(dm).toMatchObject({ to: '@ceo' });
    expect((dm as { body: string }).body).not.toContain('@');

    const mention = await argumentsOf(
      request(
        'You were woken because board mentioned you (message 0123456789ab in #eng):\n\n<message>',
      ),
    );
    expect(mention).toMatchObject({ to: '#eng', reply_to: '0123456789ab' });

    const manual = await argumentsOf(request('The Board woke you to check in.'));
    expect(manual).toMatchObject({ to: 'board' });
  });

  it('stops after a tool result, and answers in text without message.send', async () => {
    const provider = createDemoProvider();
    const done = await provider.complete({
      ...request('The Board woke you to check in.'),
      messages: [
        { role: 'user', content: 'The Board woke you to check in.' },
        { role: 'tool', toolCallId: 'call_0_0', content: '{"ok":true}' },
      ],
    });
    expect(done.message).toEqual({ content: 'Done.', toolCalls: [] });

    // Work wakes end quietly: the demo model cannot do work.
    const work = await provider.complete(
      request(
        'You were woken because there is work for you: you were assigned a task (@eng-head at 2026-01-01T00:00Z).',
      ),
    );
    expect(work.message.toolCalls).toEqual([]);
    expect(work.message.content).toContain(
      'dev has work, but the offline demo model cannot do it.',
    );

    const text = await provider.complete({ ...request('Hi'), tools: [] });
    expect(text.message.toolCalls).toEqual([]);
    expect(text.message.content).toContain('offline demo model');
  });
});

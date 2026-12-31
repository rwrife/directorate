import type { ModelRequest } from '@directorate/core';
import { MockProvider, type MockReplySpec, type MockRule } from './mock.js';

/**
 * The offline demo model, `mock/scripted`, which new companies use until a real provider is
 * configured. Every agent answers whoever messaged it with a short scripted note; replies mention
 * no one, so they wake no one. Work wakes end without acting: the demo model cannot do work.
 */

/** The first line of a wake's user message (see the runtime's context assembly). */
const WOKEN_BY =
  /^You were woken because (\S+) (sent you a direct message|mentioned you) \(message ([0-9a-f]+) in (.+)\):$/m;
const WORK_WAKE = /^You were woken because there is work for you: /m;

export function demoReply(request: ModelRequest): MockReplySpec {
  const last = request.messages.at(-1);
  // After a tool result the wake is done.
  if (last?.role !== 'user') return 'Done.';
  const agent = request.metadata?.agent ?? 'an agent';
  if (WORK_WAKE.test(last.content)) {
    return `${agent} has work, but the offline demo model cannot do it. Configure a model provider in config.yaml in your Directorate home.`;
  }
  const body = [
    `This is ${agent}, answering with the offline demo model, so this reply is scripted.`,
    'Configure a model provider in config.yaml in your Directorate home to put me to work.',
  ].join(' ');
  if (!request.tools?.some((t) => t.name === 'message.send')) return body;
  const woken = WOKEN_BY.exec(last.content);
  const [, author, how, message, channel] = woken ?? [];
  const args =
    !author || !message || !channel
      ? { to: 'board', body }
      : how === 'mentioned you' && channel.startsWith('#')
        ? { to: channel, body, reply_to: message }
        : { to: author, body };
  return { toolCalls: [{ name: 'message.send', arguments: args }] };
}

export function demoRules(): MockRule[] {
  return [{ match: { model: 'scripted' }, reply: demoReply }];
}

/** A mock provider that runs the demo script for `mock/scripted` and echoes other mock models. */
export function createDemoProvider(): MockProvider {
  return new MockProvider({ rules: demoRules(), fallback: 'echo' });
}

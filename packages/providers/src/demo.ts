import type { ModelRequest } from '@directorate/core';
import { demoWork } from './demo-work.js';
import { MockProvider, type MockReplySpec, type MockRule } from './mock.js';

/**
 * The offline demo model, `mock/scripted`, which new companies use until a real provider is
 * configured. Every agent answers whoever messaged it with a short scripted note; replies mention
 * no one, so they wake no one. Work wakes take the next step on the work with placeholder content
 * (see demo-work.ts), so a goal goes from plan to audit offline. Questions routed to an agent get a
 * placeholder answer, and answers wake their asker to no further effect. The curator's wakes for
 * candidates, stale pages and closed goals are left alone, so placeholders never reach the wiki.
 */

/** The first line of a wake's user message (see the runtime's context assembly). */
const WOKEN_BY =
  /^You were woken because (\S+) (sent you a direct message|mentioned you) \(message ([0-9a-f]+) in (.+)\):$/m;

/** The first line of a knowledge wake about a question for the agent, and of one with an answer. */
const QUESTION_WAKE =
  /^You were woken because .+ (?:asked you a question|it was routed to you|it was passed on to you) \([^)]+\):$/m;
const ANSWER_WAKE = /^You were woken because .+ answered your question \([^)]+\):$/m;
const QUESTION_ID = /<question id="(qst_[0-9A-HJKMNP-TV-Z]{26})"/;
/** The first line of the curator's wake about candidates, stale pages or closed goals. */
const CURATION_WAKE = /^You were woken as the curator\b/m;

export function demoReply(request: ModelRequest): MockReplySpec {
  const last = request.messages.at(-1);
  // After a tool result the wake is done.
  if (last?.role !== 'user') return 'Done.';
  const agent = request.metadata?.agent ?? 'an agent';
  if (ANSWER_WAKE.test(last.content)) return 'Noted the answer.';
  if (CURATION_WAKE.test(last.content)) {
    return `${agent} leaves curation to a real model: the offline demo model does not edit the wiki.`;
  }
  const question = QUESTION_WAKE.test(last.content) ? QUESTION_ID.exec(last.content)?.[1] : null;
  if (question) {
    if (!request.tools?.some((t) => t.name === 'knowledge.answer')) {
      return `${agent} cannot answer questions without knowledge.answer.`;
    }
    const answer = [
      `This is ${agent}, answering with the offline demo model, so this answer is a placeholder.`,
      'Configure a model provider in config.yaml in your Directorate home for real answers.',
    ].join(' ');
    return { toolCalls: [{ name: 'knowledge.answer', arguments: { question, answer } }] };
  }
  const work = demoWork(request, last.content);
  if (typeof work === 'string') return work;
  if (work) return { toolCalls: work };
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

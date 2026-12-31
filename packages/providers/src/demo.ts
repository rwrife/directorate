import type { ModelRequest } from '@directorate/core';
import { type JsonValue, QUESTION_BODY_MAX, SEARCH_QUERY_MAX } from '@directorate/shared';
import {
  demoHire,
  demoPlace,
  demoResolve,
  demoReview,
  hireOutcome,
  placeOutcome,
  resolveOutcome,
} from './demo-governance.js';
import { demoWork } from './demo-work.js';
import { MockProvider, type MockReplySpec, type MockRule } from './mock.js';

/**
 * The offline demo model, `mock/scripted`, which new companies use until a real provider is
 * configured, simulating the company's loops with clearly labelled placeholders:
 * - Every agent answers whoever messaged it with a short scripted note, citing what the knowledge
 *   base has on the message. Asked a real question (at least four words, ending in "?") that the
 *   knowledge base has nothing on, it searches, then asks the experts. Replies mention no one, so
 *   they wake no one.
 * - Work wakes take the next step on the work with placeholder content (see demo-work.ts), so a
 *   goal goes from plan to audit offline.
 * - Questions routed to an agent get a placeholder answer, and answers wake their asker to no
 *   further effect, though the answered question is then found by search.
 * - The curator rejects the demo's own placeholder answers, so they never reach the wiki, and
 *   leaves stale pages, closed goals and everything else for a real model.
 * - A director whose message asks it to hire proposes a hire like a member of the department the
 *   message names, and tells the asker where the request waits; reviewers approve the requests
 *   that reach them, noting that no real check was made (see demo-governance.ts).
 * - A CEO woken because an office went away moves its agents where the Overseer's fallback would,
 *   without waiting for it.
 * - An owner woken for a conflict keeps what is there, saying that no real judgement was made.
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
/** The first line of a governance wake: an approval to review, or the agent's own decided. */
const GOVERNANCE_WAKE = /^You were woken (?:because your approval|to review approval)\b/m;
/** The first line of a new hire's onboarding wake, with its role and department. */
const ONBOARDING_WAKE = /^You were woken because you just joined .+ as (\S+) in (#[a-z0-9-]+)\./m;
/** The first line of the CFO's wake about a budget threshold. */
const BUDGET_WAKE =
  /^You were woken because .+ reached the (?:warning|pause) level of its budget\b/m;
/** The trigger's fence, the first message in a message wake's context. */
const TRIGGER = /<message id="([0-9a-f]+)"[^>]*>\n([\s\S]*?)\n<\/message>/;
/** The best result in the context's "From the knowledge base". */
const KNOWLEDGE =
  /<knowledge ref="([^"]+)" source="[^"]+" title="([^"]*)">\n([\s\S]*?)\n<\/knowledge>/;
const CANDIDATE = /<candidate id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/candidate>/g;
/** What marks the demo's placeholder answers. */
const PLACEHOLDER = 'answering with the offline demo model';
const QUOTE_MAX = 160;

export function demoReply(request: ModelRequest): MockReplySpec {
  const last = request.messages.at(-1);
  const agent = request.metadata?.agent ?? 'an agent';
  if (last?.role === 'tool') return afterTool(request, agent);
  if (last?.role !== 'user') return 'Done.';
  if (ANSWER_WAKE.test(last.content)) return 'Noted the answer.';
  const review = demoReview(request, last.content);
  if (review) return { toolCalls: review };
  const place = demoPlace(request, last.content);
  if (typeof place === 'string') return place;
  if (place) return { toolCalls: place };
  const resolution = demoResolve(request, last.content);
  if (typeof resolution === 'string') return resolution;
  if (resolution) return { toolCalls: resolution };
  if (GOVERNANCE_WAKE.test(last.content)) return 'Noted the decision.';
  if (BUDGET_WAKE.test(last.content)) return 'Noted the budget; the spend is expected.';
  const joined = ONBOARDING_WAKE.exec(last.content);
  if (joined) return introduce(request, agent, joined[1] as string, joined[2] as string);
  if (CURATION_WAKE.test(last.content)) return curate(request, agent, last.content);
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
  const woken = WOKEN_BY.exec(last.content);
  const trigger = woken ? TRIGGER.exec(last.content) : null;
  const asked = trigger?.[2]?.trim() ?? '';
  const hire = woken ? demoHire(request, asked, woken[1] as string) : null;
  if (hire) return 'calls' in hire ? { toolCalls: hire.calls } : reply(request, agent, hire.note);
  const known = KNOWLEDGE.exec(last.content);
  if (known) return reply(request, agent, cited(known[2] ?? '', known[1] ?? '', known[3] ?? ''));
  // Asked something the wake's context has nothing on: search, then ask if that finds nothing.
  if (isQuestion(asked) && offers(request, 'knowledge.search')) {
    const query = asked.slice(0, SEARCH_QUERY_MAX);
    return { toolCalls: [{ name: 'knowledge.search', arguments: { query } }] };
  }
  return reply(request, agent, '');
}

/** The next step after a tool call: what a search or a question found, or done. */
function afterTool(request: ModelRequest, agent: string): MockReplySpec {
  const call = request.messages.findLast((m) => m.role === 'assistant')?.toolCalls?.at(-1);
  const result = parseResult(request.messages.at(-1)?.content ?? '');
  const trigger = TRIGGER.exec(wakeContext(request));
  if (call?.name === 'knowledge.search') {
    const hits = Array.isArray(result.results) ? (result.results as unknown as Hit[]) : [];
    // The search finds the message that asked, too.
    const hit = hits.find((h) => h.ref !== trigger?.[1]);
    if (hit) return reply(request, agent, cited(hit.title, hit.ref, hit.snippet));
    if (trigger?.[2] && offers(request, 'knowledge.ask')) {
      const question = trigger[2].slice(0, QUESTION_BODY_MAX);
      return { toolCalls: [{ name: 'knowledge.ask', arguments: { question } }] };
    }
    return reply(request, agent, '');
  }
  if (call?.name === 'knowledge.ask' && typeof result.question === 'string') {
    const whom = typeof result.routed_to === 'string' ? result.routed_to : 'the experts';
    return reply(
      request,
      agent,
      `Nothing in the knowledge base answers this yet, so I asked ${unmention(whom)} (${result.question}).`,
    );
  }
  if (call?.name === 'knowledge.ask') return reply(request, agent, '');
  if (call?.name === 'org.propose_hire') {
    const raw = request.messages.at(-1)?.content ?? '';
    return reply(request, agent, unmention(hireOutcome(result, raw)));
  }
  if (call?.name === 'org.place')
    return placeOutcome(result, request.messages.at(-1)?.content ?? '');
  if (call?.name === 'conflict.resolve')
    return resolveOutcome(result, request.messages.at(-1)?.content ?? '');
  return 'Done.';
}

interface Hit {
  readonly ref: string;
  readonly title: string;
  readonly snippet: string;
}

/** The curator rejects the demo's placeholder answers and leaves the rest to a real model. */
function curate(request: ModelRequest, agent: string, content: string): MockReplySpec {
  const placeholders = [...content.matchAll(CANDIDATE)]
    .filter((m) => m[2]?.includes(PLACEHOLDER))
    .map((m) => m[1] as string)
    .slice(0, 10);
  if (placeholders.length > 0 && offers(request, 'knowledge.reject')) {
    const reason = 'A placeholder answer from the offline demo model; nothing to keep.';
    return {
      toolCalls: [{ name: 'knowledge.reject', arguments: { candidates: placeholders, reason } }],
    };
  }
  return `${agent} leaves curation to a real model: the offline demo model does not edit the wiki.`;
}

/** A new hire says hello in its department's channel, mentioning nobody, so nobody is woken. */
function introduce(
  request: ModelRequest,
  agent: string,
  role: string,
  department: string,
): MockReplySpec {
  const body = `Hello ${department}, I am ${agent}, the new ${role}. I run on the offline demo model, so my work is scripted until a model provider is configured.`;
  if (!offers(request, 'message.send')) return body;
  return { toolCalls: [{ name: 'message.send', arguments: { to: department, body } }] };
}

/** Answers whoever woke the agent: in the channel that mentioned it, else directly. */
function reply(request: ModelRequest, agent: string, extra: string): MockReplySpec {
  const body = [
    `This is ${agent}, answering with the offline demo model, so this reply is scripted.`,
    ...(extra ? [extra] : []),
    'Configure a model provider in config.yaml in your Directorate home to put me to work.',
  ].join(' ');
  if (!offers(request, 'message.send')) return body;
  const woken = WOKEN_BY.exec(wakeContext(request));
  const [, author, how, message, channel] = woken ?? [];
  const args =
    !author || !message || !channel
      ? { to: 'board', body }
      : how === 'mentioned you' && channel.startsWith('#')
        ? { to: channel, body, reply_to: message }
        : { to: author, body };
  return { toolCalls: [{ name: 'message.send', arguments: args }] };
}

/** A knowledge base result quoted in a reply, without the mentions that would wake anyone. */
function cited(title: string, ref: string, text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const quote = flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat;
  return unmention(`The knowledge base has "${title}" (${ref}) on this: ${quote}`);
}

/** A sentence that asks something, rather than a greeting such as "Hello?". */
function isQuestion(text: string): boolean {
  return text.endsWith('?') && text.split(/\s+/).length >= 4;
}

function unmention(text: string): string {
  return text.replace(/@(?=[a-z0-9])/gi, '');
}

/** The wake's context: the first user message. */
function wakeContext(request: ModelRequest): string {
  return request.messages.find((m) => m.role === 'user')?.content ?? '';
}

function offers(request: ModelRequest, tool: string): boolean {
  return request.tools?.some((t) => t.name === tool) ?? false;
}

function parseResult(content: string): { readonly [key: string]: JsonValue } {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { [key: string]: JsonValue })
      : {};
  } catch {
    return {};
  }
}

export function demoRules(): MockRule[] {
  return [{ match: { model: 'scripted' }, reply: demoReply }];
}

/** A mock provider that runs the demo script for `mock/scripted` and echoes other mock models. */
export function createDemoProvider(): MockProvider {
  return new MockProvider({ rules: demoRules(), fallback: 'echo' });
}

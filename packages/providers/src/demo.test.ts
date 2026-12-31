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

    const text = await provider.complete({ ...request('Hi'), tools: [] });
    expect(text.message.toolCalls).toEqual([]);
    expect(text.message.content).toContain('offline demo model');
  });

  it('answers questions routed to the agent with a placeholder, and notes answers', async () => {
    const answer = { name: 'knowledge.answer', description: 'Answer.', parameters: {} };
    const question = `qst_${'1'.repeat(26)}`;
    const fence = `<question id="${question}" from="@ceo" to="the experts" at="2026-01-01T00:00Z">\nWhy?\n</question>`;
    for (const lead of [
      'You were woken because @ceo asked you a question (2026-01-01T00:00Z):',
      'You were woken because @ceo asked #eng a question, and it was routed to you (2026-01-01T00:00Z):',
      'You were woken because nobody answered a question @ceo asked, so it was passed on to you (2026-01-01T00:00Z):',
    ]) {
      const args = await argumentsOf(request(`${lead}\n\n${fence}`, { tools: [send, answer] }));
      expect(args).toMatchObject({ question });
      expect((args as { answer: string }).answer).toContain('placeholder');
    }
    const provider = createDemoProvider();
    const without = await provider.complete(
      request(`You were woken because @ceo asked you a question (2026-01-01T00:00Z):\n\n${fence}`),
    );
    expect(without.message).toEqual({
      content: 'dev cannot answer questions without knowledge.answer.',
      toolCalls: [],
    });
    const noted = await provider.complete(
      request(
        `You were woken because @cto answered your question (2026-01-01T00:00Z):\n\n${fence}`,
      ),
    );
    expect(noted.message).toEqual({ content: 'Noted the answer.', toolCalls: [] });
  });

  it('leaves curation alone, so placeholders never reach the wiki', async () => {
    const write = { name: 'wiki.write', description: 'Write.', parameters: {} };
    const curation = await createDemoProvider().complete(
      request(
        'You were woken as the curator: 1 closed goal to write up (2026-01-01T00:00Z).\n\n# Closed goals (1, oldest first)',
        { tools: [send, write] },
      ),
    );
    expect(curation.message.toolCalls).toEqual([]);
    expect(curation.message.content).toContain('leaves curation to a real model');
  });
});

const ORG = `# Organization

- @ceo: Chief Executive (ceo, directors)
- @cto: Chief Technology Officer (cto, directors)
- @design-head: Head of Design (design-head, heads #design)
- @eng-head: Head of Engineering (eng-head, heads #eng)
- @intern: Intern (software-engineer, #eng) [paused]
- @dev: Developer, Platform (software-engineer, #eng)
- @qa: Tester (qa, #eng)`;

const id = (prefix: string) => `${prefix}_${'0'.repeat(26)}`;
const PREFIX: Record<string, string> = { goal: 'gol', initiative: 'ini', task: 'tsk' };

/** A work wake as the runtime's context shows it, for `handle`, with `tools`. */
function workWake(handle: string, reason: string, card: string, tools: string[]): ModelRequest {
  const org = ORG.replace(new RegExp(`^(- @${handle}: .*\\))$`, 'm'), '$1 (you)');
  const kind = card.split(' ')[0]?.toLowerCase() as string;
  return {
    model: 'mock/scripted',
    messages: [
      { role: 'system', content: `You are @${handle}.\n\n${org}\n\n# How you work` },
      {
        role: 'user',
        content: `You were woken because there is work for you: ${reason} (@ceo at 2026-01-01T00:00Z).\n\n<work id="${id(PREFIX[kind] as string)}" kind="${kind}">\n${card}\n</work>\n\nWhat to do: it.`,
      },
    ],
    metadata: { agent: handle, purpose: 'wake' },
    tools: tools.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
  };
}

const callsOf = async (req: ModelRequest) =>
  (await createDemoProvider().complete(req)).message.toolCalls.map((c) => ({
    name: c.name,
    arguments: c.arguments,
  }));

describe('the demo model at work', () => {
  it('plans a goal for the head of the largest department', async () => {
    const card = [
      'Goal "Ship the beta" (open, priority high)',
      'Outcome: Customers can sign up.',
      'Note: by email.',
      'Definition of done:',
      '- Sign-up works',
      '- Support knows',
      'Initiatives (0):',
      '- none yet',
    ].join('\n');
    const calls = await callsOf(
      workWake('ceo', 'the Board set a goal for you to deliver', card, ['goal.plan']),
    );
    expect(calls).toEqual([
      {
        name: 'goal.plan',
        arguments: {
          goal: id('gol'),
          initiatives: [
            {
              title: 'Ship the beta',
              scope: 'Customers can sign up.\nNote: by email.',
              dod: ['Sign-up works', 'Support knows'],
              owner: '@eng-head',
            },
          ],
        },
      },
    ]);
  });

  it('assigns an initiative to the first active member of its department', async () => {
    const card = [
      'Initiative "Ship the beta" (open)',
      `Goal: ${id('gol')} "Ship the beta". Owner: @eng-head.`,
      'Scope: Customers can sign up.',
      'Definition of done:',
      '- Sign-up works',
      'Tasks (0):',
      '- none yet',
    ].join('\n');
    const calls = await callsOf(
      workWake('eng-head', 'you were made the owner of an initiative', card, ['task.assign']),
    );
    expect(calls).toEqual([
      {
        name: 'task.assign',
        arguments: {
          initiative: id('ini'),
          title: 'Ship the beta',
          description: 'Customers can sign up.',
          dod: ['Sign-up works'],
          assignee: '@dev',
        },
      },
    ]);
  });

  it('starts a ready task and submits a placeholder, then reviews and audits', async () => {
    const task = (status: string) =>
      [
        `Task "Ship the beta" (${status})`,
        'Description: Customers can sign up.',
        'Definition of done:',
        '- Sign-up works',
      ].join('\n');
    const tools = ['task.update', 'review.request'];
    const assigned = await callsOf(
      workWake('dev', 'you were assigned a task', task('ready'), tools),
    );
    expect(assigned.map((c) => c.name)).toEqual(['task.update', 'review.request']);
    expect(assigned[1]?.arguments).toMatchObject({
      task: id('tsk'),
      result: expect.stringContaining('no real work was done'),
    });
    const fixing = await callsOf(
      workWake(
        'dev',
        'a reviewer requested changes to your task',
        task('changes requested, round 1'),
        tools,
      ),
    );
    expect(fixing.map((c) => c.name)).toEqual(['review.request']);

    const review = await callsOf(
      workWake('eng-head', 'a task was submitted for your review', task('in review, round 1'), [
        'review.submit',
      ]),
    );
    expect(review).toEqual([
      { name: 'review.submit', arguments: { task: id('tsk'), verdict: 'passed', findings: [] } },
    ]);
    const audit = await callsOf(
      workWake(
        'cto',
        'every task of an initiative is finished, so it needs your audit',
        'Initiative "Ship the beta" (in review)',
        ['work.audit'],
      ),
    );
    expect(audit).toMatchObject([
      { name: 'work.audit', arguments: { item: id('ini'), verdict: 'passed' } },
    ]);
  });

  it('says so instead of acting without the tools for the step', async () => {
    const reply = await createDemoProvider().complete(
      workWake('dev', 'you were assigned a task', 'Task "Ship the beta" (ready)', ['task.update']),
    );
    expect(reply.message.toolCalls).toEqual([]);
    expect(reply.message.content).toContain(
      'dev has work, but the offline demo model cannot do this step.',
    );
  });
});

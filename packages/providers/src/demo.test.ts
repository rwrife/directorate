import type { ModelRequest } from '@directorate/core';
import { describe, expect, it } from 'vitest';
import { createDemoProvider } from './demo.js';
import { DEMO_PLACE_REASON, DEMO_RESOLVE_REASON, DEMO_REVIEW_NOTE } from './demo-governance.js';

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

const bodyOf = (message: { toolCalls: readonly { arguments: unknown }[] }) =>
  (message.toolCalls[0]?.arguments as { body?: string } | undefined)?.body ?? '';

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

  it('cites what the knowledge base has on the message, mentioning no one', async () => {
    const args = await argumentsOf(
      request(
        [
          'You were woken because board sent you a direct message (message 0123456789ab in your direct messages with board):',
          '',
          '<message id="0123456789ab" from="board" at="2026-01-01T00:00Z">\nWhen do we release?\n</message>',
          '',
          '# From the knowledge base',
          '',
          '<knowledge ref="pag_01ABC" source="wiki" title="Release schedule">\nWe release on Fridays; ask @cto.\n</knowledge>',
        ].join('\n'),
      ),
    );
    expect(args).toMatchObject({ to: 'board' });
    const body = (args as { body: string }).body;
    expect(body).toContain(
      'The knowledge base has "Release schedule" (pag_01ABC) on this: We release on Fridays; ask cto.',
    );
    expect(body).not.toContain('@');
  });

  it('searches, then asks the experts, when asked something the context has nothing on', async () => {
    const search = { name: 'knowledge.search', description: 'Search.', parameters: {} };
    const ask = { name: 'knowledge.ask', description: 'Ask.', parameters: {} };
    const wake = request(
      'You were woken because board sent you a direct message (message 0123456789ab in your direct messages with board):\n\n<message id="0123456789ab" from="board" at="2026-01-01T00:00Z">\nWho owns billing now?\n</message>',
      { tools: [send, search, ask] },
    );
    const provider = createDemoProvider();
    const step = async (...turns: [string, string][]) => {
      const messages = [...wake.messages];
      turns.forEach(([name, result], i) => {
        messages.push(
          { role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name, arguments: {} }] },
          { role: 'tool', toolCallId: `c${i}`, content: result },
        );
      });
      return (await provider.complete({ ...wake, messages })).message;
    };

    expect((await step()).toolCalls[0]).toMatchObject({
      name: 'knowledge.search',
      arguments: { query: 'Who owns billing now?' },
    });
    // Finding only the message that asked, it asks the experts.
    const self = JSON.stringify({
      ok: true,
      results: [{ ref: '0123456789ab', source: 'message', title: 'board', snippet: 'Who?' }],
    });
    expect((await step(['knowledge.search', self])).toolCalls[0]).toMatchObject({
      name: 'knowledge.ask',
      arguments: { question: 'Who owns billing now?' },
    });
    const asked = JSON.stringify({ ok: true, question: 'qst_1', routed_to: '@cto' });
    const told = await step(['knowledge.search', self], ['knowledge.ask', asked]);
    expect(told.toolCalls[0]?.arguments).toMatchObject({ to: 'board' });
    expect(bodyOf(told)).toContain(
      'Nothing in the knowledge base answers this yet, so I asked cto (qst_1).',
    );
    expect((await step(['knowledge.ask', asked], ['message.send', '{"ok":true}'])).content).toBe(
      'Done.',
    );

    // A search that finds something is cited instead.
    const found = JSON.stringify({
      ok: true,
      results: [{ ref: 'qst_2', source: 'question', title: 'Billing owner', snippet: 'Ana.' }],
    });
    expect(bodyOf(await step(['knowledge.search', found]))).toContain(
      '"Billing owner" (qst_2) on this: Ana.',
    );

    // Statements and greetings are answered without searching.
    const statement = await provider.complete({
      ...wake,
      messages: [
        wake.messages[0] as ModelRequest['messages'][number],
        {
          role: 'user',
          content:
            'You were woken because board sent you a direct message (message 0123456789ab in your direct messages with board):\n\n<message id="0123456789ab" from="board" at="2026-01-01T00:00Z">\nHello?\n</message>',
        },
      ],
    });
    expect(statement.message.toolCalls[0]?.name).toBe('message.send');
  });

  it("rejects the demo's own placeholder answers as the curator, and leaves the rest", async () => {
    const reject = { name: 'knowledge.reject', description: 'Reject.', parameters: {} };
    const candidate = (id: string, text: string) =>
      `<candidate id="${id}" from="@cto" kind="faq" for="an answered question" size="99 characters" at="2026-01-01T00:00Z">\nTitle: Who?\n${text}\n</candidate>`;
    const lead = [
      'You were woken as the curator: 2 candidates to review (2026-01-01T00:00Z).',
      '',
      '# Candidates to review (2, oldest first)',
      '',
      candidate(
        'qst_1',
        'This is cto, answering with the offline demo model, so this answer is a placeholder.',
      ),
      candidate('kcd_2', 'A real answer.'),
    ].join('\n');
    const curation = await createDemoProvider().complete(request(lead, { tools: [send, reject] }));
    expect(curation.message.toolCalls).toEqual([
      {
        id: 'call_0_0',
        name: 'knowledge.reject',
        arguments: {
          candidates: ['qst_1'],
          reason: 'A placeholder answer from the offline demo model; nothing to keep.',
        },
      },
    ]);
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

describe('the demo model and governance', () => {
  const tools = (names: string[]) =>
    names.map((name) => ({ name, description: name, parameters: { type: 'object' } }));
  const DM =
    'You were woken because board sent you a direct message (message 0123456789ab in your direct messages with the Board):';
  const asked = (body: string, options: { org?: string; tools?: string[] } = {}): ModelRequest => ({
    model: 'mock/scripted',
    messages: [
      {
        role: 'system',
        content: `You are @cto.\n\n${(options.org ?? ORG).replace('(cto, directors)', '(cto, directors) (you)')}\n\n# How you work`,
      },
      {
        role: 'user',
        content: `${DM}\n\n<message id="0123456789ab" from="board">\n${body}\n</message>`,
      },
    ],
    metadata: { agent: 'cto', purpose: 'wake' },
    tools: tools(options.tools ?? ['message.send', 'org.propose_hire']),
  });

  it('proposes a hire like the first active member of the department asked for', async () => {
    expect(await callsOf(asked('Please hire a developer for #eng.'))).toEqual([
      {
        name: 'org.propose_hire',
        arguments: {
          handle: 'dev-2',
          name: 'Software Engineer 2',
          department: '#eng',
          like: '@dev',
          reason: 'The Board asked: "Please hire a developer for #eng."',
        },
      },
    ]);
    // Taken handles are skipped, paused agents' included; no department named means the largest.
    const taken = `${ORG}\n- @dev-2: Second (software-engineer, #eng) [paused]`;
    expect(await argumentsOf(asked('Can you hire someone?', { org: taken }))).toMatchObject({
      handle: 'dev-3',
      department: '#eng',
    });
  });

  it('says why it cannot hire, and leaves hiring to directors who may', async () => {
    const design = await argumentsOf(asked('Please hire a designer for #design.'));
    expect(design).toMatchObject({ to: 'board' });
    expect((design as { body: string }).body).toContain(
      'I cannot hire for #design offline: the demo model only hires someone like a member of the department, and it has none.',
    );
    const cannot = await callsOf(asked('Please hire a developer.', { tools: ['message.send'] }));
    expect(cannot.map((c) => c.name)).toEqual(['message.send']);
  });

  it('tells the asker where the request waits, or why it was refused', async () => {
    const after = (content: string): ModelRequest => {
      const request = asked('Please hire a developer for #eng.');
      return {
        ...request,
        messages: [
          ...request.messages,
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_0_0', name: 'org.propose_hire', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'call_0_0', content },
        ],
      };
    };
    const approval = `apr_${'0'.repeat(26)}`;
    const pending = await argumentsOf(
      after(
        JSON.stringify({ ok: false, pending: true, approval, waits_for: '@ciso, then the Board' }),
      ),
    );
    expect(pending).toMatchObject({ to: 'board' });
    expect((pending as { body: string }).body).toContain(
      `I proposed the hire; it is approval ${approval}, waiting for ciso, then the Board.`,
    );
    const refused = await argumentsOf(after('Error: The handle @dev-2 is taken'));
    expect((refused as { body: string }).body).toContain(
      'I could not propose the hire: The handle dev-2 is taken',
    );
  });

  it('approves the requests that reach a reviewer, saying no real check was made', async () => {
    const approval = `apr_${'0'.repeat(26)}`;
    const review = (names: string[]): ModelRequest => ({
      model: 'mock/scripted',
      messages: [
        { role: 'system', content: 'You are @ciso.' },
        {
          role: 'user',
          content: `You were woken to review approval ${approval}, asked by @cto:\n\n<approval id="${approval}">\nHire @dev-2\n</approval>`,
        },
      ],
      metadata: { agent: 'ciso', purpose: 'wake' },
      tools: tools(names),
    });
    expect(await callsOf(review(['approval.review']))).toEqual([
      {
        name: 'approval.review',
        arguments: { approval, verdict: 'approved', note: DEMO_REVIEW_NOTE },
      },
    ]);
    const noted = await createDemoProvider().complete(review(['message.send']));
    expect(noted.message).toEqual({ content: 'Noted the decision.', toolCalls: [] });
  });

  it('moves the agents of an office that went away where the Overseer would, as the CEO', async () => {
    const lines = [
      '- @cto works from Old Laptop, which is away. It can work from Big Server or Desk. Unless it is moved first, the Overseer moves it to Big Server at 2026-05-01T11:30Z (in 25 minutes).',
      '- @ios works from Old Laptop, which is away. It can work from Desk. It is pinned, so only the Board moves it.',
      '- @dev works from Desk, which cannot host it: Desk does not serve openai. It can work from Big Server. The Overseer leaves it there, since its office is present.',
    ];
    const wake = (stranded: string[], names = ['message.send', 'org.place']): ModelRequest => ({
      model: 'mock/scripted',
      messages: [
        { role: 'system', content: 'You are @ceo.' },
        {
          role: 'user',
          content: [
            'You were woken because the Overseer reported Old Laptop away: no office has heard from it since 2026-05-01T09:00Z.',
            '',
            'Agents that cannot work where they are (the Overseer acts at Desk):',
            ...stranded,
            'Move an agent with org.place to an office that can host it, saying why, or leave it to the Overseer.',
          ].join('\n'),
        },
      ],
      metadata: { agent: 'ceo', purpose: 'wake' },
      tools: tools(names),
    });
    expect(await callsOf(wake(lines))).toEqual([
      {
        name: 'org.place',
        arguments: {
          agent: '@cto',
          office: 'Big Server',
          from: 'Old Laptop',
          reason: DEMO_PLACE_REASON,
        },
      },
    ]);
    const none = await createDemoProvider().complete(wake(lines.slice(1)));
    expect(none.message).toEqual({
      content:
        'Left the agents of Old Laptop where they are: the Overseer would move none of them now.',
      toolCalls: [],
    });
    expect((await callsOf(wake(lines, ['message.send']))).map((c) => c.name)).toEqual([
      'message.send',
    ]);

    const after = async (content: string) => {
      const request = wake(lines);
      const placed = await createDemoProvider().complete({
        ...request,
        messages: [
          ...request.messages,
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_0_0', name: 'org.place', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'call_0_0', content },
        ],
      });
      return placed.message.content;
    };
    const approval = `apr_${'0'.repeat(26)}`;
    expect(
      await after(JSON.stringify({ ok: false, pending: true, approval, waits_for: 'the Board' })),
    ).toBe(`Asked to move the agents; approval ${approval} waits for the Board.`);
    expect(await after(JSON.stringify({ ok: true, moved: '@cto', to: 'Big Server' }))).toBe(
      'Moved @cto to Big Server.',
    );
    expect(await after('Error: Big Server cannot host @cto: Big Server is away.')).toBe(
      'Could not move the agents: Big Server cannot host @cto: Big Server is away.',
    );
  });

  it('keeps what is there when a conflict falls to the agent', async () => {
    const present = 'a'.repeat(64);
    const wake = (names: string[]): ModelRequest => ({
      model: 'mock/scripted',
      messages: [
        { role: 'system', content: 'You are @eng-head.' },
        {
          role: 'user',
          content: [
            'You were woken because a conflict on the company file departments/eng/standards.md falls to you (conflict 0123456789ab).',
            '',
            `<conflict id="0123456789ab" on="departments/eng/standards.md" present="${present}">`,
            'Why: It changed the same lines as another change.',
            '</conflict>',
          ].join('\n'),
        },
      ],
      metadata: { agent: 'eng-head', purpose: 'wake' },
      tools: tools(names),
    });
    expect(await callsOf(wake(['message.send', 'conflict.resolve']))).toEqual([
      {
        name: 'conflict.resolve',
        arguments: {
          conflict: '0123456789ab',
          against: present,
          keep: 'current',
          reason: DEMO_RESOLVE_REASON,
        },
      },
    ]);
    expect((await createDemoProvider().complete(wake(['message.send']))).message).toEqual({
      content:
        'Left the conflict on the company file departments/eng/standards.md to wait for the Board: I cannot resolve conflicts.',
      toolCalls: [],
    });

    const after = async (content: string) => {
      const request = wake(['conflict.resolve']);
      const resolved = await createDemoProvider().complete({
        ...request,
        messages: [
          ...request.messages,
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_0_0', name: 'conflict.resolve', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'call_0_0', content },
        ],
      });
      return resolved.message.content;
    };
    const approval = `apr_${'0'.repeat(26)}`;
    expect(
      await after(JSON.stringify({ ok: false, pending: true, approval, waits_for: 'the Board' })),
    ).toBe(`Asked to keep what is there; approval ${approval} waits for the Board.`);
    expect(await after(JSON.stringify({ ok: true, resolved: '0123456789ab' }))).toBe(
      'Kept what is there in conflict 0123456789ab, without real judgement.',
    );
    expect(await after('Error: You handed it to the Board already')).toBe(
      'Could not resolve the conflict: You handed it to the Board already',
    );
  });
});

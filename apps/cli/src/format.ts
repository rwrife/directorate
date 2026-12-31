import type {
  AgentDetail,
  AgentSummary,
  ApprovalDetail,
  ApprovalSummary,
  AuditInfo,
  BoardAdoptionView,
  BoardView,
  BudgetView,
  CancellationInfo,
  CandidateInfo,
  ChannelInfo,
  CompanyDetail,
  CompanySummary,
  ConflictDetail,
  ConflictView,
  DiffLineView,
  EventRecord,
  GoalDetail,
  GoalSummary,
  InitiativeDetail,
  InitiativeTree,
  MeshRelayView,
  MeshView,
  MessageInfo,
  OrgProblemInfo,
  PageDetail,
  PageSummary,
  PolicyRuleInfo,
  QuestionDetail,
  QuestionSummary,
  SearchResults,
  StrandedAgentView,
  TaskDetail,
  TaskSummary,
  WakeSummary,
} from '@directorate/shared';

/** Left-aligned columns separated by two spaces, with an upper-case header row. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const all = [headers.map((h) => h.toUpperCase()), ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((row) => (row[i] ?? '').length)));
  return all
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/** `key  value` lines with the keys padded to one width. */
export function fields(entries: readonly (readonly [string, string])[], indent = '  '): string {
  const width = Math.max(...entries.map(([key]) => key.length));
  return entries.map(([key, value]) => `${indent}${key.padEnd(width)}  ${value}`).join('\n');
}

export function companyRows(companies: readonly CompanySummary[]): string {
  return table(
    ['slug', 'name', 'autonomy', 'offices', 'events'],
    companies.map((c) => [c.slug, c.name, c.autonomy, String(c.offices), String(c.events)]),
  );
}

export function companyCard(company: CompanyDetail): string {
  const offices = company.officeList
    .map((o) => `${o.name} (${o.id})${o.status === 'enrolled' ? '' : ` [${o.status}]`}`)
    .join(', ');
  const lines = [
    `${company.name} (${company.slug})`,
    fields([
      ['id', company.id],
      ['template', company.template ?? '(none)'],
      ['autonomy', company.autonomy],
      ['created', company.createdAt],
      ['events', String(company.events)],
      ['offices', offices],
      ['folder', company.repo.path],
      ['commit', company.repo.head ? company.repo.head.slice(0, 12) : '(not versioned)'],
      ...(company.rejected > 0
        ? ([['rejected', `${company.rejected} ledger entries`]] as const)
        : []),
      ...(company.approvalsWaiting > 0
        ? ([['approvals', `${company.approvalsWaiting} waiting for you`]] as const)
        : []),
      ...(company.definitionProblem
        ? ([
            ['files', `invalid, running on the last valid ones: ${company.definitionProblem}`],
          ] as const)
        : []),
      ...(company.conflicts.open > 0
        ? ([
            [
              'conflicts',
              `${company.conflicts.open} open, ${company.conflicts.waitingForBoard} waiting for you: directorate conflict list ${company.slug}`,
            ],
          ] as const)
        : []),
      ...(company.boardRefusal
        ? ([['board', 'this office cannot act for the Board']] as const)
        : []),
      ...(company.waitingForBoard.length > 0
        ? ([
            [
              'waiting',
              `${count(company.waitingForBoard.length, 'edit')} for this office to act for the Board: ${company.waitingForBoard.join(', ')}`,
            ],
          ] as const)
        : []),
    ]),
    '',
    'Departments',
    indent(
      table(
        ['id', 'name', 'head', 'sponsor', 'review gate'],
        company.departments.map((d) => [
          d.id,
          d.name,
          d.head,
          d.sponsor,
          d.reviewGate ? 'yes' : 'no',
        ]),
      ),
    ),
    '',
    'Agents',
    indent(agentRows(company.agents)),
  ];
  if (company.orgProblems.length > 0) lines.push('', orgProblems(company.orgProblems));
  return lines.join('\n');
}

export function agentRows(agents: readonly AgentSummary[]): string {
  return table(
    ['handle', 'name', 'tier', 'department', 'reports to', 'status', 'model'],
    agents.map((a) => [
      a.handle,
      a.name,
      String(a.tier),
      a.department ?? '-',
      a.reportsTo,
      a.awake ? `${a.status}, awake` : a.status,
      a.model,
    ]),
  );
}

export function orgProblems(problems: readonly OrgProblemInfo[]): string {
  return ['Problems', ...problems.map((p) => `  ${p.message}`)].join('\n');
}

export function agentCard(agent: AgentDetail): string {
  const lines = [
    `${agent.name} (@${agent.handle})`,
    fields([
      ['id', agent.id],
      ['role', agent.role],
      ['tier', `${agent.tier} (${TIERS[agent.tier]})`],
      ['department', agent.department ?? '-'],
      ['reports to', agent.reportsTo],
      ['status', agent.awake ? `${agent.status}, awake now` : agent.status],
      ['home office', `${agent.homeOfficeName} (${agent.homeOffice})`],
      ['model', agent.model],
      ['tools', agent.tools.length > 0 ? agent.tools.join(', ') : '(none)'],
      ['skills', agent.skills.length > 0 ? agent.skills.join(', ') : '(none)'],
      ['file', agent.definitionPath ?? '(missing)'],
      [
        'hired',
        `${agent.source === 'template' ? 'from the template' : `by ${agent.hirer.name === 'board' ? 'the Board' : agent.hirer.name}`} (${agent.hiredBy.slice(0, 12)})`,
      ],
      ...(agent.reason ? [['why', agent.reason] as [string, string]] : []),
      ...(agent.buddy ? [['buddy', agent.buddy.name] as [string, string]] : []),
      ...(agent.statusChange ? [statusChange(agent.statusChange)] : []),
      ['activity', activity(agent.activity)],
      ...(agent.placement ? [['placement', placementText(agent.placement)] as const] : []),
      ...offices(agent.offices),
    ]),
  ];
  const persona = agent.persona.trim();
  if (persona) lines.push('', indent(persona));
  return lines.join('\n');
}

const TIERS = { 1: 'director', 2: 'department head', 3: 'individual contributor' } as const;

function placementText(placement: NonNullable<AgentDetail['placement']>): string {
  const { requires, prefers, pin } = placement;
  const needs = [
    requires?.os,
    requires?.arch,
    ...(requires?.tools ?? []),
    ...Object.entries(requires?.labels ?? {}).map(([key, value]) => `${key}: ${value}`),
  ].filter((need): need is string => !!need);
  const wants = Object.entries(prefers?.labels ?? {}).map(([key, value]) => `${key}: ${value}`);
  return (
    [
      pin ? `pinned to ${pin}` : null,
      needs.length > 0 ? `requires ${needs.join(', ')}` : null,
      wants.length > 0 ? `prefers ${wants.join(', ')}` : null,
    ]
      .filter((part) => part !== null)
      .join('; ') || '(none)'
  );
}

/** Where the agent can work, and why not elsewhere. */
function offices(fits: AgentDetail['offices']): (readonly [string, string])[] {
  const eligible = fits.filter((fit) => fit.eligible).map((fit) => fit.name);
  return [
    ['can work at', eligible.length > 0 ? eligible.join(', ') : 'no office'],
    ...fits
      .filter((fit) => !fit.eligible)
      .map((fit) => ['not at', `${fit.name}: ${fit.reasons.join('; ')}`] as const),
  ];
}

function statusChange(change: NonNullable<AgentDetail['statusChange']>): [string, string] {
  const when = minute(change.at);
  if (change.status === 'archived') {
    return [
      'offboarded',
      `${when}, work handed to ${change.successor?.name ?? '-'}: ${change.note}`,
    ];
  }
  const what = change.status === 'paused' ? 'paused' : 'resumed';
  return [what, change.note ? `${when}: ${change.note}` : when];
}

function activity(a: AgentDetail['activity']): string {
  if (a.wakes === 0) return 'never woken';
  const usage = `${count(a.wakes, 'wake')}, ${count(a.modelCalls, 'model call')}, ${count(a.inputTokens + a.outputTokens, 'token')}`;
  const last = a.lastWokeAt ? `; last woke ${minute(a.lastWokeAt)}` : '';
  return `${usage}${last}${a.lastOutcome ? ` (${a.lastOutcome})` : ''}`;
}

/** What a wake did, then the messages it posted. */
export function wakeLines(summary: WakeSummary): string {
  const how =
    summary.outcome === 'failed'
      ? `failed: ${summary.error ?? 'unknown error'}`
      : summary.outcome === 'limit'
        ? `stopped at the ${summary.limit?.replace('_', ' ')} limit`
        : 'done';
  const lines = [
    `@${summary.handle} woke and went back to sleep (${how}): ${count(summary.modelCalls, 'model call')}, ${count(summary.inputTokens + summary.outputTokens, 'token')}, read ${count(summary.read, 'message')}.`,
  ];
  if (summary.posted.length === 0) lines.push('It posted nothing.');
  else lines.push('', messageLines(summary.posted, { channel: true }));
  return lines.join('\n');
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
}

/** `a`, `a and b`, or `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

export function channelRows(channels: readonly ChannelInfo[]): string {
  return table(
    ['channel', 'messages', 'last message', 'id'],
    channels.map((c) => [
      c.name,
      String(c.messages),
      c.lastMessageAt ? minute(c.lastMessageAt) : '-',
      c.id,
    ]),
  );
}

/** Messages as aligned lines: id prefix, time, [channel,] author and body. */
export function messageLines(
  messages: readonly MessageInfo[],
  options: { channel?: boolean } = {},
): string {
  const author = Math.max(...messages.map((m) => m.authorName.length));
  const channel = Math.max(...messages.map((m) => m.channelName.length));
  return messages
    .map((m) => {
      const head = [
        m.id.slice(0, MESSAGE_ID_PREFIX),
        minute(m.postedAt),
        ...(options.channel ? [m.channelName.padEnd(channel)] : []),
        m.authorName.padEnd(author),
      ].join('  ');
      const pad = ' '.repeat(head.length + 2);
      const [first, ...rest] = m.body.split('\n');
      return [`${head}  ${first}`, ...rest.map((line) => `${pad}${line}`)].join('\n').trimEnd();
    })
    .join('\n');
}

export function pageRows(pages: readonly PageSummary[]): string {
  return table(
    ['path', 'status', 'version', 'title'],
    pages.map((p) => [
      p.path,
      `${p.status}${p.restricted ? ' (restricted)' : ''}`,
      String(p.version),
      p.title,
    ]),
  );
}

/** A page: its record, then its Markdown. */
export function pageCard(page: PageDetail): string {
  const lines = [
    `${page.title} (${page.id})`,
    fields([
      ['path', page.path],
      ['kind', page.kind],
      ['status', `${page.status}${page.supersededBy ? ` by ${page.supersededBy}` : ''}`],
      ['version', `${page.version} (revision ${page.revision})`],
      ['department', page.department ?? '(none)'],
      ['readers', page.acl ? page.acl.read.join(', ') : 'everyone'],
      ['updated', `${minute(page.updatedAt)} by ${page.revisions.at(-1)?.by.name ?? '?'}`],
      ['reviewed', minute(page.reviewedAt)],
    ]),
  ];
  if (page.sources.length > 0) lines.push('', 'Sources', ...page.sources.map((s) => `  - ${s}`));
  if (page.candidates.length > 0) {
    lines.push('', 'Promoted candidates', ...page.candidates.map((c) => `  - ${c}`));
  }
  lines.push('', page.body);
  return lines.join('\n');
}

export function candidateRows(candidates: readonly CandidateInfo[]): string {
  return table(
    ['id', 'source', 'status', 'by', 'page', 'title'],
    candidates.map((c) => [
      c.id,
      c.source,
      c.status,
      c.proposedBy.name,
      c.page ?? '(new)',
      c.title,
    ]),
  );
}

export function approvalRows(approvals: readonly ApprovalSummary[]): string {
  return table(
    ['id', 'status', 'from', 'action', 'waiting on', 'summary'],
    approvals.map((a) => [
      a.id,
      a.status,
      a.requester.name,
      a.tool ?? 'decision',
      a.waitingOn?.name ?? '-',
      a.summary,
    ]),
  );
}

/** An approval: what was asked and why, who decided, and how the action went. */
export function approvalCard(approval: ApprovalDetail): string {
  const lines = [
    `Approval ${approval.id}`,
    fields([
      ['status', approval.status],
      ['from', approval.requester.name],
      ['action', approval.tool ? `${approval.tool} (${approval.class})` : 'a decision'],
      ['required by', approval.rule],
      ['reviewers', approval.reviewers.map((r) => r.name).join(', then ')],
      ...(approval.waitingOn ? [['waiting on', approval.waitingOn.name] as const] : []),
      ['asked', minute(approval.requestedAt)],
      ...(approval.decidedAt ? [['decided', minute(approval.decidedAt)] as const] : []),
    ]),
    '',
    approval.summary,
  ];
  if (approval.reason.trim()) lines.push('', approval.reason.trim());
  if (approval.arguments) {
    lines.push('', 'Arguments', indent(JSON.stringify(approval.arguments, null, 2)));
  }
  for (const d of approval.decisions) {
    lines.push(
      '',
      `${d.verdict === 'approved' ? 'Approved' : 'Denied'} by ${d.by.name} at ${minute(d.at)}`,
    );
    if (d.note.trim()) lines.push(indent(d.note.trim()));
  }
  const { executed } = approval;
  if (executed) {
    lines.push(
      '',
      executed.ok
        ? `The action ran at ${minute(executed.at)}`
        : `The action could not run at ${minute(executed.at)}: ${executed.error}`,
    );
  }
  return lines.join('\n');
}

/** Enough of a conflict's id, or of a hash, to name it. */
export const CONFLICT_ID_PREFIX = 12;

/** Who resolves a conflict, and whether it waits for the Board. */
function conflictStatus(conflict: ConflictView): string {
  if (conflict.status === 'resolved') return 'resolved';
  if (!conflict.owner) return 'the Board resolves it';
  const owner = `@${conflict.owner.handle}`;
  return conflict.waitsForBoard
    ? `${owner}, or the Board: it waits for you`
    : `${owner} resolves it`;
}

export function conflictRows(conflicts: readonly ConflictView[]): string {
  return table(
    ['id', 'path', 'status', 'lost', 'since', 'reason'],
    conflicts.map((c) => [
      c.id.slice(0, CONFLICT_ID_PREFIX),
      c.path,
      conflictStatus(c),
      `${c.lost.by} at ${c.lost.officeName}`,
      minute(c.since),
      c.reason,
    ]),
  );
}

/** A conflict: both sides, what each changed from their base, and how to resolve it. */
export function conflictCard(conflict: ConflictDetail, slug: string): string {
  const id = conflict.id.slice(0, CONFLICT_ID_PREFIX);
  const side = (s: ConflictView['lost']) => `${s.by} at ${s.officeName}, ${minute(s.at)}`;
  const who = (by: string) => (by === 'board' ? 'The Board' : by);
  const lines = [
    `Conflict ${id} on ${conflict.path}`,
    fields([
      ['status', conflictStatus(conflict)],
      ['why', conflict.reason],
      ['lost', side(conflict.lost)],
      ['kept', conflict.kept ? side(conflict.kept) : 'no file'],
      ['present', conflict.present ? conflict.present.slice(0, CONFLICT_ID_PREFIX) : 'none'],
    ]),
  ];
  const { escalated, resolution } = conflict;
  if (escalated) {
    lines.push('', `${who(escalated.by)} handed it to the Board at ${minute(escalated.at)}:`);
    lines.push(indent(escalated.reason));
  }
  if (resolution) {
    const kept = {
      current: 'kept what was there',
      proposed: 'took the change that lost',
      merged: 'wrote merged text',
    }[resolution.keep];
    lines.push('', `${who(resolution.by)} ${kept} at ${minute(resolution.at)}:`);
    lines.push(indent(resolution.reason));
    return lines.join('\n');
  }
  lines.push(
    '',
    conflict.presentText === null
      ? 'There is no file now.'
      : 'What is there now changed from the base:',
    ...diffText(conflict.changes.present),
    '',
    conflict.proposedText === null
      ? 'The change that lost removes the file.'
      : 'What the change that lost would have written changed from the base:',
    ...diffText(conflict.changes.proposed),
    '',
    'To resolve it as the Board, keeping what is there or taking the change that lost:',
    `  directorate conflict resolve ${slug} ${id} --against ${conflict.present?.slice(0, CONFLICT_ID_PREFIX) ?? 'none'} --keep current|proposed --reason <why>`,
    conflict.kind === 'page'
      ? "or writing the two put together: --file <path> with the page's body, instead of --keep. Its title and readers stay."
      : 'or writing the two put together: --file <path> instead of --keep.',
  );
  return lines.join('\n');
}

/** The changed lines of a diff, with two lines around each change. */
function diffText(diff: readonly DiffLineView[]): string[] {
  if (diff.length === 0) return ['  (no comparison: the base is not known, or too much changed)'];
  const near = new Set<number>();
  diff.forEach((line, index) => {
    if (line.op === ' ') return;
    for (let i = index - 2; i <= index + 2; i++) near.add(i);
  });
  if (near.size === 0) return ['  (no change)'];
  const out: string[] = [];
  let last = -1;
  diff.forEach((line, index) => {
    if (!near.has(index)) return;
    if (last !== -1 && index > last + 1) out.push('  ...');
    out.push(`  ${line.op} ${line.text}`);
    last = index;
  });
  return out;
}

export function questionRows(questions: readonly QuestionSummary[]): string {
  return table(
    ['id', 'status', 'from', 'to', 'waiting on', 'title'],
    questions.map((q) => [
      q.id,
      q.status,
      q.asker.name,
      q.to,
      q.status === 'answered' ? '-' : q.waitingOn.map((a) => a.name).join(', '),
      q.title,
    ]),
  );
}

/** A question: its record, the question, and its answer if it has one. */
export function questionCard(question: QuestionDetail): string {
  const passedOn = question.escalationList.map((e) => `${e.to.name} at ${minute(e.at)}`);
  const lines = [
    `Question ${question.id}`,
    fields([
      ['status', question.status],
      ['from', question.asker.name],
      ['to', question.to],
      ['routed to', question.routedTo.map((r) => r.name).join(', ')],
      ...(passedOn.length > 0 ? [['passed on to', passedOn.join(', ')] as const] : []),
      ...(question.status === 'open'
        ? [['waiting on', question.waitingOn.map((a) => a.name).join(', ')] as const]
        : []),
      ['asked', minute(question.askedAt)],
      ...(question.inReplyTo ? [['asked while answering', question.inReplyTo] as const] : []),
    ]),
    '',
    question.body,
  ];
  if (question.kbHits.length > 0) {
    lines.push('', 'The knowledge base offered', ...question.kbHits.map((h) => `  - ${h}`));
  }
  const { answer } = question;
  if (answer) {
    lines.push('', `Answered by ${answer.by.name} at ${minute(answer.at)}`, '', answer.body);
    if (answer.citations.length > 0) {
      lines.push('', 'Citations', ...answer.citations.map((c) => `  - ${c}`));
    }
  }
  return lines.join('\n');
}

/** Search results, best first: title, then source, ref and score, then the snippet. */
export function searchLines(results: SearchResults): string {
  return results.hits
    .map((hit) =>
      [
        hit.title,
        `  ${hit.source}${hit.stale ? ' (stale)' : ''} · ${hit.ref} · score ${hit.score}`,
        ...(hit.snippet ? [`  ${hit.snippet}`] : []),
      ].join('\n'),
    )
    .join('\n\n');
}

/** Enough of a message id to reply to it. */
export const MESSAGE_ID_PREFIX = 10;

function minute(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

export function goalRows(goals: readonly GoalSummary[]): string {
  return table(
    ['id', 'status', 'priority', 'progress', 'title'],
    goals.map((g) => [g.id, g.status, g.priority, progress(g), g.title]),
  );
}

function progress(item: { tasks: number; tasksDone: number; initiatives?: number }): string {
  const tasks = `${item.tasksDone}/${item.tasks} tasks done`;
  return item.initiatives === undefined
    ? tasks
    : `${count(item.initiatives, 'initiative')}, ${tasks}`;
}

/** A goal, its definition of done, and its initiatives with their tasks. */
export function goalCard(goal: GoalDetail): string {
  const lines = [
    `${goal.title} (${goal.id})`,
    fields([
      ['status', goal.status],
      ['priority', goal.priority],
      ['owner', goal.owner?.name ?? '(none)'],
      ['sign-off', goal.signOffRequired ? 'required' : 'not required'],
      ['auditor', goal.auditor?.name ?? '(the Board)'],
      ['progress', progress(goal)],
      ['set', minute(goal.createdAt)],
    ]),
    '',
    'Outcome',
    indent(goal.outcome),
    '',
    'Definition of done',
    ...goal.dod.map((d) => `  - ${d}`),
    '',
    'Initiatives',
    goal.initiativeList.length > 0
      ? goal.initiativeList.map((i) => indent(initiativeBranch(i))).join('\n')
      : '  (none yet: the CEO plans them)',
  ];
  lines.push(...auditLines(goal.audits));
  if (goal.signOffs.length > 0) {
    lines.push(
      '',
      'Sign-off',
      ...goal.signOffs.map(
        (s) =>
          `  ${minute(s.at)}  ${s.approved ? 'approved' : 'rejected'}${s.note ? `: ${s.note}` : ''}`,
      ),
    );
  }
  lines.push(...cancellationLines(goal.cancellation));
  return lines.join('\n');
}

function initiativeBranch(initiative: InitiativeTree): string {
  const head = `${initiative.id}  ${initiative.status}  ${initiative.title} (${initiative.owner.name}, ${initiative.tasksDone}/${initiative.tasks} tasks done)`;
  if (initiative.taskList.length === 0) return head;
  return [head, indent(taskRows(initiative.taskList, { header: false }))].join('\n');
}

export function initiativeCard(initiative: InitiativeDetail): string {
  const lines = [
    `${initiative.title} (${initiative.id})`,
    fields([
      ['status', initiative.status],
      ['goal', `${initiative.goalTitle} (${initiative.goal})`],
      ['owner', initiative.owner.name],
      ['created by', initiative.createdBy.name],
      ['auditor', initiative.auditor?.name ?? '(the Board)'],
      ['progress', progress(initiative)],
    ]),
    '',
    'Scope',
    indent(initiative.scope),
    '',
    'Definition of done',
    ...initiative.dod.map((d) => `  - ${d}`),
    '',
    'Tasks',
    initiative.taskList.length > 0 ? indent(taskRows(initiative.taskList)) : '  (none yet)',
    ...auditLines(initiative.audits),
    ...cancellationLines(initiative.cancellation),
  ];
  return lines.join('\n');
}

/** Tasks as a table; the status notes a stall or an escalation. */
export function taskRows(
  tasks: readonly TaskSummary[],
  options: { header?: boolean } = {},
): string {
  const text = table(
    ['id', 'status', 'assignee', 'gates', 'title'],
    tasks.map((t) => [t.id, taskStatus(t), t.assignee.name, t.gates.join(', '), t.title]),
  );
  return options.header === false ? text.split('\n').slice(1).join('\n') : text;
}

function taskStatus(task: TaskSummary): string {
  const round = task.status === 'in_review' && task.round > 1 ? ` (round ${task.round})` : '';
  const flag = task.escalatedTo
    ? `, escalated to ${task.escalatedTo.name}`
    : task.stalled
      ? ', stalled'
      : '';
  return `${task.status}${round}${flag}`;
}

export function taskCard(task: TaskDetail): string {
  const lines = [
    `${task.title} (${task.id})`,
    fields([
      ['status', taskStatus(task)],
      ['assignee', task.assignee.name],
      ['goal', `${task.goalTitle} (${task.goal})`],
      ['initiative', `${task.initiativeTitle} (${task.initiative})`],
      ['created by', task.createdBy.name],
      ['kinds', task.kinds.length > 0 ? task.kinds.join(', ') : '(none)'],
      ['due', task.due ? minute(task.due) : '-'],
      ['last activity', minute(task.lastActivityAt)],
    ]),
    '',
    'Description',
    indent(task.description),
    '',
    'Definition of done',
    ...task.dod.map((d) => `  - ${d}`),
    '',
    task.round > 0 ? `Gates (round ${task.round})` : 'Gates',
    indent(
      table(
        ['gate', 'reviewer', 'verdict'],
        task.reviewers.map((r) => [
          r.gate,
          r.reviewer?.name ?? '(the Board)',
          r.verdict?.replace('_', ' ') ?? (task.status === 'in_review' ? 'pending' : '-'),
        ]),
      ),
    ),
  ];
  const latest = task.submissions.at(-1);
  if (latest) {
    lines.push(
      '',
      `Result (round ${latest.round}, ${minute(latest.at)})`,
      indent(latest.summary),
      '',
      indent(latest.result),
    );
  }
  if (task.reviews.length > 0) {
    lines.push('', 'Reviews');
    for (const r of task.reviews) {
      lines.push(
        `  ${minute(r.at)}  round ${r.round}  ${r.gate}  ${r.reviewer.name}  ${r.verdict.replace('_', ' ')}`,
        ...r.findings.map((f) => `    - ${f}`),
      );
    }
  }
  if (task.updates.length > 0) {
    lines.push(
      '',
      'Updates',
      ...task.updates.map(
        (u) => `  ${minute(u.at)}  ${(u.status ?? '-').padEnd(11)}  ${u.note || '-'}`,
      ),
    );
  }
  if (task.escalations.length > 0) {
    lines.push(
      '',
      'Escalations',
      ...task.escalations.map(
        (e) =>
          `  ${minute(e.at)}  level ${e.level} to ${e.to.name} (${e.reason})${e.current ? '' : ', resolved'}`,
      ),
    );
  }
  lines.push(...cancellationLines(task.cancellation));
  return lines.join('\n');
}

function auditLines(audits: readonly AuditInfo[]): string[] {
  if (audits.length === 0) return [];
  return [
    '',
    'Audits',
    ...audits.map((a) => `  ${minute(a.at)}  ${a.by.name}  ${a.verdict}: ${a.notes}`),
  ];
}

function cancellationLines(cancellation: CancellationInfo | null): string[] {
  if (!cancellation) return [];
  return [
    '',
    `Cancelled by ${cancellation.by.name} ${minute(cancellation.at)}: ${cancellation.reason}`,
  ];
}

const PAYLOAD_PREVIEW = 100;

export function eventLine(record: EventRecord): string {
  const { event } = record;
  let payload = JSON.stringify(event.payload);
  if (payload.length > PAYLOAD_PREVIEW) payload = `${payload.slice(0, PAYLOAD_PREVIEW - 1)}…`;
  return [
    String(record.seq).padStart(5),
    new Date(event.ts).toISOString(),
    event.type.padEnd(24),
    event.actor.padEnd(6),
    payload,
  ].join('  ');
}

function indent(text: string, prefix = '  '): string {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

/**
 * A company's caps and spend: one row per scope, then what each office spent of the capped scopes
 * more than one spent in, and this office's share of those it spends apart (ADR-0033).
 */
export function budgetRows(budget: BudgetView): string {
  const percent = (share: number) => `${Math.round(share * 100)}%`;
  const count = (n: number) => n.toLocaleString('en-US');
  const lines = [
    `Budget for ${budget.period}: warn at ${percent(budget.warnAt)} of a cap, pause at ${percent(budget.pauseAt)}`,
    '',
    table(
      ['scope', 'period', 'spent', 'cap', 'used', 'status'],
      budget.scopes.map((s) => [
        s.name,
        s.period,
        count(s.spent),
        s.cap === null ? '-' : count(s.cap),
        s.cap === null ? '-' : percent(s.spent / s.cap),
        s.status ?? '-',
      ]),
    ),
  ];
  const shared = budget.scopes.filter((s) => s.cap !== null && s.byOffice.length > 1);
  if (shared.length > 0) {
    lines.push('', 'Spent by office:');
    for (const s of shared) {
      lines.push(`  ${s.name}: ${s.byOffice.map((o) => `${o.name} ${count(o.spent)}`).join(', ')}`);
    }
  }
  const apart = budget.scopes.filter((s) => s.apart !== null);
  if (apart.length > 0) {
    lines.push(
      '',
      'Offices apart from this one may also spend in these, so this office and those in touch with it spend only their share:',
      table(
        ['scope', 'apart from', 'share', 'spent', 'left'],
        apart.map((s) => {
          const share = s.apart as NonNullable<typeof s.apart>;
          return [
            s.name,
            share.from.join(', '),
            count(share.share),
            count(share.spent),
            count(share.left),
          ];
        }),
      ),
    );
  }
  return lines.join('\n');
}

/** The offices that can act for the Board (ADR-0030). */
export function boardLines(board: BoardView): string {
  if (!board.keyed) return board.refusal ?? 'This company was made before Board keys';
  const lines = [
    table(
      ['office', 'id', 'status', 'board key'],
      board.devices.map((d) => [
        d.self ? `${d.officeName} (this office)` : d.officeName,
        d.office,
        d.status,
        d.key,
      ]),
    ),
  ];
  if (board.refusal) lines.push('', board.refusal);
  if (board.waiting.length > 0) {
    lines.push(
      '',
      `${count(board.waiting.length, 'edit')} waiting for this office to act for the Board: ${board.waiting.join(', ')}`,
    );
  }
  return lines.join('\n');
}

/**
 * The Board decisions recorded without a Board signature in a company made before Board keys,
 * which keep counting when it adopts them unless excluded (ADR-0030).
 */
export function adoptionLines(
  view: BoardAdoptionView,
  slug: string,
  exclude: readonly string[],
): string {
  if (view.adopted) return `This company adopted Board keys in ${view.adopted}`;
  if (view.offices.length === 0) return view.refusal ?? 'There are no Board decisions to review';
  const lines = [
    'Board decisions recorded without a Board signature. Once this company adopts Board keys, these keep counting unless excluded, and every later one needs a Board key.',
  ];
  for (const office of view.offices) {
    lines.push(
      '',
      `${office.self ? `${office.name} (this office)` : office.name}: ${count(office.count, 'decision')}`,
      table(
        ['id', 'type', 'by', 'subject', 'at'],
        office.decisions.map((d) => [
          exclude.includes(d.id) ? `${d.id} (excluded)` : d.id,
          d.type,
          d.actor,
          d.subject ?? '-',
          minute(d.at),
        ]),
      ),
    );
    const more = office.count - office.decisions.length;
    if (more > 0) lines.push(`and ${count(more, 'more decision')}`);
  }
  lines.push('');
  if (view.refusal) {
    lines.push(view.refusal);
  } else {
    if (exclude.length > 0) lines.push(`Excluding ${count(exclude.length, 'decision')}.`);
    const excluding = exclude.map((id) => ` --exclude ${id}`).join('');
    lines.push(`To adopt Board keys here: directorate board adopt ${slug}${excluding} --confirm`);
  }
  return lines.join('\n');
}

/** A company's offices and how this office syncs with each (ADR-0029). */
export function meshLines(mesh: MeshView): string {
  const lines = [
    mesh.listening
      ? `Listening at ${mesh.listening}, reached at ${mesh.advertised.join(', ') || '-'}; syncs every ${mesh.syncSeconds}s`
      : `The mesh listener is off; syncs every ${mesh.syncSeconds}s with offices it can reach`,
  ];
  if (mesh.floor !== null) {
    lines.push(`Offices need Directorate protocol ${mesh.floor}; this one speaks ${mesh.protocol}`);
  }
  if (mesh.readOnly) {
    lines.push('', `${mesh.readOnly}. Until then it syncs, but writes nothing.`);
  }
  const away = mesh.offices.filter((o) => o.away);
  if (away.length > 0) {
    lines.push(
      '',
      `${listed(away.map((o) => o.name))} ${away.length === 1 ? 'is' : 'are'} away: no office has heard from ${away.length === 1 ? 'it' : 'them'} in ${count(mesh.awayMinutes, 'minute')}.`,
    );
  }
  lines.push(
    '',
    table(
      ['name', 'id', 'status', 'protocol', 'agents', 'last heard', 'last sync', 'reached at'],
      mesh.offices.map((o) => [
        o.name,
        o.id,
        `${o.self ? 'this office' : o.status}${o.away ? ', away' : ''}${o.forkedAt === null ? '' : ', forked'}${o.behind ? ', behind' : ''}`,
        o.protocol === null ? '-' : String(o.protocol),
        String(o.agents),
        o.self ? '-' : o.lastHeard ? minute(o.lastHeard) : 'never',
        o.self ? '-' : o.lastSynced ? minute(o.lastSynced) : 'never',
        o.self
          ? o.addresses.join(', ') || '-'
          : o.lastError
            ? `${o.address ?? o.addresses[0] ?? '-'} (${o.lastError})`
            : (o.address ?? (o.addresses.join(', ') || 'no address yet')),
      ]),
    ),
  );
  if (mesh.relay) lines.push('', ...relayLines(mesh.relay));
  const enrolled = mesh.offices.filter((office) => office.status === 'enrolled');
  if (mesh.isolated && enrolled.length > 1) {
    lines.push(
      '',
      'This office hears from no other, so it cannot tell whether they went away or it did. Its Overseer reports them away but moves none of their agents.',
    );
  }
  if (mesh.stranded.length > 0) {
    const acting = mesh.offices.find((o) => o.id === mesh.overseer);
    const where = acting
      ? ` (the Overseer acts at ${acting.self ? 'this office' : acting.name})`
      : '';
    lines.push(
      '',
      `Agents that cannot work where they are${where}`,
      ...mesh.stranded.map((agent) => `  ${strandedLine(agent, mesh)}`),
    );
  }
  if (enrolled.length > 0) {
    lines.push(
      '',
      'What each office can do',
      ...enrolled.map(
        (o) => `  ${o.name}: ${o.capabilities ? capabilityText(o.capabilities) : 'has not said'}`,
      ),
    );
  }
  for (const o of mesh.offices.filter((office) => office.forkedAt !== null)) {
    lines.push(
      '',
      `${o.name} signed two different entries at position ${o.forkedAt} of its log, as when a backup of it is restored while it still runs. None of its entries from there count; revoke it and join that machine again.`,
    );
  }
  if (mesh.deferred > 0) {
    const entries = mesh.deferred === 1 ? 'entry' : 'entries';
    lines.push('', `${mesh.deferred.toLocaleString('en-US')} ${entries} waiting for earlier ones`);
  }
  if (mesh.conflicts.open > 0) {
    lines.push(
      '',
      `${count(mesh.conflicts.open, 'change')} lost to another and wait to be resolved, ${mesh.conflicts.waitingForBoard} by the Board; see conflict list`,
    );
  }
  if (mesh.definitionProblem)
    lines.push('', `The company files do not load: ${mesh.definitionProblem}`);
  return lines.join('\n');
}

/** How this office syncs through the company's git relay, and what each office has on it. */
function relayLines(relay: MeshRelayView): string[] {
  const entries = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'entry' : 'entries'}`;
  const lines: string[] = [];
  if (relay.lastError) {
    const last = relay.lastSynced ? `last synced at ${minute(relay.lastSynced)}` : 'never synced';
    const next = relay.nextAttempt ? `, trying again at ${minute(relay.nextAttempt)}` : '';
    lines.push(
      `Cannot sync through the relay at ${relay.url}: ${relay.lastError}`,
      `  ${count(relay.failures, 'round')} failed in a row; ${last}${next}`,
    );
  } else if (relay.lastSynced) {
    const round = relay.lastRound
      ? `; its last round took ${entries(relay.lastRound.took)} and pushed ${entries(relay.lastRound.pushed)}`
      : '';
    lines.push(
      `Syncs through the relay at ${relay.url}, last at ${minute(relay.lastSynced)}${round}`,
    );
  } else {
    lines.push(`Syncs through the relay at ${relay.url}; it has not synced yet`);
  }
  if (relay.dropped > 0 && relay.lastCompacted) {
    lines.push(
      `Dropped ${count(relay.dropped, 'bundle')} every office had taken from this office's ref, last at ${minute(relay.lastCompacted)}`,
    );
  }
  if (relay.suspect > 0) {
    lines.push(
      `${count(relay.skipped, 'file')} on the relay ${relay.skipped === 1 ? 'was' : 'were'} skipped, ${relay.suspect} of them as maybe forged or tampered with; the daemon's log says which.`,
    );
  } else if (relay.skipped > 0) {
    lines.push(
      `${count(relay.skipped, 'file')} on the relay ${relay.skipped === 1 ? 'was' : 'were'} skipped; the daemon's log says why.`,
    );
  }
  if (relay.offices.length > 0) {
    lines.push(
      '',
      table(
        ['on the relay', 'bundles', 'newest bundle', 'state written'],
        relay.offices.map((o) => [
          o.self ? `${o.name} (this office)` : o.name,
          String(o.bundles),
          o.newest ? minute(o.newest) : '-',
          o.stateAt ? minute(o.stateAt) : '-',
        ]),
      ),
    );
  }
  return lines;
}

/** Why an agent cannot work where it is, and what happens next. */
function strandedLine(agent: StrandedAgentView, mesh: MeshView): string {
  const office = agent.officeName;
  const why = {
    away: `${office} is away${agent.reportedAt ? ` (reported ${minute(agent.reportedAt)})` : ''}`,
    below_floor: `${office} is below the protocol floor`,
    revoked: `${office} was revoked`,
    retired: `${office} was retired`,
    ineligible: `${office} cannot host it: ${agent.reasons.join('; ')}`,
  }[agent.reason];
  const target = agent.moveTo?.name;
  let next: string;
  if (agent.pinned) next = 'It is pinned, so the Overseer leaves it there.';
  else if (!target) next = 'No office can host it.';
  else if (agent.reason === 'ineligible') next = `${target} can; move it there or fix ${office}.`;
  else if (agent.movesAt && (agent.reason === 'revoked' || agent.reason === 'retired'))
    next = `The Overseer moves it to ${target}.`;
  else if (agent.movesAt)
    next = `The Overseer moves it to ${target} at ${minute(agent.movesAt)}, unless the CEO or the Board moves it first.`;
  else if (agent.reason === 'away' && mesh.isolated) next = `${target} can host it.`;
  else
    next = `The Overseer reports ${office}, then moves it to ${target} ${count(mesh.fallbackMinutes, 'minute')} later, unless the CEO or the Board moves it first.`;
  return `@${agent.handle}: ${why}. ${next}`;
}

function capabilityText(c: NonNullable<MeshView['offices'][number]['capabilities']>): string {
  const labels = Object.entries(c.labels).map(([key, value]) => `${key}: ${value}`);
  return [
    `${c.os}/${c.arch}`,
    `serves ${c.providers.join(', ') || 'no models'}`,
    c.tools.length > 0 ? `has ${c.tools.join(', ')}` : null,
    labels.length > 0 ? `labelled ${labels.join(', ')}` : null,
  ]
    .filter((part) => part !== null)
    .join('; ');
}

/** Security rules, oldest first. */
export function policyRows(rules: readonly PolicyRuleInfo[]): string {
  return table(
    ['id', 'effect', 'tools', 'applies to', 'reason'],
    rules.map((r) => [
      r.id,
      r.effect,
      r.tools.join(', '),
      r.agent?.name ?? (r.department ? `#${r.department}` : 'everyone'),
      r.reason,
    ]),
  );
}

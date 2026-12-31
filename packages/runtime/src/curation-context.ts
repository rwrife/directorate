import {
  actorName,
  type CandidateRecord,
  type CompanyModel,
  type GoalRecord,
  type KnowledgeNotice,
  type KnowledgeNoticeReason,
  type PageRecord,
} from '@directorate/core';
import type { QuestionAgent } from './question-context.js';

/**
 * The curator's wake (ADR-0026). When candidates await review, pages go stale or a goal closes, the
 * curator wakes with everything waiting for it, as summaries (titles, sizes and opening lines) so a
 * batch never fills the prompt, and reads what it needs in full with wiki.read. Candidates, pages
 * and work are written by people and agents, so they are fenced like messages.
 */

/** Items of each kind a curator's wake lists at most, and how much of each opening is shown. */
export const CURATION_LIST_MAX = 10;
export const OPENING_MAX = 300;
/** Initiatives and tasks listed under a closed goal at most. */
const GOAL_WORK_MAX = 20;

export interface CurationLead {
  readonly text: string;
  /** The items listed, the lead's included: their notices are now seen. */
  readonly shown: readonly string[];
}

/** The section that says why the curator was woken, listing everything waiting for it. */
export function curationLead(
  model: CompanyModel,
  agent: QuestionAgent,
  lead: KnowledgeNotice,
): CurationLead {
  const { knowledge, work } = model;
  const waiting = (reason: KnowledgeNoticeReason) =>
    knowledge.curation.filter((n) => n.reason === reason).map((n) => n.item);
  const candidates = waiting('review_requested')
    .map((id) => knowledge.candidates[id])
    .filter((c): c is CandidateRecord => c?.status === 'pending');
  const pages = waiting('page_stale')
    .map((id) => knowledge.pages[id])
    .filter((p): p is PageRecord => p?.status === 'stale');
  const goals = waiting('goal_closed')
    .map((id) => work.goals[id])
    .filter((g): g is GoalRecord => g?.status === 'closed');

  const summary = [
    candidates.length > 0 ? `${count(candidates.length, 'candidate')} to review` : null,
    pages.length > 0 ? count(pages.length, 'stale page') : null,
    goals.length > 0 ? `${count(goals.length, 'closed goal')} to write up` : null,
  ].filter((part): part is string => part !== null);
  if (summary.length === 0) {
    return {
      text: 'You were woken as the curator, but what woke you has been dealt with. Nothing is waiting for you.',
      shown: [lead.item],
    };
  }
  const lines = [`You were woken as the curator: ${listed(summary)} (${time(lead.at)}).`];
  const shown = new Set([lead.item]);
  const tasks: string[] = [];
  const section = <T extends { id: string }>(
    items: readonly T[],
    heading: string,
    about: string,
    render: (item: T) => string,
  ) => {
    const listedItems = items.slice(0, CURATION_LIST_MAX);
    lines.push('', `# ${heading} (${items.length}, oldest first)`, '', about, '');
    for (const item of listedItems) {
      lines.push(render(item));
      shown.add(item.id);
    }
    if (items.length > listedItems.length) {
      lines.push(`${items.length - listedItems.length} more are shown next time.`);
    }
  };
  if (candidates.length > 0) {
    section(
      candidates,
      'Candidates to review',
      'Pages others proposed, and answered questions, that could become wiki pages.',
      (c) => candidateFence(model, c),
    );
    tasks.push(
      '- Read the candidates you need in full with wiki.read. Promote those worth keeping by writing a page with wiki.write that resolves them: one page for duplicates, or a new revision of the page a change is for. Reject the rest with knowledge.reject and a reason.',
    );
  }
  if (pages.length > 0) {
    section(
      pages,
      'Stale pages',
      'Published pages nobody has reviewed or revised for a while. Search weights them down until you deal with them.',
      pageFence,
    );
    tasks.push(
      '- Read each stale page with wiki.read, then confirm it is current with wiki.review, revise it with wiki.write, or mark it superseded by the page that replaced it.',
    );
  }
  if (goals.length > 0) {
    section(goals, 'Closed goals', 'Goals that closed since they were last written up.', (g) =>
      goalFence(model, g),
    );
    tasks.push(
      '- For each closed goal, write a summary page with wiki.write (kind note): what was decided, built and learned, with the goal and its initiatives and tasks as sources.',
    );
  }
  const needed = [
    ...(candidates.length > 0 || goals.length > 0 ? ['wiki.write'] : []),
    ...(candidates.length > 0 ? ['knowledge.reject'] : []),
    ...(pages.length > 0 ? ['wiki.review'] : []),
  ];
  const missing = needed.filter((tool) => !agent.tools.includes(tool));
  lines.push('', 'What to do:', ...tasks);
  if (missing.length > 0) {
    lines.push(`You do not have ${listed(missing, 'or')}; leave what needs it for the Board.`);
  }
  return { text: lines.join('\n'), shown: [...shown] };
}

function candidateFence(model: CompanyModel, candidate: CandidateRecord): string {
  const page = candidate.page ? model.knowledge.pages[candidate.page] : undefined;
  const target = page
    ? `${page.path}${candidate.base === page.revision ? '' : ', which changed since'}`
    : candidate.source === 'question'
      ? 'an answered question'
      : 'a new page';
  const attributes = [
    `id="${candidate.id}"`,
    `from="${actorName(model.org, candidate.proposedBy)}"`,
    `kind="${candidate.kind}"`,
    `for="${target}"`,
    `size="${candidate.body.length} characters"`,
    `at="${time(candidate.at)}"`,
  ];
  return `<candidate ${attributes.join(' ')}>\nTitle: ${defang(candidate.title)}\n${opening(candidate.body)}\n</candidate>`;
}

function pageFence(page: PageRecord): string {
  const attributes = [
    `id="${page.id}"`,
    `path="${page.path}"`,
    `version="${page.version}"`,
    `size="${page.body.length} characters"`,
    `reviewed="${time(page.reviewedAt)}"`,
  ];
  return `<page ${attributes.join(' ')}>\nTitle: ${defang(page.title)}\n${opening(page.body)}\n</page>`;
}

function goalFence(model: CompanyModel, goal: GoalRecord): string {
  const { initiatives } = model.work;
  const items = goal.initiatives.flatMap((id) => [id, ...(initiatives[id]?.tasks ?? [])]);
  const shown = items.slice(0, GOAL_WORK_MAX);
  const more = items.length > shown.length ? ` and ${items.length - shown.length} more` : '';
  return [
    `<goal id="${goal.id}" closed="${time(goal.updatedAt)}">`,
    `Title: ${defang(goal.title)}`,
    `Outcome: ${defang(cut(goal.outcome, OPENING_MAX))}`,
    ...(shown.length > 0 ? [`Work: ${shown.join(', ')}${more}`] : []),
    '</goal>',
  ].join('\n');
}

function opening(body: string): string {
  return defang(cut(body, OPENING_MAX));
}

function cut(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function defang(text: string): string {
  return text.replace(/<(\/?)(candidate|page|goal)/gi, '<$1 $2');
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function listed(parts: readonly string[], and = 'and'): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} ${and} ${parts.at(-1)}`;
}

function time(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16)}Z`;
}

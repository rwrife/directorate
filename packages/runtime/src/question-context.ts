import {
  actorName,
  type CompanyModel,
  canSeeRef,
  type KnowledgeNotice,
  openQuestionsFor,
  type QuestionRecord,
} from '@directorate/core';
import type { Actor } from '@directorate/shared';
import { displayRef } from './knowledge-tools.js';

/**
 * The question part of a wake's context (ADR-0026): the question a knowledge wake is about, in
 * full, with what to do next; then answers to the agent's questions and the open questions waiting
 * for it. Questions and answers are written by people and agents, so they are fenced like messages.
 */

/** Open questions listed at most, and how much of each is shown. */
export const QUESTION_LIST_MAX = 10;
export const QUESTION_SHOWN_MAX = 600;
/** Answers listed at most, and how much of each is shown. */
export const ANSWER_LIST_MAX = 5;
export const ANSWER_SHOWN_MAX = 1500;

export interface QuestionAgent {
  readonly id: string;
  readonly tools: readonly string[];
}

/** The section that says why a knowledge wake happened, with its question in full. */
export function questionTrigger(
  model: CompanyModel,
  agent: QuestionAgent,
  notice: KnowledgeNotice,
): string {
  const { org } = model;
  const question = model.knowledge.questions[notice.item];
  if (!question) return `You were woken about ${notice.item}, which is not in the ledger.`;
  const asker = actorName(org, question.asker);
  const when = time(notice.at);
  if (notice.reason === 'question_answered' && question.answer) {
    return [
      `You were woken because ${actorName(org, question.answer.by)} answered your question (${when}):`,
      '',
      fence(model, question, null),
      '',
      answerFence(model, agent.id, question, null),
      '',
      'What to do: carry on with what you needed it for. No reply is needed.',
    ].join('\n');
  }
  const lead =
    notice.reason === 'question_escalated'
      ? `You were woken because nobody answered a question ${asker} asked, so it was passed on to you (${when}):`
      : question.to.kind === 'agent'
        ? `You were woken because ${asker} asked you a question (${when}):`
        : `You were woken because ${asker} asked ${question.to.kind === 'department' ? `#${question.to.department}` : 'the experts'} a question, and it was routed to you (${when}):`;
  const next = agent.tools.includes('knowledge.answer')
    ? 'What to do: answer it with knowledge.answer, citing the refs you rely on; search the knowledge base first if you need to. If you cannot answer it, leave it: it is passed on if nobody answers.'
    : 'What to do: you do not have knowledge.answer, so leave it: it is passed on if nobody answers.';
  return [lead, '', fence(model, question, null), '', next].join('\n');
}

export interface QuestionBriefs {
  /** Null when there is nothing to list. */
  readonly text: string | null;
  /** The questions listed: their notices are now seen. */
  readonly shown: readonly string[];
}

/** Answers to the agent's questions and the open questions waiting for it, other than the lead. */
export function questionBriefs(
  model: CompanyModel,
  agent: QuestionAgent,
  lead: KnowledgeNotice | null,
): QuestionBriefs {
  const { questions } = model.knowledge;
  const notices = model.knowledge.notices[agent.id] ?? [];
  const answered = notices
    .filter((n) => n.reason === 'question_answered' && n.item !== lead?.item)
    .map((n) => questions[n.item])
    .filter((q): q is QuestionRecord => !!q?.answer);
  const open = openQuestionsFor(model, agent.id).filter((q) => q.id !== lead?.item);
  const lines: string[] = [];
  const shown: string[] = [];
  if (answered.length > 0) {
    const listed = answered.slice(0, ANSWER_LIST_MAX);
    lines.push(`# Answers to your questions (${answered.length})`, '');
    for (const question of listed) {
      lines.push(answerFence(model, agent.id, question, ANSWER_SHOWN_MAX), '');
      shown.push(question.id);
    }
    if (answered.length > listed.length) {
      lines.push(`${answered.length - listed.length} more answers are shown next time.`, '');
    }
  }
  if (open.length > 0) {
    const listed = open.slice(0, QUESTION_LIST_MAX);
    const answer = agent.tools.includes('knowledge.answer')
      ? ' Answer those you can with knowledge.answer.'
      : '';
    lines.push(
      `# Questions for you (${open.length}, oldest first)`,
      '',
      `Open questions routed or passed on to you, or on your department's ask board.${answer}`,
      '',
    );
    for (const question of listed) lines.push(fence(model, question, QUESTION_SHOWN_MAX));
    if (open.length > listed.length) lines.push(`and ${open.length - listed.length} more`);
    lines.push('');
    const waiting = new Set(
      notices.filter((n) => n.reason !== 'question_answered').map((n) => n.item),
    );
    shown.push(...listed.map((q) => q.id).filter((id) => waiting.has(id)));
  }
  return { text: lines.length > 0 ? lines.join('\n').trimEnd() : null, shown };
}

/** A question as untrusted content, cut to `max` characters if given. */
function fence(model: CompanyModel, question: QuestionRecord, max: number | null): string {
  const { org } = model;
  const to =
    question.to.kind === 'agent'
      ? actorName(org, question.to.agent)
      : question.to.kind === 'department'
        ? `#${question.to.department}`
        : 'the experts';
  const attributes = [
    `id="${question.id}"`,
    `from="${actorName(org, question.asker)}"`,
    `to="${to}"`,
    `at="${time(question.askedAt)}"`,
    ...(question.escalations.length > 0 ? [`passed_on="${question.escalations.length}"`] : []),
  ];
  return `<question ${attributes.join(' ')}>\n${defang(cut(question.body, max))}\n</question>`;
}

/** A question's answer as untrusted content, with the question's first line and its citations. */
function answerFence(
  model: CompanyModel,
  viewer: string,
  question: QuestionRecord,
  max: number | null,
): string {
  const answer = question.answer;
  if (!answer) return '';
  const attributes = [
    `question="${question.id}"`,
    `by="${actorName(model.org, answer.by)}"`,
    `at="${time(answer.at)}"`,
  ];
  const citations = answer.citations.map((ref) =>
    canSeeRef(model, viewer as Actor, ref) ? displayRef(ref) : 'a restricted item',
  );
  const lines = [
    ...(max === null ? [] : [`Question: ${defang(cut(question.body.split('\n')[0] ?? '', 200))}`]),
    defang(cut(answer.body, max)),
    ...(citations.length > 0 ? [`Citations: ${citations.join(', ')}`] : []),
  ];
  return `<answer ${attributes.join(' ')}>\n${lines.join('\n')}\n</answer>`;
}

function cut(text: string, max: number | null): string {
  const trimmed = text.trim();
  return max !== null && trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function defang(text: string): string {
  return text.replace(/<(\/?)(question|answer)/gi, '<$1 $2');
}

function time(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16)}Z`;
}

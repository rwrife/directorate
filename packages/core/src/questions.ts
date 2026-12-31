import { EVENT_TYPES, type EventDraft, type QuestionTarget } from '@directorate/shared';
import type { CompanyModel } from './company-model.js';
import { curatorOf, type QuestionRecord } from './knowledge.js';
import { bm25Scores, MemoryTextIndex, words } from './text-index.js';

/**
 * Routing questions (ADR-0026). The expert directory profiles each agent from what everyone may
 * see: its identity and declared skills, and what it has done in the open. A question for the
 * experts goes to the best match; an ask-board question to the department's best-matching member;
 * and when nobody matches, down a chain of fallbacks that ends with the Board. A question nobody
 * answers in time is passed on, down a similar chain.
 */

/** Recent items of each kind a profile draws on. */
export const PROFILE_ITEMS = 20;

/** Where a question goes: an agent id, or `board` for the Board's queue. */
export type QuestionRoute = string;

export interface ExpertProfile {
  readonly agent: string;
  readonly text: string;
}

/** Words too common in questions to say anything about who can answer them. */
const STOP_WORDS = new Set(
  (
    'a about all an and any anyone are as at be been but by can could did do does for from get ' +
    'had has have how i if in into is it its know let me my need of on or our out should so some ' +
    'than that the their them then there these they this those to up us use was we were what ' +
    'when where which who why will with would you your'
  ).split(' '),
);

/**
 * The expert directory's profiles of agents that are not archived: handle, name, role, department
 * and declared skills, then the titles of their latest finished tasks, the unrestricted pages they
 * wrote and the questions for the experts they answered. Nothing restricted goes into a profile,
 * so whom a question is routed to reveals nothing hidden.
 */
export function expertProfiles(
  model: CompanyModel,
  skills: Readonly<Record<string, readonly string[]>>,
): ExpertProfile[] {
  const { org, work, knowledge } = model;
  const latest = <T extends { readonly at: number; readonly text: string }>(items: T[]) =>
    items
      .sort((a, b) => b.at - a.at)
      .slice(0, PROFILE_ITEMS)
      .map((i) => i.text);
  return Object.values(org.agents)
    .filter((a) => a.status !== 'archived')
    .map((agent) => {
      const department = agent.department ? org.departments[agent.department] : undefined;
      const tasks = Object.values(work.tasks)
        .filter((t) => t.assignee === agent.id && t.status === 'done')
        .map((t) => ({ at: t.updatedAt, text: t.title }));
      const pages = Object.values(knowledge.pages)
        .filter(
          (p) =>
            p.status !== 'archived' &&
            p.acl === null &&
            (p.createdBy === agent.id || p.revisions.some((r) => r.by === agent.id)),
        )
        .map((p) => ({ at: p.updatedAt, text: p.title }));
      const answered = Object.values(knowledge.questions)
        .filter((q) => q.to.kind === 'experts' && q.answer?.by === agent.id)
        .map((q) => ({ at: q.updatedAt, text: q.body.split('\n')[0] ?? '' }));
      const text = [
        `${agent.handle} ${agent.name} ${agent.role}`,
        department ? `${department.id} ${department.name}` : '',
        ...(skills[agent.id] ?? []),
        ...latest(tasks),
        ...latest(pages),
        ...latest(answered),
      ]
        .filter((line) => line.trim().length > 0)
        .join('\n');
      return { agent: agent.id, text };
    });
}

/** The candidate whose profile best matches the question, or null if none matches at all. */
export function bestExpert(
  profiles: readonly ExpertProfile[],
  candidates: readonly string[],
  question: string,
): string | null {
  const pool = new Set(candidates);
  const index = new MemoryTextIndex();
  try {
    index.put(
      profiles.filter((p) => pool.has(p.agent)).map((p) => ({ id: p.agent, text: p.text })),
    );
    const query = words(question)
      .filter((w) => !STOP_WORDS.has(w))
      .join(' ');
    const scores = bm25Scores(index, index.terms(query), pool);
    let best: [string, number] | null = null;
    for (const [agent, score] of [...scores].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!best || score > best[1]) best = [agent, score];
    }
    return best?.[0] ?? null;
  } finally {
    index.close();
  }
}

export interface RouteRequest {
  readonly asker: string;
  readonly to: QuestionTarget;
  readonly body: string;
  /** The skills each agent's definition declares, by agent id. */
  readonly skills: Readonly<Record<string, readonly string[]>>;
}

/**
 * Whom a question goes to (ADR-0026). A direct question goes to the agent asked. A question for
 * the experts goes to the best-matching active agent other than the asker; an ask-board question
 * to the department's best-matching member. When nobody matches, it goes to the head of the
 * department (the asker's, for the experts), then its sponsor, then the curator, skipping the
 * asker and anyone not active, and failing those to the Board.
 */
export function routeQuestion(model: CompanyModel, request: RouteRequest): QuestionRoute[] {
  const { org } = model;
  const { to, asker } = request;
  if (to.kind === 'agent') return [to.agent];
  const eligible = (id: string | null | undefined): id is string =>
    !!id && id !== asker && org.agents[id]?.status === 'active';
  const candidates = Object.values(org.agents)
    .filter((a) => eligible(a.id) && (to.kind === 'experts' || a.department === to.department))
    .map((a) => a.id);
  const best = bestExpert(expertProfiles(model, request.skills), candidates, request.body);
  if (best) return [best];
  const departmentId = to.kind === 'department' ? to.department : org.agents[asker]?.department;
  const department = departmentId ? org.departments[departmentId] : undefined;
  const fallbacks = [
    department ? org.handles[department.head] : undefined,
    department ? org.handles[department.sponsor] : undefined,
    curatorOf(org),
  ];
  return [fallbacks.find(eligible) ?? 'board'];
}

/**
 * The open questions waiting for an agent, oldest first: those routed or escalated to it, and
 * those on its department's ask board. Its own questions are left out.
 */
export function openQuestionsFor(model: CompanyModel, agent: string): QuestionRecord[] {
  const department = model.org.agents[agent]?.department ?? null;
  return Object.values(model.knowledge.questions)
    .filter(
      (q) =>
        q.status === 'open' &&
        q.asker !== agent &&
        (q.routedTo.includes(agent) ||
          q.escalations.some((e) => e.to === agent) ||
          (q.to.kind === 'department' && q.to.department === department)),
    )
    .sort((a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : 1));
}

/** Who has an open question now: whom it was last passed on to, else whom it was routed to. */
export function questionHolders(question: QuestionRecord): QuestionRoute[] {
  const last = question.escalations.at(-1);
  return last ? [last.to] : [...question.routedTo];
}

/** Whether a question reached the Board's queue, by routing or by being passed on. */
export const reachedBoard = (question: QuestionRecord): boolean =>
  question.routedTo.includes('board') || question.escalations.some((e) => e.to === 'board');

/**
 * Whom an unanswered question is passed on to next (ADR-0026): the head of the department it was
 * routed into (its own, for an ask-board question), then the curator, then the Board, skipping the
 * asker, anyone already asked and anyone not active. Null once it has reached the Board.
 */
export function nextQuestionHolder(
  model: CompanyModel,
  question: QuestionRecord,
): QuestionRoute | null {
  if (reachedBoard(question)) return null;
  const { org } = model;
  const asked = new Set([...question.routedTo, ...question.escalations.map((e) => e.to)]);
  const routee = question.routedTo[0];
  const departmentId =
    question.to.kind === 'department'
      ? question.to.department
      : routee
        ? org.agents[routee]?.department
        : null;
  const department = departmentId ? org.departments[departmentId] : undefined;
  const eligible = (id: string | null | undefined): id is string =>
    !!id && id !== question.asker && !asked.has(id) && org.agents[id]?.status === 'active';
  const chain = [department ? org.handles[department.head] : undefined, curatorOf(org)];
  return chain.find(eligible) ?? 'board';
}

/**
 * The open questions an office passes on now (ADR-0026): those its agents asked that have waited
 * `answerMs` since they were asked or last passed on. A question whose asker is no longer active
 * is left alone.
 */
export function dueQuestionEscalations(
  model: CompanyModel,
  office: string,
  now: number,
  answerMs: number,
): EventDraft[] {
  const drafts: EventDraft[] = [];
  const questions = Object.values(model.knowledge.questions).sort(
    (a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : 1),
  );
  for (const question of questions) {
    if (question.status !== 'open') continue;
    const asker = model.org.agents[question.asker];
    if (asker?.homeOffice !== office || asker.status !== 'active') continue;
    const since = question.escalations.at(-1)?.at ?? question.askedAt;
    if (now - since < answerMs) continue;
    const to = nextQuestionHolder(model, question);
    if (!to) continue;
    drafts.push({
      type: EVENT_TYPES.questionEscalated,
      actor: 'system',
      subject: question.id,
      causationId: question.entry,
      correlationId: question.entry,
      payload: { question: question.id, to, level: question.escalations.length + 1 },
    });
  }
  return drafts;
}

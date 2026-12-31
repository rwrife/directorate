import {
  canSeeRef,
  knowledgeBatchDenial,
  type QuestionRecord,
  questionHolders,
  reachedBoard,
  resolveQuestionRef,
  resolveRef,
} from '@directorate/core';
import {
  type ActorRef,
  type answerQuestionRequestSchema,
  EVENT_TYPES,
  type QuestionDetail,
  type QuestionSummary,
  type SignedEvent,
} from '@directorate/shared';
import type { HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** Questions as the Board sees and answers them (ADR-0026). The Board sees every question. */

type AnswerQuestion = ReturnType<typeof answerQuestionRequestSchema.parse>;

const STATUSES = ['open', 'answered', 'all'] as const;

/**
 * Questions, oldest first: open ones unless `status` is `answered` or `all`, and only those that
 * reached the Board's queue with `board`.
 */
export function listQuestions(
  company: HostedCompany,
  filter: { status?: string | undefined; board?: boolean } = {},
): QuestionSummary[] {
  const status = filter.status ?? 'open';
  if (!(STATUSES as readonly string[]).includes(status)) {
    throw new ApiError('bad_request', `"status" must be one of: ${STATUSES.join(', ')}`);
  }
  return Object.values(company.runner.state.knowledge.questions)
    .filter((q) => status === 'all' || q.status === status)
    .filter((q) => !filter.board || reachedBoard(q))
    .sort((a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : 1))
    .map((q) => questionSummary(company, q));
}

export function questionDetail(company: HostedCompany, ref: string): QuestionDetail {
  const question = findQuestion(company, ref);
  const { answer } = question;
  return {
    ...questionSummary(company, question),
    body: question.body,
    routedTo: question.routedTo.map((r) => actorRef(company, r)),
    kbHits: [...question.kbHits],
    inReplyTo: question.inReplyTo,
    escalationList: question.escalations.map((e) => ({
      to: actorRef(company, e.to),
      level: e.level,
      at: iso(e.at),
    })),
    answer: answer
      ? {
          by: actorRef(company, answer.by),
          body: answer.body,
          citations: [...answer.citations],
          at: iso(answer.at),
        }
      : null,
  };
}

/** The Board answers a question; its asker is woken with the answer. */
export async function answerQuestion(
  company: HostedCompany,
  ref: string,
  request: AnswerQuestion,
): Promise<{ question: QuestionDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const question = findQuestion(company, ref);
  if (question.answer) throw new ApiError('conflict', 'The question is already answered');
  const model = company.runner.state;
  const citations: string[] = [];
  for (const written of request.citations) {
    const resolved = resolveRef(model, 'board', written);
    if (!resolved.ok) throw new ApiError('bad_request', resolved.reason);
    if (!canSeeRef(model, 'board', resolved.ref)) {
      throw new ApiError('bad_request', `${written} names nothing that can be cited`);
    }
    if (!citations.includes(resolved.ref)) citations.push(resolved.ref);
  }
  const draft = {
    type: EVENT_TYPES.questionAnswered,
    actor: 'board' as const,
    subject: question.id,
    payload: { question: question.id, body: request.body, citations },
  };
  const denied = knowledgeBatchDenial(model, model.knowledge, [draft], {
    office: company.ledger.officeId,
    ts: Date.now(),
  });
  if (denied) throw new ApiError('conflict', denied);
  const events = await company.ledger.append(draft);
  await company.runner.idle();
  const id = events[0]?.id;
  const rejected = company.runner.state.rejected.find((r) => r.id === id);
  if (rejected) {
    throw new ApiError('conflict', `The answer was recorded but rejected: ${rejected.reason}`);
  }
  return { question: questionDetail(company, question.id), events };
}

/** Finds a question by id or a unique prefix of its id. */
export function findQuestion(company: HostedCompany, ref: string): QuestionRecord {
  const found = resolveQuestionRef(company.runner.state.knowledge, ref);
  if (found.ok) return found.question;
  if (found.reason.includes('matches')) throw new ApiError('bad_request', found.reason);
  throw new ApiError('not_found', `No question "${ref}" in ${company.slug}`);
}

function questionSummary(company: HostedCompany, q: QuestionRecord): QuestionSummary {
  const { org } = company.runner.state;
  return {
    id: q.id,
    asker: actorRef(company, q.asker),
    to:
      q.to.kind === 'agent'
        ? `@${org.agents[q.to.agent]?.handle ?? q.to.agent}`
        : q.to.kind === 'department'
          ? `#${q.to.department}`
          : 'experts',
    status: q.status,
    title: q.body.trim().split('\n')[0] ?? '',
    waitingOn: q.status === 'open' ? questionHolders(q).map((h) => actorRef(company, h)) : [],
    board: reachedBoard(q),
    depth: q.depth,
    escalations: q.escalations.length,
    askedAt: iso(q.askedAt),
    updatedAt: iso(q.updatedAt),
  };
}

function actorRef(company: HostedCompany, actor: string): ActorRef {
  const handle = company.runner.state.org.agents[actor]?.handle;
  return { id: actor, name: handle ? `@${handle}` : actor };
}

const iso = (ts: number): string => new Date(ts).toISOString();

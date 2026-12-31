import {
  actorName,
  buildOrgIndex,
  type CompanyModel,
  canSee,
  findDepartment,
  findHandle,
  questionAudience,
  resolveQuestionRef,
  resolveRef,
  routeQuestion,
  type ToolSpec,
  withAgentHint,
  withDepartmentHint,
} from '@directorate/core';
import {
  type Actor,
  ANSWER_BODY_MAX,
  EVENT_TYPES,
  knowledgeAnswerArgumentsSchema,
  knowledgeAskArgumentsSchema,
  newId,
  parsePayload,
  QUESTION_BODY_MAX,
  QUESTION_DEPTH_MAX,
  type QuestionTarget,
  REFS_MAX,
  SEARCH_QUERY_MAX,
} from '@directorate/shared';
import { checked, displayRef } from './knowledge-tools.js';
import { argumentsError, type Tool } from './tool-types.js';

/**
 * The question tools (ADR-0026): `knowledge.ask` routes a tracked question to a colleague, a
 * department's ask board or the expert directory, and `knowledge.answer` answers one. Whoever a
 * question reaches is woken, and so is the asker when it is answered.
 */

/** Knowledge base hits a question records and returns to the asker. */
export const ASK_HITS = 5;

export const KNOWLEDGE_ASK: ToolSpec = {
  name: 'knowledge.ask',
  description:
    'Ask a question the knowledge base does not answer. Give to as "@handle" for a direct question or "#department" for its ask board, or leave it out to reach whoever knows most about it. The question is tracked: whoever gets it is woken, it is passed on if nobody answers, and you are woken with the answer. Search first.',
  parameters: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'The question, with the context needed to answer it.',
        maxLength: QUESTION_BODY_MAX,
      },
      to: {
        type: 'string',
        description: 'Optional: "@handle" or "#department". Leave it out to ask the experts.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

export const KNOWLEDGE_ANSWER: ToolSpec = {
  name: 'knowledge.answer',
  description:
    'Answer a question a colleague asked with knowledge.ask, by its id (qst_…), as listed in the questions waiting for you. It is not for messages: to answer a message, reply with message.send. Cite the refs you rely on. The asker is woken with your answer, and the curator may add it to the wiki. Answer only what you know.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question id, or a unique prefix of it.' },
      answer: { type: 'string', maxLength: ANSWER_BODY_MAX },
      citations: {
        type: 'array',
        items: { type: 'string' },
        maxItems: REFS_MAX,
        description:
          'Refs the answer relies on: pages, questions, goals, initiatives, tasks or messages.',
      },
    },
    required: ['question', 'answer'],
    additionalProperties: false,
  },
};

export const knowledgeAsk: Tool = {
  spec: KNOWLEDGE_ASK,
  searches(raw) {
    const args = parsePayload(knowledgeAskArgumentsSchema, raw);
    return args.ok ? args.value.question.slice(0, SEARCH_QUERY_MAX) : null;
  },
  plan(raw, run) {
    const args = parsePayload(knowledgeAskArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { model } = run;
    const { org, knowledge } = model;
    const asker = run.agent.id;
    const to = questionTarget(model, asker, args.value.to ?? null);
    if ('error' in to) return to;
    const body = args.value.question;
    const repeated = Object.values(knowledge.questions).find(
      (q) => q.asker === asker && q.status === 'open' && q.body === body,
    );
    if (repeated) {
      return {
        error: `You already asked this as ${repeated.id}; you will be woken with the answer`,
      };
    }
    const parent = run.question ? knowledge.questions[run.question] : undefined;
    const depth = parent ? parent.depth + 1 : 1;
    if (parent && depth > QUESTION_DEPTH_MAX) {
      return {
        error: `You are answering ${parent.id}, which is already ${parent.depth} questions deep; answer it with what you know instead of asking another`,
      };
    }
    const hits = run.search.search(model, {
      viewer: asker as Actor,
      query: body.slice(0, SEARCH_QUERY_MAX),
      limit: ASK_HITS,
    });
    const skills = Object.fromEntries(
      buildOrgIndex(run.definition, org).agents.map((a) => [a.id, a.skills]),
    );
    const routedTo = routeQuestion(model, { asker, to, body, skills });
    const id = newId('qst', run.ids);
    return checked(
      run,
      {
        type: EVENT_TYPES.questionAsked,
        actor: asker as Actor,
        subject: id,
        payload: {
          question: id,
          body,
          to,
          routedTo,
          kbHits: hits.map((h) => h.ref),
          depth,
          inReplyTo: parent?.id ?? null,
        },
      },
      () => {
        const whom = routedTo.map((r) => actorName(org, r)).join(', ');
        return {
          question: id,
          routed_to: whom,
          note:
            routedTo[0] === 'board'
              ? 'Nobody else could take it, so it waits for the Board. You will be woken with the answer.'
              : `${whom} will be woken to answer it, and you will be woken with the answer.`,
          ...(hits.length > 0
            ? {
                related: hits.map((h) => ({
                  ref: displayRef(h.ref),
                  title: h.title,
                  snippet: h.snippet,
                })),
              }
            : {}),
        };
      },
    );
  },
};

export const knowledgeAnswer: Tool = {
  spec: KNOWLEDGE_ANSWER,
  plan(raw, run) {
    const args = parsePayload(knowledgeAnswerArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { model } = run;
    const { org } = model;
    const actor = run.agent.id as Actor;
    const found = resolveQuestionRef(model.knowledge, args.value.question);
    // A question the agent may not see is as good as missing.
    if (!found.ok || !canSee(org, actor, questionAudience(found.question))) {
      const reason = found.ok ? `There is no question "${args.value.question}"` : found.reason;
      return {
        error: args.value.question.startsWith('qst_')
          ? reason
          : `${reason}. knowledge.answer takes the id of a question asked with knowledge.ask (qst_…); to answer a message, reply with message.send`,
      };
    }
    const question = found.question;
    if (question.asker === actor)
      return { error: 'You asked it; nobody answers their own question' };
    if (question.answer) {
      return {
        error: `${question.id} was already answered by ${actorName(org, question.answer.by)}`,
      };
    }
    const citations: string[] = [];
    for (const written of args.value.citations ?? []) {
      const resolved = resolveRef(model, actor, written);
      if (!resolved.ok) return { error: resolved.reason };
      if (!citations.includes(resolved.ref)) citations.push(resolved.ref);
    }
    return checked(
      run,
      {
        type: EVENT_TYPES.questionAnswered,
        actor,
        subject: question.id,
        payload: { question: question.id, body: args.value.answer, citations },
      },
      () => ({
        question: question.id,
        status: 'answered',
        note: `${actorName(org, question.asker)} will be woken with your answer, and the curator may add it to the wiki.`,
      }),
    );
  },
};

export const QUESTION_TOOLS: readonly Tool[] = [knowledgeAsk, knowledgeAnswer];

/** Whom `to` names: an agent by handle, a department, or the experts when it is left out. */
function questionTarget(
  model: CompanyModel,
  asker: string,
  written: string | null,
): QuestionTarget | { error: string } {
  const { org } = model;
  const to = (written ?? '').trim();
  if (!to || to === 'experts' || to === 'the experts') return { kind: 'experts' };
  if (/^@?(the )?board$/i.test(to)) {
    return { error: 'The Board does not take questions; send it a message with message.send' };
  }
  if (to.startsWith('#')) {
    const department = findDepartment(org, to);
    return department
      ? { kind: 'department', department }
      : { error: withDepartmentHint(org, `There is no department ${to}`, to) };
  }
  const agent = findHandle(org, to);
  const handle = agent ? (org.agents[agent]?.handle ?? to) : to.replace(/^@/, '');
  if (agent) {
    if (agent === asker) return { error: 'Ask someone other than yourself' };
    const status = org.agents[agent]?.status;
    if (status !== 'active') {
      return { error: `@${handle} is ${status ?? 'gone'}; ask their department or the experts` };
    }
    return { kind: 'agent', agent };
  }
  const department = to.startsWith('@') ? undefined : findDepartment(org, to);
  if (department) return { kind: 'department', department };
  if (to.startsWith('@')) return { error: withAgentHint(org, `There is no agent ${to}`, to) };
  return {
    error: `"${written}" is neither an @handle nor a #department; leave to out to ask the experts`,
  };
}

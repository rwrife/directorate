import {
  type CompanyModel,
  type KnowledgeNotice,
  type KnowledgeSearch,
  type MessageRecord,
  snippetOf,
  type WorkNotice,
} from '@directorate/core';
import { type Actor, refItem, SEARCH_QUERY_MAX } from '@directorate/shared';
import type { KnowledgeExcerpt } from './context.js';
import { displayRef } from './knowledge-tools.js';

/** Results a wake's context shows from the knowledge base, and about how much text in all. */
export const CONTEXT_RESULTS = 3;
export const CONTEXT_CHARS = 1500;

/**
 * What the knowledge base holds about what woke an agent (ADR-0026): the best results it may read
 * for the triggering message, work item or question, leaving out that item, the items above it and
 * the messages the context shows anyway. A manual wake has nothing to search for. With semantic
 * search, the query is embedded first, waiting no longer than the search's query timeout.
 */
export async function wakeKnowledge(
  search: KnowledgeSearch,
  model: CompanyModel,
  input: {
    readonly viewer: Actor;
    readonly trigger: MessageRecord | null;
    readonly notice: WorkNotice | null;
    readonly knowledge?: KnowledgeNotice | null;
    readonly inbox: readonly MessageRecord[];
  },
): Promise<KnowledgeExcerpt[]> {
  const { query, items } = triggerQuery(
    model,
    input.trigger,
    input.notice,
    input.knowledge ?? null,
  );
  const text = query.trim().slice(0, SEARCH_QUERY_MAX);
  if (!text) return [];
  await search.prepare(text);
  const exclude = new Set([...items, ...input.inbox.map((m) => m.id)]);
  const hits = search
    .search(model, {
      viewer: input.viewer,
      query: text,
      limit: Math.min(50, CONTEXT_RESULTS + exclude.size),
    })
    .filter((hit) => !exclude.has(refItem(hit.ref)))
    .slice(0, CONTEXT_RESULTS);
  const share = Math.floor(CONTEXT_CHARS / Math.max(1, hits.length));
  return hits.map((hit) => ({
    ref: displayRef(hit.ref),
    source: hit.source,
    title: hit.title,
    text: snippetOf(search.document(hit.ref)?.text ?? hit.snippet, text, share),
  }));
}

function triggerQuery(
  model: CompanyModel,
  trigger: MessageRecord | null,
  notice: WorkNotice | null,
  knowledge: KnowledgeNotice | null,
): { query: string; items: string[] } {
  if (trigger) return { query: trigger.body, items: [trigger.id] };
  const question = knowledge ? model.knowledge.questions[knowledge.item] : undefined;
  if (question) {
    return {
      query: question.body,
      items: [question.id, ...(question.inReplyTo ? [question.inReplyTo] : [])],
    };
  }
  if (!notice) return { query: '', items: [] };
  const { goals, initiatives, tasks } = model.work;
  const task = tasks[notice.item];
  if (task) {
    const initiative = initiatives[task.initiative];
    return {
      query: `${task.title}\n${task.description}`,
      items: [task.id, task.initiative, ...(initiative ? [initiative.goal] : [])],
    };
  }
  const initiative = initiatives[notice.item];
  if (initiative) {
    return {
      query: `${initiative.title}\n${initiative.scope}`,
      items: [initiative.id, initiative.goal],
    };
  }
  const goal = goals[notice.item];
  if (goal) return { query: `${goal.title}\n${goal.outcome}`, items: [goal.id] };
  return { query: '', items: [] };
}

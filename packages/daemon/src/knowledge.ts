import {
  type Actor,
  type ActorRef,
  SEARCH_QUERY_MAX,
  SEARCH_RESULTS_DEFAULT,
  type SearchResults,
} from '@directorate/shared';
import { findAgent, type HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** The company's knowledge as the Board sees it (ADR-0026). */

/**
 * Searches the wiki, answered questions, work and recent messages, semantically too when the
 * company has an embedding model. The Board sees everything; `as` searches what one agent may see
 * instead.
 */
export async function searchKnowledge(
  company: HostedCompany,
  request: { query: string; limit?: number; as?: string | undefined },
): Promise<SearchResults> {
  const query = request.query.trim();
  if (!query) throw new ApiError('bad_request', 'Give something to search for (q)');
  if (query.length > SEARCH_QUERY_MAX) {
    throw new ApiError('bad_request', `A query has at most ${SEARCH_QUERY_MAX} characters`);
  }
  let actor: Actor = 'board';
  let viewer: ActorRef = { id: 'board', name: 'board' };
  if (request.as) {
    const agent = findAgent(company, request.as);
    actor = agent.id as Actor;
    viewer = { id: agent.id, name: `@${agent.handle}` };
  }
  await company.search.prepare(query);
  await company.runner.idle();
  const hits = company.search.search(company.runner.state, {
    viewer: actor,
    query,
    limit: request.limit ?? SEARCH_RESULTS_DEFAULT,
  });
  return {
    query,
    viewer,
    hits: hits.map((hit) => ({
      ref: hit.ref,
      source: hit.source,
      title: hit.title,
      snippet: hit.snippet,
      score: hit.score,
      stale: hit.stale,
      updatedAt: new Date(hit.updatedAt).toISOString(),
    })),
  };
}

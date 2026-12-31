import { CURATION_BATCH_MAX, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import type { CompanyModel } from './company-model.js';
import { curatorOf, pendingCandidatesOf } from './knowledge.js';

/**
 * The curation the scheduler records (ADR-0026). The curator is asked to review candidates in
 * batches rather than one at a time, and told about published pages nobody has reviewed or revised
 * for a while. Each waits until the curator has dealt with the last batch or mark, so the backlog
 * it is handed stays bounded. Only the curator's home office records them, so two offices never
 * record the same one.
 */

export interface CurationTiming {
  /** Candidates waiting before the curator is asked to review them. */
  readonly reviewBatch: number;
  /** How long the oldest candidate may wait before the curator is asked anyway. */
  readonly reviewMs: number;
  /** How long a published page may go without a review or a new revision before it is stale. */
  readonly staleMs: number;
}

/** The review request and stale mark an office records now for the curator, if any are due. */
export function dueCuration(
  model: CompanyModel,
  office: string,
  now: number,
  timing: CurationTiming,
): EventDraft[] {
  const curator = curatorOf(model.org);
  if (!curator || model.org.agents[curator]?.homeOffice !== office) return [];
  const { knowledge } = model;
  const drafts: EventDraft[] = [];

  const pending = pendingCandidatesOf(knowledge);
  const oldest = pending[0];
  const waiting = pending.some((c) => c.requested !== null);
  if (
    oldest &&
    !waiting &&
    (pending.length >= timing.reviewBatch || now - oldest.at >= timing.reviewMs)
  ) {
    drafts.push({
      type: EVENT_TYPES.knowledgeReviewRequested,
      actor: 'system',
      subject: curator,
      payload: {
        curator,
        candidates: pending.slice(0, CURATION_BATCH_MAX).map((c) => c.id),
      },
    });
  }

  const pages = Object.values(knowledge.pages);
  if (!pages.some((p) => p.status === 'stale')) {
    const stale = pages
      .filter((p) => p.status === 'published' && now - p.reviewedAt >= timing.staleMs)
      .sort((a, b) => a.reviewedAt - b.reviewedAt || (a.id < b.id ? -1 : 1))
      .slice(0, CURATION_BATCH_MAX);
    if (stale.length > 0) {
      drafts.push({
        type: EVENT_TYPES.knowledgeMarkedStale,
        actor: 'system',
        subject: curator,
        payload: { curator, pages: stale.map((p) => ({ page: p.id, revision: p.revision })) },
      });
    }
  }
  return drafts;
}

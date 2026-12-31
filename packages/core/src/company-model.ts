import type { EventDraft, SignedEvent } from '@directorate/shared';
import { type CompanyState, companyProjection } from './company.js';
import { applyConflictEvent, type ConflictedState } from './conflicts.js';
import type { EventStore } from './event-store.js';
import { applyFileEvent, emptyFiles, type FilesState } from './files.js';
import { applyGovernanceEvent, emptyGovernance, type GovernanceState } from './governance.js';
import { applyKnowledgeEvent, emptyKnowledge, type KnowledgeState } from './knowledge.js';
import { applyMessagingEvent, emptyMessaging, type MessagingState } from './messaging.js';
import { applyOrgEvent, emptyOrg, type OrgState } from './org.js';
import { type Projection, ProjectionRunner, type ProjectionRunnerOptions } from './projection.js';
import { TrustJudge } from './trust.js';
import { applyWakeEvent, emptyWakes, type WakeState } from './wakes.js';
import { applyWorkEvent, emptyWork, type WorkState } from './work.js';

/**
 * Everything a company's office knows from its ledger, as one projection so every part sees the
 * same history in the same order. Membership rules run first: an entry the company state rejects
 * (an office that is not enrolled, say) never reaches the other parts, and wakes are checked
 * before messaging so a rejected `agent.slept` marks nothing read. Work comes next, then knowledge,
 * which reads work and messages, then governance (ADR-0027), which reads the org, work and wakes,
 * then the company's files (ADR-0029) and their conflicts (ADR-0032). Rejections from every part
 * are collected in `rejected`.
 */
export interface CompanyModel extends CompanyState, ConflictedState {
  readonly org: OrgState;
  readonly messaging: MessagingState;
  readonly wakes: WakeState;
  readonly work: WorkState;
  readonly knowledge: KnowledgeState;
  readonly governance: GovernanceState;
  readonly files: FilesState;
}

export const companyModelProjection: Projection<CompanyModel> = {
  name: 'company-model',
  initial: () => ({
    ...companyProjection.initial(),
    org: emptyOrg(),
    messaging: emptyMessaging(),
    wakes: emptyWakes(),
    work: emptyWork(),
    knowledge: emptyKnowledge(),
    governance: emptyGovernance(),
    files: emptyFiles(),
    conflictsShown: {},
  }),
  apply: applyCompanyModelEvent,
  void: (model, event, reason) => ({
    ...model,
    rejected: [...model.rejected, { id: event.id, type: event.type, office: event.office, reason }],
  }),
};

/** A runner for the company model that judges trust between offices (ADR-0030). */
export function companyModelRunner(
  store: EventStore,
  options: Omit<ProjectionRunnerOptions, 'judge'> = {},
): ProjectionRunner<CompanyModel> {
  return new ProjectionRunner(store, companyModelProjection, {
    ...options,
    judge: new TrustJudge(store),
  });
}

function applyCompanyModelEvent(model: CompanyModel, event: SignedEvent): CompanyModel {
  const company = companyProjection.apply(model, event);
  const unchanged = {
    org: model.org,
    messaging: model.messaging,
    wakes: model.wakes,
    work: model.work,
    knowledge: model.knowledge,
    governance: model.governance,
    files: model.files,
    conflictsShown: model.conflictsShown,
  };
  // The company projection keeps `rejected` unless it rejects this entry.
  if (company.rejected !== model.rejected) return { ...company, ...unchanged };

  const reject = (reason: string): CompanyModel => ({
    ...company,
    ...unchanged,
    rejected: [
      ...company.rejected,
      { id: event.id, type: event.type, office: event.office, reason },
    ],
  });
  // The office fence (ADR-0029): an agent's entries are written by its home office.
  const author = model.org.agents[event.actor];
  if (author && author.homeOffice !== event.office) {
    return reject(`@${author.handle} works from another office`);
  }
  const org = applyOrgEvent(model.org, company, event);
  if ('reject' in org) return reject(org.reject);
  const wakes = applyWakeEvent(model.wakes, org, event);
  if ('reject' in wakes) return reject(wakes.reject);
  const messaging = applyMessagingEvent(model.messaging, org, event);
  if ('reject' in messaging) return reject(messaging.reject);
  const work = applyWorkEvent(model.work, org, event);
  if ('reject' in work) return reject(work.reject);
  const knowledge = applyKnowledgeEvent(
    model.knowledge,
    { org, work, workBefore: model.work, messaging },
    event,
  );
  if ('reject' in knowledge) return reject(knowledge.reject);
  const governance = applyGovernanceEvent(model.governance, { org, work, wakes }, event);
  if ('reject' in governance) return reject(governance.reject);
  const changed = applyFileEvent(model.files, event);
  if ('reject' in changed) return reject(changed.reject);
  const settled = applyConflictEvent(
    { files: changed, knowledge, conflictsShown: model.conflictsShown },
    { org, work, messaging },
    event,
  );
  if ('reject' in settled) return reject(settled.reject);
  return { ...company, org, messaging, wakes, work, governance, ...settled };
}

/**
 * Why the company model would reject a draft written now by `office`, or null if it would apply, so
 * callers can refuse a request instead of writing an entry that would be rejected.
 */
export function modelDenial(
  model: CompanyModel,
  draft: EventDraft,
  context: { readonly office: string; readonly ts: number },
): string | null {
  const event = {
    type: draft.type,
    actor: draft.actor,
    subject: draft.subject ?? null,
    payload: draft.payload,
    company: model.company?.id ?? '',
    office: context.office,
    ts: context.ts,
    id: '0'.repeat(64),
    causationId: draft.causationId ?? null,
    correlationId: draft.correlationId ?? null,
  } as SignedEvent;
  const after = applyCompanyModelEvent(model, event);
  return after.rejected.length > model.rejected.length
    ? (after.rejected.at(-1)?.reason ?? 'The entry would be rejected')
    : null;
}

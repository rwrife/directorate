import type { SignedEvent } from '@directorate/shared';
import { type CompanyState, companyProjection } from './company.js';
import { applyMessagingEvent, emptyMessaging, type MessagingState } from './messaging.js';
import { applyOrgEvent, emptyOrg, type OrgState } from './org.js';
import type { Projection } from './projection.js';

/**
 * Everything a company's office knows from its ledger, as one projection so every part sees the
 * same history in the same order. Membership rules run first: an entry the company state rejects
 * (an office that is not enrolled, say) never reaches the org or messaging. Rejections from every
 * part are collected in `rejected`.
 */
export interface CompanyModel extends CompanyState {
  readonly org: OrgState;
  readonly messaging: MessagingState;
}

export const companyModelProjection: Projection<CompanyModel> = {
  name: 'company-model',
  initial: () => ({ ...companyProjection.initial(), org: emptyOrg(), messaging: emptyMessaging() }),
  apply: applyCompanyModelEvent,
};

function applyCompanyModelEvent(model: CompanyModel, event: SignedEvent): CompanyModel {
  const company = companyProjection.apply(model, event);
  const unchanged = { org: model.org, messaging: model.messaging };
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
  const org = applyOrgEvent(model.org, company, event);
  if ('reject' in org) return reject(org.reject);
  const messaging = applyMessagingEvent(model.messaging, org, event);
  if ('reject' in messaging) return reject(messaging.reject);
  return { ...company, org, messaging };
}

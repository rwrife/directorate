import type { SignedEvent } from '@directorate/shared';
import { type CompanyState, companyProjection } from './company.js';
import { applyOrgEvent, emptyOrg, type OrgState } from './org.js';
import type { Projection } from './projection.js';

/**
 * Everything a company's office knows from its ledger, as one projection so every part sees the
 * same history in the same order. Membership rules run first: an entry the company state rejects
 * (an office that is not enrolled, say) never reaches the org. Rejections from every part are
 * collected in `rejected`.
 */
export interface CompanyModel extends CompanyState {
  readonly org: OrgState;
}

export const companyModelProjection: Projection<CompanyModel> = {
  name: 'company-model',
  initial: () => ({ ...companyProjection.initial(), org: emptyOrg() }),
  apply: applyCompanyModelEvent,
};

function applyCompanyModelEvent(model: CompanyModel, event: SignedEvent): CompanyModel {
  const company = companyProjection.apply(model, event);
  // The company projection keeps `rejected` unless it rejects this entry.
  if (company.rejected !== model.rejected) return { ...company, org: model.org };

  const org = applyOrgEvent(model.org, company, event);
  if ('reject' in org) {
    return {
      ...company,
      org: model.org,
      rejected: [
        ...company.rejected,
        { id: event.id, type: event.type, office: event.office, reason: org.reject },
      ],
    };
  }
  return { ...company, org };
}

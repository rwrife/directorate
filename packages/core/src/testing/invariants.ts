import type { SignedEvent } from '@directorate/shared';
import { newestInPast } from '../causal.js';
import { verifyEventSignature } from '../events.js';
import { isTrustFact } from '../trust.js';
import type { SimulatedNetwork } from './network.js';

/**
 * Checks every office of a simulated mesh against the invariants of docs/MESH.md section 16 that
 * the mesh can break so far, and returns one line per violation:
 *
 * 1. No entry takes effect without a valid signature from a key in the office's trust list.
 * 6. A revoked office's entries beyond its revocation's frontier, the newest of its entries the
 *    revocation had in its causal past, never take effect, however early they sort (ADR-0030).
 *    Trust facts are exempt: they take effect in fold order.
 * 7. A forked office's entries from the first sequence number it signed twice never take effect,
 *    on any branch, trust facts included (ADR-0030).
 *
 * The others join as the features they guard land (ADR-0029, ADR-0030).
 */
export async function meshViolations(network: SimulatedNetwork): Promise<string[]> {
  const violations: string[] = [];
  for (const office of network.offices) {
    const state = office.runner.state;
    const rejected = new Set(state.rejected.map((r) => r.id));
    const events = await office.store.readOrdered(null, Number.MAX_SAFE_INTEGER);
    const byId = new Map(events.map((e) => [e.id, e]));
    const where = (event: SignedEvent) =>
      `${office.name}: ${event.type} ${event.id.slice(0, 12)} from ${event.office.slice(0, 12)}`;

    for (const event of events) {
      if (rejected.has(event.id)) continue;
      const record = state.offices[event.office];
      if (!record) violations.push(`${where(event)} took effect from an office it does not trust`);
      else if (!verifyEventSignature(event, record.publicKey)) {
        violations.push(`${where(event)} took effect without a valid signature`);
      }
    }

    for (const [forked, fork] of await office.store.forks()) {
      for (const event of events) {
        if (
          event.office === forked &&
          event.officeSeq >= fork.forkedAt &&
          !rejected.has(event.id)
        ) {
          violations.push(`${where(event)} took effect after its office forked`);
        }
      }
    }

    for (const record of Object.values(state.offices)) {
      if (record.status !== 'revoked' || !record.removedBy) continue;
      const revocation = byId.get(record.removedBy);
      if (!revocation) continue;
      const frontier = await newestInPast(office.store, revocation, record.id);
      for (const event of events) {
        if (event.office !== record.id || rejected.has(event.id) || isTrustFact(event)) continue;
        if (event.officeSeq > frontier) {
          violations.push(`${where(event)} took effect after its office was revoked`);
        }
      }
    }
  }
  return violations;
}

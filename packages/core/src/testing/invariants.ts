import type { SignedEvent } from '@directorate/shared';
import { compareEventOrder, verifyEventSignature } from '../events.js';
import type { SimulatedNetwork } from './network.js';

/**
 * Checks every office of a simulated mesh against the invariants of docs/MESH.md section 16 that
 * the mesh can break so far, and returns one line per violation:
 *
 * 1. No entry takes effect without a valid signature from a key in the office's trust list.
 * 6. A revoked office's entries that sort after its revocation never take effect.
 *
 * The others join as the features they guard land (ADR-0029).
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

    for (const record of Object.values(state.offices)) {
      if (record.status !== 'revoked' || !record.removedBy) continue;
      const revocation = byId.get(record.removedBy);
      if (!revocation) continue;
      for (const event of events) {
        if (event.office !== record.id || rejected.has(event.id)) continue;
        if (compareEventOrder(event, revocation) > 0) {
          violations.push(`${where(event)} took effect after its office was revoked`);
        }
      }
    }
  }
  return violations;
}

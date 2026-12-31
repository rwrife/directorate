import { EVENT_TYPES, needsBoardSignature, type SignedEvent } from '@directorate/shared';
import { inCausalPast, newestInPast } from '../causal.js';
import { compareEventOrder, verifyBoardSignature, verifyEventSignature } from '../events.js';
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
 * 8. In a company with Board keys, the Board's entries take effect only with a valid signature by
 *    a Board key the company enrolled for their office, and never beyond the frontier of that
 *    key's removal; trust facts never after it in fold order. In a company that adopted Board keys
 *    an unsigned one may, if it is in the adoption's causal past and not excluded (ADR-0030).
 * 9. No entry takes effect with a floor raise in its causal past above the protocol its author
 *    last advertised before it; `office.advertised` is exempt (ADR-0030).
 * 10. Every move by the Overseer takes an agent from the office it worked from at that point in
 *    fold order, and that office was reported away before it, or was revoked or retired (ADR-0031).
 * 11. A conflict is resolved at most once, and never before the entry that lost, in fold order
 *    (ADR-0032).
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

    const floors = events.filter(
      (e) => e.type === EVENT_TYPES.protocolRaised && !rejected.has(e.id),
    );
    for (const event of floors.length > 0 ? events : []) {
      if (rejected.has(event.id) || event.type === EVENT_TYPES.officeAdvertised) continue;
      let protocol = 0;
      for (const ad of events) {
        const payload = ad.payload as { office?: unknown; protocol?: unknown } | null;
        if (
          ad.type === EVENT_TYPES.officeAdvertised &&
          ad.office === event.office &&
          ad.officeSeq < event.officeSeq &&
          payload?.office === ad.office &&
          typeof payload.protocol === 'number'
        ) {
          protocol = payload.protocol;
        }
      }
      for (const raised of floors) {
        const floor = (raised.payload as { floor: number }).floor;
        if (raised.id === event.id || floor <= protocol) continue;
        if (await inCausalPast(office.store, raised, event)) {
          violations.push(`${where(event)} took effect below the protocol floor of ${floor}`);
          break;
        }
      }
    }

    const homes = new Map<string, unknown>();
    const reported = new Set<unknown>();
    for (const event of events) {
      if (rejected.has(event.id)) continue;
      const payload = (event.payload ?? {}) as {
        agent?: unknown;
        office?: unknown;
        homeOffice?: unknown;
      };
      if (event.type === EVENT_TYPES.agentHired)
        homes.set(String(payload.agent), payload.homeOffice);
      if (
        event.type === EVENT_TYPES.officeAway ||
        event.type === EVENT_TYPES.officeRevoked ||
        event.type === EVENT_TYPES.officeRetired
      ) {
        reported.add(payload.office);
      }
      if (event.type !== EVENT_TYPES.agentRehomed) continue;
      const from = homes.get(String(payload.agent));
      if (event.actor === 'overseer' && (from === undefined || !reported.has(from))) {
        violations.push(
          `${where(event)} took an agent from an office that was not reported away, revoked or retired`,
        );
      }
      homes.set(String(payload.agent), payload.office);
    }

    const position = new Map(events.map((e, i) => [e.id, i]));
    const resolved = new Set<string>();
    for (const [i, event] of events.entries()) {
      if (rejected.has(event.id) || event.type !== EVENT_TYPES.conflictResolved) continue;
      const conflict = String((event.payload as { conflict?: unknown } | null)?.conflict);
      if (resolved.has(conflict)) {
        violations.push(`${where(event)} resolved a conflict that was resolved already`);
      } else if ((position.get(conflict) ?? i) >= i) {
        violations.push(`${where(event)} resolved a conflict before the entry that lost`);
      }
      resolved.add(conflict);
    }

    if (!state.company?.boardSince) continue;
    const adoption = state.company.adoption;
    const adopted = adoption ? byId.get(adoption.entry) : undefined;
    const excluded = new Set(adoption?.excluded ?? []);
    for (const event of events) {
      if (rejected.has(event.id) || !needsBoardSignature(event)) continue;
      const board = event.board && state.boards[event.board.key];
      if (board && board.office === event.office && verifyBoardSignature(event)) continue;
      if (adopted && !excluded.has(event.id) && (await inCausalPast(office.store, event, adopted)))
        continue;
      violations.push(`${where(event)} took effect without a Board key's signature`);
    }
    for (const board of Object.values(state.boards)) {
      const removal = board.removedBy ? byId.get(board.removedBy) : undefined;
      if (!removal) continue;
      const frontier = await newestInPast(office.store, removal, board.office);
      for (const event of events) {
        if (rejected.has(event.id) || event.board?.key !== board.key) continue;
        const after = isTrustFact(event)
          ? compareEventOrder(removal, event) < 0
          : needsBoardSignature(event) && event.officeSeq > frontier;
        if (after) violations.push(`${where(event)} took effect after its Board key was revoked`);
      }
    }
  }
  return violations;
}

import { AUTONOMY_LEVELS, EVENT_TYPES, type EventDraft } from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { companyProjection } from './company.js';
import { ProjectionRunner } from './projection.js';
import { meshViolations, SimulatedNetwork } from './testing/index.js';

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

async function expectConverged(network: SimulatedNetwork): Promise<void> {
  const orders = await Promise.all(
    network.offices.map(async (o) => (await o.store.readOrdered(null, 100_000)).map((e) => e.id)),
  );
  const states = network.offices.map((o) => o.runner.state);
  for (const office of network.offices) {
    expect(orders[office.index]).toEqual(orders[0]);
    expect(states[office.index]).toEqual(states[0]);
    expect(office.ledger.pendingCount).toBe(0);
  }
  // Incremental updates with rewinds must match a fold from scratch.
  const fresh = new ProjectionRunner(network.office(0).store, companyProjection);
  expect(await fresh.rebuild()).toEqual(states[0]);
  expect(await meshViolations(network)).toEqual([]);
}

describe('mesh convergence (simulated)', () => {
  let rewinds = 0;
  let duplicates = 0;
  let interruptions = 0;

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
    'seed %i: any delivery order, loss, duplication, interruption, partition and skew converges',
    async (seed) => {
      const network = await SimulatedNetwork.create({ offices: 3, seed, skewMs: [0, 1500, -2000] });
      const random = network.random;
      for (let step = 0; step < 80; step++) {
        const roll = random();
        const index = Math.floor(random() * network.offices.length);
        if (roll < 0.45) {
          network.office(index).clock.advance(Math.floor(random() * 40));
          const count = 1 + Math.floor(random() * 3);
          await network.append(
            index,
            Array.from({ length: count }, (_, n) => noted(n)),
          );
        } else if (roll < 0.5) {
          const autonomy = AUTONOMY_LEVELS[Math.floor(random() * AUTONOMY_LEVELS.length)];
          await network.append(index, {
            type: EVENT_TYPES.autonomyChanged,
            actor: 'board',
            payload: { autonomy: autonomy ?? 'balanced' },
          });
        } else if (roll < 0.55) {
          if (random() < 0.5) network.partition([0], [1, 2]);
          else network.heal();
        } else {
          const report = await network.gossip({
            dropRate: 0.2,
            duplicateRate: 0.1,
            interruptRate: 0.15,
            pageSize: 1 + Math.floor(random() * 6),
          });
          duplicates += (report?.pulled.duplicates ?? 0) + (report?.pushed.duplicates ?? 0);
        }
        if (step % 20 === 19) expect(await meshViolations(network)).toEqual([]);
      }
      network.heal();
      await network.syncAll();
      await expectConverged(network);
      rewinds += network.offices.reduce((n, o) => n + o.runner.stats.rewinds, 0);
      interruptions += network.interruptions;
    },
  );

  it('exercised late entries that forced rewinds, duplicates and interrupted syncs', () => {
    expect(rewinds).toBeGreaterThan(0);
    expect(duplicates).toBeGreaterThan(0);
    expect(interruptions).toBeGreaterThan(0);
  });

  it('keeps working while partitioned and merges on reconnect', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 7 });
    network.partition([0], [1, 2]);
    network.office(0).clock.advance(5);
    await network.append(0, {
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'supervised' },
    });
    network.office(1).clock.advance(10);
    await network.append(1, {
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      payload: { autonomy: 'autonomous' },
    });
    await network.syncAll();

    expect(network.office(0).runner.state.company?.autonomy).toBe('supervised');
    expect(network.office(2).runner.state.company?.autonomy).toBe('autonomous');

    network.heal();
    await network.syncAll();
    await expectConverged(network);
    // Concurrent changes resolve the same way everywhere: the later one in global order wins.
    expect(network.office(0).runner.state.company?.autonomy).toBe('autonomous');
  });

  it('rejects a revoked office’s later writes identically everywhere', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 11 });
    const lost = network.office(2);
    network.partition([0, 1], [2]);
    network.office(0).clock.advance(10);
    await network.append(0, {
      type: EVENT_TYPES.officeRevoked,
      actor: 'board',
      subject: lost.keys.officeId,
      payload: { office: lost.keys.officeId, reason: 'laptop stolen' },
    });
    lost.clock.advance(50);
    const [stolen] = await network.append(2, noted(1));

    network.heal();
    await network.syncAll();
    await expectConverged(network);
    const state = network.office(0).runner.state;
    expect(state.offices[lost.keys.officeId]?.status).toBe('revoked');
    expect(state.rejected).toEqual([
      {
        id: stolen?.id,
        type: 'test.noted',
        office: lost.keys.officeId,
        reason: 'Office is revoked',
      },
    ]);

    // Had the entry taken effect, the invariant check would say so.
    const office = network.office(0);
    const broken = {
      offices: [{ ...office, runner: { state: { ...state, rejected: [] } } }],
    } as unknown as SimulatedNetwork;
    expect(await meshViolations(broken)).toEqual([
      `office-1: test.noted ${stolen?.id.slice(0, 12)} from ${lost.keys.officeId.slice(0, 12)} took effect after its office was revoked`,
    ]);
  });
});

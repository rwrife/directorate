import {
  AUTONOMY_LEVELS,
  EVENT_TYPES,
  type EventDraft,
  type SignedEvent,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { companyModelRunner } from './company-model.js';
import { contentHash, fileContent } from './files.js';
import { meshViolations, SimulatedNetwork, type SimulatedOffice } from './testing/index.js';

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

const CHARTER_LINES = 6;

const AGENTS = [
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA1',
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA2',
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA3',
];

/** Directors, one homed at each office. */
function hires(network: SimulatedNetwork): EventDraft[] {
  return AGENTS.map((agent, i) => ({
    type: EVENT_TYPES.agentHired,
    actor: 'board',
    subject: agent,
    payload: {
      agent,
      handle: `director-${i + 1}`,
      name: `Director ${i + 1}`,
      role: 'director',
      tier: 1,
      department: null,
      reportsTo: 'board',
      homeOffice: network.office(i).keys.officeId,
      source: 'template',
    },
  }));
}

/**
 * An office's Overseer reports another office away and moves an agent homed there to itself, or
 * the Board moves an agent, so moves race, go stale and rewind (ADR-0031).
 */
async function moveAgent(network: SimulatedNetwork, index: number): Promise<void> {
  const random = network.random;
  const office = network.office(index);
  const agent = AGENTS[Math.floor(random() * AGENTS.length)] as string;
  const home = office.runner.state.org.agents[agent]?.homeOffice;
  const self = office.keys.officeId;
  office.clock.advance(Math.floor(random() * 40));
  if (home && home !== self && random() < 0.7) {
    const [report] = await network.append(index, {
      type: EVENT_TYPES.officeAway,
      actor: 'overseer',
      subject: home,
      payload: { office: home, lastHeard: null, reason: 'away' },
    });
    await network.append(index, {
      type: EVENT_TYPES.agentRehomed,
      actor: 'overseer',
      subject: agent,
      payload: { agent, office: self, from: home, away: report?.id ?? '' },
    });
    return;
  }
  const target = network.office(Math.floor(random() * 3)).keys.officeId;
  await network.append(index, {
    type: EVENT_TYPES.agentRehomed,
    actor: 'board',
    subject: agent,
    payload: { agent, office: target },
  });
}

/**
 * The Board at one office edits a line of the charter, as that office sees it, so offices that
 * have not synced make concurrent changes that merge or conflict. Sometimes it settles the
 * conflicts it can see, and sometimes it removes the charter.
 */
function charterEdit(office: SimulatedOffice, random: () => number, step: number): EventDraft {
  const files = office.runner.state.files;
  const current = fileContent(files, 'charter.md');
  const resolves =
    random() < 0.5
      ? files.conflicts.filter((c) => c.path === 'charter.md').map((c) => c.change)
      : [];
  if (current === undefined) {
    const content = Array.from({ length: CHARTER_LINES }, (_, i) => `line ${i}\n`).join('');
    return {
      type: EVENT_TYPES.fileWritten,
      actor: 'board',
      payload: { path: 'charter.md', content, base: null, resolves },
    };
  }
  const base = contentHash(current);
  if (random() < 0.05) {
    return {
      type: EVENT_TYPES.fileRemoved,
      actor: 'board',
      payload: { path: 'charter.md', base, resolves },
    };
  }
  const lines = current.split('\n');
  const line = Math.floor(random() * CHARTER_LINES);
  lines[line] = `line ${line} by ${office.name} at ${step}`;
  return {
    type: EVENT_TYPES.fileWritten,
    actor: 'board',
    payload: { path: 'charter.md', content: lines.join('\n'), base, resolves },
  };
}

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
  const fresh = companyModelRunner(network.office(0).store);
  expect(await fresh.rebuild()).toEqual(states[0]);
  expect(await meshViolations(network)).toEqual([]);
}

describe('mesh convergence (simulated)', () => {
  let rewinds = 0;
  let duplicates = 0;
  let interruptions = 0;
  let merges = 0;
  let conflicts = 0;
  let revocations = 0;
  let voided = 0;
  let forks = 0;
  let voidedByForks = 0;
  let boardRevocations = 0;
  let voidedByBoards = 0;
  let failovers = 0;
  let staleMoves = 0;

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
    'seed %i: any delivery order, loss, duplication, interruption, partition, skew, revocation, Board key, fork and move converges',
    async (seed) => {
      const network = await SimulatedNetwork.create({ offices: 3, seed, skewMs: [0, 1500, -2000] });
      await network.append(0, hires(network));
      await network.syncAll();
      const random = network.random;
      const backups = new Map<number, SignedEvent[]>();
      for (let step = 0; step < 80; step++) {
        const roll = random();
        const index = Math.floor(random() * network.offices.length);
        if (roll < 0.35) {
          network.office(index).clock.advance(Math.floor(random() * 40));
          const count = 1 + Math.floor(random() * 3);
          await network.append(
            index,
            Array.from({ length: count }, (_, n) => noted(n)),
          );
        } else if (roll < 0.5) {
          network.office(index).clock.advance(Math.floor(random() * 40));
          await network.append(index, charterEdit(network.office(index), random, step));
        } else if (roll < 0.53) {
          const autonomy = AUTONOMY_LEVELS[Math.floor(random() * AUTONOMY_LEVELS.length)];
          await network.append(index, {
            type: EVENT_TYPES.autonomyChanged,
            actor: 'board',
            payload: { autonomy: autonomy ?? 'balanced' },
          });
        } else if (roll < 0.56) {
          if (random() < 0.5) network.partition([0], [1, 2]);
          else network.heal();
        } else if (roll < 0.575) {
          // Any Board device may revoke another office or its Board key, so revocations race,
          // backdate and void each other.
          const target = network.office((index + 1 + Math.floor(random() * 2)) % 3);
          const office = target.keys.officeId;
          network.office(index).clock.advance(Math.floor(random() * 40));
          if (target.boardKeys && random() < 0.5) {
            await network.append(index, {
              type: EVENT_TYPES.boardRevoked,
              actor: 'board',
              subject: office,
              payload: { key: target.boardKeys.publicKey },
            });
            boardRevocations++;
          } else {
            await network.append(index, {
              type: EVENT_TYPES.officeRevoked,
              actor: 'board',
              subject: office,
              payload: { office, reason: 'simulated loss' },
            });
            revocations++;
          }
        } else if (roll < 0.6) {
          // A device restored from an older backup writes on beside the original: a fork.
          const [saved] = backups;
          if (saved && random() < 0.6 && network.offices.length < 6) {
            await network.restore(...saved);
            backups.delete(saved[0]);
          } else {
            backups.set(index % 3, await network.backup(index % 3));
          }
        } else if (roll < 0.64) {
          await moveAgent(network, index);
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
      const events = await network.office(0).store.readOrdered(null, 100_000);
      const recorded = new Set(
        events.flatMap((e) =>
          e.type === EVENT_TYPES.fileWritten
            ? [contentHash(String((e.payload as { content: string }).content))]
            : [],
        ),
      );
      const { files } = network.office(0).runner.state;
      merges += Object.keys(files.contents).filter((hash) => !recorded.has(hash)).length;
      conflicts += events.filter(
        (e) =>
          e.type.startsWith('file.') && (e.payload as { resolves?: unknown[] }).resolves?.length,
      ).length;
      conflicts += files.conflicts.length;
      const { rejected } = network.office(0).runner.state;
      voided += rejected.filter((r) => r.reason.endsWith('after it was revoked')).length;
      voidedByForks += rejected.filter((r) => r.reason.endsWith('after it forked')).length;
      voidedByBoards += rejected.filter((r) => r.reason.includes('Board key')).length;
      forks += (await network.office(0).ledger.forks()).size;
      failovers += events.filter(
        (e) =>
          e.type === EVENT_TYPES.agentRehomed &&
          e.actor === 'overseer' &&
          !rejected.some((r) => r.id === e.id),
      ).length;
      staleMoves += rejected.filter((r) => r.reason.includes('no longer works from')).length;
    },
  );

  it('exercised late entries that forced rewinds, duplicates and interrupted syncs', () => {
    expect(rewinds).toBeGreaterThan(0);
    expect(revocations).toBeGreaterThan(0);
    expect(voided).toBeGreaterThan(0);
    expect(forks).toBeGreaterThan(0);
    expect(voidedByForks).toBeGreaterThan(0);
    expect(boardRevocations).toBeGreaterThan(0);
    expect(voidedByBoards).toBeGreaterThan(0);
    expect(failovers).toBeGreaterThan(0);
    expect(staleMoves).toBeGreaterThan(0);
    expect(duplicates).toBeGreaterThan(0);
    expect(interruptions).toBeGreaterThan(0);
  });

  it('exercised concurrent file changes that merged and that conflicted', () => {
    expect(merges).toBeGreaterThan(0);
    expect(conflicts).toBeGreaterThan(0);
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
        reason: 'Written by office-3 after it was revoked',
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

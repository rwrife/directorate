import {
  type Actor,
  AUTONOMY_LEVELS,
  EVENT_TYPES,
  type EventDraft,
  type JsonValue,
  type SignedEvent,
} from '@directorate/shared';
import { describe, expect, it } from 'vitest';
import { apartHeadroom, budgetHeadroom, periodOf, scopesOf, spentIn } from './budgets.js';
import { type CompanyModel, companyModelRunner } from './company-model.js';
import {
  conflictNoticesFor,
  conflictOwner,
  conflictPresent,
  type OpenConflict,
  openConflicts,
} from './conflicts.js';
import { contentHash, fileContent } from './files.js';
import { meshViolations, SimulatedNetwork, type SimulatedOffice } from './testing/index.js';

const noted = (n: number): EventDraft => ({ type: 'test.noted', actor: 'system', payload: { n } });

const CHARTER_LINES = 6;

const AGENTS = [
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA1',
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA2',
  'agt_01ARYZ6S41TSV4RRFFQ69G5FA3',
];
/** Director 1 sorts first, so it is the CEO, and owns the files of agents the Board hired. */
const CEO = AGENTS[0] as string;
/** Director 3 is the CKO, so conflicts on pages fall to it. */
const CKO = AGENTS[2] as string;
/** Company files edited apart: the Board's charter, and an agent's file the CEO owns. */
const FILES = ['charter.md', 'agents/director-2.md'];
const PAGE = 'pag_01ARYZ6S41TSV4RRFFQ69G5FP1';
const PARAGRAPHS = 4;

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
      role: agent === CKO ? 'cko' : 'director',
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
 * The Board at one office edits a line of a company file, as that office sees it, so offices that
 * have not synced make concurrent changes that merge or conflict. Sometimes it settles the
 * conflicts it can see, and sometimes it removes the file.
 */
function fileEdit(office: SimulatedOffice, random: () => number, step: number): EventDraft {
  const files = office.runner.state.files;
  const path = FILES[Math.floor(random() * FILES.length)] as string;
  const current = fileContent(files, path);
  const resolves =
    random() < 0.5 ? files.conflicts.filter((c) => c.path === path).map((c) => c.change) : [];
  if (current === undefined) {
    const content = Array.from({ length: CHARTER_LINES }, (_, i) => `line ${i}\n`).join('');
    return {
      type: EVENT_TYPES.fileWritten,
      actor: 'board',
      payload: { path, content, base: null, resolves },
    };
  }
  const base = contentHash(current);
  if (random() < 0.05) {
    return { type: EVENT_TYPES.fileRemoved, actor: 'board', payload: { path, base, resolves } };
  }
  const lines = current.split('\n');
  const line = Math.floor(random() * CHARTER_LINES);
  lines[line] = `line ${line} by ${office.name} at ${step}`;
  return {
    type: EVENT_TYPES.fileWritten,
    actor: 'board',
    payload: { path, content: lines.join('\n'), base, resolves },
  };
}

function pageDraft(fields: Record<string, JsonValue>, actor: Actor = 'board'): EventDraft {
  return {
    type: EVENT_TYPES.wikiPageWritten,
    actor,
    payload: {
      page: PAGE,
      base: null,
      path: 'wiki/faq/releases.md',
      title: 'Releases',
      kind: 'faq',
      department: null,
      acl: null,
      body: Array.from({ length: PARAGRAPHS }, (_, i) => `Paragraph ${i}.`).join('\n\n'),
      sources: [],
      resolves: [],
      ...fields,
    },
  };
}

/**
 * The page as one office sees it is revised there, by the CKO if it works from that office, and
 * otherwise by the Board: a paragraph changes, and sometimes the title, so revisions made apart
 * merge or conflict (ADR-0032).
 */
function pageEdit(office: SimulatedOffice, random: () => number, step: number): EventDraft | null {
  const { knowledge, org } = office.runner.state;
  const page = knowledge.pages[PAGE];
  if (!page || page.status === 'archived') return null;
  const here = org.agents[CKO]?.homeOffice === office.keys.officeId;
  const paragraphs = page.body.split('\n\n');
  const n = Math.floor(random() * paragraphs.length);
  paragraphs[n] = `Paragraph ${n} by ${office.name} at ${step}.`;
  const retitle = random() < 0.08;
  return pageDraft(
    {
      base: page.revision,
      baseHash: page.snapshot,
      path: page.path,
      title: retitle ? `Releases, as ${office.name} has it` : page.title,
      body: paragraphs.join('\n\n'),
    },
    here && random() < 0.5 ? (CKO as Actor) : 'board',
  );
}

/**
 * One office settles an open conflict it can see: its owner, in a wake that shows it what waits
 * for it, if the owner works from there, or the Board resolves it against what the office has as
 * present, keeping either side or writing the two together; or the owner hands it to the Board.
 * Owners that moved meanwhile, and resolutions that went stale, are rejected the same way
 * everywhere.
 */
function settle(office: SimulatedOffice, random: () => number, step: number): EventDraft[] {
  const draft = settlement(office, random, step);
  if (!draft || draft.actor === 'board') return draft ? [draft] : [];
  const item = (draft.payload as { conflict: string }).conflict;
  return inWake(office, draft.actor, item, [draft]);
}

function settlement(
  office: SimulatedOffice,
  random: () => number,
  step: number,
): EventDraft | null {
  const state = office.runner.state;
  const ownerHere = (found: OpenConflict) => {
    const owner = conflictOwner(state.org, found);
    return owner !== null && state.org.agents[owner]?.homeOffice === office.keys.officeId
      ? (owner as Actor)
      : null;
  };
  const open = openConflicts(state);
  const mine = open.filter((found) => ownerHere(found) !== null);
  const byOwner = mine.length > 0 && random() < 0.85;
  const pool = byOwner ? mine : open;
  const found = pool[Math.floor(random() * pool.length)];
  if (!found) return null;
  const actor: Actor = (byOwner && ownerHere(found)) || 'board';
  const conflict = found.conflict.change;
  if (actor !== 'board' && found.conflict.escalated === null && random() < 0.35) {
    return {
      type: EVENT_TYPES.conflictEscalated,
      actor,
      payload: { conflict, reason: 'The Board should decide' },
    };
  }
  const keeps = actor === 'board' || found.kind === 'page' ? 3 : 2;
  const keep = (['current', 'proposed', 'merged'] as const)[Math.floor(random() * keeps)];
  const merged =
    found.kind === 'page'
      ? `Put together at ${office.name} at ${step}.`
      : `merged at ${office.name} at ${step}\n`;
  return {
    type: EVENT_TYPES.conflictResolved,
    actor,
    payload: {
      conflict,
      against: conflictPresent(state, found),
      keep: keep ?? 'current',
      ...(keep === 'merged' ? { content: merged } : {}),
      reason: `Settled at ${office.name}`,
    },
  };
}

let wakes = 0;

/** A wake of `agent` for a conflict that shows it what waits for it, around what it does. */
function inWake(
  office: SimulatedOffice,
  agent: Actor,
  item: string,
  drafts: EventDraft[],
): EventDraft[] {
  const notices = conflictNoticesFor(office.runner.state, agent);
  const wake = `wak_${String(wakes++).padStart(26, '0')}`;
  return [
    {
      type: EVENT_TYPES.agentWoke,
      actor: agent,
      payload: { wake, trigger: { kind: 'conflict', message: null, item } },
    },
    ...drafts,
    {
      type: EVENT_TYPES.agentSlept,
      actor: agent,
      payload: {
        wake,
        outcome: 'completed',
        modelCalls: 1,
        inputTokens: 10,
        outputTokens: 1,
        read: [],
        error: null,
        conflicts: notices.map((n) => ({ conflict: n.conflict, present: n.present })),
      },
    },
  ];
}

/** An owner that works from this office is woken and shown the conflicts that wait for it. */
function show(office: SimulatedOffice): EventDraft[] | null {
  for (const agent of [CEO, CKO]) {
    if (office.runner.state.org.agents[agent]?.homeOffice !== office.keys.officeId) continue;
    const [first] = conflictNoticesFor(office.runner.state, agent);
    if (first) return inWake(office, agent as Actor, first.conflict, []);
  }
  return null;
}

/** What each owner waits to be shown, which offices holding the same entries agree on. */
const notices = (state: CompanyModel) => AGENTS.map((agent) => conflictNoticesFor(state, agent));

/** Checks that the offices, every one unless named, hold the same entries and agree on the state. */
async function expectConverged(
  network: SimulatedNetwork,
  among: readonly number[] = network.offices.map((o) => o.index),
  options: { pending?: boolean } = {},
): Promise<void> {
  const orders = await Promise.all(
    network.offices.map(async (o) => (await o.store.readOrdered(null, 100_000)).map((e) => e.id)),
  );
  const states = network.offices.map((o) => o.runner.state);
  for (const office of among.map((i) => network.office(i))) {
    expect(orders[office.index]).toEqual(orders[0]);
    expect(states[office.index]).toEqual(states[0]);
    expect(notices(office.runner.state)).toEqual(notices(network.office(0).runner.state));
    if (options.pending !== false) expect(office.ledger.pendingCount).toBe(0);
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
  let pageMerges = 0;
  let pageConflicts = 0;
  let resolutions = 0;
  let byOwners = 0;
  let staleResolutions = 0;
  let escalations = 0;
  let shown = 0;

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
    'seed %i: any delivery order, loss, duplication, interruption, partition, skew, revocation, Board key, fork and move converges',
    async (seed) => {
      const network = await SimulatedNetwork.create({ offices: 3, seed, skewMs: [0, 1500, -2000] });
      await network.append(0, hires(network));
      await network.append(0, pageDraft({}));
      await network.syncAll();
      const random = network.random;
      const backups = new Map<number, SignedEvent[]>();
      for (let step = 0; step < 100; step++) {
        const roll = random();
        const index = Math.floor(random() * network.offices.length);
        const at = network.office(index);
        if (roll < 0.18) {
          at.clock.advance(Math.floor(random() * 40));
          const count = 1 + Math.floor(random() * 3);
          await network.append(
            index,
            Array.from({ length: count }, (_, n) => noted(n)),
          );
        } else if (roll < 0.31) {
          at.clock.advance(Math.floor(random() * 40));
          await network.append(index, fileEdit(at, random, step));
        } else if (roll < 0.41) {
          at.clock.advance(Math.floor(random() * 40));
          const edit = pageEdit(at, random, step);
          if (edit) await network.append(index, edit);
        } else if (roll < 0.5) {
          at.clock.advance(Math.floor(random() * 40));
          const settled = settle(at, random, step);
          if (settled.length > 0) await network.append(index, settled);
        } else if (roll < 0.53) {
          const wake = show(at);
          if (wake) await network.append(index, wake);
        } else if (roll < 0.56) {
          const autonomy = AUTONOMY_LEVELS[Math.floor(random() * AUTONOMY_LEVELS.length)];
          await network.append(index, {
            type: EVENT_TYPES.autonomyChanged,
            actor: 'board',
            payload: { autonomy: autonomy ?? 'balanced' },
          });
        } else if (roll < 0.59) {
          if (random() < 0.5) network.partition([0], [1, 2]);
          else network.heal();
        } else if (roll < 0.605) {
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
        } else if (roll < 0.63) {
          // A device restored from an older backup writes on beside the original: a fork.
          const [saved] = backups;
          if (saved && random() < 0.6 && network.offices.length < 6) {
            await network.restore(...saved);
            backups.delete(saved[0]);
          } else {
            backups.set(index % 3, await network.backup(index % 3));
          }
        } else if (roll < 0.69) {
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
      const { knowledge, conflictsShown } = network.office(0).runner.state;
      const written = new Map(events.map((e) => [e.id, e]));
      pageMerges += (knowledge.pages[PAGE]?.revisions ?? []).filter((r) => {
        const event = written.get(r.entry);
        const body = (event?.payload as { body?: unknown } | undefined)?.body;
        return (
          event?.type === EVENT_TYPES.wikiPageWritten &&
          knowledge.snapshots[r.snapshot]?.body !== body
        );
      }).length;
      pageConflicts += knowledge.conflicts.length + knowledge.resolved.length;
      const settled = [...files.resolved, ...knowledge.resolved];
      resolutions += settled.length;
      byOwners += settled.filter((r) => r.by !== 'board').length;
      staleResolutions += rejected.filter((r) => r.reason.includes('changed since')).length;
      escalations += events.filter(
        (e) => e.type === EVENT_TYPES.conflictEscalated && !rejected.some((r) => r.id === e.id),
      ).length;
      shown += Object.keys(conflictsShown).length;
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

  it('exercised page revisions that merged and conflicted, and conflicts settled every way', () => {
    expect(pageMerges).toBeGreaterThan(0);
    expect(pageConflicts).toBeGreaterThan(0);
    expect(resolutions).toBeGreaterThan(0);
    expect(byOwners).toBeGreaterThan(0);
    expect(staleResolutions).toBeGreaterThan(0);
    expect(escalations).toBeGreaterThan(0);
    expect(shown).toBeGreaterThan(0);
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

  it('resolves a conflict once, the same way at every office', async () => {
    const network = await SimulatedNetwork.create({ offices: 3, seed: 5 });
    await network.append(0, pageDraft({}));
    await network.syncAll();
    // Two offices apart change the same paragraph, so one revision is kept as a conflict.
    network.partition([0], [1, 2]);
    for (const index of [0, 1]) {
      const page = network.office(index).runner.state.knowledge.pages[PAGE];
      network.office(index).clock.advance(10 * (index + 1));
      await network.append(
        index,
        pageDraft({
          base: page?.revision ?? null,
          baseHash: page?.snapshot ?? null,
          body: (page?.body ?? '').replace('Paragraph 0.', `Paragraph 0, by ${index}.`),
        }),
      );
    }
    network.heal();
    await network.syncAll();
    const [found] = network.office(0).runner.state.knowledge.conflicts;
    if (!found) throw new Error('No conflict');

    // Apart again, two offices resolve it, and a third names a conflict nobody found.
    network.partition([0], [1, 2]);
    const resolve = (conflict: string, keep: 'current' | 'proposed'): EventDraft => ({
      type: EVENT_TYPES.conflictResolved,
      actor: 'board',
      payload: { conflict, against: found.current, keep, reason: 'Settled' },
    });
    network.office(0).clock.advance(10);
    const [first] = await network.append(0, resolve(found.change, 'current'));
    network.office(1).clock.advance(20);
    const [second] = await network.append(1, resolve(found.change, 'proposed'));
    const [unknown] = await network.append(2, resolve('d'.repeat(64), 'current'));
    network.heal();
    await network.syncAll();
    await expectConverged(network);
    const state = network.office(0).runner.state;
    expect(state.knowledge.resolved).toEqual([
      expect.objectContaining({ entry: first?.id, keep: 'current' }),
    ]);
    expect(state.rejected.map((r) => [r.id, r.reason])).toEqual([
      [unknown?.id, 'There is no open conflict dddddddddddd'],
      [second?.id, `Conflict ${found.change.slice(0, 12)} was resolved already`],
    ]);

    // Had the others taken effect, the invariant check would say so.
    const office = network.office(0);
    const broken = {
      offices: [{ ...office, runner: { state: { ...state, rejected: [] } } }],
    } as unknown as SimulatedNetwork;
    const where = (event: SignedEvent | undefined) =>
      `office-1: conflict.resolved ${event?.id.slice(0, 12)} from ${event?.office.slice(0, 12)}`;
    expect(await meshViolations(broken)).toEqual([
      `${where(unknown)} resolved a conflict before the entry that lost`,
      `${where(second)} resolved a conflict that was resolved already`,
    ]);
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

describe('spending while apart (simulated)', () => {
  /** Agents by the office they work from: weights 1, 2 and 3 in the company, 0, 1 and 2 in #eng. */
  const STAFF: [office: number, department: string | null][] = [
    [0, null],
    [1, null],
    [1, 'eng'],
    [2, 'eng'],
    [2, 'eng'],
    [2, null],
  ];
  const agentId = (i: number) => `agt_01ARYZ6S41TSV4RRFFQ69G5SB${i}`;
  const CAPS = { company: 3000, 'department:eng': 1500 };
  const PAUSE_AT = 0.9;
  /** The least headroom worth waking for, as `context_tokens` is. */
  const CONTEXT = 20;
  /** Ways to split the offices, three apart most often. */
  const SIDES: number[][][] = [
    [[0], [1, 2]],
    [[0, 1], [2]],
    [[0, 2], [1]],
    [[0], [1], [2]],
    [[0], [1], [2]],
  ];

  let spends = 0;
  let spentApart = 0;
  let heldByShares = 0;
  let clippedByShares = 0;

  async function staffed(seed: number): Promise<SimulatedNetwork> {
    const network = await SimulatedNetwork.create({ offices: 3, seed });
    await network.append(0, {
      type: EVENT_TYPES.departmentConfigLoaded,
      actor: 'board',
      payload: { department: 'eng', name: 'Eng', head: 'eng-head', sponsor: 'director-1' },
    });
    await network.append(
      0,
      STAFF.map(([office, department], i) => ({
        type: EVENT_TYPES.agentHired,
        actor: 'board',
        subject: agentId(i),
        payload: {
          agent: agentId(i),
          handle: `agent-${i}`,
          name: `Agent ${i}`,
          role: department ? 'engineer' : 'director',
          tier: department ? 3 : 1,
          department,
          reportsTo: 'board',
          homeOffice: network.office(office).keys.officeId,
          source: 'template',
        },
      })),
    );
    await network.append(0, [
      {
        type: EVENT_TYPES.budgetSet,
        actor: 'board',
        payload: {
          scope: 'company',
          tokens: CAPS.company,
          warnAt: 0.8,
          pauseAt: PAUSE_AT,
          approval: null,
        },
      },
      {
        type: EVENT_TYPES.budgetSet,
        actor: 'board',
        payload: {
          scope: 'department:eng',
          tokens: CAPS['department:eng'],
          warnAt: null,
          pauseAt: null,
          approval: null,
        },
      },
    ]);
    await network.syncAll();
    return network;
  }

  /**
   * One of an office's agents wakes if its budgets, and its share of them while other offices are
   * out of reach, leave room, and spends at most what they leave, as the scheduler allows.
   */
  async function spend(network: SimulatedNetwork, index: number, wake: number): Promise<void> {
    const office = network.office(index);
    const state = office.runner.state;
    const mine = STAFF.flatMap(([at], i) => (at === index ? [agentId(i)] : []));
    const agent = mine[Math.floor(network.random() * mine.length)] as string;
    const scopes = scopesOf(state.org, agent, null);
    const now = office.clock.now();
    const view = {
      inTouch: (id: string) =>
        network.offices.some((o) => o.keys.officeId === id && network.canReach(index, o.index)),
      forked: () => false,
    };
    const everywhere = budgetHeadroom(state.governance.budget, scopes, now) ?? Infinity;
    const share = apartHeadroom(state, office.keys.officeId, scopes, now, view) ?? Infinity;
    if (share < CONTEXT && everywhere >= CONTEXT) heldByShares++;
    const left = Math.min(everywhere, share);
    if (left < CONTEXT) return;
    if (share < Math.min(everywhere, 150)) clippedByShares++;
    const tokens = 1 + Math.floor(network.random() * Math.min(left, 150));
    const id = `wak_${String(wake).padStart(26, '0')}`;
    await network.append(index, [
      {
        type: EVENT_TYPES.agentWoke,
        actor: agent as Actor,
        payload: { wake: id, trigger: { kind: 'manual', message: null } },
      },
      {
        type: EVENT_TYPES.modelCalled,
        actor: agent as Actor,
        payload: {
          wake: id,
          model: 'mock/scripted',
          inputTokens: tokens - 1,
          outputTokens: 1,
          latencyMs: 1,
          stopReason: 'end',
        },
      },
      {
        type: EVENT_TYPES.agentSlept,
        actor: agent as Actor,
        payload: {
          wake: id,
          outcome: 'completed',
          modelCalls: 1,
          inputTokens: tokens - 1,
          outputTokens: 1,
          read: [],
          error: null,
        },
      },
    ]);
    spends++;
    if (network.offices.some((o) => !network.canReach(index, o.index))) spentApart += tokens;
  }

  /** What every office spent in each capped scope stays within its pause point. */
  function expectWithinCaps(network: SimulatedNetwork): void {
    const { budget } = network.office(0).runner.state.governance;
    const now = network.office(0).clock.now();
    for (const [scope, cap] of Object.entries(CAPS)) {
      expect(spentIn(budget, scope, periodOf(scope, now))).toBeLessThanOrEqual(
        Math.floor(cap * PAUSE_AT),
      );
    }
  }

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    'seed %i: offices that separate holding the same entries spend no more than was left between them',
    async (seed) => {
      const network = await staffed(seed);
      const random = network.random;
      let wake = 0;
      for (let step = 0; step < 150; step++) {
        const roll = random();
        // The first office, with the least weight, spends most, so it often spends more than its
        // share before the offices separate.
        const index = random() < 0.5 ? 0 : 1 + Math.floor(random() * 2);
        network.office(index).clock.advance(Math.floor(random() * 1000));
        if (roll < 0.75) {
          await spend(network, index, wake++);
          // Offices in touch see each other's spend at once.
          await network.syncAll();
        } else {
          network.heal();
          await network.syncAll();
          expectWithinCaps(network);
          const sides = SIDES[Math.floor(random() * (SIDES.length + 1))];
          if (sides) network.partition(...sides);
        }
      }
      network.heal();
      await network.syncAll();
      await expectConverged(network);
      expectWithinCaps(network);
      // Back in touch, the company-wide check is the whole rule again.
      for (const office of network.offices) {
        const everyone = { inTouch: () => true, forked: () => false };
        const scopes = ['company', 'department:eng'];
        const now = office.clock.now();
        expect(
          apartHeadroom(office.runner.state, office.keys.officeId, scopes, now, everyone),
        ).toBeNull();
      }
    },
  );

  it('exercised spending apart, held back and clipped by shares', () => {
    expect(spends).toBeGreaterThan(0);
    expect(spentApart).toBeGreaterThan(0);
    expect(heldByShares).toBeGreaterThan(0);
    expect(clippedByShares).toBeGreaterThan(0);
  });
});

describe('the git relay (simulated)', () => {
  /** Ways the direct links split, besides cutting every one. */
  const LINKS = [
    [[0, 1], [2], [3]],
    [[0], [1, 2], [3]],
    [
      [0, 2],
      [1, 3],
    ],
  ];
  let bundles = 0;
  let taken = 0;
  let viaRelayOnly = 0;
  let revoked = 0;
  let restored = 0;
  let skipped = 0;
  let resent = 0;
  let dropped = 0;
  let repacked = 0;

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    'seed %i: offices that reach each other only through the relay, or partly, converge',
    async (seed) => {
      const network = await SimulatedNetwork.create({
        offices: 4,
        seed,
        skewMs: [0, 1500, -2000, 700],
      });
      await network.append(0, hires(network));
      await network.append(0, pageDraft({}));
      await network.syncAll();
      const random = network.random;
      network.partition([0], [1], [2], [3]);
      let backup: SignedEvent[] | null = null;
      let revokedAt: number | null = null;
      for (let step = 0; step < 120; step++) {
        const roll = random();
        const index = Math.floor(random() * network.offices.length);
        const at = network.office(index);
        if (roll < 0.2) {
          at.clock.advance(Math.floor(random() * 40));
          const count = 1 + Math.floor(random() * 3);
          await network.append(
            index,
            Array.from({ length: count }, (_, n) => noted(n)),
          );
        } else if (roll < 0.3) {
          at.clock.advance(Math.floor(random() * 40));
          await network.append(index, fileEdit(at, random, step));
        } else if (roll < 0.38) {
          at.clock.advance(Math.floor(random() * 40));
          const edit = pageEdit(at, random, step);
          if (edit) await network.append(index, edit);
        } else if (roll < 0.43) {
          at.clock.advance(Math.floor(random() * 40));
          const settled = settle(at, random, step);
          if (settled.length > 0) await network.append(index, settled);
        } else if (roll < 0.48) {
          const sides = LINKS[Math.floor(random() * (LINKS.length + 1))];
          network.partition(...(sides ?? network.offices.map((o) => [o.index])));
        } else if (roll < 0.52) {
          // An office loses the relay, or gets it back; one always keeps it.
          if (network.offRelay.has(index)) network.offRelay.delete(index);
          else if (network.offRelay.size < network.offices.length - 1) network.offRelay.add(index);
        } else if (roll < 0.535 && step > 30 && revokedAt === null) {
          // The Board at the founding office revokes the fourth.
          const office = network.office(3).keys.officeId;
          await network.append(0, {
            type: EVENT_TYPES.officeRevoked,
            actor: 'board',
            subject: office,
            payload: { office, reason: 'simulated loss' },
          });
          revokedAt = step;
          revoked++;
        } else if (roll < 0.55) {
          // A device restored from an older backup of the fourth office writes on beside it.
          if (backup && network.offices.length < 5) {
            await network.restore(3, backup);
            restored++;
          } else {
            backup = await network.backup(3);
          }
        } else if (roll < 0.65) {
          await network.gossip({ dropRate: 0.1, interruptRate: 0.1 });
        } else {
          // Offices compact their refs early and often, so offices away miss bundles that went.
          const report = await network.relayRound(index, {
            bundleSize: 1 + Math.floor(random() * 5),
            compactAt: 1 + Math.floor(random() * 4),
          });
          bundles += report?.pushed.bundles ?? 0;
          taken += report?.took.accepted ?? 0;
          skipped += report?.skipped.length ?? 0;
          resent += report?.took.duplicates ?? 0;
          dropped += report?.pushed.dropped ?? 0;
          repacked += report?.pushed.repacked ?? 0;
        }
        if (step % 20 === 19) expect(await meshViolations(network)).toEqual([]);
      }

      // From here the offices reach each other only through the relay.
      const before = await network.office(0).store.readOrdered(null, 100_000);
      network.offRelay.clear();
      network.partition(...network.offices.map((o) => [o.index]));
      for (let cycle = 0; ; cycle++) {
        expect(cycle).toBeLessThan(30);
        let moved = 0;
        for (const office of network.offices) {
          const report = await network.relayRound(office.index, { compactAt: 2 });
          moved += (report?.took.accepted ?? 0) + (report?.pushed.bundles ?? 0);
          bundles += report?.pushed.bundles ?? 0;
          taken += report?.took.accepted ?? 0;
          skipped += report?.skipped.length ?? 0;
          dropped += report?.pushed.dropped ?? 0;
          repacked += report?.pushed.repacked ?? 0;
        }
        if (moved === 0) break;
      }
      const after = await network.office(0).store.readOrdered(null, 100_000);
      viaRelayOnly += after.length - before.length;
      // The fourth office may be revoked or forked, and is then left out; the others converge.
      const fourth = network.office(3).keys.officeId;
      const state = network.office(0).runner.state;
      const cutOff =
        state.offices[fourth]?.status !== 'enrolled' ||
        (await network.office(0).ledger.forks()).has(fourth);
      if (!cutOff) {
        await expectConverged(network);
        return;
      }
      await expectConverged(network, [0, 1, 2], { pending: false });
      // Entries of the fourth office that only it held never come, so later ones may wait.
      for (const index of [0, 1, 2]) {
        const { deferred } = await network.office(index).ledger.ingest([]);
        for (const entry of deferred) {
          expect(entry).toMatchObject({ needsPrevious: true });
          expect(entry.reason).toContain(fourth);
        }
      }
    },
  );

  it('exercised bundles, compaction, revocations, restores and offices that only had the relay', () => {
    expect(bundles).toBeGreaterThan(0);
    expect(dropped).toBeGreaterThan(0);
    expect(repacked).toBeGreaterThan(0);
    expect(taken).toBeGreaterThan(0);
    expect(viaRelayOnly).toBeGreaterThan(0);
    expect(revoked).toBeGreaterThan(0);
    expect(restored).toBeGreaterThan(0);
    expect(skipped).toBeGreaterThan(0);
    expect(resent).toBeGreaterThan(0);
  });
});

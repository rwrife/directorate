import {
  type BoxKeys,
  type Clock,
  type CompanyModel,
  enrolledOffices,
  type Ledger,
  type OfficeKeys,
  type OfficeRecord,
  type Presence,
  type RelayMemory,
  type RelayOfficeFiles,
  type RelayReport,
  type RelayStore,
  runRelayRound,
  type SyncReport,
  syncWith,
} from '@directorate/core';
import type { Logger } from './logger.js';
import { fetchOfficeInfo, httpMeshPeer, MeshRequestError } from './mesh-client.js';

/** Syncing each company with its other offices, in the background (ADR-0029). */

/** A round soon after new entries, so other offices hear of them in seconds. */
export const SYNC_DEBOUNCE_MS = 2000;
/** The first wait after an office cannot be reached; it doubles up to `SYNC_BACKOFF_MAX_MS`. */
export const SYNC_BACKOFF_MS = 5000;
export const SYNC_BACKOFF_MAX_MS = 5 * 60_000;
/** How long an answer from `/mesh/v1/office` is trusted before asking again. */
const PEER_RECHECK_MS = 10 * 60_000;
const PEER_RETRY_MS = 30_000;
/** Asking which office listens at an address should be quick. */
const IDENTIFY_TIMEOUT_MS = 5000;
/** At start, how long an office may take to say how far its log goes before it is skipped. */
export const CATCH_UP_TIMEOUT_MS = 3000;
/** At start, how long to wait for a round with the relay before going on without it. */
export const RELAY_CATCH_UP_MS = 15_000;

/**
 * The addresses in `mesh.peers`, identified by asking each which office listens there. That
 * answer is unsigned, so it only suggests where to try: an office proves who it is by signing
 * its answers to sealed requests.
 */
export class MeshPeers {
  readonly #urls: readonly string[];
  readonly #clock: Clock;
  readonly #timeoutMs: number;
  readonly #stop = new AbortController();
  readonly #known = new Map<string, { office: string | null; checkedAt: number }>();
  #refreshing: Promise<void> | null = null;

  constructor(urls: readonly string[], options: { clock: Clock; timeoutMs?: number }) {
    this.#urls = [...new Set(urls)];
    this.#clock = options.clock;
    this.#timeoutMs = options.timeoutMs ?? IDENTIFY_TIMEOUT_MS;
  }

  /** Cancels the questions in flight. */
  close(): void {
    this.#stop.abort();
  }

  /** Asks addresses not identified lately which office listens there. */
  refresh(): Promise<void> {
    this.#refreshing ??= (async () => {
      const now = this.#clock.now();
      await Promise.all(
        this.#urls.map(async (url) => {
          const known = this.#known.get(url);
          if (known && now - known.checkedAt < (known.office ? PEER_RECHECK_MS : PEER_RETRY_MS)) {
            return;
          }
          if (this.#stop.signal.aborted) return;
          let office: string | null = null;
          try {
            office = (await fetchOfficeInfo(url, this.#timeoutMs, this.#stop.signal)).office;
          } catch {
            // Tried again later.
          }
          this.#known.set(url, { office, checkedAt: this.#clock.now() });
        }),
      );
    })().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  /** Addresses where this office answered. */
  addressesFor(office: string): string[] {
    return this.#urls.filter((url) => this.#known.get(url)?.office === office);
  }

  /** Forgets who answered at an address that failed, so it is asked again. */
  forget(url: string): void {
    const known = this.#known.get(url);
    if (known?.office) this.#known.set(url, { office: null, checkedAt: 0 });
  }

  get configured(): boolean {
    return this.#urls.length > 0;
  }
}

/** A company's git relay, as the sync loop uses it (ADR-0034). */
export interface MeshRelay {
  readonly url: string;
  readonly store: RelayStore;
  /** What this office remembers between rounds, updated in place. */
  readonly memory: RelayMemory;
  /** Keeps the memory, after every round. */
  readonly save: (memory: RelayMemory) => Promise<void>;
  readonly box: BoxKeys;
  /** Bundles it can drop from its ref before it compacts it; 16 by default (ADR-0035). */
  readonly compactAt?: number | undefined;
}

/** How syncing through the relay is going, as this office has seen it. */
export interface RelayStatus {
  readonly url: string;
  /** When a round last fetched and pushed what it had to. */
  readonly lastSynced: number | null;
  readonly lastAttempt: number | null;
  readonly lastError: string | null;
  readonly failures: number;
  readonly nextAttempt: number;
  /** Entries taken from it and pushed to it since the daemon started. */
  readonly took: number;
  readonly pushed: number;
  /** Entries taken and pushed by the last round that worked; null before one has. */
  readonly lastRound: { readonly took: number; readonly pushed: number } | null;
  /** Bundles dropped from this office's ref since the daemon started, and when it last did. */
  readonly dropped: number;
  readonly lastCompacted: number | null;
  /**
   * Files on it skipped for good since the daemon started, other than those not sealed to this
   * office, and how many of them may be forged or tampered with.
   */
  readonly skipped: number;
  readonly suspect: number;
  /** Each office's files on it, as of the last round. */
  readonly offices: readonly RelayOfficeFiles[];
}

interface RelayLink {
  lastSynced: number | null;
  lastAttempt: number | null;
  lastError: string | null;
  failures: number;
  nextAt: number;
  took: number;
  pushed: number;
  lastRound: { took: number; pushed: number } | null;
  dropped: number;
  lastCompacted: number | null;
  skipped: number;
  suspect: number;
  offices: RelayOfficeFiles[];
}

/** How syncing with one other office is going, as this office has seen it. */
export interface OfficeLinkStatus {
  readonly office: string;
  /** The address that answered last. */
  readonly address: string | null;
  readonly lastSynced: number | null;
  readonly lastAttempt: number | null;
  readonly lastError: string | null;
  /** Attempts that failed in a row. */
  readonly failures: number;
  /** When the next attempt is due; null while the office has no address. */
  readonly nextAttempt: number | null;
  /** Entries taken from it and given to it since the daemon started. */
  readonly pulled: number;
  readonly pushed: number;
}

interface Link {
  address: string | null;
  lastSynced: number | null;
  lastAttempt: number | null;
  lastError: string | null;
  failures: number;
  nextAt: number;
  pulled: number;
  pushed: number;
}

export interface MeshSyncOptions {
  readonly company: {
    readonly id: string;
    readonly slug: string;
    readonly ledger: Ledger;
    readonly state: () => CompanyModel;
    /** Settles once the state includes every entry in the ledger. */
    readonly idle: () => Promise<void>;
    /** When this office last synced with each other office; the sync records it here too. */
    readonly lastSynced: Map<string, number>;
    /** When its offices last heard from each other, which each sync exchanges (ADR-0031). */
    readonly presence: Presence;
  };
  readonly keys: OfficeKeys;
  readonly publicKeyFor: (office: string) => string | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly syncSeconds: number;
  readonly peers: MeshPeers;
  /** Records edits to the company's files before each round, so they travel with it. */
  readonly beforeRound: () => Promise<void>;
  /** Runs after each round that synced with an office, such as the Overseer (ADR-0031). */
  readonly afterRound?: () => Promise<void>;
  readonly timeoutMs?: number;
  /** The company's git relay, if `mesh.relays` names one (ADR-0034). */
  readonly relay?: MeshRelay | undefined;
}

export class MeshSync {
  readonly #options: MeshSyncOptions;
  readonly #links = new Map<string, Link>();
  readonly #relay: RelayLink | null;
  /** Box keys of the other offices, checked against their office keys (ADR-0030). */
  readonly #boxKeys = new Map<string, string>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerAt = Number.POSITIVE_INFINITY;
  #round: Promise<void> | null = null;
  /** When the ledger last gained entries. */
  #changedAt = Number.NEGATIVE_INFINITY;
  #unsubscribe: (() => void) | null = null;
  #closed = false;
  readonly #stop = new AbortController();

  constructor(options: MeshSyncOptions) {
    this.#options = options;
    this.#relay = options.relay
      ? {
          lastSynced: null,
          lastAttempt: null,
          lastError: null,
          failures: 0,
          nextAt: options.clock.now(),
          took: 0,
          pushed: 0,
          lastRound: null,
          dropped: 0,
          lastCompacted: null,
          skipped: 0,
          suspect: 0,
          offices: [],
        }
      : null;
  }

  start(): void {
    if (this.#unsubscribe || this.#closed) return;
    this.#unsubscribe = this.#options.company.ledger.subscribe(() => this.#soon());
    this.#schedule();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stop.abort();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#clearTimer();
    await this.#round?.catch(() => {});
  }

  /** Syncs with every office that can be reached now, whatever is due. */
  async syncNow(): Promise<void> {
    if (this.#closed) return;
    while (this.#round) await this.#round.catch(() => {});
    await this.#run(true);
  }

  /**
   * Run once after the daemon starts, before this office writes: pulls from every office that
   * answers quickly and holds more of this office's own log than it does, as after it was
   * restored from a backup, so it does not sign a second entry at a sequence number it already
   * used and fork its log (ADR-0030). Returns how many of its own entries it took.
   */
  async catchUp(): Promise<number> {
    const { company, keys, peers, logger } = this.#options;
    const self = keys.officeId;
    const head = () => company.ledger.frontier().get(self)?.officeSeq ?? 0;
    const before = head();
    if (peers.configured) await peers.refresh();
    await company.idle();
    await Promise.all(
      this.#others().map(async (office) => {
        for (const url of this.#addresses(office.id)) {
          if (this.#closed) return;
          try {
            const theirs = (await this.#peer(url, office.id, CATCH_UP_TIMEOUT_MS).frontier())[self];
            if (theirs && theirs.officeSeq > head()) {
              await syncWith(company.ledger, this.#peer(url, office.id), { push: false });
            }
            return;
          } catch {
            // Skipped: the regular rounds try it again.
          }
        }
      }),
    );
    if (this.#relay && !this.#closed) {
      // A relay round takes back what this office pushed, sealed to itself; it writes nothing.
      const round = this.#run(true, { direct: false });
      const late = new Promise<void>((resolve) => {
        setTimeout(resolve, RELAY_CATCH_UP_MS).unref?.();
      });
      await Promise.race([round, late]);
    }
    const taken = head() - before;
    if (taken > 0) {
      logger.warn('Took entries this office wrote that it no longer had, as after a restore', {
        slug: company.slug,
        entries: taken,
      });
    }
    return taken;
  }

  /** How syncing through the relay is going; null without one. */
  relayStatus(): RelayStatus | null {
    const relay = this.#relay;
    if (!relay || !this.#options.relay) return null;
    return {
      url: this.#options.relay.url,
      lastSynced: relay.lastSynced,
      lastAttempt: relay.lastAttempt,
      lastError: relay.lastError,
      failures: relay.failures,
      nextAttempt: relay.nextAt,
      took: relay.took,
      pushed: relay.pushed,
      lastRound: relay.lastRound,
      dropped: relay.dropped,
      lastCompacted: relay.lastCompacted,
      skipped: relay.skipped,
      suspect: relay.suspect,
      offices: relay.offices,
    };
  }

  status(): OfficeLinkStatus[] {
    return [...this.#links].map(([office, link]) => ({
      office,
      address: link.address,
      lastSynced: link.lastSynced,
      lastAttempt: link.lastAttempt,
      lastError: link.lastError,
      failures: link.failures,
      nextAttempt: this.#addresses(office).length > 0 ? link.nextAt : null,
      pulled: link.pulled,
      pushed: link.pushed,
    }));
  }

  /** The other enrolled offices. */
  #others(): OfficeRecord[] {
    const self = this.#options.keys.officeId;
    return enrolledOffices(this.#options.company.state()).filter((o) => o.id !== self);
  }

  #link(office: string): Link {
    let link = this.#links.get(office);
    if (!link) {
      link = {
        address: null,
        lastSynced: null,
        lastAttempt: null,
        lastError: null,
        failures: 0,
        nextAt: this.#options.clock.now(),
        pulled: 0,
        pushed: 0,
      };
      this.#links.set(office, link);
    }
    return link;
  }

  /** The addresses to try for an office: the one that worked last, then what it and `mesh.peers` say. */
  #addresses(office: string): string[] {
    const record = this.#options.company.state().offices[office];
    const link = this.#links.get(office);
    return [
      ...new Set([
        ...(link?.address ? [link.address] : []),
        ...(record?.addresses ?? []),
        ...this.#options.peers.addressesFor(office),
      ]),
    ];
  }

  /** New entries: sync with every reachable office within a couple of seconds. */
  #soon(): void {
    if (this.#closed) return;
    this.#changedAt = this.#options.clock.now();
    const soon = this.#changedAt + SYNC_DEBOUNCE_MS;
    // The entries may enroll an office or say where one is, so wait until the state has them.
    void this.#options.company.idle().then(
      () => {
        if (this.#closed) return;
        for (const office of this.#others()) {
          const link = this.#link(office.id);
          if (link.failures === 0) link.nextAt = Math.min(link.nextAt, soon);
        }
        if (this.#relay?.failures === 0) this.#relay.nextAt = Math.min(this.#relay.nextAt, soon);
        this.#schedule();
      },
      () => {},
    );
  }

  #schedule(): void {
    if (this.#closed || this.#round) return;
    let due = Number.POSITIVE_INFINITY;
    for (const office of this.#others()) {
      const link = this.#link(office.id);
      if (this.#addresses(office.id).length > 0 || this.#options.peers.configured) {
        due = Math.min(due, link.nextAt);
      }
    }
    if (this.#relay) due = Math.min(due, this.#relay.nextAt);
    if (due === Number.POSITIVE_INFINITY) {
      this.#clearTimer();
      return;
    }
    if (this.#timer && this.#timerAt <= due) return;
    this.#clearTimer();
    this.#timerAt = due;
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        this.#timerAt = Number.POSITIVE_INFINITY;
        this.#run(false).catch((error: unknown) => {
          this.#options.logger.error('A sync round failed', {
            slug: this.#options.company.slug,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      Math.max(0, due - this.#options.clock.now()),
    );
    this.#timer.unref?.();
  }

  #clearTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#timerAt = Number.POSITIVE_INFINITY;
  }

  #run(all: boolean, only: { direct?: boolean } = {}): Promise<void> {
    if (this.#round) return this.#round;
    const round = (async () => {
      try {
        const { peers, beforeRound, clock, logger, company } = this.#options;
        if (peers.configured && only.direct !== false) await peers.refresh();
        await company.idle();
        if (this.#closed) return;
        const now = clock.now();
        const due: OfficeRecord[] = [];
        const relayDue = this.#relay !== null && (all || this.#relay.nextAt <= now);
        for (const office of only.direct === false ? [] : this.#others()) {
          const link = this.#link(office.id);
          if (this.#addresses(office.id).length === 0) {
            // Nowhere to reach it yet; look again when `mesh.peers` might know.
            if (link.nextAt <= now) link.nextAt = now + this.#options.syncSeconds * 1000;
          } else if (all || link.nextAt <= now) {
            due.push(office);
          }
        }
        if (due.length === 0 && !relayDue) return;
        try {
          await beforeRound();
        } catch (error) {
          logger.warn('Could not record file edits before syncing', {
            slug: company.slug,
            error: (error as Error).message,
          });
        }
        await Promise.all(due.map((office) => this.#syncWith(office)));
        // After the direct syncs, so the relay passes on what they brought.
        if (relayDue && !this.#closed) await this.#relayRound();
        if (!this.#closed) await this.#options.afterRound?.();
      } finally {
        this.#round = null;
        this.#schedule();
      }
    })();
    this.#round = round;
    return round;
  }

  /** One round with the relay (ADR-0034); a failure backs off as an unreachable office does. */
  async #relayRound(): Promise<RelayReport | null> {
    const link = this.#relay;
    const relay = this.#options.relay;
    if (!link || !relay) return null;
    const { company, keys, clock, logger, syncSeconds } = this.#options;
    const started = clock.now();
    link.lastAttempt = started;
    try {
      const report = await runRelayRound({
        ledger: company.ledger,
        keys,
        box: relay.box,
        store: relay.store,
        memory: relay.memory,
        offices: () => company.state().offices,
        idle: company.idle,
        boxKeys: this.#boxKeys,
        now: started,
        ...(relay.compactAt === undefined ? {} : { compactAt: relay.compactAt }),
      });
      const now = clock.now();
      if (link.failures > 0) logger.info('Reached the relay again', { slug: company.slug });
      link.failures = 0;
      link.lastError = null;
      link.lastSynced = now;
      link.took += report.took.accepted;
      link.pushed += report.pushed.entries;
      link.lastRound = { took: report.took.accepted, pushed: report.pushed.entries };
      if (report.pushed.dropped > 0) {
        link.dropped += report.pushed.dropped;
        link.lastCompacted = now;
        logger.debug("Compacted this office's ref on the relay", {
          slug: company.slug,
          dropped: report.pushed.dropped,
          repacked: report.pushed.repacked,
        });
      }
      link.skipped += report.skipped.length;
      link.suspect += report.skipped.filter((skipped) => skipped.security).length;
      link.offices = report.offices;
      link.nextAt = now + syncSeconds * 1000;
      if (this.#changedAt > started) {
        link.nextAt = Math.min(link.nextAt, this.#changedAt + SYNC_DEBOUNCE_MS);
      }
      for (const skipped of report.skipped) {
        (skipped.security ? logger.warn : logger.debug).call(
          logger,
          'Skipped a file on the relay',
          {
            slug: company.slug,
            office: skipped.office,
            file: skipped.name,
            reason: skipped.reason,
          },
        );
      }
      if (report.took.accepted > 0 || report.pushed.entries > 0) {
        logger.debug('Synced with the relay', {
          slug: company.slug,
          took: report.took.accepted,
          pushed: report.pushed.entries,
        });
      }
      return report;
    } catch (error) {
      link.failures += 1;
      link.lastError = error instanceof Error ? error.message : String(error);
      link.nextAt =
        clock.now() + Math.min(SYNC_BACKOFF_MS * 2 ** (link.failures - 1), SYNC_BACKOFF_MAX_MS);
      if (link.failures === 1) {
        logger.info('Cannot sync with the relay; trying again later', {
          slug: company.slug,
          error: link.lastError,
        });
      }
      return null;
    } finally {
      try {
        await relay.save(relay.memory);
      } catch (error) {
        logger.warn('Could not keep what this office knows of the relay', {
          slug: company.slug,
          error: (error as Error).message,
        });
      }
    }
  }

  #peer(url: string, office: string, timeoutMs = this.#options.timeoutMs) {
    const { company, keys, publicKeyFor, clock } = this.#options;
    return httpMeshPeer({
      url,
      company: company.id,
      office,
      keys,
      publicKeyFor,
      boxKeys: this.#boxKeys,
      clock,
      signal: this.#stop.signal,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  /** Tells the office when offices last heard from each other, and learns what it knows (ADR-0031). */
  async #exchangePresence(url: string, office: OfficeRecord): Promise<void> {
    const { company, clock, logger } = this.#options;
    try {
      const theirs = await this.#peer(url, office.id).presence(company.presence.observations());
      const enrolled = new Set(enrolledOffices(company.state()).map((o) => o.id));
      company.presence.merge(theirs, clock.now(), (id) => enrolled.has(id));
    } catch (error) {
      logger.debug('Could not exchange presence with an office', {
        slug: company.slug,
        office: office.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #syncWith(office: OfficeRecord): Promise<void> {
    const { company, clock, logger, syncSeconds, peers } = this.#options;
    const link = this.#link(office.id);
    const started = clock.now();
    link.lastAttempt = started;
    let failure: string | null = null;
    for (const url of this.#addresses(office.id)) {
      if (this.#closed) return;
      let report: SyncReport;
      try {
        report = await syncWith(company.ledger, this.#peer(url, office.id));
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        if (error instanceof MeshRequestError && error.security) {
          logger.warn('An office refused this one, or answered in a way that was refused', {
            slug: company.slug,
            office: office.id,
            url,
            error: failure,
          });
        }
        peers.forget(url);
        continue;
      }
      const now = clock.now();
      company.presence.hear(office.id, now, now);
      await this.#exchangePresence(url, office);
      if (link.failures > 0) {
        logger.info('Reached the office again', { slug: company.slug, office: office.name, url });
      }
      link.address = url;
      link.failures = 0;
      link.pulled += report.pulled.accepted;
      link.pushed += report.pushed.accepted;
      link.nextAt = now + syncSeconds * 1000;
      // Entries that arrived while it ran, from another office, may not have reached this one.
      if (this.#changedAt > started) {
        link.nextAt = Math.min(link.nextAt, this.#changedAt + SYNC_DEBOUNCE_MS);
      }
      link.lastError = report.stopped;
      if (report.stopped) {
        logger.warn('Syncing with an office stopped', {
          slug: company.slug,
          office: office.name,
          reason: report.stopped,
        });
      } else {
        link.lastSynced = now;
        company.lastSynced.set(office.id, now);
      }
      if (report.pulled.accepted > 0 || report.pushed.accepted > 0) {
        logger.debug('Synced with an office', {
          slug: company.slug,
          office: office.name,
          pulled: report.pulled.accepted,
          pushed: report.pushed.accepted,
        });
      }
      return;
    }
    if (failure === null || this.#closed) return;
    link.failures += 1;
    link.lastError = failure;
    link.nextAt =
      clock.now() + Math.min(SYNC_BACKOFF_MS * 2 ** (link.failures - 1), SYNC_BACKOFF_MAX_MS);
    if (link.failures === 1) {
      logger.info('Cannot reach an office; trying again later', {
        slug: company.slug,
        office: office.name,
        error: failure,
      });
    }
  }
}

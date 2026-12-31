import { decodeHlc } from './hlc.js';

/** One office's word that it heard from another at a time (ADR-0031). */
export interface PresenceObservation {
  readonly observer: string;
  readonly subject: string;
  /** Milliseconds since the epoch. */
  readonly at: number;
}

/**
 * When the offices of a company last heard from each other (ADR-0031): what this office observed
 * itself, and what the others told it they observed. Offices exchange it as they sync and keep the
 * latest time for each pair, so an office learns that one it cannot reach was heard from by
 * another. It is a hint, kept in memory and never in the ledger: no office can tell a machine that
 * is off from a network that is down.
 */
export class Presence {
  readonly self: string;
  /** By subject, then observer. */
  readonly #heard = new Map<string, Map<string, number>>();

  constructor(self: string) {
    this.self = self;
  }

  /** This office heard from `subject` itself at `at`, as when it synced with it. */
  hear(subject: string, at: number, now: number): void {
    this.#note(this.self, subject, at, now);
  }

  /**
   * This office took entries other offices wrote, which shows each was there when it wrote them:
   * as of the entry's own time, so an old entry arriving late does not make its office look present.
   */
  hearEntries(entries: Iterable<{ readonly office: string; readonly hlc: string }>, now: number) {
    for (const entry of entries) this.hear(entry.office, decodeHlc(entry.hlc).wall, now);
  }

  /**
   * Takes what another office says the offices heard of each other, keeping the latest time for each
   * pair. A time is kept as told, never stamped anew, and one ahead of this office's clock counts as
   * now. Only pairs of offices `known` accepts are kept.
   */
  merge(
    observations: readonly PresenceObservation[],
    now: number,
    known: (office: string) => boolean = () => true,
  ): void {
    for (const { observer, subject, at } of observations) {
      if (known(observer) && known(subject)) this.#note(observer, subject, at, now);
    }
  }

  /** Everything this office knows, to pass on, by subject and then observer. */
  observations(): PresenceObservation[] {
    const all: PresenceObservation[] = [];
    for (const [subject, observers] of this.#heard) {
      for (const [observer, at] of observers) all.push({ observer, subject, at });
    }
    return all.sort((a, b) => compare(a.subject, b.subject) || compare(a.observer, b.observer));
  }

  /** The last time any office heard from `subject`, or null if none has; now for this office. */
  lastHeard(subject: string, now: number): number | null {
    if (subject === this.self) return now;
    const observers = this.#heard.get(subject);
    return observers && observers.size > 0 ? Math.max(...observers.values()) : null;
  }

  /** Whether no office has heard from `subject` in the last `awayMs`, or ever. */
  isAway(subject: string, now: number, awayMs: number): boolean {
    const last = this.lastHeard(subject, now);
    return last === null || now - last > awayMs;
  }

  #note(observer: string, subject: string, at: number, now: number): void {
    if (observer === subject || !Number.isFinite(at)) return;
    let observers = this.#heard.get(subject);
    if (!observers) {
      observers = new Map();
      this.#heard.set(subject, observers);
    }
    const time = Math.min(at, now);
    if (time > (observers.get(observer) ?? Number.NEGATIVE_INFINITY)) observers.set(observer, time);
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

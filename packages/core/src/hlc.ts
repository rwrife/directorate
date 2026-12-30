import type { Clock } from './clock.js';

/**
 * Hybrid logical clock (Kulkarni et al., 2014). Timestamps track physical time closely but always
 * advance, and a receiver's next timestamp is greater than anything it has received, so ordering
 * by HLC is consistent with causality even when office clocks disagree. Ties between offices are
 * broken by office id (see `compareEventOrder` in the ledger).
 */
export interface Hlc {
  readonly wall: number;
  readonly logical: number;
}

const WALL_DIGITS = 15;
const LOGICAL_DIGITS = 6;
const MAX_WALL = 10 ** WALL_DIGITS - 1;
const MAX_LOGICAL = 10 ** LOGICAL_DIGITS - 1;
const ENCODED = /^(\d{15})-(\d{6})$/;

export const HLC_ZERO: Hlc = Object.freeze({ wall: 0, logical: 0 });

export class HlcDriftError extends Error {
  constructor(
    readonly remote: Hlc,
    readonly physical: number,
    readonly maxDriftMs: number,
  ) {
    super(
      `Remote timestamp ${encodeHlc(remote)} is ${remote.wall - physical}ms ahead of local time (tolerance ${maxDriftMs}ms)`,
    );
    this.name = 'HlcDriftError';
  }
}

export function compareHlc(a: Hlc, b: Hlc): number {
  return a.wall - b.wall || a.logical - b.logical;
}

/** Fixed-width decimal encoding, so lexicographic order equals HLC order. */
export function encodeHlc(hlc: Hlc): string {
  assertValid(hlc);
  return `${String(hlc.wall).padStart(WALL_DIGITS, '0')}-${String(hlc.logical).padStart(LOGICAL_DIGITS, '0')}`;
}

export function decodeHlc(value: string): Hlc {
  const match = ENCODED.exec(value);
  if (!match) throw new TypeError(`Invalid HLC: ${value}`);
  return { wall: Number(match[1]), logical: Number(match[2]) };
}

export function isEncodedHlc(value: unknown): value is string {
  return typeof value === 'string' && ENCODED.test(value);
}

function assertValid(hlc: Hlc): void {
  if (!Number.isSafeInteger(hlc.wall) || hlc.wall < 0 || hlc.wall > MAX_WALL) {
    throw new RangeError(`HLC wall time out of range: ${hlc.wall}`);
  }
  if (!Number.isSafeInteger(hlc.logical) || hlc.logical < 0 || hlc.logical > MAX_LOGICAL) {
    throw new RangeError(`HLC logical counter out of range: ${hlc.logical}`);
  }
}

export interface HybridClockOptions {
  /** Reject remote timestamps further than this ahead of local physical time. */
  maxDriftMs?: number;
  /** Resume from the last timestamp this office issued, so restarts never go backwards. */
  last?: Hlc;
}

export class HybridClock {
  readonly maxDriftMs: number;
  #last: Hlc;

  constructor(
    private readonly clock: Clock,
    options: HybridClockOptions = {},
  ) {
    this.maxDriftMs = options.maxDriftMs ?? 5 * 60_000;
    this.#last = options.last ?? HLC_ZERO;
  }

  /** The most recent timestamp issued or observed. */
  get last(): Hlc {
    return this.#last;
  }

  /** Timestamp for a new local event. */
  now(): Hlc {
    const physical = this.clock.now();
    const next =
      physical > this.#last.wall
        ? { wall: physical, logical: 0 }
        : { wall: this.#last.wall, logical: this.#last.logical + 1 };
    return this.#advance(next);
  }

  /** Merge a timestamp received from another office. Returns the updated local timestamp. */
  receive(remote: Hlc): Hlc {
    assertValid(remote);
    const physical = this.clock.now();
    if (remote.wall - physical > this.maxDriftMs) {
      throw new HlcDriftError(remote, physical, this.maxDriftMs);
    }
    const last = this.#last;
    const wall = Math.max(last.wall, remote.wall, physical);
    let logical: number;
    if (wall === last.wall && wall === remote.wall)
      logical = Math.max(last.logical, remote.logical) + 1;
    else if (wall === last.wall) logical = last.logical + 1;
    else if (wall === remote.wall) logical = remote.logical + 1;
    else logical = 0;
    return this.#advance({ wall, logical });
  }

  #advance(next: Hlc): Hlc {
    assertValid(next);
    this.#last = Object.freeze({ ...next });
    return this.#last;
  }
}

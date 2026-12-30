/** Physical time source, in milliseconds since the Unix epoch. A port so tests can control time. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** A clock that only moves when told to. Used by tests and the network simulator. */
export class VirtualClock implements Clock {
  #now: number;

  constructor(startMs = 1_767_225_600_000) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    if (ms < 0) throw new RangeError('A virtual clock cannot move backwards with advance()');
    this.#now += ms;
  }

  /** Jumps to an absolute time, including backwards, to simulate clock corrections. */
  set(ms: number): void {
    this.#now = ms;
  }
}

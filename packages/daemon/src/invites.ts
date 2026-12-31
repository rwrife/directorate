import type { Clock } from '@directorate/core';
import type { PairingInvite } from '@directorate/shared';

/** An invite this office made, kept only in memory until it expires (ADR-0029). */
export interface HeldInvite {
  readonly invite: PairingInvite;
  readonly expiresAt: number;
  /** Whether it also enrolls the new office's Board key (ADR-0030). */
  readonly board: boolean;
  /** The office that used it, which alone may use it again until it expires. */
  joined: { readonly office: string } | null;
}

export class Invites {
  readonly #clock: Clock;
  readonly #held = new Map<string, HeldInvite>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  add(invite: PairingInvite, ttlMs: number, board = false): HeldInvite {
    this.#prune();
    const held: HeldInvite = {
      invite,
      expiresAt: this.#clock.now() + ttlMs,
      board,
      joined: null,
    };
    this.#held.set(invite.invite, held);
    return held;
  }

  /** The invite with this id, unless it has expired. */
  get(id: string): HeldInvite | undefined {
    this.#prune();
    return this.#held.get(id);
  }

  #prune(): void {
    const now = this.#clock.now();
    for (const [id, held] of this.#held) if (held.expiresAt <= now) this.#held.delete(id);
  }
}

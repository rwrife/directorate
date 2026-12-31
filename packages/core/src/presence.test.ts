import { describe, expect, it } from 'vitest';
import { encodeHlc } from './hlc.js';
import { Presence } from './presence.js';

const NOW = 1_767_225_600_000;
const MINUTE = 60_000;

describe('presence', () => {
  it('keeps the latest time each office heard from each other one, as it was told', () => {
    const desk = new Presence('desk');
    desk.hear('laptop', NOW - 10 * MINUTE, NOW);
    desk.hear('laptop', NOW - 20 * MINUTE, NOW);
    desk.merge(
      [
        { observer: 'server', subject: 'laptop', at: NOW - 2 * MINUTE },
        { observer: 'server', subject: 'laptop', at: NOW - 30 * MINUTE },
        { observer: 'laptop', subject: 'server', at: NOW - 5 * MINUTE },
        // An office does not vouch for itself.
        { observer: 'laptop', subject: 'laptop', at: NOW },
      ],
      NOW,
    );
    expect(desk.observations()).toEqual([
      { observer: 'desk', subject: 'laptop', at: NOW - 10 * MINUTE },
      { observer: 'server', subject: 'laptop', at: NOW - 2 * MINUTE },
      { observer: 'laptop', subject: 'server', at: NOW - 5 * MINUTE },
    ]);
    expect(desk.lastHeard('laptop', NOW)).toBe(NOW - 2 * MINUTE);
    // Passed on later, the times are as they were, not when they were passed on.
    const laptop = new Presence('laptop');
    laptop.merge(desk.observations(), NOW + 5 * MINUTE);
    expect(laptop.lastHeard('server', NOW + 5 * MINUTE)).toBe(NOW - 5 * MINUTE);
  });

  it('counts a time ahead of its own clock as now, and keeps only the offices it knows', () => {
    const desk = new Presence('desk');
    desk.merge(
      [
        { observer: 'server', subject: 'laptop', at: NOW + 60 * MINUTE },
        { observer: 'server', subject: 'stranger', at: NOW },
        { observer: 'stranger', subject: 'laptop', at: NOW },
      ],
      NOW,
      (office) => office !== 'stranger',
    );
    expect(desk.observations()).toEqual([{ observer: 'server', subject: 'laptop', at: NOW }]);
    desk.hear('server', NOW + MINUTE, NOW);
    expect(desk.lastHeard('server', NOW)).toBe(NOW);
  });

  it('hears from an office as of the time it wrote an entry, not when the entry arrived', () => {
    const desk = new Presence('desk');
    const at = (wall: number) => encodeHlc({ wall, logical: 3 });
    desk.hearEntries(
      [
        { office: 'laptop', hlc: at(NOW - 90 * MINUTE) },
        { office: 'laptop', hlc: at(NOW - 80 * MINUTE) },
        { office: 'desk', hlc: at(NOW) },
        { office: 'server', hlc: at(NOW + 10 * MINUTE) },
      ],
      NOW,
    );
    expect(desk.observations()).toEqual([
      { observer: 'desk', subject: 'laptop', at: NOW - 80 * MINUTE },
      { observer: 'desk', subject: 'server', at: NOW },
    ]);
  });

  it('finds an office away once nobody has heard from it for a while, or ever', () => {
    const desk = new Presence('desk');
    const hour = 60 * MINUTE;
    desk.merge([{ observer: 'server', subject: 'laptop', at: NOW - hour }], NOW);
    expect(desk.isAway('laptop', NOW, hour)).toBe(false);
    expect(desk.isAway('laptop', NOW + 1, hour)).toBe(true);
    expect(desk.isAway('phone', NOW, hour)).toBe(true);
    expect(desk.lastHeard('phone', NOW)).toBeNull();
    // An office is never away to itself.
    expect(desk.isAway('desk', NOW, hour)).toBe(false);
    expect(desk.lastHeard('desk', NOW)).toBe(NOW);
    // Anyone hearing from it brings it back.
    desk.merge([{ observer: 'server', subject: 'laptop', at: NOW + hour }], NOW + hour);
    expect(desk.isAway('laptop', NOW + hour, hour)).toBe(false);
  });
});

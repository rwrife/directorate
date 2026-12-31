import type { SignedEvent } from '@directorate/shared';
import type { EventStore } from './event-store.js';

/**
 * The highest sequence number of `office` among the entries in `from`'s causal past, `from`
 * included, or 0 if there is none (ADR-0030). Entries older than `floor` (an encoded HLC) are not
 * searched, which bounds the walk when the caller knows the answer cannot be older.
 *
 * The walk visits the past newest first and stops at the first entry of `office`. An entry is
 * always later than its parents, and an office's own entries are in timestamp order, so the first
 * one found is its newest in the past, and nothing older than the floor can lead to a newer one.
 */
export async function newestInPast(
  store: EventStore,
  from: SignedEvent,
  office: string,
  floor = '',
): Promise<number> {
  const queue = new NewestFirst();
  const seen = new Set<string>([from.id]);
  queue.push(from);
  for (let event = queue.pop(); event; event = queue.pop()) {
    if (event.office === office) return event.officeSeq;
    const unseen = event.parents.filter((id) => !seen.has(id));
    for (const id of unseen) seen.add(id);
    for (const parent of (await store.getMany(unseen)).values()) {
      if (parent.hlc >= floor) queue.push(parent);
    }
  }
  return 0;
}

/** Whether `ancestor` is in `from`'s causal past, `from` included. */
export async function inCausalPast(
  store: EventStore,
  ancestor: SignedEvent,
  from: SignedEvent,
): Promise<boolean> {
  if (ancestor.id === from.id) return true;
  if (ancestor.hlc >= from.hlc) return false;
  // Any entry of the ancestor's office at or after it that is in the past brings it along.
  return (await newestInPast(store, from, ancestor.office, ancestor.hlc)) >= ancestor.officeSeq;
}

/** A binary heap of entries, newest timestamp on top. */
class NewestFirst {
  readonly #items: SignedEvent[] = [];

  push(event: SignedEvent): void {
    const items = this.#items;
    items.push(event);
    for (let i = items.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if ((items[parent] as SignedEvent).hlc >= event.hlc) break;
      items[i] = items[parent] as SignedEvent;
      items[parent] = event;
      i = parent;
    }
  }

  pop(): SignedEvent | undefined {
    const items = this.#items;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || !last) return top;
    items[0] = last;
    for (let i = 0; ; ) {
      const left = 2 * i + 1;
      const right = left + 1;
      let largest = i;
      if (
        left < items.length &&
        (items[left] as SignedEvent).hlc > (items[largest] as SignedEvent).hlc
      )
        largest = left;
      if (
        right < items.length &&
        (items[right] as SignedEvent).hlc > (items[largest] as SignedEvent).hlc
      )
        largest = right;
      if (largest === i) break;
      [items[i], items[largest]] = [items[largest] as SignedEvent, items[i] as SignedEvent];
      i = largest;
    }
    return top;
  }
}

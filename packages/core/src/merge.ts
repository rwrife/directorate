/**
 * A line-based three-way merge (diff3), pure and deterministic, so every office merges concurrent
 * changes to a company file the same way (ADR-0029).
 */

/** Above this many line pairs left to compare after trimming, a merge gives up as a conflict. */
export const MAX_MERGE_CELLS = 4_000_000;

/**
 * Merges `ours` and `theirs`, two edits of `base`. Returns the merged text, or null when both
 * changed the same lines differently. Lines keep their endings, so a changed line ending counts as
 * a changed line.
 */
export function mergeLines(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const b = splitLines(base);
  const o = splitLines(ours);
  const t = splitLines(theirs);
  const toOurs = matchLines(b, o);
  const toTheirs = matchLines(b, t);
  if (!toOurs || !toTheirs) return null;

  const merged: string[] = [];
  let i = 0;
  let jo = 0;
  let jt = 0;
  for (;;) {
    // The next base line both sides kept is a stable point; the chunks before it changed.
    let k = i;
    while (k < b.length && ((toOurs[k] as number) < 0 || (toTheirs[k] as number) < 0)) k++;
    const eo = k < b.length ? (toOurs[k] as number) : o.length;
    const et = k < b.length ? (toTheirs[k] as number) : t.length;
    const baseChunk = b.slice(i, k);
    const ourChunk = o.slice(jo, eo);
    const theirChunk = t.slice(jt, et);
    if (same(ourChunk, baseChunk)) merged.push(...theirChunk);
    else if (same(theirChunk, baseChunk) || same(ourChunk, theirChunk)) merged.push(...ourChunk);
    else return null;
    if (k >= b.length) break;
    merged.push(b[k] as string);
    i = k + 1;
    jo = eo + 1;
    jt = et + 1;
  }
  return merged.join('');
}

/** One line of a diff: unchanged, removed from the first text, or added in the second. */
export interface DiffLine {
  readonly op: ' ' | '-' | '+';
  readonly text: string;
}

/**
 * The lines of `after` against `before`, in order, each marked unchanged, removed or added, with
 * their endings. Null when the texts are too far apart to compare, as for a merge.
 */
export function diffLines(before: string, after: string): DiffLine[] | null {
  const a = splitLines(before);
  const b = splitLines(after);
  const match = matchLines(a, b);
  if (!match) return null;
  const lines: DiffLine[] = [];
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    const to = match[i] as number;
    if (to < 0) {
      lines.push({ op: '-', text: a[i] as string });
      continue;
    }
    for (; j < to; j++) lines.push({ op: '+', text: b[j] as string });
    lines.push({ op: ' ', text: a[i] as string });
    j = to + 1;
  }
  for (; j < b.length; j++) lines.push({ op: '+', text: b[j] as string });
  return lines;
}

/** Lines with their endings; the last may have none. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/(?<=\n)/);
  return lines;
}

/**
 * For each line of `a`, the index of the line of `b` it matches in a longest common subsequence,
 * or -1. Ties break the same way every time. Null if the lines left to compare after trimming the
 * common start and end exceed {@link MAX_MERGE_CELLS}.
 */
function matchLines(a: readonly string[], b: readonly string[]): Int32Array | null {
  const match = new Int32Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    match[start] = start;
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
    match[endA] = endB;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) return match;
  if ((n + 1) * (m + 1) > MAX_MERGE_CELLS) return null;

  // lengths[i * (m + 1) + j]: the longest common subsequence of a[start + i..] and b[start + j..].
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i * width + j] =
        a[start + i] === b[start + j]
          ? (lengths[(i + 1) * width + j + 1] as number) + 1
          : Math.max(lengths[(i + 1) * width + j] as number, lengths[i * width + j + 1] as number);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[start + i] === b[start + j]) {
      match[start + i] = start + j;
      i++;
      j++;
    } else if ((lengths[(i + 1) * width + j] as number) >= (lengths[i * width + j + 1] as number)) {
      i++;
    } else {
      j++;
    }
  }
  return match;
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

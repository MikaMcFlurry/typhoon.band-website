import type { TimeMark } from "./types.ts";

/**
 * The version playing at a time in a comparison file: the last mark at or
 * before it. The time counts to 0.1 s like a stored note's place (a note
 * pinned 13.27 s is stored at 13.3 s), so a note names the same version before
 * and after saving. Null without marks, without a time, for a negative time
 * (a stored note never has one) or before the first mark.
 */
export function markAt(marks: readonly TimeMark[] | undefined, t: number | null | undefined): TimeMark | null {
  if (!marks?.length || t === null || t === undefined || !Number.isFinite(t) || t < 0) return null;
  const at = Math.round(t * 10);
  let hit: TimeMark | null = null;
  for (const m of marks) if (Math.round(m.at * 10) <= at) hit = m;
  return hit;
}

import type { TimeMark } from "./types.ts";

/**
 * The version playing at a time in a comparison file: the last mark at or
 * before it (a note pinned a moment after a version starts belongs to it).
 * Null without marks, without a time or before the first mark.
 */
export function markAt(marks: readonly TimeMark[] | undefined, t: number | null | undefined): TimeMark | null {
  if (!marks?.length || t === null || t === undefined || !Number.isFinite(t)) return null;
  let hit: TimeMark | null = null;
  for (const m of marks) if (m.at <= t + 0.05) hit = m;
  return hit;
}

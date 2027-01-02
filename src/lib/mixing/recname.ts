// Names of a take under a recording of the song order. The panel, the
// admin's list of notes and the export use the same words, and none of them
// names the recording twice ("Aufnahme 29.12. · Take A · Take A").

/** What the names need of a take (catalog and client takes alike). */
export type NamedTake = {
  kind?: string | null;
  code: string | null;
  label: string;
  entries: readonly { kind: string }[];
};

/** The parts of a take's own label the recording above does not already say. */
export function ownParts(label: string, recLabel: string): string[] {
  const rec = new Set(recLabel.split(" · "));
  return label
    .split(" · ")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("Aufnahme ") && !rec.has(p));
}

/** A Hörvergleich: a Hörmix take of comparison passages only (with or without a recording above it). */
export const isComparisonTake = (t: NamedTake) => t.kind === "hoermix" && t.entries.length > 0 && t.entries.every((e) => e.kind === "comparison");

const isMain = (t: NamedTake) => t.kind !== "production" && t.kind !== "hoermix" && t.code !== "A/B" && !t.entries.every((e) => e.kind === "loose");

/**
 * What kind of versions a take of a recording holds ("Produktionsmix",
 * "Hörmix", "Bisherige Versionen" …) and its own short name ("08b", "Take A"),
 * or null. `inRec`: all takes of the same recording, the take itself included.
 */
export function recTake(t: NamedTake, recLabel: string, inRec: readonly NamedTake[]): { kind: string; sub: string | null } {
  if (t.kind === "production") return { kind: "Produktionsmix", sub: null };
  // A Hörvergleich holds passages of several versions, not a Hörmix of its own.
  if (isComparisonTake(t))
    return { kind: "Hörvergleich", sub: ownParts(t.label, recLabel).filter((p) => p !== "Hörvergleich").join(" · ") || null };
  if (t.kind === "hoermix") return { kind: "Hörmix", sub: ownParts(t.label, recLabel).join(" · ") || null };
  if (t.code === "A/B") return { kind: "A/B-Vergleich", sub: null };
  if (!isMain(t)) return { kind: "Lose Dateien", sub: null };
  // "Bisherige" only when the recording also has the production mix or a Hörmix.
  const later = inRec.some((o) => o.kind === "production" || o.kind === "hoermix");
  // A take of a song with several takes ("A", "B"; a song of one take has
  // none) says which one, unless the recording already does: takes of one
  // stored song under two recordings of a day stay apart in notes and export.
  const take = t.code ? `Take ${t.code}` : null;
  return { kind: later ? "Bisherige Versionen" : "Mix-Versionen", sub: take && !recLabel.split(" · ").includes(take) ? take : null };
}

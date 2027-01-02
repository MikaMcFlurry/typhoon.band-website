import { sha256 } from "./crypto.ts";
import { getJSON, putJSON, type Store } from "./store.ts";
import type { Catalog, CatSong, CatTake } from "./types.ts";

// The song order ("Liedordnung"): the admin's private list of the band's
// songs, each with its title and the recordings that belong to it (by day,
// and by take or part where a day has more than one). A recording names its
// sources: songs of the main folder (or one of their takes), production
// groups and Hörmix recordings, by their number.
//
// The order only changes how the catalog is shown. The stored catalog, entry
// ids, shares, ratings and notes stay as they are: notes are still kept per
// stored song ("fb/<songId>/…"), and every take in the view names the stored
// song it belongs to. A take that no source names is not guessed into a
// song: it stays in its stored song, listed after the ordered ones.

export const ORDER_KEY = "config/lieder.json";

export type OrderRecording = {
  /** "29.12", or null when the day is not known. */
  day: string | null;
  /** "Take A", "Teil B", "Schluss", or null. */
  part: string | null;
  /** "main:04", "main:04/A", "prod:29.12:04A", "hm:30.12:31M". */
  sources: string[];
};
export type OrderSong = { nr: string; title: string; recordings: OrderRecording[] };
export type SongOrder = { v: 1; at: number; songs: OrderSong[] };

const MAX_SONGS = 30;
const MAX_RECORDINGS = 12;
const MAX_SOURCES = 12;
const NR_RE = /^\d{2}$/;
const CODE = String.raw`\d{1,2}[A-Z]?(?:\+[A-Z])?`;
const DAY = String.raw`\d{2}\.\d{2}`;
const SOURCE_RE = new RegExp(String.raw`^(?:main:${CODE}(?:/[A-Z0-9]{1,3}(?:/[A-Z0-9]{1,3})?)?|prod:${DAY}:${CODE}|hm:${DAY}:${CODE})$`);
const TEXT_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,:;'’&()/+–—-]*$/u;
const SONG_KEYS = new Set(["nr", "title", "recordings"]);
const RECORDING_KEYS = new Set(["day", "part", "sources"]);

function text(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  return s && s.length <= max && TEXT_RE.test(s) ? s : null;
}

// Days per month; the year is not known, so 29.02 is a day.
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** "29.12" / "29.12." → "29.12" (a real day of a month), else null. */
export function dayOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{2})\.(\d{2})\.?$/.exec(raw.trim());
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= MONTH_DAYS[mo - 1] ? `${m[1]}.${m[2]}` : null;
}

/** The day a production or Hörmix source names ("prod:29.12:04A" → "29.12"); null for the main folder. */
const sourceDay = (key: string) => /^(?:prod|hm):(\d{2}\.\d{2}):/.exec(key)?.[1] ?? null;

/** An order from the admin, checked field by field; or the first problem. */
export function parseOrder(raw: unknown, now = Date.now()): { order: SongOrder } | { error: string } {
  const doc = raw as { songs?: unknown } | null;
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.songs)) return { error: "songs fehlt" };
  if (doc.songs.length < 1 || doc.songs.length > MAX_SONGS) return { error: `1–${MAX_SONGS} Lieder` };
  const songs: OrderSong[] = [];
  const nrs = new Set<string>();
  const seen = new Set<string>();
  for (const [i, r] of (doc.songs as unknown[]).entries()) {
    const s = r as Record<string, unknown> | null;
    const where = `Lied ${i + 1}`;
    // Only the known fields: a misspelt one ("prat") would otherwise be dropped unseen.
    if (!s || typeof s !== "object" || Object.keys(s).some((k) => !SONG_KEYS.has(k))) return { error: `${where}: ungültig` };
    const nr = typeof s.nr === "string" && NR_RE.test(s.nr) ? s.nr : null;
    const title = text(s.title, 60);
    if (!nr || nrs.has(nr)) return { error: `${where}: Nummer ungültig oder doppelt` };
    if (!title) return { error: `${where}: Titel ungültig` };
    nrs.add(nr);
    if (!Array.isArray(s.recordings) || s.recordings.length < 1 || s.recordings.length > MAX_RECORDINGS) return { error: `${where}: 1–${MAX_RECORDINGS} Aufnahmen` };
    const recordings: OrderRecording[] = [];
    const named = new Set<string>();
    for (const [j, rr] of (s.recordings as unknown[]).entries()) {
      const rec = rr as Record<string, unknown> | null;
      const rw = `${where}, Aufnahme ${j + 1}`;
      if (!rec || typeof rec !== "object" || Object.keys(rec).some((k) => !RECORDING_KEYS.has(k))) return { error: `${rw}: ungültig` };
      const day = rec.day === null || rec.day === undefined ? null : dayOf(rec.day);
      if (day === null && rec.day !== null && rec.day !== undefined) return { error: `${rw}: Tag ungültig` };
      const part = rec.part === null || rec.part === undefined || rec.part === "" ? null : text(rec.part, 40);
      if (part === null && rec.part !== null && rec.part !== undefined && rec.part !== "") return { error: `${rw}: Teil ungültig` };
      // Two recordings of one song with the same day and part could not be told
      // apart (their takes, notes and export rows would read the same).
      const name = `${day ?? ""}|${(part ?? "").toLowerCase()}`;
      if (named.has(name)) return { error: `${rw}: Tag und Teil doppelt` };
      named.add(name);
      if (!Array.isArray(rec.sources) || rec.sources.length < 1 || rec.sources.length > MAX_SOURCES) return { error: `${rw}: 1–${MAX_SOURCES} Quellen` };
      const sources: string[] = [];
      for (const src of rec.sources as unknown[]) {
        const key = typeof src === "string" ? src.trim().toUpperCase().replace(/^(MAIN|PROD|HM):/, (p) => p.toLowerCase()) : "";
        const sd = sourceDay(key);
        if (!SOURCE_RE.test(key) || (sd !== null && dayOf(sd) === null)) return { error: `${rw}: Quelle ungültig` };
        // One place per source: a recording is never shown under two songs.
        if (seen.has(key)) return { error: `${rw}: Quelle ${key} doppelt` };
        // A production group or Hörmix is of one day: the recording's. Else
        // a newer Hörmix of another day would mark this day's versions as earlier.
        if (sd !== null && day === null) return { error: `${rw}: Tag fehlt für ${key}` };
        if (sd !== null && sd !== day) return { error: `${rw}: Tag passt nicht zu ${key}` };
        seen.add(key);
        sources.push(key);
      }
      recordings.push({ day, part, sources });
    }
    songs.push({ nr, title, recordings });
  }
  return { order: { v: 1, at: now, songs } };
}

/** The stored order, or null (none, or one that no longer passes the checks). Store errors throw. */
export async function loadOrder(store: Store): Promise<SongOrder | null> {
  const doc = await getJSON<{ at?: unknown }>(store, ORDER_KEY);
  if (!doc) return null;
  const parsed = parseOrder(doc, typeof doc.at === "number" ? doc.at : 0);
  return "error" in parsed ? null : parsed.order;
}

export async function saveOrder(store: Store, order: SongOrder | null) {
  if (order) await putJSON(store, ORDER_KEY, order);
  else await store.del([ORDER_KEY]);
}

/**
 * The source keys of a stored take, the most specific first: a Hörmix
 * recording ("hm:<day>:<number>"), a production group ("prod:<day>:<number>"),
 * or a take of a main folder song ("main:<number>/<take>", then "main:<number>").
 */
export function takeSources(song: CatSong, take: CatTake): string[] {
  if (take.kind === "hoermix") {
    const m = /^hm:(\d{2}\.\d{2}):([^:|]+):/.exec(take.src);
    return m ? [`hm:${m[1]}:${m[2].toUpperCase()}`] : [];
  }
  if (take.kind === "production") {
    const m = /:p:(\d{2}\.\d{2}):([^:|]+)(?::|$)/.exec(take.src);
    return m ? [`prod:${m[1]}:${m[2].toUpperCase()}`] : [];
  }
  // A Hörmix song's stand-in carries no main folder takes.
  if (song.src.startsWith("hm:")) return [];
  const code = song.code.toUpperCase();
  return take.code ? [`main:${code}/${take.code.toUpperCase()}`, `main:${code}`] : [`main:${code}`];
}

export type ArrangedTake = {
  take: CatTake;
  /** The stored song the take belongs to (its notes are kept there). */
  songId: string;
  /** The recording of the ordered song: "<nr>|<index>" and "29.12. · Teil A". */
  rec: { key: string; label: string } | null;
};
export type ArrangedSong = {
  id: string;
  code: string;
  /** The order's title; "" for a stored song (its title comes from the titles map). */
  title: string;
  /** The stored song's folder label; "" for an ordered song. */
  label: string;
  ordered: boolean;
  /** Left out of an existing order: shown after the ordered songs. */
  unassigned: boolean;
  takes: ArrangedTake[];
};

/** Id of an ordered song: stable per number, in the shape of the opaque ids. */
export const orderedSongId = (nr: string) => sha256(`lied|${nr}`).slice(0, 22);

const monthDay = (d: string | null) => (d ? d.slice(3) + d.slice(0, 2) : "9999");
const kindRank = (t: CatTake) => (t.kind === "hoermix" ? 2 : t.kind === "production" ? 1 : 0);
/** Hörmixe of a recording in time: earlier ones, the newest, a new one to compare, then the comparisons. */
const hmRank = (t: CatTake) =>
  t.entries.some((e) => e.kind === "comparison") ? 3 : t.entries.some((e) => e.candidate) ? 2 : t.entries.some((e) => e.newest) ? 1 : 0;

/**
 * The songs as the view shows them. Without an order: the stored songs as
 * they are. With one: the ordered songs (by number), each with its
 * recordings by day, every recording oldest first (earlier versions, then
 * the production mix, then the Hörmixe: the newest, a new one to compare and
 * the comparisons last); after them the
 * stored songs with the takes no source names.
 */
export function arrange(catalog: Catalog | null, order: SongOrder | null): ArrangedSong[] {
  const stored = catalog?.songs ?? [];
  if (!order) {
    return stored.map((s) => ({
      id: s.id,
      code: s.code,
      title: "",
      label: s.label,
      ordered: false,
      unassigned: false,
      takes: s.takes.map((take) => ({ take, songId: s.id, rec: null })),
    }));
  }
  const place = new Map<string, { song: number; rec: number }>();
  order.songs.forEach((s, si) => s.recordings.forEach((r, ri) => r.sources.forEach((src) => place.set(src, { song: si, rec: ri }))));
  const buckets = order.songs.map((s) => s.recordings.map(() => [] as { take: CatTake; songId: string; at: number }[]));
  const rest: ArrangedSong[] = [];
  let at = 0;
  for (const s of stored) {
    const left: ArrangedTake[] = [];
    for (const take of s.takes) {
      const hit = takeSources(s, take)
        .map((k) => place.get(k))
        .find((p) => p !== undefined);
      if (hit) buckets[hit.song][hit.rec].push({ take, songId: s.id, at: at++ });
      else left.push({ take, songId: s.id, rec: null });
    }
    if (left.length) rest.push({ id: s.id, code: s.code, title: "", label: s.label, ordered: false, unassigned: true, takes: left });
  }
  const songs: ArrangedSong[] = [];
  for (const [si, s] of order.songs.entries()) {
    const recs = s.recordings
      .map((r, ri) => ({ r, ri }))
      .sort((a, b) => monthDay(a.r.day).localeCompare(monthDay(b.r.day)) || a.ri - b.ri);
    const takes: ArrangedTake[] = [];
    for (const { r, ri } of recs) {
      // The day first, always ("Aufnahme ohne Datum · Schluss", never "Aufnahme Schluss").
      const label = [r.day ? `${r.day}.` : "ohne Datum", r.part].filter(Boolean).join(" · ");
      const key = `${s.nr}|${ri}`;
      const list = buckets[si][ri].sort(
        (a, b) =>
          kindRank(a.take) - kindRank(b.take) ||
          (a.take.kind === "hoermix" && b.take.kind === "hoermix" ? hmRank(a.take) - hmRank(b.take) : 0) ||
          a.at - b.at,
      );
      for (const x of list) takes.push({ take: x.take, songId: x.songId, rec: { key, label } });
    }
    if (takes.length) songs.push({ id: orderedSongId(s.nr), code: s.nr, title: s.title, label: "", ordered: true, unassigned: false, takes });
  }
  songs.sort((a, b) => a.code.localeCompare(b.code));
  return [...songs, ...rest];
}

/** Where every stored take goes (admin check before and after saving an order). */
export function orderReport(catalog: Catalog | null, order: SongOrder | null) {
  const songs = arrange(catalog, order);
  const byId = new Map((catalog?.songs ?? []).map((s) => [s.id, s]));
  const sourcesOf = (t: ArrangedTake) => {
    const song = byId.get(t.songId);
    return song ? takeSources(song, t.take) : [];
  };
  const line = (t: ArrangedTake) => ({
    kind: t.take.kind ?? "main",
    take: t.take.code || null,
    label: t.take.label || null,
    entries: t.take.entries.length,
    sources: sourcesOf(t),
  });
  const used = new Set(songs.flatMap((s) => s.takes.flatMap(sourcesOf)));
  return {
    songs: songs
      .filter((s) => s.ordered)
      .map((s) => ({
        nr: s.code,
        title: s.title,
        recordings: [...new Map(s.takes.map((t) => [t.rec!.key, t.rec!.label])).entries()].map(([key, label]) => ({
          label,
          takes: s.takes.filter((t) => t.rec!.key === key).map(line),
        })),
      })),
    // Without an order no stored take is in a song of the order yet.
    unassigned: songs.filter((s) => s.unassigned || !order).map((s) => ({ code: s.code, label: s.label, takes: s.takes.map(line) })),
    // Sources of the order that no stored take has (yet).
    unused: order ? order.songs.flatMap((s) => s.recordings.flatMap((r) => r.sources)).filter((k) => !used.has(k)) : [],
  };
}

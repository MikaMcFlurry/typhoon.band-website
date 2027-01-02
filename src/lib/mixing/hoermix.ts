import { opaqueId } from "./crypto.ts";
import { normalizeDay } from "./production.ts";
import type { Store } from "./store.ts";
import type { Catalog, CatEntry, CatFile, CatSong, CatTake } from "./types.ts";

// Hörmixe: finished listening exports of a recording day ("Live-2", "08b"),
// not mastered. The admin uploads them from the studio PC straight into a
// private audio bucket (audio-store.ts); the server hashes every file after
// the upload itself and only then records it as verified ("hoermix/ok/…").
// A small manifest in the private store (config/hoermix.json) says which
// verified file is which song, day, take, version and organ variant.
//
// The import shares nothing: every Hörmix is hidden from the band until the
// admin shares it, like any other version. Nothing of the main folder or of
// the production folder is changed; a Hörmix group goes in front of the song
// it belongs to (the song with the production group of the same day and
// number, else the main song with the same number and title), otherwise it is
// a song of its own. Once placed, a group stays in its song (notes are kept
// per song) unless the manifest names another number with "join". Entry ids
// depend on the day, number, take, version and variant, not on the file: a
// replaced file of the same version keeps its notes, but its share is void
// (new fingerprint) until the admin shares again.

export const HM_MANIFEST_KEY = "config/hoermix.json";
export const HM_OK_PREFIX = "hoermix/ok";
/** Upload tickets: "hoermix/tk/<upload id>-<expiry>.json" (see the admin route). */
export const HM_TICKET_PREFIX = "hoermix/tk";
/** Source ids of Hörmix files: "hm:<sha256>". */
export const HM_SRC = "hm:";
export const HM_MAX_BYTES = 40 * 1024 * 1024;
const MAX_SETS = 80;

export const SHA_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^\d{1,2}[A-Z]?(?:\+[A-Z])?$/;
const SONG_KEY_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$/;
const VARIANT_KEY_RE = /^[a-z][a-z-]{0,23}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,115}\.mp3$/;
const TEXT_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,:;'’&()/+–—-]*$/u;

/** Where one version starts in a comparison file ("08b" from 13.3 s). */
export type HoermixMark = { at: number; label: string };
export type HoermixVariant = {
  key: string;
  label: string;
  sha256: string;
  size: number;
  name: string;
  /** Comparison only: the versions in the file, in order, each from its start. */
  marks?: HoermixMark[];
};
export type HoermixSet = {
  /**
   * "vergleich": level-matched excerpts that play several versions one after
   * another (a listening comparison, not a version of its own). Else a Hörmix.
   */
  kind?: "vergleich";
  /** A new version to compare with the newest one, not (yet) the current one. */
  candidate?: true;
  /** "29.12" */
  day: string;
  /** Number of the recording ("02", "03M", "04A"). */
  code: string;
  title: string;
  /** Sets with the same key that have no song in the catalog share one song. */
  song: string;
  /** Number of a production group or main song to join instead of `code`. */
  join: string | null;
  /** "Take A", "Teil B", "Take 1", or null. */
  take: string | null;
  /** "Live-2", "08b". */
  version: string;
  /** The newest listening version of its recording. */
  newest: boolean;
  /** Short remark shown with every variant ("ohne Bass aufgenommen"). */
  note: string | null;
  variants: HoermixVariant[];
};
export type HoermixManifest = { v: 1; at: number; sets: HoermixSet[] };

/** A file the server itself hashed after the upload: size and time of that check. */
export type Verified = Map<string, { size: number; at: number }>;

const isHoermixTake = (t: CatTake) => t.kind === "hoermix";
export const isHoermixSrc = (src: string) => src.startsWith(HM_SRC) && SHA_RE.test(src.slice(HM_SRC.length));
export const hoermixSrc = (sha: string) => `${HM_SRC}${sha}`;

/** "hoermix/ok/<sha>-<size>-<at>.json": the listing alone says what is verified. */
export function okKey(sha: string, size: number, at: number) {
  return `${HM_OK_PREFIX}/${sha}-${size}-${at}.json`;
}

export function parseOkName(name: string): { sha: string; size: number; at: number } | null {
  const m = /^([0-9a-f]{64})-(\d{1,12})-(\d{1,15})\.json$/.exec(name);
  if (!m) return null;
  const size = Number(m[2]);
  const at = Number(m[3]);
  return size > 0 && size <= HM_MAX_BYTES && Number.isSafeInteger(at) ? { sha: m[1], size, at } : null;
}

/** "<32 hex upload id>-<expiry ms>": names the ticket record and the upload's staging object. */
export function parseTicketId(raw: unknown): { id: string; tid: string; exp: number } | null {
  if (typeof raw !== "string") return null;
  const m = /^([0-9a-f]{32})-(\d{13})$/.exec(raw);
  return m ? { id: raw, tid: m[1], exp: Number(m[2]) } : null;
}

export const ticketKey = (id: string) => `${HM_TICKET_PREFIX}/${id}.json`;

/** "hoermix/tu/<ticket>.json": created once (create-only) by the one check a ticket gets. */
export const HM_USED_PREFIX = "hoermix/tu";
export const usedKey = (id: string) => `${HM_USED_PREFIX}/${id}.json`;

/**
 * The list lock, one generation per holder: "hoermix/lk/<n>.json", created
 * (create-only) by the request that holds it and marked done by it after.
 */
export const HM_LOCK_PREFIX = "hoermix/lk";
export const lockKey = (n: number) => `${HM_LOCK_PREFIX}/${n}.json`;
/** The generation of a lock file name, or null. */
export const lockGen = (name: string) => {
  const m = /^(0|[1-9]\d{0,14})\.json$/.exec(name);
  return m ? Number(m[1]) : null;
};

/** Verified files from a listing of HM_OK_PREFIX (the newest check of a file wins). */
export function verifiedFrom(names: string[]): Verified {
  const out: Verified = new Map();
  for (const name of names) {
    const ok = parseOkName(name);
    if (!ok) continue;
    const was = out.get(ok.sha);
    if (!was || ok.at > was.at) out.set(ok.sha, { size: ok.size, at: ok.at });
  }
  return out;
}

function text(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  return s && s.length <= max && TEXT_RE.test(s) ? s : null;
}

function optionalText(raw: unknown, max: number): string | null | undefined {
  if (raw === null || raw === undefined || raw === "") return null;
  return text(raw, max) ?? undefined;
}

const MAX_MARKS = 8;
const MAX_MARK_AT = 3600;

/** 2–8 marks, each a time (to 0.1 s, later than the one before) and a short name; else null. */
function parseMarks(raw: unknown): HoermixMark[] | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_MARKS) return null;
  const out: HoermixMark[] = [];
  for (const r of raw as unknown[]) {
    const m = r as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || typeof m.at !== "number" || !Number.isFinite(m.at) || m.at < 0 || m.at > MAX_MARK_AT) return null;
    const at = Math.round(m.at * 10) / 10;
    const label = text(m.label, 24);
    // The first version starts the passage; each next one later.
    if (!label || (out.length ? at <= out[out.length - 1].at : at !== 0)) return null;
    out.push({ at, label });
  }
  return out;
}

/** A manifest from the admin, checked field by field; or the first problem. */
export function parseManifest(raw: unknown, now = Date.now()): { manifest: HoermixManifest } | { error: string } {
  const doc = raw as { sets?: unknown } | null;
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.sets)) return { error: "sets fehlt" };
  if (doc.sets.length > MAX_SETS) return { error: `höchstens ${MAX_SETS} Sätze` };
  const sets: HoermixSet[] = [];
  const seenSets = new Set<string>();
  const seenFiles = new Set<string>();
  for (const [i, r] of (doc.sets as unknown[]).entries()) {
    const s = r as Record<string, unknown> | null;
    const where = `Satz ${i + 1}`;
    if (!s || typeof s !== "object") return { error: `${where}: ungültig` };
    const day = normalizeDay(s.day);
    const code = typeof s.code === "string" ? s.code.trim().toUpperCase() : "";
    const title = text(s.title, 60);
    const song = typeof s.song === "string" && SONG_KEY_RE.test(s.song) ? s.song : null;
    const join = s.join === null || s.join === undefined ? null : typeof s.join === "string" && CODE_RE.test(s.join.trim().toUpperCase()) ? s.join.trim().toUpperCase() : undefined;
    const take = optionalText(s.take, 24);
    const version = typeof s.version === "string" && VERSION_RE.test(s.version) ? s.version : null;
    const note = optionalText(s.note, 80);
    if (!day) return { error: `${where}: Tag ungültig` };
    if (!CODE_RE.test(code)) return { error: `${where}: Nummer ungültig` };
    if (!title) return { error: `${where}: Titel ungültig` };
    if (!song) return { error: `${where}: Song-Schlüssel ungültig` };
    if (join === undefined) return { error: `${where}: join ungültig` };
    if (take === undefined) return { error: `${where}: Take ungültig` };
    if (!version) return { error: `${where}: Version ungültig` };
    if (note === undefined) return { error: `${where}: Hinweis ungültig` };
    if (typeof s.newest !== "boolean") return { error: `${where}: newest fehlt` };
    // Optional (a list without them reads as before): a comparison, or a new version to compare.
    const kind = s.kind === undefined || s.kind === null || s.kind === "hoermix" ? null : s.kind === "vergleich" ? "vergleich" : undefined;
    if (kind === undefined) return { error: `${where}: Art ungültig` };
    if (s.candidate !== undefined && s.candidate !== null && typeof s.candidate !== "boolean") return { error: `${where}: candidate ungültig` };
    const candidate = s.candidate === true;
    if (candidate && s.newest) return { error: `${where}: neu zum Vergleich und neueste zugleich` };
    if (kind === "vergleich" && (s.newest || candidate)) return { error: `${where}: ein Hörvergleich ist keine Fassung` };
    const setKey = `${day}|${code}|${take ?? ""}|${version}`;
    if (seenSets.has(setKey)) return { error: `${where}: doppelt` };
    seenSets.add(setKey);
    if (!Array.isArray(s.variants) || s.variants.length < 1 || s.variants.length > 4) return { error: `${where}: 1–4 Varianten` };
    const variants: HoermixVariant[] = [];
    const keys = new Set<string>();
    for (const [j, rv] of (s.variants as unknown[]).entries()) {
      const v = rv as Record<string, unknown> | null;
      const vw = `${where}, Variante ${j + 1}`;
      if (!v || typeof v !== "object") return { error: `${vw}: ungültig` };
      const key = typeof v.key === "string" && VARIANT_KEY_RE.test(v.key) ? v.key : null;
      const label = text(v.label, 30);
      const sha = typeof v.sha256 === "string" && SHA_RE.test(v.sha256) ? v.sha256 : null;
      const size = typeof v.size === "number" && Number.isSafeInteger(v.size) && v.size > 0 && v.size <= HM_MAX_BYTES ? v.size : null;
      const name = typeof v.name === "string" && NAME_RE.test(v.name) ? v.name : null;
      if (!key || keys.has(key)) return { error: `${vw}: Schlüssel ungültig oder doppelt` };
      if (!label) return { error: `${vw}: Bezeichnung ungültig` };
      if (!sha || seenFiles.has(sha)) return { error: `${vw}: sha256 ungültig oder doppelt` };
      if (!size) return { error: `${vw}: Größe ungültig` };
      if (!name) return { error: `${vw}: Dateiname ungültig` };
      let marks: HoermixMark[] | null = null;
      if (v.marks !== undefined && v.marks !== null) {
        if (kind !== "vergleich") return { error: `${vw}: Sprungmarken nur im Hörvergleich` };
        marks = parseMarks(v.marks);
        if (!marks) return { error: `${vw}: Sprungmarken ungültig` };
      }
      // Every passage of a comparison says where each version starts.
      if (kind === "vergleich" && !marks) return { error: `${vw}: Sprungmarken fehlen` };
      keys.add(key);
      seenFiles.add(sha);
      variants.push({ key, label, sha256: sha, size, name, ...(marks ? { marks } : {}) });
    }
    sets.push({
      ...(kind ? { kind } : {}),
      ...(candidate ? { candidate: true as const } : {}),
      day,
      code,
      title,
      song,
      join,
      take,
      version,
      newest: s.newest,
      note,
      variants,
    });
  }
  return { manifest: { v: 1, at: now, sets } };
}

/** Identity of a set: day, number, take and version (a newer upload of it replaces it). */
export const setKeyOf = (s: Pick<HoermixSet, "day" | "code" | "take" | "version">) => `${s.day}|${s.code}|${s.take ?? ""}|${s.version}`;

/**
 * The stored list with the given sets put in: a set of the same day, number,
 * take and version is replaced, every other stored set stays.
 */
export function mergeManifest(stored: HoermixManifest, incoming: HoermixManifest, now = Date.now()) {
  const replaced = new Set(incoming.sets.map(setKeyOf));
  return parseManifest({ sets: [...stored.sets.filter((s) => !replaced.has(setKeyOf(s))), ...incoming.sets] }, now);
}

export const LIST_INVALID = "Hoermix list invalid";

/**
 * The stored manifest, or null when there is none. A stored list that cannot
 * be read as one (broken JSON, a field that no longer passes the checks)
 * throws LIST_INVALID: the sync then stops before saving and keeps the last
 * catalog with its Hörmixe, instead of dropping them. Store errors throw too.
 */
export async function readManifest(store: Store): Promise<HoermixManifest | null> {
  const raw = await store.get(HM_MANIFEST_KEY);
  if (!raw) return null;
  let doc: { at?: unknown } | null;
  try {
    doc = JSON.parse(new TextDecoder().decode(raw)) as { at?: unknown } | null;
  } catch {
    throw Error(LIST_INVALID);
  }
  const parsed = parseManifest(doc, typeof doc?.at === "number" ? doc.at : 0);
  if ("error" in parsed) throw Error(LIST_INVALID);
  return parsed.manifest;
}

/** The files the server itself checked. Throws when the store cannot be listed. */
export async function readVerified(store: Store): Promise<Verified> {
  const listed = await store.list(HM_OK_PREFIX);
  return verifiedFrom(listed.filter((e) => !e.dir).map((e) => e.name));
}

/** The stored manifest and the verified files (throws as readManifest and readVerified do). */
export async function readHoermix(store: Store): Promise<{ manifest: HoermixManifest | null; verified: Verified }> {
  const [manifest, verified] = await Promise.all([readManifest(store), readVerified(store)]);
  return { manifest, verified };
}

/** Comparable form of a title: "Örnek Şarkı" and "ornek sarki" are the same. */
export function titleKey(s: string) {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ı/g, "i")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Where a set goes. `songCode` only (no title): the admin's tool prints it. */
export type Placement = { day: string; code: string; take: string | null; version: string; songCode: string; how: "production" | "main" | "own" | "kept"; ready: number; of: number };

/**
 * Add the Hörmix groups to a freshly imported catalog (after the production
 * import). Without a manifest the catalog carries none. `prev` is the last
 * saved catalog (where each group was before). Returns where each set went
 * (for the admin's check before and after saving).
 */
export function importHoermix(manifest: HoermixManifest | null, verified: Verified, idKey: string, catalog: Catalog, prev: Catalog | null = null): Placement[] {
  // Where each group was last time (song id), and those songs as they were.
  const before = new Map<string, string>();
  const prevSongs = new Map<string, CatSong>();
  for (const s of (prev ?? catalog).songs)
    for (const t of s.takes)
      if (isHoermixTake(t)) {
        before.set(t.id, s.id);
        prevSongs.set(s.id, s);
      }
  // Songs kept from last time may still carry last time's groups.
  catalog.songs = catalog.songs
    .filter((s) => !s.src.startsWith(HM_SRC))
    .map((s) => (s.takes.some(isHoermixTake) ? { ...s, takes: s.takes.filter((t) => !isHoermixTake(t)) } : s));
  if (!manifest) return [];

  const warnings: string[] = [];
  const placements: Placement[] = [];
  const front = new Map<string, CatTake[]>();
  const own = new Map<string, CatSong>();
  const monthDay = (d: string) => d.slice(3) + d.slice(0, 2);
  // Within one recording: the newest version first, then a new one to
  // compare, then the comparisons, then the earlier versions.
  const rank = (s: HoermixSet) => (s.newest ? 0 : s.candidate ? 1 : s.kind === "vergleich" ? 2 : 3);
  const sets = [...manifest.sets].sort(
    (a, b) =>
      monthDay(a.day).localeCompare(monthDay(b.day)) ||
      a.code.localeCompare(b.code, "de", { numeric: true }) ||
      (a.take ?? "").localeCompare(b.take ?? "", "de", { numeric: true }) ||
      rank(a) - rank(b) ||
      b.version.localeCompare(a.version, "de", { numeric: true }),
  );

  for (const set of sets) {
    const where = `Hörmix ${set.day}. · ${set.code}${set.take ? " · " + set.take : ""} · ${set.version}`;
    const ready = set.variants.filter((v) => verified.get(v.sha256)?.size === v.size);
    if (ready.length < set.variants.length) {
      const n = set.variants.length - ready.length;
      warnings.push(`${where}: ${n} Datei${n === 1 ? "" : "en"} noch nicht geprüft hochgeladen.`);
    }
    const group = `${HM_SRC}${set.day}:${set.code}:${set.take ?? ""}:${set.version}`;
    const takeId = opaqueId(idKey, "t", group);
    const home = homeOf(set, before.get(takeId));
    placements.push({ day: set.day, code: set.code, take: set.take, version: set.version, songCode: home.song.code, how: home.how, ready: ready.length, of: set.variants.length });
    if (!ready.length) continue;
    // A comparison: each file is one passage ("ab 1:27 Posaune") with the
    // versions one after another, level-matched; it is no version of its own.
    const cmp = set.kind === "vergleich";
    const entries: CatEntry[] = ready.map((v) => {
      const ok = verified.get(v.sha256)!;
      const code = cmp ? v.label : `${set.version} ${v.label}`;
      const file: CatFile = {
        id: opaqueId(idKey, "f", hoermixSrc(v.sha256)),
        src: hoermixSrc(v.sha256),
        name: v.name,
        label: cmp ? `${code} · Hörvergleich` : `${code} · Hörmix`,
        size: v.size,
        modified: ok.at,
        role: cmp ? "compare" : "hoerkopie",
      };
      const src = `${group}|${v.key}`;
      const label = cmp
        ? ["Hörvergleich", `Aufnahme ${set.day}.`, set.take, v.label, "gleich laut", "nicht gemastert", set.note]
        : [`Hörmix ${set.version}`, `Aufnahme ${set.day}.`, set.take, v.label, set.candidate ? "neu zum Vergleich" : null, "nicht gemastert", set.note];
      return {
        id: opaqueId(idKey, "e", src),
        src,
        kind: cmp ? "comparison" : "hoermix",
        code,
        num: null,
        label: label.filter(Boolean).join(" · "),
        files: [file],
        main: file.id,
        compare: null,
        info: [],
        qc: null,
        modified: ok.at,
        current: false,
        newest: set.newest,
        ...(set.candidate ? { candidate: true } : {}),
        ...(v.marks ? { marks: v.marks.map((m) => ({ at: m.at, label: m.label })) } : {}),
      };
    });
    const take: CatTake = {
      id: takeId,
      src: group,
      kind: "hoermix",
      // The take or part of the recording ("Take 1", "Teil A"), if any.
      code: set.take ?? "",
      label: [cmp ? `Hörvergleich · Aufnahme ${set.day}.` : `${set.version} · Aufnahme ${set.day}.`, set.take].filter(Boolean).join(" · "),
      entries,
    };
    if (home.standalone) {
      const song = own.get(home.song.id) ?? home.song;
      song.takes.push(take);
      own.set(song.id, song);
    } else {
      front.set(home.song.id, [...(front.get(home.song.id) ?? []), take]);
    }
  }

  catalog.songs = catalog.songs.map((s) => (front.has(s.id) ? { ...s, takes: [...front.get(s.id)!, ...s.takes] } : s));
  catalog.songs.push(...[...own.values()].filter((s) => s.takes.length > 0));
  catalog.warnings = [...new Set([...warnings, ...catalog.warnings])].slice(0, 40);
  return placements;

  type Home = { song: CatSong; how: Placement["how"]; standalone: boolean };

  function homeOf(set: HoermixSet, was: string | undefined): Home {
    // Stays in the song it was in (its notes are kept under that song's id),
    // unless the admin moves it with "join": also when its song key changed
    // or the song is missing from this import (then a song of its own with
    // the same id, name and number stands in until it is back).
    if (was && !set.join) {
      const kept = catalog.songs.find((s) => s.id === was);
      if (kept) return { song: kept, how: "kept", standalone: false };
      const standIn = own.get(was) ?? standInFor(prevSongs.get(was));
      if (standIn) return { song: standIn, how: "kept", standalone: true };
    }
    const code = set.join ?? set.code;
    // The song with the production group of the same day and number.
    const prodKey = `:p:${set.day}:${code}:`;
    const prod = catalog.songs.filter((s) => s.takes.some((t) => t.kind === "production" && t.src.includes(prodKey)));
    if (prod.length === 1) return { song: prod[0], how: "production", standalone: false };
    // The main song with the same number and title.
    const title = titleKey(set.title);
    const main = catalog.songs.filter((s) => {
      if (s.code.toUpperCase() !== code) return false;
      const label = titleKey(s.label);
      return !!title && !!label && (label.includes(title) || title.includes(label));
    });
    if (prod.length === 0 && main.length === 1) return { song: main[0], how: "main", standalone: false };
    return ownSong(set);
  }

  function ownSong(set: HoermixSet): Home {
    const src = `${HM_SRC}song:${set.song}`;
    const id = opaqueId(idKey, "s", src);
    const existing = own.get(id);
    if (existing) {
      if (!existing.code.split("/").includes(set.code)) existing.code = `${existing.code}/${set.code}`;
      return { song: existing, how: "own", standalone: true };
    }
    return { song: { id, src, code: set.code, label: `${set.title} · Aufnahme ${set.day}.`, takes: [] }, how: "own", standalone: true };
  }

  /** Last time's song, empty, as a song of its own (same id): dropped again once the real one is back. */
  function standInFor(was: CatSong | undefined): CatSong | null {
    if (!was) return null;
    const src = was.src.startsWith(HM_SRC) ? was.src : `${HM_SRC}keep:${was.id}`;
    return { id: was.id, src, code: was.code, label: was.label, takes: [] };
  }
}

/** Is a version superseded by a newer Hörmix of its song? (display only) */
export function songHasNewest(song: CatSong) {
  return song.takes.some((t) => isHoermixTake(t) && t.entries.some((e) => e.newest));
}

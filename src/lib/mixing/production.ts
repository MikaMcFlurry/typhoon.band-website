import { opaqueId } from "./crypto.ts";
import { humanLabel, idLike, MAX_AUDIO_BYTES } from "./importer.ts";
import { getJSON, type Store } from "./store.ts";
import type { Catalog, CatEntry, CatFile, CatSong, CatTake, Source, SourceItem, SourceListing, SrcRef } from "./types.ts";

// Finished production mixes ("Produktionsmix V1") from a second folder that
// the admin names (config/production.json in the private store, never in the
// repository). It is read the same read-only way as the main folder. One
// subfolder per recording day and song: "29.12 – 01 Title". A version counts
// only when it is complete: its listening copy, the master WAV of the same
// version and variant next to it (only listed, never read) and the version's
// info text ("V1-Info.txt"). Two naming schemes are understood:
//   "Hörmix – Ohne Orgel – Title V1.mp3"  +  "Master – Ohne Orgel – Title V1.wav"
//   "…-V1-ohne-Orgel-Hoerkopie.mp3"       +  "…-V1-ohne-Orgel-Master.wav"
// WAV files, sessions, single tracks and pictures are never read; of the
// subfolders only "Vergleich" (level-matched copies) is opened.
//
// Every variant (with or without organ, a new organ sound, …) is its own
// entry, shared, rated and commented on separately. The import shares
// nothing. A set from the recording day of the main folder ("archiveDate")
// joins the song with the same number there, as its own group in front of
// the earlier versions, which stay exactly as they are; any other set becomes
// a song of its own, named verbatim after its folder.

export const PRODUCTION_KEY = "config/production.json";
export type ProductionConfig = { v: 1; folder: string; archiveDate: string | null; at: number };
export type ProductionOptions = { folder: string; archiveDate: string | null };

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_SETS = 40;
const DIR_RE = /^(\d{1,2})\.(\d{1,2})\.?\s*[–—-]\s*(\d{1,2}[A-Z]?(?:\+[A-Z])?)\s*(?:[–—-]\s*)?(\S.*)$/u;
const VARIANT = "[\\p{L}\\p{N}]+(?:-[\\p{L}\\p{N}]+){0,3}";
const LISTEN_WORD = "H(?:ö|oe)r(?:mix|kopie)";
// "Hörmix – Ohne Orgel – Title V1.mp3", "Master – Ohne Orgel – Title V1.wav"
// (the variant part is optional).
const NAMED_RE = new RegExp(`^(${LISTEN_WORD}|Master|Premaster)\\s+[–—-]\\s+(?:(.+?)\\s+[–—-]\\s+)?(.+?)\\s+V(\\d{1,3})\\.(mp3|wav)$`, "iu");
// "…-V1-ohne-Orgel-Hoerkopie.mp3", "…-V1-ohne-Orgel-Master.wav".
const SUFFIX_RE = new RegExp(`-V(\\d{1,3})(?:-(${VARIANT}))?-(${LISTEN_WORD}|Master)\\.(mp3|wav)$`, "iu");
const MATCHED_RE = new RegExp(`(?:^|-)V(\\d{1,3})(?:-(${VARIANT}))?-gleich-?laut\\.mp3$`, "iu");
// Variants that mean "the version with its usual organ": the plain level-
// matched copy ("…-V1-gleich-laut.mp3") belongs to such a variant.
const PLAIN_KEYS = new Set(["", "mit-orgel", "originalorgel", "original-orgel", "original"]);
// German words that are written in lower case after "V1" ("V1 ohne Orgel").
const LOWER_FIRST = new Set(["mit", "ohne", "neue", "neuer", "neues", "alte", "alter", "altes", "nur", "andere", "anderer", "anderes"]);
const INFO_RE = /^V(\d{1,3})-Info\.txt$/i;
const REPORT_RE = /^V(\d{1,3})-(?:Ä|Ae)nderungsbericht\.txt$/iu;
const COMPARE_DIR_RE = /^Vergleich$/i;

const isMp3 = (i: SourceItem) =>
  !i.folder && i.mime === "audio/mpeg" && /\.mp3$/i.test(i.name) && i.size > 0 && i.size <= MAX_AUDIO_BYTES;
const isText = (i: SourceItem) => !i.folder && i.size > 0 && i.size <= MAX_TEXT_BYTES;
const isProduction = (t: CatTake) => t.kind === "production";
const numOf = (re: RegExp, name: string) => {
  const m = re.exec(name.normalize("NFC"));
  return m ? Number(m[1]) : null;
};

/** "29.12" from day and month, or null when it is not a date. */
function dayOf(d: string, m: string): string | null {
  const day = Number(d);
  const month = Number(m);
  if (!(day >= 1 && day <= 31 && month >= 1 && month <= 12)) return null;
  return `${String(day).padStart(2, "0")}.${String(month).padStart(2, "0")}`;
}

/** "29.12" / "29.12." / "29. 12." from the admin, or null. */
export function normalizeDay(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{1,2})\.\s*(\d{1,2})\.?\s*$/.exec(raw);
  return m ? dayOf(m[1], m[2]) : null;
}

/** The folder id from a Drive folder link or a bare id, or null. */
export function folderIdFrom(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  const s = raw.trim();
  const link = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]{10,100})(?:[/?#]\S*)?$/.exec(s);
  const id = link ? link[1] : s;
  return /^[\w-]{10,100}$/.test(id) ? id : null;
}

export async function readProductionConfig(store: Store): Promise<ProductionConfig | null> {
  const doc = await getJSON<ProductionConfig>(store, PRODUCTION_KEY);
  if (!doc || typeof doc.folder !== "string" || folderIdFrom(doc.folder) !== doc.folder) return null;
  return { v: 1, folder: doc.folder, archiveDate: normalizeDay(doc.archiveDate), at: typeof doc.at === "number" ? doc.at : 0 };
}

/** A variant's display name ("ohne Orgel") from its file name part, or null. */
function variantName(raw: string): string | null {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name || name.length > 30 || idLike(name.replace(/ /g, "-")) || !/^[\p{L}\p{N}][\p{L}\p{N} +&.-]*$/u.test(name)) return null;
  const first = name.split(" ")[0];
  return LOWER_FIRST.has(first.toLowerCase()) ? first.toLowerCase() + name.slice(first.length) : name;
}

/** Comparable form of a variant: "Ohne Orgel" and "ohne-Orgel" are the same. */
const variantKey = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

type Part = { role: "listen" | "master"; num: number; variant: string; word: string; item: SourceItem };

/** A listening copy or master of one version and variant, or null. */
function partOf(item: SourceItem): Part | null {
  if (item.folder) return null;
  const name = item.name.normalize("NFC");
  const named = NAMED_RE.exec(name);
  const suffix = named ? null : SUFFIX_RE.exec(name);
  if (!named && !suffix) return null;
  const [word, variant, num, ext] = named
    ? [named[1], (named[2] ?? "").trim(), named[4], named[5]]
    : [suffix![3], (suffix![2] ?? "").replace(/-/g, " "), suffix![1], suffix![4]];
  if (/^premaster$/i.test(word)) return null;
  const role = /^master$/i.test(word) ? "master" : "listen";
  if ((role === "listen") !== /^mp3$/i.test(ext)) return null;
  return { role, num: Number(num), variant, word: /mix$/i.test(word) ? "Hörmix" : "Hörkopie", item };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

type ProdSet = { folder: SourceItem; day: string; code: string; title: string };

/**
 * Add the production sets to a freshly imported catalog. Without options the
 * catalog carries no production group. A folder or set that cannot be read
 * keeps its last imported state.
 */
export async function importProduction(
  source: Source,
  opts: ProductionOptions | null,
  idKey: string,
  prev: Catalog | null,
  catalog: Catalog,
): Promise<void> {
  // A song the main import kept from last time may still carry last time's
  // production groups: they are placed again below.
  catalog.songs = catalog.songs.map((s) => (s.takes.some(isProduction) ? { ...s, takes: s.takes.filter((t) => !isProduction(t)) } : s));
  if (!opts) return;

  const warnings: string[] = [];
  const list = async (id: string): Promise<SourceListing> => {
    const res = await source.listFolder(id);
    if (!res.complete) {
      catalog.complete = false;
      warnings.push("Ein Ordner der Produktion wurde nur teilweise gelistet.");
    }
    return res;
  };

  const before = new Map<string, { take: CatTake; song: CatSong }>();
  for (const song of prev?.songs ?? []) for (const take of song.takes) if (isProduction(take)) before.set(take.src, { take, song });

  type Placed = { take: CatTake; set: ProdSet | null; song: CatSong | null };
  const placed: Placed[] = [];
  let top: SourceListing | null = null;
  try {
    top = await list(opts.folder);
  } catch {
    catalog.complete = false;
    warnings.push(`Produktionsordner nicht lesbar${before.size ? " (letzter Stand bleibt)" : ""}.`);
    for (const p of before.values()) placed.push({ take: p.take, set: null, song: p.song });
  }

  if (top) {
    const sets: ProdSet[] = [];
    let unknown = 0;
    for (const item of top.items) {
      if (!item.folder) continue;
      const m = DIR_RE.exec(item.name.normalize("NFC"));
      const day = m ? dayOf(m[1], m[2]) : null;
      if (!m || !day) unknown++;
      else sets.push({ folder: item, day, code: m[3].toUpperCase(), title: m[4].trim() });
    }
    if (unknown) warnings.push(`Produktion: ${unknown} Ordner ohne „TT.MM – Nr Titel“ übersprungen.`);
    const monthDay = (d: string) => d.slice(3) + d.slice(0, 2);
    sets.sort((a, b) => monthDay(a.day).localeCompare(monthDay(b.day)) || a.code.localeCompare(b.code, "de", { numeric: true }));
    if (sets.length > MAX_SETS) {
      catalog.complete = false;
      warnings.push(`Produktion: nur ${MAX_SETS} von ${sets.length} Ordnern gelesen.`);
    }
    const read = await mapLimit(sets.slice(0, MAX_SETS), 3, async (set): Promise<Placed | null> => {
      const where = `Produktion ${set.day} · ${set.code}`;
      try {
        const take = await readSet(set, where);
        return take ? { take, set, song: null } : null;
      } catch {
        catalog.complete = false;
        const old = before.get(set.folder.id + ":p");
        warnings.push(`${where}: nicht lesbar${old ? " (letzter Stand bleibt)" : ""}.`);
        return old ? { take: old.take, set, song: null } : null;
      }
    });
    for (const p of read) if (p) placed.push(p);
  }

  // Each group goes in front of the song with the same number from the main
  // folder's recording day, or becomes its own song.
  const front = new Map<string, CatTake[]>();
  const own = new Map<string, CatSong>();
  for (const p of placed) {
    let song: CatSong | undefined;
    if (p.set) {
      const set = p.set;
      if (opts.archiveDate && set.day === opts.archiveDate) song = catalog.songs.find((s) => s.code.toUpperCase() === set.code);
      if (!song) {
        const id = opaqueId(idKey, "s", set.folder.id);
        own.set(id, { id, src: set.folder.id, code: set.code, label: `${set.title} · Aufnahme ${set.day}.`, takes: [p.take] });
        continue;
      }
    } else if (p.song) {
      const was = p.song;
      song = catalog.songs.find((s) => s.id === was.id);
      if (!song) {
        const kept = own.get(was.id) ?? { ...was, takes: [] };
        kept.takes = [...kept.takes, p.take];
        own.set(kept.id, kept);
        continue;
      }
    }
    if (song) front.set(song.id, [...(front.get(song.id) ?? []), p.take]);
  }
  catalog.songs = catalog.songs.map((s) => (front.has(s.id) ? { ...s, takes: [...front.get(s.id)!, ...s.takes] } : s));
  catalog.songs.push(...own.values());
  catalog.warnings = [...new Set([...warnings, ...catalog.warnings])].slice(0, 40);

  /** One song folder of the production: a group with one entry per variant. */
  async function readSet(set: ProdSet, where: string): Promise<CatTake | null> {
    const items = (await list(set.folder.id)).items;

    // Listening copies and masters, paired by version and variant.
    const parts = items.map(partOf).filter((p): p is Part => p !== null);
    const keyOf = (p: Part) => `${p.num}|${variantKey(p.variant)}`;
    const versions = parts.filter((p) => p.role === "listen");
    const masters = parts.filter((p) => p.role === "master");

    // Level-matched copies from "Vergleich" (exactly one such folder).
    const compareDirs = items.filter((i) => i.folder && COMPARE_DIR_RE.test(i.name));
    let compareItems: SourceItem[] = [];
    if (compareDirs.length > 1) warnings.push(`${where}: Vergleich nicht übernommen (mehr als ein Ordner).`);
    else if (compareDirs.length === 1) compareItems = (await list(compareDirs[0].id)).items.filter(isMp3);
    const matched = new Map<string, SourceItem[]>();
    for (const item of compareItems) {
      const m = MATCHED_RE.exec(item.name.normalize("NFC"));
      if (!m) continue;
      const key = `${Number(m[1])}|${variantKey(m[2] ?? "")}`;
      matched.set(key, [...(matched.get(key) ?? []), item]);
    }

    const file = (item: SourceItem, role: CatFile["role"], label: string): CatFile => ({
      id: opaqueId(idKey, "f", item.id),
      src: item.id,
      name: item.name,
      label,
      size: item.size,
      modified: item.modified,
      role,
    });

    const entries: CatEntry[] = [];
    const ranks = new Map<string, number>();
    const used = new Set<string>();
    let incomplete = 0;
    for (const v of versions) {
      const key = keyOf(v);
      const vkey = variantKey(v.variant);
      const master = masters.filter((m) => keyOf(m) === key);
      const info = items.filter((i) => isText(i) && numOf(INFO_RE, i.name) === v.num);
      const report = items.filter((i) => isText(i) && numOf(REPORT_RE, i.name) === v.num);
      const variant = v.variant ? variantName(v.variant) : null;
      const unique = versions.filter((o) => keyOf(o) === key).length === 1;
      if (!unique || !isMp3(v.item) || master.length !== 1 || !(master[0].item.size > 0) || info.length !== 1 || report.length > 1 || (v.variant && !variant)) {
        incomplete++;
        continue;
      }
      // A plain version is "with organ" exactly when its pair without organ
      // exists; otherwise it carries no variant name.
      const withoutOrgan = versions.some((o) => o.num === v.num && variantKey(o.variant) === "ohne-orgel");
      const name = variant ?? (withoutOrgan ? "mit Orgel" : null);
      const code = `V${v.num}${name ? " " + name : ""}`;
      const files: CatFile[] = [file(v.item, "hoerkopie", `${code} · ${v.word}`)];
      // Its level-matched copy; the plain copy belongs to the one version
      // with the usual organ.
      let same = matched.get(key) ?? [];
      if (!same.length && vkey && PLAIN_KEYS.has(vkey) && versions.filter((o) => o.num === v.num && PLAIN_KEYS.has(variantKey(o.variant))).length === 1) {
        same = matched.get(`${v.num}|`) ?? [];
      }
      if (same.length === 1) {
        files.push(file(same[0], "compare", `${code} · gleich laut`));
        used.add(same[0].id);
      }
      const refs: SrcRef[] = [...info, ...report].map((i) => ({ src: i.id, name: i.name, modified: i.modified }));
      const src = `${set.folder.id}:p:${key}`;
      ranks.set(src, PLAIN_KEYS.has(vkey) ? 0 : vkey === "ohne-orgel" ? 1 : 2);
      entries.push({
        id: opaqueId(idKey, "e", src),
        src,
        kind: "production",
        code,
        num: v.num,
        label: `Produktionsmix V${v.num} · Aufnahme ${set.day}.${name ? " · " + name : ""}`,
        files,
        main: files[0].id,
        compare: files[1]?.id ?? null,
        info: refs,
        qc: null,
        modified: Math.max(...files.map((f) => f.modified ?? 0)),
        current: false,
      });
    }
    if (incomplete) warnings.push(`${where}: ${incomplete} unvollständige Fassung${incomplete === 1 ? "" : "en"} übersprungen.`);
    if (!entries.length) return null;
    // Newest version first; per version the plain one, then "without organ",
    // then other variants.
    const rank = (e: CatEntry) => ranks.get(e.src) ?? 2;
    entries.sort((a, b) => (b.num ?? 0) - (a.num ?? 0) || rank(a) - rank(b) || a.code.localeCompare(b.code, "de"));

    // The rest of "Vergleich" (earlier mixes at the same loudness, alternating
    // comparisons) as one comparison entry.
    const rest = compareItems.filter((i) => !used.has(i.id)).sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));
    if (rest.length) {
      const files = rest.map((item) =>
        file(item, /gleich-?laut/i.test(item.name) ? "compare" : "other", humanLabel(item.name, set.code).replace(/^\d{1,2} (?=\S)/, "")),
      );
      const main = files.find((f) => f.role === "compare") ?? files[0];
      const src = `${set.folder.id}:p:vergleich`;
      entries.push({
        id: opaqueId(idKey, "e", src),
        src,
        kind: "comparison",
        code: "Hörvergleich",
        num: null,
        label: `Vergleiche zum Produktionsmix · Aufnahme ${set.day}.`,
        files,
        main: main.id,
        compare: null,
        info: [],
        qc: null,
        modified: Math.max(...files.map((f) => f.modified ?? 0)),
        current: false,
      });
    }
    return {
      id: opaqueId(idKey, "t", set.folder.id + ":p"),
      src: set.folder.id + ":p",
      kind: "production",
      code: "",
      label: `Aufnahme ${set.day}.`,
      entries,
    };
  }
}

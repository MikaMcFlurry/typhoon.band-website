import { opaqueId } from "./crypto.ts";
import type { ProofCtx } from "./handoff.ts";
import { humanLabel, idLike, MAX_AUDIO_BYTES, type MainGaps } from "./importer.ts";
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
//
// A group stays with the song it was first placed in (feedback is kept per
// song), as long as its folder keeps its day and number. Entry ids include
// the folder, its day and number and that song: whenever one of them changes,
// the variants are new entries, hidden until the admin shares them again.
// A listing that comes back incomplete counts as unreadable: that folder keeps
// its last state (a set only while its day and number are unchanged, also when
// a part of the production folder's listing already shows it renamed), nothing
// new is taken from it.
//
// A mix that is not mastered yet ("Hörmix – Ohne Orgel – Title V2.mp3" next
// to "Mix – Ohne Orgel – Title V2.wav" or "Premaster – …V2.wav", and the
// version's info text, no master) counts only with its delivery receipt
// (`proof`, see handoff.ts): the receipt names exactly these files with their
// sizes, and the listening copy that is actually served must have the
// receipt's SHA-256. Such an entry is labelled "nicht gemastert". The rules
// for versions with a master are the same as before.

export const PRODUCTION_KEY = "config/production.json";
export type ProductionConfig = { v: 1; folder: string; archiveDate: string | null; at: number };
export type ProductionOptions = { folder: string; archiveDate: string | null; proof?: ProofCtx | null };

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_SETS = 40;
const DIR_RE = /^(\d{1,2})\.(\d{1,2})\.?\s*[–—-]\s*(\d{1,2}[A-Z]?(?:\+[A-Z])?)\s*(?:[–—-]\s*)?(\S.*)$/u;
const VARIANT = "[\\p{L}\\p{N}]+(?:-[\\p{L}\\p{N}]+){0,3}";
const LISTEN_WORD = "H(?:ö|oe)r(?:mix|kopie)";
// "Hörmix – Ohne Orgel – Title V1.mp3", "Master – Ohne Orgel – Title V1.wav"
// (the variant part is optional).
const NAMED_RE = new RegExp(`^(${LISTEN_WORD}|Master|Premaster|Mix)\\s+[–—-]\\s+(?:(.+?)\\s+[–—-]\\s+)?(.+?)\\s+V(\\d{1,3})\\.(mp3|wav)$`, "iu");
// "…-V1-ohne-Orgel-Hoerkopie.mp3", "…-V1-ohne-Orgel-Master.wav".
const SUFFIX_RE = new RegExp(`-V(\\d{1,3})(?:-(${VARIANT}))?-(${LISTEN_WORD}|Master)\\.(mp3|wav)$`, "iu");
// "…-V2-Premaster.wav": never imported, only evidence that V2 is under way.
const SUFFIX_PREMASTER_RE = new RegExp(`-V(\\d{1,3})(?:-(${VARIANT}))?-Premaster\\.(mp3|wav)$`, "iu");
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
/** The production folder's set folder id from a group's src ("<id>:p:…"). */
const setOf = (t: CatTake) => t.src.slice(0, Math.max(0, t.src.indexOf(":p")));
/** Does a file name refer to version n ("…-V1-…", "V01 …")? */
const mentions = (name: string, n: number) => new RegExp(`(?:^|[^\\p{L}\\p{N}])V0*${n}(?!\\p{N})`, "iu").test(name.normalize("NFC"));

class PartialListing extends Error {}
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
export const variantKey = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** The parts of a "Hörmix – Variant – Title V2.mp3" style name, or null. */
export function namedParts(name: string): { word: string; variant: string; title: string; num: number; ext: string } | null {
  const m = NAMED_RE.exec(name.normalize("NFC"));
  return m ? { word: m[1], variant: (m[2] ?? "").trim(), title: m[3], num: Number(m[4]), ext: m[5].toLowerCase() } : null;
}

// "mix": the WAV of a mix that is not mastered ("Mix – …" or "Premaster – …").
type Part = { role: "listen" | "master" | "mix"; num: number; variant: string; word: string; item: SourceItem };

/** The version a file of a set belongs to (listening copy, master, premaster, info or report), or null. */
function versionOf(item: SourceItem): number | null {
  if (item.folder) return null;
  const name = item.name.normalize("NFC");
  const n =
    NAMED_RE.exec(name)?.[4] ?? SUFFIX_RE.exec(name)?.[1] ?? SUFFIX_PREMASTER_RE.exec(name)?.[1] ?? INFO_RE.exec(name)?.[1] ?? REPORT_RE.exec(name)?.[1];
  return n === undefined ? null : Number(n);
}

/**
 * Version and variant key of a listening copy, master or premaster of a set,
 * or null. The keys are the ones the entries are built with: "Originalorgel"
 * and a version without a variant name are two variants here as well.
 */
function variantOf(item: SourceItem): [number, string] | null {
  if (item.folder) return null;
  const name = item.name.normalize("NFC");
  const named = NAMED_RE.exec(name);
  if (named) return [Number(named[4]), variantKey((named[2] ?? "").trim())];
  const suffix = SUFFIX_RE.exec(name) ?? SUFFIX_PREMASTER_RE.exec(name);
  return suffix ? [Number(suffix[1]), variantKey((suffix[2] ?? "").replace(/-/g, " "))] : null;
}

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
  if (/^(?:premaster|mix)$/i.test(word)) {
    return named && /^wav$/i.test(ext) ? { role: "mix", num: Number(num), variant, word: "Mix", item } : null;
  }
  const role = /^master$/i.test(word) ? "master" : "listen";
  if ((role === "listen") !== /^mp3$/i.test(ext)) return null;
  return { role, num: Number(num), variant, word: /mix$/i.test(word) ? "Hörmix" : "Hörkopie", item };
}

/**
 * Version, variant and (named scheme only) title of a listening copy's file
 * name, in both naming schemes, parsed exactly like the import does; or null.
 */
export function listenParts(name: string): { num: number; variant: string; title: string | null } | null {
  const p = partOf({ id: "", name, mime: "audio/mpeg", size: 0, modified: 0, folder: false });
  return p && p.role === "listen" ? { num: p.num, variant: p.variant, title: namedParts(name)?.title ?? null } : null;
}

/** Does a version's info text say it is a mix without master ("Typ: Mix (kein Master)", exactly one "Typ:" line)? */
export function saysMixWithoutMaster(text: string): boolean {
  const types = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => /^\s*Typ\s*:\s*(.*?)\s*$/iu.exec(l.normalize("NFC"))?.[1])
    .filter((t): t is string => t !== undefined);
  return types.length === 1 && /^Mix \(kein Master\)$/iu.test(types[0]);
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

/** A set folder of the production ("29.12 – 01 Title"), or null. */
function setFrom(item: SourceItem): ProdSet | null {
  if (!item.folder) return null;
  const m = DIR_RE.exec(item.name.normalize("NFC"));
  const day = m ? dayOf(m[1], m[2]) : null;
  return m && day ? { folder: item, day, code: m[3].toUpperCase(), title: m[4].trim() } : null;
}

/**
 * Add the production sets to a freshly imported catalog. Without options the
 * catalog carries no production group. A folder or set that cannot be read,
 * or is listed only in part, keeps its last imported state, as long as the
 * set still has the same day and number. `gaps` names the songs the main
 * import may have missed (see MainGaps).
 */
export async function importProduction(
  source: Source,
  opts: ProductionOptions | null,
  idKey: string,
  prev: Catalog | null,
  catalog: Catalog,
  gaps: MainGaps = { cut: !catalog.complete, missing: [] },
): Promise<void> {
  // A song the main import kept from last time may still carry last time's
  // production groups: they are placed again below.
  catalog.songs = catalog.songs.map((s) => (s.takes.some(isProduction) ? { ...s, takes: s.takes.filter((t) => !isProduction(t)) } : s));
  if (!opts) return;

  const warnings: string[] = [];
  const list = async (id: string): Promise<SourceListing> => {
    const res = await source.listFolder(id);
    if (!res.complete) throw new PartialListing();
    return res;
  };
  const failure = (e: unknown) => (e instanceof PartialListing ? "nur teilweise gelistet" : "nicht lesbar");

  // Last time's groups by set folder, with the song each one was placed in.
  type Placed = { take: CatTake; song: CatSong };
  const before = new Map<string, Placed>();
  for (const song of prev?.songs ?? []) for (const take of song.takes) if (isProduction(take) && setOf(take)) before.set(setOf(take), { take, song });

  const placed: Placed[] = [];
  let top: SourceListing | null = null;
  try {
    const res = await source.listFolder(opts.folder);
    if (res.complete) top = res;
    else {
      catalog.complete = false;
      // What the part shows still counts: a set it lists under another day or
      // number, or no longer as a set, loses its old group.
      for (const [folderId, was] of before) {
        const item = res.items.find((i) => i.id === folderId);
        const set = item ? setFrom(item) : null;
        if (!item || (set && keptOf(set))) placed.push(was);
      }
      // The warning names what actually stays.
      const kept =
        !placed.length ? "" : placed.length === before.size ? " (letzter Stand bleibt)" : ` (letzter Stand bleibt für ${placed.length} von ${before.size} Sätzen)`;
      warnings.push(`Produktionsordner nur teilweise gelistet${kept}.`);
    }
  } catch {
    catalog.complete = false;
    warnings.push(`Produktionsordner nicht lesbar${before.size ? " (letzter Stand bleibt)" : ""}.`);
    placed.push(...before.values());
  }

  if (top) {
    const sets: ProdSet[] = [];
    let unknown = 0;
    for (const item of top.items) {
      if (!item.folder) continue;
      const set = setFrom(item);
      if (set) sets.push(set);
      else unknown++;
    }
    if (unknown) warnings.push(`Produktion: ${unknown} Ordner ohne „TT.MM – Nr Titel“ übersprungen.`);
    const monthDay = (d: string) => d.slice(3) + d.slice(0, 2);
    sets.sort((a, b) => monthDay(a.day).localeCompare(monthDay(b.day)) || a.code.localeCompare(b.code, "de", { numeric: true }));
    if (sets.length > MAX_SETS) {
      catalog.complete = false;
      warnings.push(`Produktion: nur ${MAX_SETS} von ${sets.length} Ordnern gelesen.`);
    }
    const read = await mapLimit(sets.slice(0, MAX_SETS), 3, async (set): Promise<Placed | null> => {
      const where = `Produktion ${set.day}. · ${set.code}`;
      const old = keptOf(set);
      try {
        const song = homeOf(set);
        if (!song) {
          warnings.push(`${where}: wartet auf die vollständige Songliste${old ? " (letzter Stand bleibt)" : ""}.`);
          return old ?? null;
        }
        const take = await readSet(set, where, song);
        return take ? { take, song } : null;
      } catch (e) {
        catalog.complete = false;
        warnings.push(`${where}: ${failure(e)}${old ? " (letzter Stand bleibt)" : ""}.`);
        return old ?? null;
      }
    });
    for (const p of read) if (p) placed.push(p);
    // Sets past the limit keep what they had.
    for (const set of sets.slice(MAX_SETS)) {
      const old = keptOf(set);
      if (old) placed.push(old);
    }
  }

  // Each group goes in front of its song from the main folder, or is a song
  // of its own.
  const front = new Map<string, CatTake[]>();
  const own = new Map<string, CatSong>();
  for (const p of placed) {
    if (catalog.songs.some((s) => s.id === p.song.id)) {
      front.set(p.song.id, [...(front.get(p.song.id) ?? []), p.take]);
    } else {
      const kept = own.get(p.song.id) ?? { ...p.song, takes: [] };
      kept.takes = [...kept.takes, p.take];
      own.set(kept.id, kept);
    }
  }
  catalog.songs = catalog.songs.map((s) => (front.has(s.id) ? { ...s, takes: [...front.get(s.id)!, ...s.takes] } : s));
  catalog.songs.push(...own.values());
  catalog.warnings = [...new Set([...warnings, ...catalog.warnings])].slice(0, 40);

  /** "<set folder>:p:<day>:<number>": a group's identity without its song. */
  function groupOf(set: ProdSet) {
    return `${set.folder.id}:p:${set.day}:${set.code}`;
  }

  /**
   * Last time's group of a set, only while the set still has the same day and
   * number. A set renamed to another day or number is a new group: what was
   * shared under its old name is not carried over, not even while the set or
   * the main folder cannot be read.
   */
  function keptOf(set: ProdSet): Placed | null {
    const was = before.get(set.folder.id);
    return was && was.take.src === `${groupOf(set)}:${was.song.id}` ? was : null;
  }

  /** May the main import have missed this song (by folder or by number)? */
  function missed(src: string | null, code: string) {
    const upper = code.toUpperCase();
    return gaps.cut || gaps.missing.some((m) => m.src === src || m.code === upper);
  }

  /** A song the main import kept from last time under a number its folder no longer has. */
  function stale(song: CatSong) {
    return gaps.missing.some((m) => m.src === song.src);
  }

  /**
   * The song a set belongs to: where its group was last time, while the set
   * keeps its day and number and that song still exists; otherwise the song
   * with the same number from the main folder's recording day (not one kept
   * from last time under a number its folder no longer has), or its own.
   * While the main import may have missed that song, a placed group stays
   * where it was (its entry ids, shares and notes with it), and a set of the
   * recording day whose song is not there yet waits (null). Songs the main
   * import did read do not hold up any other set.
   */
  function homeOf(set: ProdSet): CatSong | null {
    const id = opaqueId(idKey, "s", set.folder.id);
    const ownSong: CatSong = { id, src: set.folder.id, code: set.code, label: `${set.title} · Aufnahme ${set.day}.`, takes: [] };
    const was = keptOf(set);
    if (was) {
      if (was.song.id === id) return ownSong;
      const main = catalog.songs.find((s) => s.id === was.song.id);
      if (main) return main;
      if (missed(was.song.src, was.song.code)) return was.song;
    }
    if (opts?.archiveDate && set.day === opts.archiveDate) {
      const main = catalog.songs.find((s) => s.code.toUpperCase() === set.code && !stale(s));
      if (main) return main;
      if (missed(null, set.code)) return null;
    }
    return ownSong;
  }

  /** One song folder of the production: a group with one entry per variant. */
  async function readSet(set: ProdSet, where: string, song: CatSong): Promise<CatTake | null> {
    const items = (await list(set.folder.id)).items;
    const group = `${groupOf(set)}:${song.id}`;

    // Listening copies and masters, paired by version and variant.
    const parts = items.map(partOf).filter((p): p is Part => p !== null);
    const keyOf = (p: Part) => `${p.num}|${variantKey(p.variant)}`;
    const versions = parts.filter((p) => p.role === "listen");
    const masters = parts.filter((p) => p.role === "master");
    const mixes = parts.filter((p) => p.role === "mix");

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

    /**
     * A mix without master, against its delivery receipt: the receipt of
     * exactly this listening copy in this group, for this day, version and
     * variant, naming exactly these files with their sizes, the info text
     * says "Typ: Mix (kein Master)", and the bytes the listening copy is
     * served with have the receipt's SHA-256. Returns why the version waits
     * otherwise.
     */
    async function checkMix(v: Part, wav: SourceItem, info: SourceItem): Promise<NonNullable<CatEntry["proof"]> | string> {
      const ctx = opts?.proof;
      const receipt = ctx?.receipt(group, v.item.name.normalize("NFC"));
      if (!ctx || !receipt) return "wartet auf Nachweis";
      const m = receipt.manifest;
      if (m.typ !== "mix" || m.datum !== set.day || m.version !== v.num || variantKey(m.variante ?? "") !== variantKey(v.variant)) {
        return "Nachweis passt nicht";
      }
      const of = (rolle: string) => m.dateien.filter((d) => d.rolle === rolle);
      const same = (named: { name: string; bytes: number }[], item: SourceItem) =>
        named.length === 1 && named[0].name === item.name.normalize("NFC") && named[0].bytes === item.size;
      if (!same(of("hoermix"), v.item) || !same(of("mix"), wav) || !same(of("info"), info) || of("master").length) return "Nachweis passt nicht";
      // The version's own info text must call it a mix without master.
      const text = await source.fetchText(info.id, MAX_TEXT_BYTES).catch(() => null);
      if (text === null) return "Info nicht lesbar";
      if (!saysMixWithoutMaster(text)) return "Info-Typ ist nicht Mix ohne Master";
      const hash = await ctx.hashOf(v.item);
      if (hash === null) return "Prüfsumme noch offen";
      if (hash !== of("hoermix")[0].sha256) return "Prüfsumme passt nicht";
      return { sha256: hash, pkgId: m.pkgId };
    }

    const entries: CatEntry[] = [];
    const ranks = new Map<string, number>();
    const used = new Set<string>();
    const skipped = new Set<number>();
    // "<version>|<variant key>" of every entry (the keys of variantOf).
    const accepted = new Set<string>();
    let incomplete = 0;
    // Mixes without a master: why each one that is not listed waits.
    const waiting = new Map<string, number>();
    for (const v of versions) {
      const key = keyOf(v);
      const vkey = variantKey(v.variant);
      const master = masters.filter((m) => keyOf(m) === key);
      // Every file of that name counts, then the one file must be usable.
      const info = items.filter((i) => !i.folder && numOf(INFO_RE, i.name) === v.num);
      const report = items.filter((i) => !i.folder && numOf(REPORT_RE, i.name) === v.num);
      const variant = v.variant ? variantName(v.variant) : null;
      const unique = versions.filter((o) => keyOf(o) === key).length === 1;
      const mix = master.length === 0 ? mixes.filter((m) => keyOf(m) === key) : [];
      let proof: CatEntry["proof"] = null;
      if (mix.length) {
        const usable =
          unique && isMp3(v.item) && mix.length === 1 && info.length === 1 && isText(info[0]) && report.length <= 1 && (report.length === 0 || isText(report[0])) && !(v.variant && !variant);
        const checked = usable ? await checkMix(v, mix[0].item, info[0]) : "unvollständig";
        if (typeof checked === "string") {
          waiting.set(checked, (waiting.get(checked) ?? 0) + 1);
          skipped.add(v.num);
          continue;
        }
        proof = checked;
      } else if (
        !unique ||
        !isMp3(v.item) ||
        master.length !== 1 ||
        !(master[0].item.size > 0) ||
        info.length !== 1 ||
        !isText(info[0]) ||
        report.length > 1 ||
        (report.length === 1 && !isText(report[0])) ||
        (v.variant && !variant)
      ) {
        incomplete++;
        skipped.add(v.num);
        continue;
      }
      // A plain version is "with organ" exactly when its pair without organ
      // exists; otherwise it carries no variant name.
      const withoutOrgan = versions.some((o) => o.num === v.num && variantKey(o.variant) === "ohne-orgel");
      const name = variant ?? (withoutOrgan ? "mit Orgel" : null);
      const code = `V${v.num}${name ? " " + name : ""}`;
      const files: CatFile[] = [file(v.item, "hoerkopie", proof ? `${code} · Hörmix (nicht gemastert)` : `${code} · ${v.word}`)];
      // Its level-matched copy; the plain copy belongs to the one version
      // with the usual organ.
      let same = matched.get(key) ?? [];
      if (!same.length && vkey && PLAIN_KEYS.has(vkey) && versions.filter((o) => o.num === v.num && PLAIN_KEYS.has(variantKey(o.variant))).length === 1) {
        same = matched.get(`${v.num}|`) ?? [];
      }
      if (same.length === 1) {
        files.push(file(same[0], "compare", `${code} · gleich laut${proof ? " (nicht gemastert)" : ""}`));
        used.add(same[0].id);
      }
      const refs: SrcRef[] = [...info, ...report].map((i) => ({ src: i.id, name: i.name, modified: i.modified }));
      const src = `${group}:${key}`;
      accepted.add(key);
      ranks.set(src, PLAIN_KEYS.has(vkey) ? 0 : vkey === "ohne-orgel" ? 1 : 2);
      entries.push({
        id: opaqueId(idKey, "e", src),
        src,
        kind: "production",
        code,
        ...(proof ? { mastered: false, proof } : {}),
        num: v.num,
        label: `${proof ? "Mix" : "Produktionsmix"} V${v.num}${proof ? " (nicht gemastert)" : ""} · Aufnahme ${set.day}.${name ? " · " + name : ""}`,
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
    for (const [why, n] of waiting) warnings.push(`${where}: ${n} Mix-Fassung${n === 1 ? "" : "en"} ohne Master nicht übernommen (${why}).`);
    if (!entries.length) return null;
    // Newest version first; per version the plain one, then "without organ",
    // then other variants.
    const rank = (e: CatEntry) => ranks.get(e.src) ?? 2;
    entries.sort((a, b) => (b.num ?? 0) - (a.num ?? 0) || rank(a) - rank(b) || a.code.localeCompare(b.code, "de"));

    // The rest of "Vergleich" (earlier mixes at the same loudness, alternating
    // comparisons) as one comparison entry. Held back: level-matched copies of
    // a version of this set that no entry took (its variant was skipped, the
    // copy was not unique, or the version so far has only a master, premaster,
    // info or report), and anything that names a version of this set that is
    // not complete in every variant it has files of: one that was skipped,
    // has no entry, or has a variant with only a master or premaster so far.
    const nums = new Set(items.map(versionOf).filter((n): n is number => n !== null));
    const listed = new Set(entries.map((e) => e.num));
    const underway = items.map(variantOf).filter((k): k is [number, string] => k !== null && !accepted.has(`${k[0]}|${k[1]}`));
    const held = new Set([...skipped, ...[...nums].filter((n) => !listed.has(n)), ...underway.map(([n]) => n)]);
    const ownCopy = (i: SourceItem) => {
      const m = MATCHED_RE.exec(i.name.normalize("NFC"));
      return !!m && nums.has(Number(m[1]));
    };
    let heldFiles = 0;
    const rest = compareItems
      .filter((i) => {
        if (used.has(i.id)) return false;
        if (ownCopy(i) || [...held].some((n) => mentions(i.name, n))) {
          heldFiles++;
          return false;
        }
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));
    if (heldFiles) warnings.push(`${where}: ${heldFiles} Vergleichsdatei${heldFiles === 1 ? "" : "en"} ohne vollständige Fassung zurückgehalten.`);
    if (rest.length) {
      const files = rest.map((item) =>
        file(item, /gleich-?laut/i.test(item.name) ? "compare" : "other", humanLabel(item.name, set.code).replace(/^\d{1,2} (?=\S)/, "")),
      );
      const main = files.find((f) => f.role === "compare") ?? files[0];
      const src = `${group}:vergleich`;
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
      id: opaqueId(idKey, "t", group),
      src: group,
      kind: "production",
      code: "",
      label: `Aufnahme ${set.day}.`,
      entries,
    };
  }
}

import { opaqueId } from "./crypto.ts";
import {
  STEM_GROUPS,
  type Catalog,
  type CatEntry,
  type CatFile,
  type CatSong,
  type CatStem,
  type CatStems,
  type CatTake,
  type EntryKind,
  type FileRole,
  type Source,
  type SourceItem,
  type SourceListing,
  type SrcRef,
  type StemGroup,
} from "./types.ts";

// Builds the review catalog from the authorised "Mixing & Mastering" folder.
// Only finished listening results are imported: MP3 files inside song,
// take and version folders. WAV/premaster files, raw recordings, the raw
// data folder and anything outside "Mixing & Mastering" are never read.
// Names are taken verbatim from the folders; nothing is invented.

export const MAX_AUDIO_BYTES = 60 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;

const MM_RE = /^mixing\s*(?:&|und)\s*mastering$/i;
const SONG_RE = /^(\d{1,2}[A-Z]?)\s*[–—-]\s*(.+)$/;
const TAKE_RE = /^Take\s+([A-Z])\b\s*[–—-]?\s*(.*)$/;
const VERSION_RE = /^V(\d{1,3})\b\s*[–—-]?\s*(.*)$/;
const CANDIDATE_RE = /^(T3-[A-Z0-9]{1,8})\b\s*[–—-]?\s*(.*)$/;
const COMPARISON_RE = /^H(?:ö|oe)rvergleich\b/i;
const INDEX_RE = /^Typhoon-H(?:ö|oe)rindex-(\d{4}-\d{2}-\d{2})\.md$/i;
// Listening subfolders inside a version / candidate / comparison folder:
// loudness-matched comparisons, listening copies, and per-song folders of a
// candidate that covers several songs ("02", "07A").
const SUBFOLDER_RE = /^(?:Vergleich|H(?:ö|oe)rkopien?|\d{1,2}[A-Z]?)$/i;
const MAX_SUBFOLDERS = 12;
// Separately exported tracks of a version: a "Spuren" folder in the version
// folder, or in its per-song folder ("T3-X …/07/Spuren"). Only files named
// in its manifest "Spuren.json" are taken; see docs/mixing-review.md.
const STEMS_RE = /^(?:Spuren|Stems)$/i;
const MANIFEST_RE = /^spuren\.json$/i;
export const MAX_STEM_BYTES = 16 * 1024 * 1024;
const MAX_STEMS = 24;
const MAX_STEMS_TOTAL = 200 * 1024 * 1024;

const isMp3 = (i: SourceItem) =>
  !i.folder && i.mime === "audio/mpeg" && /\.mp3$/i.test(i.name) && i.size > 0 && i.size <= MAX_AUDIO_BYTES;
const isInfo = (i: SourceItem) =>
  !i.folder && /(^|[-_ ])info\.txt$/i.test(i.name) && i.size > 0 && i.size <= MAX_TEXT_BYTES;
const isQc = (i: SourceItem) =>
  !i.folder && /master-qc\.json$/i.test(i.name) && i.size > 0 && i.size <= MAX_TEXT_BYTES;

export function humanLabel(fileName: string, songCode = ""): string {
  let s = fileName.replace(/\.mp3$/i, "");
  s = s.replace(/^Typhoon-/i, "").replace(/^Block-\d+-/i, "");
  if (songCode) s = s.replace(new RegExp("^" + songCode.replace(/[^\w]/g, "") + "-", "i"), "");
  s = s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return s || fileName;
}

function hasToken(name: string, code: string) {
  if (!code) return false;
  const esc = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(^|[-_ ])" + esc + "([-_ .]|$)", "i").test(name);
}

/** Classify the MP3s of one entry and pick the main and level-matched file. */
export function classifyFiles(
  items: { item: SourceItem; prefix: string }[],
  code: string,
  songCode: string,
  idKey: string,
): { files: CatFile[]; main: string | null; compare: string | null } {
  const maxSize = Math.max(0, ...items.map((x) => x.item.size));
  const files: CatFile[] = items.map(({ item, prefix }) => {
    const n = item.name.toLowerCase().replace(/\.mp3$/, "");
    let role: FileRole;
    if (item.size < maxSize * 0.4) role = "excerpt";
    else if (/(^|-)vergleich$|gleich-?laut/.test(n)) role = "compare";
    else if (/rohmix/.test(n)) role = "rohmix";
    else if (/(^|-)master$/.test(n)) role = "master";
    else if (/h(oe|ö)rkopie/.test(n)) role = "hoerkopie";
    else role = "other";
    const label = (prefix ? prefix + " · " : "") + humanLabel(item.name, songCode);
    return { id: opaqueId(idKey, "f", item.id), src: item.id, name: item.name, label, size: item.size, modified: item.modified, role };
  });
  const pref = (f: CatFile) => (/songcut|musikalischer-mix/i.test(f.name) ? 0 : 1) + (/praesenter|präsenter/i.test(f.name) ? 2 : 0);
  const byPref = (a: CatFile, b: CatFile) => pref(a) - pref(b) || a.name.localeCompare(b.name);
  const masters = files.filter((f) => f.role === "master").sort(byPref);
  const compares = files.filter((f) => f.role === "compare").sort(byPref);
  const ownCompares = compares.filter((f) => hasToken(f.name, code));
  const compare = (ownCompares[0] ?? (compares.length === 1 ? compares[0] : null)) ?? null;
  const main =
    masters[0] ??
    files.find((f) => f.role === "hoerkopie") ??
    compare ??
    compares[0] ??
    files.find((f) => f.role === "rohmix") ??
    files.find((f) => f.role === "other") ??
    null;
  return { files, main: main?.id ?? null, compare: compare?.id ?? null };
}

type Lister = (id: string) => Promise<SourceListing>;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Songs of the main folder the import may have missed: `cut` when the song
 * list itself came back cut short (any song may be missing), `missing` for
 * song folders that could not be read and had no earlier state to keep, or
 * whose kept state carries another number than the folder has now.
 */
export type MainGaps = { cut: boolean; missing: { src: string; code: string }[] };
export type ImportResult = { catalog: Catalog; indexText: string | null; gaps: MainGaps };

export async function importCatalog(
  source: Source,
  rootId: string,
  idKey: string,
  prev: Catalog | null,
  now = Date.now(),
): Promise<ImportResult> {
  const warnings: string[] = [];
  let complete = true;
  const list: Lister = async (id) => {
    const res = await source.listFolder(id);
    if (!res.complete) {
      complete = false;
      warnings.push("Ein Drive-Ordner wurde nur teilweise gelistet.");
    }
    return res;
  };

  // Only the "Mixing & Mastering" folder inside the configured root is read.
  // Without it nothing is imported: the root itself (raw recordings, other
  // folders, loose files) is never taken as a stand-in.
  const root = await list(rootId);
  const mmFolder = root.items.find((i) => i.folder && MM_RE.test(i.name));
  if (!mmFolder) throw Error('Ordner "Mixing & Mastering" nicht gefunden');
  const mm: SourceListing = await list(mmFolder.id);
  const gaps: MainGaps = { cut: !mm.complete, missing: [] };

  const prevSongs = new Map((prev?.songs ?? []).map((s) => [s.src, s]));
  const songFolders = mm.items
    .filter((i) => i.folder && SONG_RE.test(i.name))
    .sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));

  const entryFrom = async (folder: SourceItem, songCode: string, takeCode: string): Promise<CatEntry | null> => {
    let kind: EntryKind;
    let code: string;
    let num: number | null = null;
    let label: string;
    const v = VERSION_RE.exec(folder.name);
    const c = CANDIDATE_RE.exec(folder.name);
    if (v) {
      kind = "version";
      num = Number(v[1]);
      code = "V" + v[1].padStart(2, "0");
      label = v[2].trim();
    } else if (c) {
      kind = "candidate";
      code = c[1];
      label = c[2].trim();
    } else if (COMPARISON_RE.test(folder.name)) {
      kind = "comparison";
      code = "Hörvergleich";
      label = folder.name.replace(COMPARISON_RE, "").replace(/^\s*[–—-]\s*/, "").trim();
    } else {
      warnings.push(`Song ${songCode}: ein unbekannter Ordner wurde übersprungen.`);
      return null;
    }
    const listing = await list(folder.id);
    // `parent`: the folder a file lies in (its source id, local only). Names
    // can repeat (two subfolders of the same name); the folder cannot.
    const audio: { item: SourceItem; prefix: string; parent: string }[] = listing.items.filter(isMp3).map((item) => ({ item, prefix: "", parent: folder.id }));
    const info: SrcRef[] = listing.items.filter(isInfo).map((i) => ({ src: i.id, name: i.name, modified: i.modified }));
    const qcItem = listing.items.find(isQc);
    let modified = folder.modified;
    // Only known listening subfolders, one level deep; anything else (raw
    // data, working folders) is skipped without being listed. Notes carry
    // counts only: a skipped folder's name never reaches a client. A
    // "Spuren" folder is read only through its manifest (readStems).
    const subs = listing.items.filter((i) => i.folder);
    const known = subs.filter((i) => SUBFOLDER_RE.test(i.name));
    // Every "Spuren" folder that could belong to this entry. More than one
    // (Drive allows equal names) is ambiguous: then no tracks at all.
    const stemsFolders: { folder: SourceItem; parent: string }[] = subs
      .filter((i) => STEMS_RE.test(i.name))
      .map((stems) => ({ folder: stems, parent: folder.id }));
    const unknown = subs.length - known.length - stemsFolders.length;
    if (unknown) warnings.push(`Song ${songCode} · ${code}: ${unknown} unbekannte${unknown === 1 ? "r" : ""} Unterordner übersprungen.`);
    if (known.length > MAX_SUBFOLDERS) {
      complete = false;
      warnings.push(`Song ${songCode} · ${code}: nur ${MAX_SUBFOLDERS} von ${known.length} Unterordnern gelesen.`);
    }
    for (const sub of known.slice(0, MAX_SUBFOLDERS)) {
      const subList = await list(sub.id);
      for (const item of subList.items.filter(isMp3)) audio.push({ item, prefix: sub.name, parent: sub.id });
      // Per-song folder of a candidate that covers several songs.
      if (sub.name.toUpperCase() === songCode.toUpperCase()) {
        for (const inner of subList.items.filter((i) => i.folder && STEMS_RE.test(i.name))) {
          stemsFolders.push({ folder: inner, parent: sub.id });
        }
      }
    }
    for (const x of audio) modified = Math.max(modified, x.item.modified);
    const { files, main, compare } = classifyFiles(audio, code, songCode, idKey);
    let stems: CatStems | null = null;
    if (stemsFolders.length > 1) {
      warnings.push(`Song ${songCode} · ${code}: Spuren nicht übernommen (mehr als ein Spuren-Ordner).`);
    } else if (stemsFolders.length === 1) {
      const at = stemsFolders[0];
      const res = await readStems(at.folder, { songCode, takeCode, code }, (name) => {
        // Exactly one file of that name next to the tracks' folder (the same
        // folder, not one of the same name), case ignored: two candidates
        // would make the A/B master a guess.
        const want = name.normalize("NFC").toLowerCase();
        const hits = audio.filter((x) => x.parent === at.parent && x.item.name.normalize("NFC").toLowerCase() === want);
        return hits.length === 1 ? opaqueId(idKey, "f", hits[0].item.id) : null;
      });
      if (typeof res === "string") warnings.push(`Song ${songCode} · ${code}: Spuren nicht übernommen (${res}).`);
      else stems = res;
    }
    return {
      id: opaqueId(idKey, "e", folder.id),
      src: folder.id,
      kind,
      code,
      num,
      label,
      files,
      main,
      compare,
      info: info.sort((a, b) => a.name.localeCompare(b.name)),
      qc: qcItem ? { src: qcItem.id, name: qcItem.name, modified: qcItem.modified } : null,
      modified,
      current: false,
      stems,
    };
  };

  /** Read a "Spuren" folder; a reason (without names) when it is not usable. */
  const readStems = async (
    folder: SourceItem,
    want: { songCode: string; takeCode: string; code: string },
    masterId: (name: string) => string | null,
  ): Promise<CatStems | string> => {
    let listing: SourceListing;
    try {
      listing = await source.listFolder(folder.id);
    } catch {
      return "Ordner nicht lesbar";
    }
    if (!listing.complete) return "Ordner nur teilweise gelistet";
    const manifests = listing.items.filter((i) => !i.folder && MANIFEST_RE.test(i.name));
    if (manifests.length > 1) return "Spuren.json mehrfach vorhanden";
    const manifestItem = manifests[0];
    if (!manifestItem) return "Spuren.json fehlt";
    if (manifestItem.size <= 0 || manifestItem.size > MAX_TEXT_BYTES) return "Spuren.json zu groß";
    let text: string;
    try {
      text = await source.fetchText(manifestItem.id, MAX_TEXT_BYTES);
    } catch {
      return "Spuren.json nicht lesbar";
    }
    const m = parseStemManifest(text);
    if (typeof m === "string") return m;
    if (m.song.toUpperCase() !== want.songCode.toUpperCase()) return "Song passt nicht";
    if (m.take.toUpperCase() !== want.takeCode.toUpperCase()) return "Take passt nicht";
    if (m.fassung !== want.code) return "Fassung passt nicht";
    const tracks: CatStem[] = [];
    let total = 0;
    const used = new Set<string>();
    for (const t of m.tracks) {
      // Exactly one file per entry, case ignored: never a guess between two.
      const want = t.file.toLowerCase();
      const hits = listing.items.filter((i) => !i.folder && i.name.normalize("NFC").toLowerCase() === want);
      if (hits.length > 1) return "eine Spur-Datei ist mehrdeutig";
      const item = hits[0];
      if (!item) return "eine Spur-Datei fehlt";
      if (used.has(item.id)) return "eine Spur ist doppelt";
      used.add(item.id);
      if (!isMp3(item) || item.size > MAX_STEM_BYTES) return "eine Spur ist keine MP3-Hörkopie bis 16 MB";
      total += item.size;
      tracks.push({ id: opaqueId(idKey, "f", item.id), src: item.id, name: item.name, label: t.name, group: t.group, size: item.size, modified: item.modified });
    }
    if (total > MAX_STEMS_TOTAL) return "Spuren zusammen zu groß";
    let master: string | null = null;
    if (m.master) {
      master = masterId(m.master);
      if (!master) warnings.push(`Song ${want.songCode} · ${want.code}: Master aus Spuren.json nicht eindeutig gefunden, A/B nur ohne Master.`);
    }
    return {
      src: folder.id,
      manifest: { src: manifestItem.id, name: manifestItem.name, modified: manifestItem.modified },
      sum: m.sum,
      sampleRate: m.sampleRate,
      duration: m.duration,
      tracks,
      master,
    };
  };

  const looseEntry = (containerId: string, items: SourceItem[], songCode: string): CatEntry | null => {
    const mp3 = items.filter(isMp3);
    if (!mp3.length) return null;
    const { files } = classifyFiles(mp3.map((item) => ({ item, prefix: "" })), "", songCode, idKey);
    const takes = new Set(mp3.map((i) => /Take-([A-Z])/i.exec(i.name)?.[1]?.toUpperCase()).filter(Boolean));
    return {
      id: opaqueId(idKey, "e", containerId + ":loose"),
      src: containerId + ":loose",
      kind: "loose",
      code: takes.size > 1 ? "Take-Vergleich" : "Weitere Dateien",
      num: null,
      label: takes.size > 1 ? "Takes direkt nebeneinander" : "Lose Hördateien im Ordner",
      files,
      main: files[0]?.id ?? null,
      compare: null,
      info: [],
      qc: null,
      modified: Math.max(...mp3.map((i) => i.modified)),
      current: false,
    };
  };

  const sortEntries = (entries: CatEntry[]) => {
    const rank: Record<EntryKind, number> = { hoermix: 0, production: 0, version: 0, candidate: 1, comparison: 2, loose: 3 };
    return entries.sort(
      (a, b) => rank[a.kind] - rank[b.kind] || (a.num ?? 0) - (b.num ?? 0) || a.code.localeCompare(b.code) || a.label.localeCompare(b.label),
    );
  };

  const entriesIn = async (items: SourceItem[], songCode: string, takeCode: string) => {
    const folders = items.filter((i) => i.folder && (VERSION_RE.test(i.name) || CANDIDATE_RE.test(i.name) || COMPARISON_RE.test(i.name)));
    const unknown = items.filter(
      (i) => i.folder && !VERSION_RE.test(i.name) && !CANDIDATE_RE.test(i.name) && !COMPARISON_RE.test(i.name) && !TAKE_RE.test(i.name),
    ).length;
    if (unknown) warnings.push(`Song ${songCode}: ${unknown} unbekannte${unknown === 1 ? "r" : ""} Ordner übersprungen.`);
    const entries = (await mapLimit(folders, 4, (f) => entryFrom(f, songCode, takeCode))).filter((e): e is CatEntry => !!e);
    return entries;
  };

  const songs = await mapLimit(songFolders, 3, async (folder): Promise<CatSong | null> => {
    const m = SONG_RE.exec(folder.name)!;
    const code = m[1];
    try {
      const listing = await list(folder.id);
      const takeFolders = listing.items.filter((i) => i.folder && TAKE_RE.test(i.name)).sort((a, b) => a.name.localeCompare(b.name));
      const takes: CatTake[] = [];
      if (takeFolders.length) {
        for (const tf of takeFolders) {
          const tm = TAKE_RE.exec(tf.name)!;
          const tl = await list(tf.id);
          const entries = await entriesIn(tl.items, code, tm[1]);
          const loose = looseEntry(tf.id, tl.items, code);
          if (loose) entries.push(loose);
          takes.push({ id: opaqueId(idKey, "t", tf.id), src: tf.id, code: tm[1], label: tm[2].trim(), entries: sortEntries(entries) });
        }
        const songLevel = await entriesIn(listing.items, code, "");
        const loose = looseEntry(folder.id, listing.items, code);
        if (loose) songLevel.push(loose);
        if (songLevel.length) {
          takes.push({ id: opaqueId(idKey, "t", folder.id + ":ab"), src: folder.id + ":ab", code: "A/B", label: "Takes im Vergleich", entries: sortEntries(songLevel) });
        }
      } else {
        const entries = await entriesIn(listing.items, code, "");
        const loose = looseEntry(folder.id, listing.items, code);
        if (loose) entries.push(loose);
        takes.push({ id: opaqueId(idKey, "t", folder.id + ":main"), src: folder.id + ":main", code: "", label: "", entries: sortEntries(entries) });
      }
      return { id: opaqueId(idKey, "s", folder.id), src: folder.id, code, label: m[2].trim(), takes };
    } catch {
      complete = false;
      const old = prevSongs.get(folder.id);
      // The folder's number as read now is missing too when the kept state
      // carries another one (the song was renumbered meanwhile).
      if (!old || old.code.toUpperCase() !== code.toUpperCase()) gaps.missing.push({ src: folder.id, code: code.toUpperCase() });
      warnings.push(`Song ${code} konnte nicht gelesen werden${old ? " (letzter Stand bleibt)" : ""}.`);
      return old ?? null;
    }
  });

  // Newest listening index ("Hörindex") marks the current versions.
  const indexFiles = mm.items
    .filter((i) => !i.folder && INDEX_RE.test(i.name) && i.size > 0 && i.size <= MAX_TEXT_BYTES)
    .sort((a, b) => b.name.localeCompare(a.name) || b.modified - a.modified);
  let indexText: string | null = null;
  let indexStand: string | null = null;
  if (indexFiles[0]) {
    try {
      indexText = await source.fetchText(indexFiles[0].id, MAX_TEXT_BYTES);
      const marks = parseIndex(indexText);
      indexStand = marks.stand;
      for (const song of songs) {
        if (!song) continue;
        for (const take of song.takes) {
          for (const e of take.entries) {
            e.current = e.kind === "version" && marks.current.has(`${song.code}|${take.code}|${e.code}`);
          }
        }
      }
    } catch {
      warnings.push("Hörindex konnte nicht gelesen werden.");
    }
  }

  return {
    catalog: {
      v: 1,
      importedAt: now,
      complete,
      warnings: [...new Set(warnings)].slice(0, 40),
      indexName: indexFiles[0]?.name ?? null,
      indexStand,
      songs: songs.filter((s): s is CatSong => !!s),
    },
    indexText,
    gaps,
  };
}

export type StemManifest = {
  song: string;
  take: string;
  fassung: string;
  sum: "premaster" | "master";
  sampleRate: number;
  duration: number;
  master: string | null;
  tracks: { file: string; name: string; group: StemGroup }[];
};

// A track label is a short musical name ("Bass", "Gesang Lead", "Bläser 2").
// No slashes, no file names and no id-like tokens: labels reach band members.
const STEM_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,&+()'–-]{0,59}$/u;
// Anything that could be a file extension, not only known ones: a dot
// directly followed by letters or digits with at least one letter, of any
// length (".mp3", ".mid", ".aup3", ".7z", ".project"). "Stimme 2. Vers" and
// "Bläser 1.2" pass; "Tp.Sax" is refused (write "Tp. Sax").
const FILE_EXT_RE = /\.(?=[\p{L}\p{N}]*\p{L})[\p{L}\p{N}]/u;

function stemLabelOk(name: string): boolean {
  if (!STEM_NAME_RE.test(name) || FILE_EXT_RE.test(name)) return false;
  return !name.split(/[\s.,&+()'–]+/).some((tok) => idLike(tok) || /[\p{L}\p{N}]{20,}/u.test(tok));
}

/**
 * Check a "Spuren.json" manifest (format "typhoon-spuren-1"). Returns the
 * manifest or a short reason without any file names.
 */
export function parseStemManifest(text: string): StemManifest | string {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return "Spuren.json ist kein gültiges JSON";
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return "Spuren.json hat ein falsches Format";
  const d = data as Record<string, unknown>;
  if (d.format !== "typhoon-spuren-1") return "Spuren.json: unbekanntes Format";
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v.normalize("NFC").trim() : null);
  const song = str(d.song, 4);
  const take = d.take === undefined || d.take === null ? "" : str(d.take, 1);
  const fassung = str(d.fassung, 12);
  if (!song || !/^\d{1,2}[A-Z]?$/i.test(song)) return "Spuren.json: Song fehlt";
  if (take === null || !/^[A-Z]?$/i.test(take)) return "Spuren.json: Take ungültig";
  if (!fassung || !/^(?:V\d{2,3}|T3-[A-Z0-9]{1,8})$/.test(fassung)) return "Spuren.json: Fassung fehlt";
  if (d.summe !== "premaster" && d.summe !== "master") return "Spuren.json: Summe muss premaster oder master sein";
  const sampleRate = d.abtastrate;
  if (sampleRate !== 32000 && sampleRate !== 44100 && sampleRate !== 48000) return "Spuren.json: Abtastrate ungültig";
  const duration = d.dauer;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 1 || duration > 1200) return "Spuren.json: Dauer ungültig";
  let master: string | null = null;
  if (d.master !== undefined && d.master !== null) {
    master = str(d.master, 200);
    if (!master || !/\.mp3$/i.test(master) || /[\\/]/.test(master)) return "Spuren.json: Master ungültig";
  }
  if (!Array.isArray(d.spuren) || d.spuren.length < 1 || d.spuren.length > MAX_STEMS) return `Spuren.json: 1 bis ${MAX_STEMS} Spuren nötig`;
  const tracks: StemManifest["tracks"] = [];
  const seen = new Set<string>();
  const labels = new Set<string>();
  for (const raw of d.spuren) {
    if (!raw || typeof raw !== "object") return "Spuren.json: Spur ungültig";
    const t = raw as Record<string, unknown>;
    const file = str(t.datei, 200);
    const name = str(t.name, 60);
    if (!file || !/\.mp3$/i.test(file) || /[\\/]/.test(file)) return "Spuren.json: Spur-Datei ungültig";
    if (!name || !stemLabelOk(name)) return "Spuren.json: Spur-Name ungültig";
    if (!(STEM_GROUPS as readonly unknown[]).includes(t.gruppe)) return "Spuren.json: Spur-Gruppe unbekannt";
    if (seen.has(file.toLowerCase())) return "Spuren.json: eine Spur ist doppelt";
    seen.add(file.toLowerCase());
    if (labels.has(name.toLowerCase())) return "Spuren.json: ein Spur-Name ist doppelt";
    labels.add(name.toLowerCase());
    tracks.push({ file, name, group: t.gruppe as StemGroup });
  }
  return { song, take, fassung, sum: d.summe, sampleRate, duration: Math.round(duration * 1000) / 1000, master, tracks };
}

/** Parse the listing index table: "| 08 – Take A | … | V31 | …". */
export function parseIndex(text: string): { stand: string | null; current: Set<string> } {
  const current = new Set<string>();
  const stand = /Stand\s+([0-9.]+\s*\d{4}(?:,\s*[0-9:]+\s*[A-Z]*)?)/.exec(text)?.[1]?.trim() ?? null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 5) continue;
    const id = /^(\d{1,2}[A-Z]?)(?:\s*[–—-]\s*Take\s+([A-Z]))?/i.exec(cells[0]);
    const ver = cells.map((c) => /^V(\d{1,3})\b/.exec(c)).find(Boolean);
    if (!id || !ver) continue;
    current.add(`${id[1]}|${id[2]?.toUpperCase() ?? ""}|V${ver[1].padStart(2, "0")}`);
  }
  return { stand, current };
}

/** Pull integrated loudness values from a "Vxx-Master-QC.json" text. */
export function parseQc(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return out;
  }
  const visit = (node: unknown, key: string, depth: number) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    const rec = node as Record<string, unknown>;
    const i = rec.I ?? rec.integrated ?? rec.input_i;
    if (typeof i === "number" && Number.isFinite(i) && /\.(mp3|wav)$/i.test(key)) {
      out[key.split(/[\\/]/).pop()!.replace(/\.wav$/i, ".mp3")] ??= Math.round(i * 10) / 10;
    }
    for (const [k, v] of Object.entries(rec)) visit(v, k, depth + 1);
  };
  visit(data, "", 0);
  return out;
}

/** Strip links, local paths and id-like tokens from method/info texts. */
/**
 * Drive-style id? In file names and German text a word starts with a capital
 * at most (or is all caps), while a random id has many capitals inside
 * mixed-case segments. One long segment mixing all three classes counts too.
 */
export function idLike(token: string): boolean {
  const segs = token.split(/[-_]/);
  if (segs.some((seg) => seg.length >= 10 && /[a-z]/.test(seg) && /[A-Z]/.test(seg) && /\d/.test(seg))) return true;
  let inner = 0;
  for (const seg of segs) if (/[a-z]/.test(seg)) inner += (seg.slice(1).match(/[A-Z]/g) ?? []).length;
  return inner >= 3;
}

export function sanitizeInfo(text: string, maxChars = 40000): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\bhttps?:\/\/[^\s)\]"'>]+/gi, "[Link entfernt]")
    .replace(/\b[A-Za-z]:\\[^\s"'<>]+/g, "[Pfad]")
    .replace(/(^|[\s"'(=])\/(?:Users|home|mnt|tmp|var|opt|private|Volumes)\/[^\s"'<>]+/g, "$1[Pfad]")
    // Drive/file ids: random mixes of upper case, lower case and digits.
    // File names ("Typhoon-09-V37-Platzhalter-Mix") and JSON keys stay.
    .replace(/[A-Za-z0-9_-]{20,}/g, (m) => (idLike(m) ? "[ID]" : m))
    .slice(0, maxChars);
}

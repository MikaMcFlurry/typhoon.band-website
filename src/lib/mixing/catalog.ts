import { isOpaqueId, sha256 } from "./crypto.ts";
import { assertPrivate, type AudioStore } from "./audio-store.ts";
import { importHoermix, readHoermix } from "./hoermix.ts";
import { importCatalog, parseQc, sanitizeInfo } from "./importer.ts";
import { importProduction, type ProductionOptions } from "./production.ts";
import { delTree, getJSON, putJSON, type Store } from "./store.ts";
import type { Catalog, CatEntry, CatFile, CatSong, CatStem, CatTake, Source } from "./types.ts";

// Catalog persistence, shares and song titles.
// A share is one file per entry ("share/<entryId>.json"). It is read fresh
// on every band request (no cache), so a revoked share blocks listing,
// feedback and every audio range request immediately.

const CATALOG_KEY = "catalog.json";
const TITLES_KEY = "meta/titles.json";
const SYNC_LOCK = "meta/sync-running.json";

let cache: { at: number; data: Catalog } | null = null;

export async function loadCatalog(store: Store, maxAgeMs = 30_000): Promise<Catalog | null> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.data;
  const data = await getJSON<Catalog>(store, CATALOG_KEY);
  if (data) cache = { at: Date.now(), data };
  return data;
}

/**
 * The catalog for a session. The admin always gets the stored state: a sync
 * that ran on another server instance shows at once, also right after
 * "Einlesen". A band session may get a copy up to 30 s old (shares are read
 * fresh on every request anyway).
 */
export function catalogFor(store: Store, role: string) {
  return loadCatalog(store, role === "admin" ? 0 : 30_000);
}

export function forgetCatalogCache() {
  cache = null;
}

export async function syncCatalog(
  store: Store,
  source: Source,
  root: string,
  idKey: string,
  production: ProductionOptions | null = null,
  audio: AudioStore | null = null,
) {
  const now = Date.now();
  const lock = await getJSON<{ at: number }>(store, SYNC_LOCK);
  if (lock && now - lock.at < 120_000) return { ok: false as const, reason: "läuft bereits" };
  await putJSON(store, SYNC_LOCK, { at: now });
  try {
    const prev = await getJSON<Catalog>(store, CATALOG_KEY);
    // Read before the folders: a store that cannot be read, or a stored
    // Hörmix list that is not valid, stops the sync before anything is saved,
    // instead of dropping the uploaded Hörmixe (and where they were) from the
    // catalog. So does an audio bucket that is public or missing.
    const hoermix = await readHoermix(store);
    if (audio && hoermix.manifest?.sets.length) await assertPrivate(audio);
    const { catalog, gaps } = await importCatalog(source, root, idKey, prev, now);
    await importProduction(source, production, idKey, prev, catalog, gaps);
    importHoermix(hoermix.manifest, hoermix.verified, idKey, catalog, prev);
    await putJSON(store, CATALOG_KEY, catalog);
    cache = { at: Date.now(), data: catalog };
    const before = new Set(prev ? allEntries(prev).map((x) => x.entry.id) : []);
    const added = allEntries(catalog).filter((x) => !before.has(x.entry.id)).length;
    return { ok: true as const, catalog, added };
  } finally {
    await store.del([SYNC_LOCK]).catch(() => undefined);
  }
}

export type Located = { song: CatSong; take: CatTake; entry: CatEntry };

export function allEntries(catalog: Catalog): Located[] {
  const out: Located[] = [];
  for (const song of catalog.songs) for (const take of song.takes) for (const entry of take.entries) out.push({ song, take, entry });
  return out;
}

export function findEntry(catalog: Catalog, entryId: string): Located | null {
  if (!isOpaqueId(entryId)) return null;
  return allEntries(catalog).find((x) => x.entry.id === entryId) ?? null;
}

/** A file of an entry, or one of its stems (`stem: true`). */
export function findFile(catalog: Catalog, fileId: string): (Located & { file: CatFile | CatStem; stem: boolean }) | null {
  if (!isOpaqueId(fileId)) return null;
  for (const loc of allEntries(catalog)) {
    const file = loc.entry.files.find((f) => f.id === fileId);
    if (file) return { ...loc, file, stem: false };
    const stem = loc.entry.stems?.tracks.find((t) => t.id === fileId);
    if (stem) return { ...loc, file: stem, stem: true };
  }
  return null;
}

// ── Source binding ────────────────────────────────────────────────────────
// A file can be replaced in the source under the same name and with the same
// size (a new render of the same length). Until the folder is read in again
// the catalog still describes the old file, so its approval would cover new
// contents. The listing's time does not help: for files uploaded from a
// synced folder it is the file's own time, minutes or hours before the
// upload. So the download's own Last-Modified is bound to the imported file
// (id, size, listed time) the first time it is fetched – when the admin
// listens, at the latest when the version or its stems are shared – and every
// later fetch must bring the same one. A replaced file is refused until it is
// read in again; then it is a new file (new fingerprint, hidden for the band).

export type SourceRef = { src: string; size: number; modified?: number };
type BindDoc = { lm: number; at: number };

const bindKey = (file: SourceRef) => `bind/${sha256(`bind|${file.src}|${file.size}|${file.modified ?? 0}`).slice(0, 40)}.json`;
/** Bindings never change once written, so they can be kept per instance. */
const bound = new Map<string, number>();

export function forgetBindings() {
  bound.clear();
}

/**
 * Is the file the source sends still the imported one? Its size must match
 * and its Last-Modified the bound one. A missing Last-Modified counts as
 * changed (fail closed). Throws when the store is unreachable.
 *
 * Only the admin's fetches (and a share) bind a file that has no binding
 * yet. A band member's fetch never does: what the band gets must have been
 * bound by the admin's listening or sharing, also for a share that is older
 * than the bindings. Without one it is refused like a changed file.
 */
export async function checkSourceFile(
  store: Store,
  file: SourceRef,
  chunk: { total: number; modified?: number },
  opts: { bind: boolean } = { bind: true },
): Promise<boolean> {
  if (chunk.total !== file.size || chunk.modified === undefined || !Number.isFinite(chunk.modified)) return false;
  const key = bindKey(file);
  let ref = bound.get(key);
  if (ref === undefined) {
    const read = async () => {
      const doc = await getJSON<BindDoc>(store, key);
      return doc && typeof doc.lm === "number" && Number.isFinite(doc.lm) ? doc.lm : undefined;
    };
    ref = await read();
    if (ref === undefined && !opts.bind) return false;
    // Created only once: of two first fetches at the same time, one binds
    // and the other is checked against it.
    if (ref === undefined) {
      const created = await putJSON(store, key, { lm: chunk.modified, at: Date.now() } satisfies BindDoc, { ifAbsent: true });
      ref = created ? chunk.modified : await read();
      if (ref === undefined) return false;
    }
    if (bound.size >= 5000) bound.clear();
    bound.set(key, ref);
  }
  return ref === chunk.modified;
}

/**
 * Bind (or check) every given file with a one-byte request. Used before a
 * share, so what the band gets is bound to the files as they are now.
 * Returns false when a file changed; throws when the source is unreachable.
 */
export async function bindSourceFiles(store: Store, source: Source, files: SourceRef[]): Promise<boolean> {
  let ok = true;
  let next = 0;
  const worker = async () => {
    while (ok && next < files.length) {
      const f = files[next++];
      const chunk = await source.fetchAudio(f.src, { start: 0, end: 0 });
      if (chunk.body instanceof ReadableStream) await chunk.body.cancel().catch(() => undefined);
      if (!(await checkSourceFile(store, f, chunk))) ok = false;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
  return ok;
}

/** Short tag of a file's imported state; equal on every chunk of one file. */
export function fileTag(file: { id: string; size: number; modified?: number }): string {
  return sha256(`tag|${file.id}|${file.size}|${file.modified ?? 0}`).slice(0, 16);
}

// ── Shares ────────────────────────────────────────────────────────────────
// A share approves exactly the contents the admin reviewed: it stores the
// entry's fingerprint (files with size and modification time, which file is
// main/compare, info texts). When a re-import finds different contents (a
// new MP3 in the folder, a replaced file, an edited info text), the share no
// longer matches and the version is hidden from the band until the admin
// shares it again. Nothing becomes visible without an explicit approval.

// `bound` marks a share made after its files were bound (see the share
// route). A share without it is from before source bindings existed: it is
// not valid, so an admin's listening can never bind a replaced file under an
// old approval. It shows as changed until the admin shares it again.
export type ShareDoc = { at: number; sig: string; bound?: true };

// Stems have a share of their own ("share/<entryId>.stems.json"), on top of
// the entry's share: it names the stems' fingerprint and is bound to the
// entry share it was given under (its fingerprint and time). Hiding or
// re-sharing the version, or any change of the stems, hides them again.
export type StemsShareDoc = { at: number; sig: string; entrySig: string; entryAt: number };

export function stemsSig(entry: CatEntry): string | null {
  const s = entry.stems;
  if (!s) return null;
  const parts = [
    "s1",
    `m:${s.manifest.src}@${s.manifest.modified}`,
    s.sum,
    String(s.sampleRate),
    String(s.duration),
    s.master ?? "-",
    ...s.tracks.map((t) => `t:${t.id}:${t.size}:${t.modified}:${t.group}:${t.label}`),
  ];
  return sha256(parts.join("|")).slice(0, 32);
}

export function entrySig(entry: CatEntry): string {
  const parts = [
    "v1",
    entry.main ?? "-",
    entry.compare ?? "-",
    ...entry.files.map((f) => `f:${f.id}:${f.size}:${f.modified ?? 0}`).sort(),
    ...entry.info.map((i) => `i:${i.src}@${i.modified}`).sort(),
    entry.qc ? `q:${entry.qc.src}@${entry.qc.modified}` : "q:-",
  ];
  return sha256(parts.join("|")).slice(0, 32);
}

const shareKey = (entryId: string) => `share/${entryId}.json`;
const stemsShareKey = (entryId: string) => `share/${entryId}.stems.json`;

const validEntryDoc = (doc: ShareDoc | null | undefined, entry: CatEntry): doc is ShareDoc =>
  !!doc && typeof doc.at === "number" && typeof doc.sig === "string" && doc.bound === true && doc.sig === entrySig(entry);

const validStemsDoc = (doc: StemsShareDoc | null | undefined, entryDoc: ShareDoc, entry: CatEntry) =>
  !!doc &&
  typeof doc.at === "number" &&
  !!entry.stems &&
  doc.sig === stemsSig(entry) &&
  doc.entrySig === entryDoc.sig &&
  doc.entryAt === entryDoc.at;

/** Is the entry shared right now, with exactly its current contents? */
export async function isShared(store: Store, entry: CatEntry): Promise<boolean> {
  return (await shareTime(store, entry)) !== null;
}

/** When the entry was shared with exactly its current contents (read fresh), or null. */
export async function shareTime(store: Store, entry: CatEntry): Promise<number | null> {
  if (!isOpaqueId(entry.id)) return null;
  const doc = await getJSON<ShareDoc>(store, shareKey(entry.id));
  return validEntryDoc(doc, entry) ? doc.at : null;
}

/** Are the entry and its current stems shared right now? (read fresh) */
export async function isStemsShared(store: Store, entry: CatEntry): Promise<boolean> {
  return (await stemsShareTimes(store, entry)) !== null;
}

/**
 * When the entry and its current stems were shared (read fresh), or null
 * when they are not shared right now.
 */
export async function stemsShareTimes(store: Store, entry: CatEntry): Promise<{ entryAt: number; stemsAt: number } | null> {
  if (!isOpaqueId(entry.id) || !entry.stems) return null;
  const [doc, stems] = await Promise.all([getJSON<ShareDoc>(store, shareKey(entry.id)), getJSON<StemsShareDoc>(store, stemsShareKey(entry.id))]);
  if (!validEntryDoc(doc, entry) || !validStemsDoc(stems, doc, entry)) return null;
  return { entryAt: doc.at, stemsAt: stems!.at };
}

export type ShareDocs = Map<string, ShareDoc & { stems?: StemsShareDoc }>;

// Share documents read at once: every band catalog and feedback read lists
// them all, so one request never starts more than this many store reads.
const SHARE_READS = 16;

/** Every stored share document (read fresh, no cache). */
export async function shareDocs(store: Store): Promise<ShareDocs> {
  const out: ShareDocs = new Map();
  const stems = new Map<string, StemsShareDoc>();
  const files = (await store.list("share")).filter((e) => !e.dir && e.name.endsWith(".json"));
  for (let i = 0; i < files.length; i += SHARE_READS) {
    await Promise.all(
      files.slice(i, i + SHARE_READS).map(async (e) => {
        const isStems = e.name.endsWith(".stems.json");
        const id = e.name.slice(0, isStems ? -11 : -5);
        if (!isOpaqueId(id)) return;
        if (isStems) {
          const doc = await getJSON<StemsShareDoc>(store, `share/${e.name}`);
          if (doc && typeof doc.at === "number") stems.set(id, doc);
        } else {
          const doc = await getJSON<ShareDoc>(store, `share/${e.name}`);
          if (doc && typeof doc.at === "number") out.set(id, doc);
        }
      }),
    );
  }
  for (const [id, doc] of stems) {
    const entryDoc = out.get(id);
    if (entryDoc) entryDoc.stems = doc;
  }
  return out;
}

/**
 * Shares that are valid for this catalog (`live`: entry id → shared at),
 * shares whose entry changed since the approval (`changed`), and the same
 * for stems (`stems`, `stemsChanged`; only for live entries).
 */
export function liveShares(catalog: Catalog | null, docs: ShareDocs) {
  const live = new Map<string, number>();
  const changed = new Set<string>();
  const stems = new Map<string, number>();
  const stemsChanged = new Set<string>();
  if (!catalog || !docs.size) return { live, changed, stems, stemsChanged };
  for (const { entry } of allEntries(catalog)) {
    const doc = docs.get(entry.id);
    if (!doc) continue;
    if (!validEntryDoc(doc, entry)) {
      changed.add(entry.id);
      continue;
    }
    live.set(entry.id, doc.at);
    if (!doc.stems) continue;
    if (validStemsDoc(doc.stems, doc, entry)) stems.set(entry.id, doc.stems.at);
    else stemsChanged.add(entry.id);
  }
  return { live, changed, stems, stemsChanged };
}

/**
 * Share or hide a version. Either way its stems are hidden again. A share
 * must come after binding the version's files (bindSourceFiles).
 */
export async function setShared(store: Store, entryId: string, share: { sig: string } | null) {
  if (!isOpaqueId(entryId)) throw Error("Invalid entry");
  await store.del([stemsShareKey(entryId)]);
  if (share) await putJSON(store, shareKey(entryId), { at: Date.now(), sig: share.sig, bound: true } satisfies ShareDoc);
  else await store.del([shareKey(entryId)]);
}

/** Hide the stems of a version (the version itself stays as it is). */
export async function hideStems(store: Store, entryId: string) {
  if (!isOpaqueId(entryId)) throw Error("Invalid entry");
  await store.del([stemsShareKey(entryId)]);
}

/**
 * Share the stems of a version that is shared right now, bound to that
 * share. Returns false when the version is not shared (nothing is stored).
 */
export async function shareStems(store: Store, entry: CatEntry): Promise<boolean> {
  if (!isOpaqueId(entry.id)) throw Error("Invalid entry");
  const doc = await getJSON<ShareDoc>(store, shareKey(entry.id));
  const sig = stemsSig(entry);
  if (!validEntryDoc(doc, entry) || !sig) return false;
  await putJSON(store, stemsShareKey(entry.id), { at: Date.now(), sig, entrySig: doc.sig, entryAt: doc.at } satisfies StemsShareDoc);
  return true;
}

export async function revokeAll(store: Store) {
  return delTree(store, "share", 0);
}

// ── Song titles (set by the admin, never guessed) ────────────────────────
export async function loadTitles(store: Store): Promise<Record<string, string>> {
  return (await getJSON<Record<string, string>>(store, TITLES_KEY)) ?? {};
}

export async function setTitle(store: Store, songId: string, title: string | null) {
  const titles = await loadTitles(store);
  if (title) titles[songId] = title;
  else delete titles[songId];
  await putJSON(store, TITLES_KEY, titles);
}

// ── Info texts and loudness (fetched lazily, cached in the store) ─────────
type InfoDoc = { sig: string; text: string; lufs: Record<string, number> };

export async function entryInfo(store: Store, source: Source, entry: CatEntry): Promise<{ text: string; lufs: Record<string, number> }> {
  // "v2": cached texts from before neutral headings are rebuilt.
  const sig = ["v2", ...entry.info.map((i) => i.src + "@" + i.modified), entry.qc ? entry.qc.src + "@" + entry.qc.modified : ""].join("|");
  const key = `info/${entry.id}.json`;
  const cached = await getJSON<InfoDoc>(store, key);
  if (cached && cached.sig === sig) return { text: cached.text, lufs: cached.lufs };
  // Headings never carry source file names.
  const refs = entry.info.slice(0, 3);
  const parts: string[] = [];
  for (const [i, ref] of refs.entries()) {
    const head = refs.length > 1 ? `── Info ${i + 1} von ${refs.length} ──\n` : "";
    try {
      parts.push(head + sanitizeInfo(await source.fetchText(ref.src, 64 * 1024)));
    } catch {
      parts.push(head + "(konnte nicht geladen werden)");
    }
  }
  const lufsByName: Record<string, number> = {};
  if (entry.qc) {
    try {
      Object.assign(lufsByName, parseQc(await source.fetchText(entry.qc.src, 64 * 1024)));
    } catch {
      // Loudness is optional information.
    }
  }
  const lufs: Record<string, number> = {};
  for (const f of entry.files) if (lufsByName[f.name] !== undefined) lufs[f.id] = lufsByName[f.name];
  const text = parts.join("\n\n").slice(0, 60000);
  await putJSON(store, key, { sig, text, lufs } satisfies InfoDoc);
  return { text, lufs };
}

import { isOpaqueId, sha256 } from "./crypto.ts";
import { importCatalog, parseQc, sanitizeInfo } from "./importer.ts";
import { importProduction, type ProductionOptions } from "./production.ts";
import { delTree, getJSON, putJSON, type Store } from "./store.ts";
import type { Catalog, CatEntry, CatFile, CatSong, CatTake, Source } from "./types.ts";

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
) {
  const now = Date.now();
  const lock = await getJSON<{ at: number }>(store, SYNC_LOCK);
  if (lock && now - lock.at < 120_000) return { ok: false as const, reason: "läuft bereits" };
  await putJSON(store, SYNC_LOCK, { at: now });
  try {
    const prev = await getJSON<Catalog>(store, CATALOG_KEY);
    const { catalog, gaps } = await importCatalog(source, root, idKey, prev, now);
    await importProduction(source, production, idKey, prev, catalog, gaps);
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

export function findFile(catalog: Catalog, fileId: string): (Located & { file: CatFile }) | null {
  if (!isOpaqueId(fileId)) return null;
  for (const loc of allEntries(catalog)) {
    const file = loc.entry.files.find((f) => f.id === fileId);
    if (file) return { ...loc, file };
  }
  return null;
}

// ── Shares ────────────────────────────────────────────────────────────────
// A share approves exactly the contents the admin reviewed: it stores the
// entry's fingerprint (files with size and modification time, which file is
// main/compare, info texts). When a re-import finds different contents (a
// new MP3 in the folder, a replaced file, an edited info text), the share no
// longer matches and the version is hidden from the band until the admin
// shares it again. Nothing becomes visible without an explicit approval.

export type ShareDoc = { at: number; sig: string };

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

/** Is the entry shared right now, with exactly its current contents? */
export async function isShared(store: Store, entry: CatEntry): Promise<boolean> {
  if (!isOpaqueId(entry.id)) return false;
  const doc = await getJSON<ShareDoc>(store, shareKey(entry.id));
  return !!doc && typeof doc.sig === "string" && doc.sig === entrySig(entry);
}

/** Every stored share document (read fresh, no cache). */
export async function shareDocs(store: Store): Promise<Map<string, ShareDoc>> {
  const out = new Map<string, ShareDoc>();
  const entries = await store.list("share");
  await Promise.all(
    entries
      .filter((e) => !e.dir && e.name.endsWith(".json"))
      .map(async (e) => {
        const id = e.name.slice(0, -5);
        if (!isOpaqueId(id)) return;
        const doc = await getJSON<ShareDoc>(store, `share/${e.name}`);
        if (doc && typeof doc.at === "number") out.set(id, doc);
      }),
  );
  return out;
}

/**
 * Shares that are valid for this catalog (`live`: entry id → shared at) and
 * shares whose entry changed since the approval (`changed`).
 */
export function liveShares(catalog: Catalog | null, docs: Map<string, ShareDoc>) {
  const live = new Map<string, number>();
  const changed = new Set<string>();
  if (!catalog || !docs.size) return { live, changed };
  for (const { entry } of allEntries(catalog)) {
    const doc = docs.get(entry.id);
    if (!doc) continue;
    if (doc.sig === entrySig(entry)) live.set(entry.id, doc.at);
    else changed.add(entry.id);
  }
  return { live, changed };
}

export async function setShared(store: Store, entryId: string, share: { sig: string } | null) {
  if (!isOpaqueId(entryId)) throw Error("Invalid entry");
  if (share) await putJSON(store, shareKey(entryId), { at: Date.now(), sig: share.sig } satisfies ShareDoc);
  else await store.del([shareKey(entryId)]);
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

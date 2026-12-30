import { isOpaqueId } from "./crypto.ts";
import { importCatalog, parseQc, sanitizeInfo } from "./importer.ts";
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

export function forgetCatalogCache() {
  cache = null;
}

export async function syncCatalog(store: Store, source: Source, root: string, idKey: string) {
  const now = Date.now();
  const lock = await getJSON<{ at: number }>(store, SYNC_LOCK);
  if (lock && now - lock.at < 120_000) return { ok: false as const, reason: "läuft bereits" };
  await putJSON(store, SYNC_LOCK, { at: now });
  try {
    const prev = await getJSON<Catalog>(store, CATALOG_KEY);
    const { catalog } = await importCatalog(source, root, idKey, prev, now);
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
export async function isShared(store: Store, entryId: string): Promise<boolean> {
  if (!isOpaqueId(entryId)) return false;
  return (await store.get(`share/${entryId}.json`)) !== null;
}

export async function sharedMap(store: Store): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const entries = await store.list("share");
  await Promise.all(
    entries
      .filter((e) => !e.dir && e.name.endsWith(".json"))
      .map(async (e) => {
        const id = e.name.slice(0, -5);
        if (!isOpaqueId(id)) return;
        const doc = await getJSON<{ at: number }>(store, `share/${e.name}`);
        if (doc) out.set(id, doc.at);
      }),
  );
  return out;
}

export async function setShared(store: Store, entryId: string, shared: boolean) {
  if (!isOpaqueId(entryId)) throw Error("Invalid entry");
  if (shared) await putJSON(store, `share/${entryId}.json`, { at: Date.now() });
  else await store.del([`share/${entryId}.json`]);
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
  const sig = [...entry.info.map((i) => i.src + "@" + i.modified), entry.qc ? entry.qc.src + "@" + entry.qc.modified : ""].join("|");
  const key = `info/${entry.id}.json`;
  const cached = await getJSON<InfoDoc>(store, key);
  if (cached && cached.sig === sig) return { text: cached.text, lufs: cached.lufs };
  const parts: string[] = [];
  for (const ref of entry.info.slice(0, 3)) {
    try {
      parts.push(`── ${ref.name} ──\n` + sanitizeInfo(await source.fetchText(ref.src, 64 * 1024)));
    } catch {
      parts.push(`── ${ref.name} ──\n(konnte nicht geladen werden)`);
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

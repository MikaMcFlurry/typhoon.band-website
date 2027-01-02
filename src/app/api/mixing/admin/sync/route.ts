import { housekeeping, readAccess, readSourceConfig } from "@/lib/mixing/access";
import { liveShares, shareDocs, syncCatalog } from "@/lib/mixing/catalog";
import { LIST_INVALID } from "@/lib/mixing/hoermix";
import { fail, json } from "@/lib/mixing/http";
import { readProductionConfig } from "@/lib/mixing/production";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Admin only: re-read the authorised source folder. New versions appear in
// the admin view and stay hidden from the band until shared explicitly.
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  let result: Awaited<ReturnType<typeof syncCatalog>>;
  try {
    const [access, source, production] = await Promise.all([
      readAccess(ctx.store),
      readSourceConfig(ctx.store),
      readProductionConfig(ctx.store),
    ]);
    if (!access || !source) return fail(503, "Nicht eingerichtet.");
    result = await syncCatalog(ctx.store, ctx.source, source.root, access.idKey, production, ctx.audio);
  } catch (error) {
    // Logs and the admin see only a fixed cause, never ids or file names.
    const cause = syncFailure(error);
    console.error("mixing sync failed:", cause.log);
    return fail(cause.status ?? 502, cause.text);
  }
  if (!result.ok) return fail(409, "Der Abgleich läuft bereits.");

  // From here on the new catalog is saved; nothing below may report the old
  // state as kept.
  await housekeeping(ctx.store).catch(() => undefined);
  // Count shared versions whose contents changed: they are hidden again until
  // re-shared. The band side checks every share against the current contents
  // on each request anyway, so this count is information only.
  let changed = 0;
  let sharesChecked = true;
  try {
    changed = liveShares(result.catalog, await shareDocs(ctx.store)).changed.size;
  } catch {
    sharesChecked = false;
    console.error("mixing sync: shares unreadable after save:", "storage");
  }
  return json({
    ok: true,
    added: result.added,
    changed,
    sharesChecked,
    importedAt: result.catalog.importedAt,
    complete: result.catalog.complete,
    warnings: result.catalog.warnings,
  });
}

/** Fixed texts and log classes only: no error text from outside reaches them. */
function syncFailure(error: unknown): { log: string; text: string; status?: number } {
  const message = error instanceof Error ? error.message : "";
  const name = (error as { name?: unknown } | null)?.name;
  if (message === LIST_INVALID) {
    return { log: "hoermix-list", status: 409, text: "Die Hörmix-Liste ist ungültig. Nichts eingelesen, der bisherige Stand bleibt erhalten." };
  }
  if (message === "Audio bucket is public") {
    return { log: "bucket-public", status: 409, text: "Der Hörmix-Speicher ist öffentlich. Nichts eingelesen, der bisherige Stand bleibt erhalten." };
  }
  if (message === "Audio bucket missing") {
    return { log: "bucket-missing", status: 409, text: "Der Hörmix-Speicher fehlt. Nichts eingelesen, der bisherige Stand bleibt erhalten." };
  }
  if (message === 'Ordner "Mixing & Mastering" nicht gefunden') {
    return {
      log: "folder-missing",
      text: "Im freigegebenen Drive-Ordner fehlt der Ordner „Mixing & Mastering“. Der bisherige Stand bleibt erhalten.",
    };
  }
  if (/^Drive (listing|text|audio)\b|^Invalid (folder|file) id$/.test(message) || name === "TimeoutError") {
    return { log: "drive", text: "Der Drive-Ordner ist gerade nicht lesbar. Der bisherige Stand bleibt erhalten." };
  }
  if (/^Storage /.test(message)) {
    return { log: "storage", text: "Der Speicher ist gerade nicht erreichbar. Bitte gleich noch einmal einlesen." };
  }
  return { log: "unknown", text: "Abgleich fehlgeschlagen. Bitte gleich noch einmal einlesen." };
}

import { housekeeping, readAccess, readSourceConfig } from "@/lib/mixing/access";
import { liveShares, shareDocs, syncCatalog } from "@/lib/mixing/catalog";
import { fail, json } from "@/lib/mixing/http";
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
  try {
    const [access, source] = await Promise.all([readAccess(ctx.store), readSourceConfig(ctx.store)]);
    if (!access || !source) return fail(503, "Nicht eingerichtet.");
    const result = await syncCatalog(ctx.store, ctx.source, source.root, access.idKey);
    if (!result.ok) return fail(409, "Der Abgleich läuft bereits.");
    await housekeeping(ctx.store).catch(() => undefined);
    // Shared versions whose contents changed are hidden again until re-shared.
    const { changed } = liveShares(result.catalog, await shareDocs(ctx.store));
    return json({
      ok: true,
      added: result.added,
      changed: changed.size,
      importedAt: result.catalog.importedAt,
      complete: result.catalog.complete,
      warnings: result.catalog.warnings,
    });
  } catch (error) {
    // Logs and the admin see only a coarse cause, never ids or file names.
    const cause = syncFailure(error);
    console.error("mixing sync failed:", cause.log);
    return fail(502, `${cause.text} Der bisherige Stand bleibt erhalten.`);
  }
}

function syncFailure(error: unknown): { log: string; text: string } {
  const message = error instanceof Error ? error.message : "";
  if (/Mixing & Mastering/.test(message)) {
    return { log: "folder-missing", text: "Im freigegebenen Drive-Ordner fehlt der Ordner „Mixing & Mastering“." };
  }
  if (/^Drive |^Invalid folder id$/.test(message) || (error instanceof Error && error.name === "TimeoutError")) {
    return { log: "drive", text: "Der Drive-Ordner ist gerade nicht lesbar." };
  }
  if (/^Storage /.test(message)) return { log: "storage", text: "Der Speicher ist gerade nicht erreichbar." };
  return { log: error instanceof Error ? error.name : "unknown", text: "Abgleich fehlgeschlagen." };
}

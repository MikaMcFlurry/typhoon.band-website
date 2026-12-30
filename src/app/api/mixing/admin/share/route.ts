import { findEntry, loadCatalog, revokeAll, setShared, sharedMap } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: share or hide one version for the band, or hide everything.
// { entryId, shared: boolean } | { revokeAll: true }
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 1024);
  if (!body) return fail(400, "Ungültige Anfrage.");
  try {
    if (body.revokeAll === true) {
      await revokeAll(ctx.store);
      return json({ ok: true, shared: {} });
    }
    if (typeof body.entryId !== "string" || !isOpaqueId(body.entryId) || typeof body.shared !== "boolean") return fail(400, "Ungültige Anfrage.");
    const catalog = await loadCatalog(ctx.store);
    const loc = catalog ? findEntry(catalog, body.entryId) : null;
    // Hiding always works (also for entries that vanished from the source);
    // sharing needs a known entry with a playable file.
    if (body.shared) {
      if (!loc) return fail(404, "Nicht gefunden.");
      if (!loc.entry.main) return fail(400, "Diese Version hat keine Hördatei.");
    }
    await setShared(ctx.store, body.entryId, body.shared);
    const map = await sharedMap(ctx.store);
    return json({ ok: true, shared: Object.fromEntries(map) });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

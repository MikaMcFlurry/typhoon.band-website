import { entrySig, findEntry, liveShares, loadCatalog, revokeAll, setShared, shareDocs } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: share or hide one version for the band, or hide everything.
// { entryId, shared: true, rev } | { entryId, shared: false } | { revokeAll: true }
// `rev` is the fingerprint of the contents the admin was shown; if the
// version changed since (new import), sharing is refused so nothing unseen
// is ever approved.
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 1024);
  if (!body) return fail(400, "Ungültige Anfrage.");
  try {
    if (body.revokeAll === true) {
      await revokeAll(ctx.store);
      return json({ ok: true, shared: {}, changed: [] });
    }
    if (typeof body.entryId !== "string" || !isOpaqueId(body.entryId) || typeof body.shared !== "boolean") return fail(400, "Ungültige Anfrage.");
    // Hiding always works (also for entries that vanished from the source);
    // sharing needs the current catalog, a playable file and the same contents.
    if (body.shared) {
      const catalog = await loadCatalog(ctx.store, 0);
      const loc = catalog ? findEntry(catalog, body.entryId) : null;
      if (!loc) return fail(404, "Nicht gefunden.");
      if (!loc.entry.main) return fail(400, "Diese Version hat keine Hördatei.");
      const sig = entrySig(loc.entry);
      if (body.rev !== sig) return fail(409, "Diese Version hat sich inzwischen geändert. Bitte Seite neu laden und erneut prüfen.");
      await setShared(ctx.store, body.entryId, { sig });
    } else {
      await setShared(ctx.store, body.entryId, null);
    }
    const { live, changed } = liveShares(await loadCatalog(ctx.store, 0), await shareDocs(ctx.store));
    return json({ ok: true, shared: Object.fromEntries(live), changed: [...changed] });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

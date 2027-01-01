import { bindSourceFiles, entrySig, findEntry, hideStems, liveShares, loadCatalog, revokeAll, setShared, shareDocs, shareStems, stemsSig, type SourceRef } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard, type MixContext } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Bind the files to what the source sends right now (see catalog: source
 * binding). A response when sharing must not go ahead, else null.
 */
async function bindOrFail(ctx: MixContext, files: SourceRef[]): Promise<Response | null> {
  try {
    if (await bindSourceFiles(ctx.store, ctx.source, files)) return null;
    return fail(409, "Eine Datei wurde im Ordner ersetzt. Bitte Ordner neu einlesen, neu anhören und dann freigeben.");
  } catch {
    return fail(502, "Der Ordner ist gerade nicht erreichbar. Nichts wurde freigegeben.");
  }
}

// Admin only: share or hide one version for the band, or hide everything.
// { entryId, shared: true, rev } | { entryId, shared: false } | { revokeAll: true }
// Stems of a shared version need a second, explicit share:
// { entryId, stems: true, stemsRev } | { entryId, stems: false }
// `rev` / `stemsRev` is the fingerprint of the contents the admin was shown;
// if they changed since (new import), sharing is refused so nothing unseen
// is ever approved. Sharing or hiding the version hides its stems again.
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 1024);
  if (!body) return fail(400, "Ungültige Anfrage.");
  try {
    if (body.revokeAll === true) {
      await revokeAll(ctx.store);
      return json({ ok: true, shared: {}, changed: [], stems: {}, stemsChanged: [] });
    }
    if (typeof body.entryId !== "string" || !isOpaqueId(body.entryId)) return fail(400, "Ungültige Anfrage.");
    if (typeof body.stems === "boolean" && body.shared === undefined) {
      if (body.stems) {
        const catalog = await loadCatalog(ctx.store, 0);
        const loc = catalog ? findEntry(catalog, body.entryId) : null;
        if (!loc || !loc.entry.stems) return fail(404, "Nicht gefunden.");
        if (body.stemsRev !== stemsSig(loc.entry)) return fail(409, "Die Spuren haben sich inzwischen geändert. Bitte Seite neu laden und erneut prüfen.");
        const bound = await bindOrFail(ctx, loc.entry.stems.tracks);
        if (bound) return bound;
        if (!(await shareStems(ctx.store, loc.entry))) return fail(409, "Zuerst die Version selbst für die Band freigeben.");
      } else {
        // Hiding always works, also for versions that vanished from the source.
        await hideStems(ctx.store, body.entryId);
      }
    } else if (typeof body.shared === "boolean" && body.stems === undefined) {
      // Hiding always works (also for entries that vanished from the source);
      // sharing needs the current catalog, a playable file and the same contents.
      if (body.shared) {
        const catalog = await loadCatalog(ctx.store, 0);
        const loc = catalog ? findEntry(catalog, body.entryId) : null;
        if (!loc) return fail(404, "Nicht gefunden.");
        if (!loc.entry.main) return fail(400, "Diese Version hat keine Hördatei.");
        const sig = entrySig(loc.entry);
        if (body.rev !== sig) return fail(409, "Diese Version hat sich inzwischen geändert. Bitte Seite neu laden und erneut prüfen.");
        const bound = await bindOrFail(ctx, loc.entry.files);
        if (bound) return bound;
        await setShared(ctx.store, body.entryId, { sig });
      } else {
        await setShared(ctx.store, body.entryId, null);
      }
    } else {
      return fail(400, "Ungültige Anfrage.");
    }
    const { live, changed, stems, stemsChanged } = liveShares(await loadCatalog(ctx.store, 0), await shareDocs(ctx.store));
    return json({ ok: true, shared: Object.fromEntries(live), changed: [...changed], stems: Object.fromEntries(stems), stemsChanged: [...stemsChanged] });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

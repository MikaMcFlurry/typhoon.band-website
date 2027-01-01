import { readSourceConfig } from "@/lib/mixing/access";
import { fail, json, readBody } from "@/lib/mixing/http";
import { folderIdFrom, normalizeDay, PRODUCTION_KEY, readProductionConfig, type ProductionConfig } from "@/lib/mixing/production";
import { guard } from "@/lib/mixing/runtime";
import { putJSON } from "@/lib/mixing/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: name the folder of finished production mixes (a Drive folder
// link or id) and the recording day of the main folder ("29.12"), so sets of
// that day join the matching song there. The folder id stays in the private
// store: no response and no log line carries it. The next "Ordner neu
// einlesen" imports the finished versions, hidden from the band until shared.
// { folder: null } removes the setting; the next import drops the group.

export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  try {
    const config = await readProductionConfig(g.ctx.store);
    return json({ configured: !!config, archiveDate: config?.archiveDate ?? null });
  } catch {
    return fail(503, "Der Speicher ist gerade nicht erreichbar.");
  }
}

export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 2048);
  if (!body) return fail(400, "Ungültige Anfrage.");
  try {
    if (body.folder === null) {
      await ctx.store.del([PRODUCTION_KEY]);
      return json({ ok: true, configured: false, archiveDate: null });
    }
    const folder = folderIdFrom(body.folder);
    if (!folder) return fail(400, "Bitte einen Drive-Ordnerlink oder eine Ordner-ID angeben.");
    const rawDay = body.archiveDate;
    const archiveDate = rawDay === undefined || rawDay === null || rawDay === "" ? null : normalizeDay(rawDay);
    if (archiveDate === null && !(rawDay === undefined || rawDay === null || rawDay === "")) {
      return fail(400, "Den Aufnahmetag bitte als TT.MM angeben.");
    }
    const source = await readSourceConfig(ctx.store);
    if (!source) return fail(503, "Nicht eingerichtet.");
    if (folder === source.root) return fail(400, "Das ist der Hauptordner, nicht der Produktionsordner.");
    try {
      await ctx.source.listFolder(folder);
    } catch {
      return fail(422, "Der Ordner ist nicht lesbar. Bitte die Link-Freigabe prüfen.");
    }
    await putJSON(ctx.store, PRODUCTION_KEY, { v: 1, folder, archiveDate, at: Date.now() } satisfies ProductionConfig);
    return json({ ok: true, configured: true, archiveDate });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

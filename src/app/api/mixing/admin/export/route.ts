import { loadCatalog, loadTitles } from "@/lib/mixing/catalog";
import { acceptedRows, loadSongEvents, toCsv, toMarkdown } from "@/lib/mixing/feedback";
import { fail, PRIVATE_HEADERS } from "@/lib/mixing/http";
import { loadOrder } from "@/lib/mixing/order";
import { guard } from "@/lib/mixing/runtime";
import type { FeedbackEvent } from "@/lib/mixing/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Admin only: traceable export of the change requests Mika accepted
// (status "akzeptiert") for the next mix version. Nothing is sent anywhere.
export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const format = new URL(req.url).searchParams.get("format") === "csv" ? "csv" : "md";
  try {
    const [catalog, titles, order] = await Promise.all([loadCatalog(ctx.store, 0), loadTitles(ctx.store), loadOrder(ctx.store)]);
    if (!catalog) return fail(404, "Noch kein Katalog.");
    const bySong = new Map<string, FeedbackEvent[]>();
    await Promise.all(catalog.songs.map(async (s) => bySong.set(s.id, await loadSongEvents(ctx.store, s.id))));
    const rows = acceptedRows(catalog, titles, bySong, order);
    const now = new Date();
    const stamp = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" }).format(now);
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(now);
    const body = format === "csv" ? toCsv(rows) : toMarkdown(rows, stamp);
    return new Response(body, {
      status: 200,
      headers: {
        ...PRIVATE_HEADERS,
        "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="typhoon-aenderungswuensche-${day}.${format}"`,
      },
    });
  } catch {
    return fail(503, "Export gerade nicht möglich.");
  }
}

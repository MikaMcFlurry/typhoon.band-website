import { loadCatalog } from "@/lib/mixing/catalog";
import { fail, json, readBody } from "@/lib/mixing/http";
import { loadOrder, orderReport, parseOrder, saveOrder } from "@/lib/mixing/order";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: the song order (titles and which recordings belong to which
// song). It only arranges what is shown: the stored catalog, entry ids,
// shares, ratings and notes stay as they are.
//
// GET: the stored order and where every stored take goes with it.
// POST { songs }: checks and stores a new order; { check: true, songs } only
// reports where the takes would go; { clear: true } removes the order.
export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  const { ctx } = g;
  try {
    const [catalog, order] = await Promise.all([loadCatalog(ctx.store, 0), loadOrder(ctx.store)]);
    return json({ order, report: orderReport(catalog, order) });
  } catch {
    return fail(503, "Liedordnung gerade nicht lesbar.");
  }
}

export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 32 * 1024);
  if (!body) return fail(400, "Ungültige Anfrage.");
  // Exactly one action, decided before anything is read or changed: a check
  // never stores or clears, and only a plain { clear: true } clears. A field
  // of any other name (a misspelt "chek") refuses the whole request.
  const flag = (v: unknown) => v === undefined || typeof v === "boolean";
  if (Object.keys(body).some((k) => k !== "songs" && k !== "check" && k !== "clear")) return fail(400, "Liedordnung: Aktion ungültig");
  if (!flag(body.check) || !flag(body.clear)) return fail(400, "Liedordnung: Aktion ungültig");
  const clear = body.clear === true;
  const check = body.check === true;
  if (clear && (check || body.songs !== undefined)) return fail(400, "Liedordnung: Aktion ungültig");
  try {
    const catalog = await loadCatalog(ctx.store, 0);
    if (clear) {
      await saveOrder(ctx.store, null);
      return json({ ok: true, saved: true, order: null, report: orderReport(catalog, null) });
    }
    const parsed = parseOrder(body);
    if ("error" in parsed) return fail(400, `Liedordnung: ${parsed.error}`);
    const report = orderReport(catalog, parsed.order);
    if (check) return json({ ok: true, saved: false, order: parsed.order, report });
    await saveOrder(ctx.store, parsed.order);
    return json({ ok: true, saved: true, order: parsed.order, report });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

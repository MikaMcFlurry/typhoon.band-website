import { catalogFor, liveShares, loadTitles, shareDocs } from "@/lib/mixing/catalog";
import { fail, json } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";
import { catalogView } from "@/lib/mixing/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Role-filtered catalog. Band sessions only receive entries that are shared
// right now with unchanged contents (shares are read fresh on every request).
// The admin always gets the stored catalog, so a sync shows at once.
export async function GET(req: Request) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  try {
    const [catalog, docs, titles] = await Promise.all([catalogFor(ctx.store, session.role), shareDocs(ctx.store), loadTitles(ctx.store)]);
    const { live, changed, stems, stemsChanged } = liveShares(catalog, docs);
    return json(catalogView(catalog, session, live, titles, ctx.placeholder, changed, { live: stems, changed: stemsChanged }));
  } catch {
    return fail(503, "Katalog gerade nicht erreichbar.");
  }
}

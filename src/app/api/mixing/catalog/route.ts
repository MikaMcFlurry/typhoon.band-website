import { loadCatalog, loadTitles, sharedMap } from "@/lib/mixing/catalog";
import { fail, json } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";
import { catalogView } from "@/lib/mixing/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Role-filtered catalog. Band sessions only receive entries that are shared
// right now (shares are read fresh on every request).
export async function GET(req: Request) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  try {
    const [catalog, shared, titles] = await Promise.all([loadCatalog(ctx.store), sharedMap(ctx.store), loadTitles(ctx.store)]);
    return json(catalogView(catalog, session, shared, titles, ctx.placeholder));
  } catch {
    return fail(503, "Katalog gerade nicht erreichbar.");
  }
}

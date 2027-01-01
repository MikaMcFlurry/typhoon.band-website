import { catalogFor, entryInfo, findEntry, isShared } from "@/lib/mixing/catalog";
import { fail, json } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Info / method notes and measured loudness of one version (sanitised:
// links, paths and id-like tokens removed before they are stored or sent).
export async function GET(req: Request, { params }: { params: Promise<{ entryId: string }> }) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const { entryId } = await params;
  try {
    const catalog = await catalogFor(ctx.store, session.role);
    const loc = catalog ? findEntry(catalog, entryId) : null;
    if (!loc || (session.role !== "admin" && !(await isShared(ctx.store, loc.entry)))) return fail(404, "Nicht gefunden.");
    return json(await entryInfo(ctx.store, ctx.source, loc.entry));
  } catch {
    return fail(503, "Info gerade nicht erreichbar.");
  }
}

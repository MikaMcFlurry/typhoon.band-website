import { loadCatalog, setTitle } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: set or clear the display title of a song ({ songId, title }).
// Titles are never guessed; without one the folder name is shown.
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 1024);
  if (!body || typeof body.songId !== "string" || !isOpaqueId(body.songId)) return fail(400, "Ungültige Anfrage.");
  const raw = typeof body.title === "string" ? body.title.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
  if (raw.length > 80) return fail(400, "Höchstens 80 Zeichen.");
  try {
    const catalog = await loadCatalog(ctx.store, 0);
    if (!catalog?.songs.some((s) => s.id === body.songId)) return fail(404, "Nicht gefunden.");
    await setTitle(ctx.store, body.songId, raw || null);
    return json({ ok: true, title: raw });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

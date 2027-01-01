import { catalogFor, findEntry, isShared, liveShares, shareDocs } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { addNote, addRating, cleanNoteInput, loadSongEvents, viewNotes, viewRatings } from "@/lib/mixing/feedback";
import { clientIp, fail, json, readBody } from "@/lib/mixing/http";
import { feedbackWriteAllowed } from "@/lib/mixing/access";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Notes and ratings of one song. Band members only see and write feedback
// for versions that are shared right now; they never see note statuses.
export async function GET(req: Request) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const songId = new URL(req.url).searchParams.get("song") ?? "";
  if (!isOpaqueId(songId)) return fail(400, "Ungültige Anfrage.");
  try {
    const catalog = await catalogFor(ctx.store, session.role);
    const song = catalog?.songs.find((s) => s.id === songId);
    if (!song) return fail(404, "Nicht gefunden.");
    const ids = new Set(song.takes.flatMap((t) => t.entries.map((e) => e.id)));
    let visible = (id: string) => ids.has(id);
    if (session.role !== "admin") {
      const { live } = liveShares(catalog, await shareDocs(ctx.store));
      if (![...ids].some((id) => live.has(id))) return fail(404, "Nicht gefunden.");
      visible = (id: string) => ids.has(id) && live.has(id);
    }
    const events = await loadSongEvents(ctx.store, songId);
    return json({ notes: viewNotes(events, session, visible), ratings: viewRatings(events, session, visible) });
  } catch {
    return fail(503, "Feedback gerade nicht erreichbar.");
  }
}

// { entryId, kind: "note", text, pos?, cat?, mode? } | { entryId, kind: "rating", value }
export async function POST(req: Request) {
  const g = await guard(req, { mutation: true });
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const body = await readBody(req);
  if (!body || typeof body.entryId !== "string") return fail(400, "Ungültige Anfrage.");
  try {
    if (!(await feedbackWriteAllowed(ctx.store, session.hash, clientIp(req)))) return fail(429, "Bitte kurz warten.", { "Retry-After": "60" });
    const catalog = await catalogFor(ctx.store, session.role);
    const loc = catalog ? findEntry(catalog, body.entryId) : null;
    if (!loc || (session.role !== "admin" && !(await isShared(ctx.store, loc.entry)))) return fail(404, "Nicht gefunden.");
    if (body.kind === "note") {
      const input = cleanNoteInput(body);
      if (typeof input === "string") return fail(400, input);
      const ev = await addNote(ctx.store, session, loc.song.id, loc.entry.id, input);
      return json({ ok: true, id: ev.id }, 201);
    }
    if (body.kind === "rating") {
      const value = Number(body.value);
      if (!Number.isInteger(value) || value < 1 || value > 5) return fail(400, "Bewertung 1 bis 5.");
      await addRating(ctx.store, session, loc.song.id, loc.entry.id, value);
      return json({ ok: true }, 201);
    }
    return fail(400, "Ungültige Anfrage.");
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

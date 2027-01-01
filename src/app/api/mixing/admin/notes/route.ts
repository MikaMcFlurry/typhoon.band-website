import { loadCatalog } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { addStatus, findNote, loadSongEvents, viewNotes } from "@/lib/mixing/feedback";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";
import { NOTE_STATUSES, type ClientNote, type NoteStatus } from "@/lib/mixing/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Admin only: every note of every song with its review status.
export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  try {
    const catalog = await loadCatalog(ctx.store, 0);
    const perSong = await Promise.all((catalog?.songs ?? []).map((song) => loadSongEvents(ctx.store, song.id)));
    const notes: ClientNote[] = perSong.flatMap((events) => viewNotes(events, session, () => true));
    return json({ notes: notes.sort((a, b) => b.at - a.at) });
  } catch {
    return fail(503, "Notizen gerade nicht erreichbar.");
  }
}

// Admin only: { songId, noteId, status } — status is stored as a new event;
// nothing else happens (no message, no automatic change).
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const body = await readBody(req, 1024);
  if (
    !body ||
    typeof body.songId !== "string" ||
    !isOpaqueId(body.songId) ||
    typeof body.noteId !== "string" ||
    !(NOTE_STATUSES as readonly string[]).includes(String(body.status))
  ) {
    return fail(400, "Ungültige Anfrage.");
  }
  try {
    const events = await loadSongEvents(ctx.store, body.songId);
    const note = findNote(events, body.noteId);
    if (!note) return fail(404, "Nicht gefunden.");
    const ev = await addStatus(ctx.store, session, note, body.status as NoteStatus);
    return json({ ok: true, status: ev.status, statusAt: ev.at });
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

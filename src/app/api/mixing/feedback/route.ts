import { catalogFor, findEntry, isShared, isStemsShared, liveShares, shareDocs, stemsSig } from "@/lib/mixing/catalog";
import { isOpaqueId } from "@/lib/mixing/crypto";
import { addNote, addRating, cleanNoteInput, loadSongEvents, viewNotes, viewRatings } from "@/lib/mixing/feedback";
import { clientIp, fail, json, readBody } from "@/lib/mixing/http";
import { feedbackWriteAllowed } from "@/lib/mixing/access";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_SONGS = 16;
const SONGS_AT_ONCE = 4;

// Notes and ratings of one or more stored songs ("song=<id>,<id>": a song of
// the song order gathers several). Band members only see and write feedback
// for versions that are shared right now; they never see note statuses.
export async function GET(req: Request) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const ids = [...new Set((new URL(req.url).searchParams.get("song") ?? "").split(","))];
  if (!ids.length || ids.length > MAX_SONGS || !ids.every(isOpaqueId)) return fail(400, "Ungültige Anfrage.");
  try {
    const catalog = await catalogFor(ctx.store, session.role);
    let songs = ids.map((id) => catalog?.songs.find((s) => s.id === id)).filter((s) => s !== undefined);
    if (!songs.length) return fail(404, "Nicht gefunden.");
    const byId = new Map(songs.flatMap((song) => song.takes.flatMap((t) => t.entries.map((e) => [e.id, e] as const))));
    let visible = (id: string) => byId.has(id);
    let stemsVisible: (id: string, rev: string | undefined) => boolean = () => true;
    if (session.role !== "admin") {
      const { live, stems } = liveShares(catalog, await shareDocs(ctx.store));
      // Only the logs of songs with a version shared right now are read.
      songs = songs.filter((s) => s.takes.some((t) => t.entries.some((e) => live.has(e.id))));
      if (!songs.length) return fail(404, "Nicht gefunden.");
      visible = (id: string) => byId.has(id) && live.has(id);
      // Notes on the stems: only while exactly those stems are shared.
      stemsVisible = (id: string, rev: string | undefined) => {
        const entry = byId.get(id);
        return !!entry && !!rev && stems.has(id) && stemsSig(entry) === rev;
      };
    }
    // Each song's log in its own order; an entry's events are all in one log.
    // A few logs at a time (each reads up to 12 files at once), so one
    // request never starts more than SONGS_AT_ONCE × 12 store reads.
    const logs: Awaited<ReturnType<typeof loadSongEvents>>[] = [];
    for (let i = 0; i < songs.length; i += SONGS_AT_ONCE) {
      logs.push(...(await Promise.all(songs.slice(i, i + SONGS_AT_ONCE).map((s) => loadSongEvents(ctx.store, s.id)))));
    }
    const events = logs.flat();
    return json({ notes: viewNotes(events, session, visible, stemsVisible), ratings: viewRatings(events, session, visible) });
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
      // A note on the stems needs stems the writer may hear right now; it
      // keeps their fingerprint (who may read it later depends on it).
      let stemsRev: string | undefined;
      if (input.mode === "stems") {
        const rev = stemsSig(loc.entry);
        if (!rev || (session.role !== "admin" && !(await isStemsShared(ctx.store, loc.entry)))) return fail(404, "Nicht gefunden.");
        stemsRev = rev;
      }
      const ev = await addNote(ctx.store, session, loc.song.id, loc.entry.id, input, stemsRev);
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

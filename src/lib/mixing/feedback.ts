import { isOpaqueId, token } from "./crypto.ts";
import { markAt } from "./marks.ts";
import { arrange, type SongOrder } from "./order.ts";
import { isComparisonTake, recTake } from "./recname.ts";
import { getJSON, putJSON, type Store } from "./store.ts";
import {
  NOTE_CATEGORIES,
  NOTE_STATUSES,
  type Catalog,
  type ClientNote,
  type ClientRatings,
  type FeedbackEvent,
  type NoteEvent,
  type NoteMode,
  type NoteStatus,
  type RatingEvent,
  type Session,
  type StatusEvent,
  type TimeMark,
} from "./types.ts";

// Feedback is an append-only log of small immutable files per song,
// "fb/<songId>/<seq>.json". Ratings and note statuses are events too
// (latest wins), so concurrent writers never overwrite each other.
//
// `seq` is the event's place in the log. A writer takes the next free number
// (highest listed + 1) with a create-only write and, if another writer was
// faster, reads the list again and takes the next one. Numbers therefore stay
// gap-free, and an event that is stored later always gets the higher number,
// on every server instance and regardless of clocks. `at` is display only.
//
// Immutable files are cached per server instance and store after first read
// (the file names repeat from store to store, so never across stores).

const caches = new WeakMap<Store, Map<string, FeedbackEvent>>();
const SEEN_MAX = 50000;

function cacheOf(store: Store) {
  let seen = caches.get(store);
  if (!seen) {
    seen = new Map();
    caches.set(store, seen);
  }
  return seen;
}
const EVENT_FILE = /^(\d{10})\.json$/;
// A try fails only when another event was stored in between, so this bounds
// the wait under heavy parallel writing without ever looping forever.
const SEQ_TRIES = 100;

async function eventNames(store: Store, songId: string) {
  return (await store.list(`fb/${songId}`)).filter((e) => !e.dir && EVENT_FILE.test(e.name)).map((e) => e.name);
}

const seqOf = (name: string) => Number(name.slice(0, 10));
const fileOf = (seq: number) => `${String(seq).padStart(10, "0")}.json`;

export async function loadSongEvents(store: Store, songId: string): Promise<FeedbackEvent[]> {
  if (!isOpaqueId(songId)) return [];
  const prefix = `fb/${songId}`;
  const names = await eventNames(store, songId);
  // Collected per call: the shared cache may be cleared at any moment
  // (size cap) without dropping events from this answer.
  const seen = cacheOf(store);
  const found = new Map<string, FeedbackEvent>();
  const missing: string[] = [];
  for (const n of names) {
    const hit = seen.get(prefix + "/" + n);
    if (hit) found.set(n, hit);
    else missing.push(n);
  }
  for (let i = 0; i < missing.length; i += 12) {
    await Promise.all(
      missing.slice(i, i + 12).map(async (n) => {
        const ev = await getJSON<FeedbackEvent>(store, prefix + "/" + n);
        if (!ev || !validEvent(ev, songId)) return;
        const read = { ...ev, seq: seqOf(n) };
        found.set(n, read);
        remember(store, prefix + "/" + n, read);
      }),
    );
  }
  return [...found.values()].sort((a, b) => a.seq - b.seq);
}

function validEvent(ev: FeedbackEvent, songId: string) {
  if (!ev || typeof ev !== "object" || ev.songId !== songId || !isOpaqueId(ev.entryId) || typeof ev.at !== "number") return false;
  if (ev.t === "note") return typeof ev.text === "string";
  if (ev.t === "rating") return Number.isInteger(ev.value) && ev.value >= 1 && ev.value <= 5;
  if (ev.t === "status") return (NOTE_STATUSES as readonly string[]).includes(ev.status) && typeof ev.noteId === "string";
  return false;
}

async function append<T extends FeedbackEvent>(store: Store, ev: T): Promise<T> {
  for (let i = 0; i < SEQ_TRIES; i++) {
    const names = await eventNames(store, ev.songId);
    const seq = names.reduce((max, n) => Math.max(max, seqOf(n)), 0) + 1;
    const stored = { ...ev, seq, at: Date.now() };
    const key = `fb/${ev.songId}/${fileOf(seq)}`;
    if (await putJSON(store, key, stored, { ifAbsent: true })) {
      remember(store, key, stored);
      return stored;
    }
  }
  throw new Error("feedback log busy");
}

function remember(store: Store, key: string, ev: FeedbackEvent) {
  const seen = cacheOf(store);
  if (seen.size >= SEEN_MAX) seen.clear();
  seen.set(key, ev);
}

function base(session: Session, songId: string, entryId: string) {
  return {
    id: token(9),
    songId,
    entryId,
    seq: 0,
    at: 0,
    by: session.role === "admin" ? "Mika (Admin)" : session.name,
    byRole: session.role,
    byKey: session.role === "admin" ? "admin" : session.nameKey,
  };
}

export function cleanNoteInput(body: Record<string, unknown>): { text: string; pos: number | null; cat: string | null; mode: NoteMode } | string {
  const text = typeof body.text === "string" ? body.text.normalize("NFC").replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim() : "";
  if (text.length < 2) return "Bitte etwas schreiben.";
  if (text.length > 1500) return "Höchstens 1500 Zeichen.";
  let pos: number | null = null;
  if (body.pos !== null && body.pos !== undefined) {
    const p = Number(body.pos);
    if (!Number.isFinite(p) || p < 0 || p > 3 * 3600) return "Ungültige Zeitstelle.";
    pos = Math.round(p * 10) / 10;
  }
  let cat: string | null = null;
  if (body.cat !== null && body.cat !== undefined && body.cat !== "") {
    if (!(NOTE_CATEGORIES as readonly string[]).includes(String(body.cat))) return "Unbekannte Kategorie.";
    cat = String(body.cat);
  }
  const mode = body.mode === "matched" || body.mode === "original" || body.mode === "stems" ? body.mode : null;
  return { text, pos, cat, mode };
}

export async function addNote(
  store: Store,
  session: Session,
  songId: string,
  entryId: string,
  input: Exclude<ReturnType<typeof cleanNoteInput>, string>,
  stemsRev?: string,
) {
  const ev: NoteEvent = { ...base(session, songId, entryId), t: "note", ...input };
  if (input.mode === "stems" && stemsRev) ev.stemsRev = stemsRev;
  return append(store, ev);
}

export async function addRating(store: Store, session: Session, songId: string, entryId: string, value: number) {
  const ev: RatingEvent = { ...base(session, songId, entryId), t: "rating", value };
  return append(store, ev);
}

export async function addStatus(store: Store, session: Session, note: NoteEvent, status: NoteStatus) {
  const ev: StatusEvent = { ...base(session, note.songId, note.entryId), t: "status", noteId: note.id, status };
  return append(store, ev);
}

export function statusMap(events: FeedbackEvent[]) {
  const out = new Map<string, { status: NoteStatus; at: number }>();
  for (const ev of events) if (ev.t === "status") out.set(ev.noteId, { status: ev.status, at: ev.at });
  return out;
}

/**
 * Notes as a client may see them. Band members only get band notes of
 * entries that are shared right now; Mika's own notes and the admin status
 * stay admin-only. A note written on the stems (it may name the tracks)
 * reaches band members only while exactly those stems are shared
 * (`stemsVisible` with the stems fingerprint stored on the note).
 */
export function viewNotes(
  events: FeedbackEvent[],
  session: Session,
  visible: (entryId: string) => boolean,
  stemsVisible: (entryId: string, rev: string | undefined) => boolean = () => false,
): ClientNote[] {
  const statuses = statusMap(events);
  const out: ClientNote[] = [];
  for (const ev of events) {
    if (ev.t !== "note" || !visible(ev.entryId)) continue;
    if (session.role !== "admin" && ev.byRole === "admin") continue;
    if (session.role !== "admin" && ev.mode === "stems" && !stemsVisible(ev.entryId, ev.stemsRev)) continue;
    const note: ClientNote = {
      id: ev.id,
      songId: ev.songId,
      entryId: ev.entryId,
      at: ev.at,
      by: ev.by,
      byRole: ev.byRole,
      text: ev.text,
      pos: ev.pos,
      cat: ev.cat,
      mode: ev.mode,
      mine: session.role === "admin" ? ev.byRole === "admin" : ev.byKey === session.nameKey && ev.byRole === "band",
    };
    if (session.role === "admin") {
      const st = statuses.get(ev.id);
      note.status = st?.status ?? "offen";
      note.statusAt = st?.at ?? null;
    }
    out.push(note);
  }
  return out.sort((a, b) => b.at - a.at);
}

export function viewRatings(events: FeedbackEvent[], session: Session, visible: (entryId: string) => boolean): ClientRatings {
  const latest = new Map<string, RatingEvent>();
  for (const ev of events) {
    if (ev.t !== "rating" || !visible(ev.entryId)) continue;
    // The band's average never includes (and so never reveals) Mika's rating.
    if (session.role !== "admin" && ev.byRole === "admin") continue;
    latest.set(ev.entryId + "|" + ev.byKey, ev);
  }
  const out: ClientRatings = {};
  const myKey = session.role === "admin" ? "admin" : session.nameKey;
  for (const ev of latest.values()) {
    const r = (out[ev.entryId] ??= { avg: 0, count: 0, mine: null, ...(session.role === "admin" ? { all: [] } : {}) });
    r.avg = (r.avg * r.count + ev.value) / (r.count + 1);
    r.count += 1;
    if (ev.byKey === myKey) r.mine = ev.value;
    r.all?.push({ by: ev.by, value: ev.value, at: ev.at });
  }
  for (const r of Object.values(out)) r.avg = Math.round(r.avg * 10) / 10;
  return out;
}

export function findNote(events: FeedbackEvent[], noteId: string): NoteEvent | null {
  return (events.find((e) => e.t === "note" && e.id === noteId) as NoteEvent | undefined) ?? null;
}

// ── Export of accepted change requests ───────────────────────────────────
export type ExportRow = {
  song: string;
  take: string;
  version: string;
  time: string;
  category: string;
  text: string;
  by: string;
  date: string;
};

export function fmtTime(sec: number | null) {
  if (sec === null || sec === undefined) return "allgemein";
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const dateFmt = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });

export function acceptedRows(
  catalog: Catalog,
  titles: Record<string, string>,
  eventsBySong: Map<string, FeedbackEvent[]>,
  order: SongOrder | null = null,
): ExportRow[] {
  // Where each version is shown: under its song of the song order (with the
  // recording), or under its stored song.
  const place = new Map<string, { song: string; code: string; take: string; version: string; num: number; marks?: TimeMark[] }>();
  for (const song of arrange(catalog, order)) {
    const name = `${song.code} – ${song.ordered ? song.title : (titles[song.id] ?? song.label)}`;
    for (const { take, rec } of song.takes) {
      // A Hörvergleich's own label already says so ("Hörvergleich · Aufnahme 29.12.").
      const kind =
        take.kind === "production"
          ? `Produktionsmix · ${take.label}`
          : isComparisonTake(take)
            ? take.label
            : take.kind === "hoermix"
              ? `Hörmix · ${take.label}`
              : take.code
                ? `Take ${take.code}`
                : "";
      // Under a recording: what the take holds, never the recording twice (the same words as the panel).
      const inRec = rec
        ? recTake(
            take,
            rec.label,
            song.takes.filter((x) => x.rec?.key === rec.key).map((x) => x.take),
          )
        : null;
      const takeName = rec && inRec ? [`Aufnahme ${rec.label}`, inRec.kind, inRec.sub].filter(Boolean).join(" · ") : kind;
      for (const e of take.entries)
        place.set(e.id, { song: name, code: song.code, take: takeName, version: `${e.code} – ${e.label}`, num: e.num ?? 999, marks: e.marks });
    }
  }
  const rows: (ExportRow & { sort: string })[] = [];
  for (const song of catalog.songs) {
    const events = eventsBySong.get(song.id) ?? [];
    const statuses = statusMap(events);
    for (const ev of events) {
      if (ev.t !== "note" || statuses.get(ev.id)?.status !== "akzeptiert") continue;
      const found = place.get(ev.entryId);
      if (!found) continue;
      // In a comparison the time also says which version was playing ("0:31 · 09").
      const mark = markAt(found.marks, ev.pos);
      rows.push({
        song: found.song,
        take: found.take,
        version: found.version,
        time: mark ? `${fmtTime(ev.pos)} · ${mark.label}` : fmtTime(ev.pos),
        category: ev.cat ?? "",
        text: ev.text,
        by: ev.by,
        date: dateFmt.format(ev.at),
        sort: `${found.code}|${found.take}|${String(found.num).padStart(3, "0")}|${String(Math.round((ev.pos ?? -1) * 10) + 10).padStart(7, "0")}|${ev.at}`,
      });
    }
  }
  return rows
    .sort((a, b) => a.sort.localeCompare(b.sort))
    .map((r) => ({ song: r.song, take: r.take, version: r.version, time: r.time, category: r.category, text: r.text, by: r.by, date: r.date }));
}

// Cell text stays literal: backslashes, pipes, brackets and "<" are escaped,
// so a note can neither leave its cell nor become a link, image or HTML.
function mdCell(s: string) {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/[|[\]]/g, (c) => "\\" + c)
    .replace(/</g, "&lt;")
    .replace(/\n+/g, " <br> ");
}

export function toMarkdown(rows: ExportRow[], stamp: string) {
  const head = `# Typhoon – akzeptierte Änderungswünsche für die nächste Mix-Version\n\nStand: ${stamp}. Enthält nur Notizen mit Status „akzeptiert“. Wortlaut unverändert.\n\n`;
  if (!rows.length) return head + "_Keine akzeptierten Notizen._\n";
  const lines = ["| Song | Take | Version | Zeit | Kategorie | Wortlaut | Name | Datum |", "|---|---|---|---|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${[r.song, r.take, r.version, r.time, r.category, r.text, r.by, r.date].map(mdCell).join(" | ")} |`);
  return head + lines.join("\n") + "\n";
}

function csvCell(s: string) {
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(rows: ExportRow[]) {
  const head = ["Song", "Take", "Version", "Zeit", "Kategorie", "Wortlaut", "Name", "Datum"];
  return "\ufeff" + [head, ...rows.map((r) => [r.song, r.take, r.version, r.time, r.category, r.text, r.by, r.date])].map((row) => row.map(csvCell).join(";")).join("\r\n") + "\r\n";
}

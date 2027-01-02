"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientEntry, ClientFile, ClientNote, ClientRatings, ClientSong, ClientTake, NoteMode, NoteStatus, Role } from "@/lib/mixing/types";
import { NOTE_CATEGORIES } from "@/lib/mixing/types";
import { markAt } from "@/lib/mixing/marks";
import { isComparisonTake, recTake } from "@/lib/mixing/recname";
import { fmtClock, fmtDate, getJson, send, timeoutSignal } from "./api";
import HoermixDownload from "./HoermixDownload";
import StemPanel from "./stems/StemPanel";
import { preloadEngine, useStems } from "./stems/useStems";

type Mode = "matched" | "original";
type Playback = "stereo" | "stems";

/** Where the admin wants the player to start (from the notes overview). */
export type PlayerFocus = { songId: string; entryId: string; pos: number | null };

// The band's stereo playback asks the server on its own (see the effect).
const STEREO_CHECK_MS = 12_000;
const CHECK_TIMEOUT_MS = 8_000;
const STEREO_OFFLINE_MS = 90_000;
/** Stored songs per feedback request (the server's limit). */
const FEEDBACK_SONGS = 16;
const OFFLINE_MSG = "Keine Verbindung – Wiedergabe angehalten.";
const GONE_MSG = "Diese Fassung ist nicht mehr freigegeben.";
const CHANGED_MSG = "Diese Fassung wurde geändert oder neu freigegeben – Wiedergabe angehalten.";
/** Asks MixApp to read the catalog again now (a version changed or is gone). */
const catalogStale = () => window.dispatchEvent(new Event("mix:stale"));

const KIND_LABEL: Record<ClientEntry["kind"], string | null> = {
  version: "Mix-Version",
  candidate: "T3-Kandidat",
  production: "Produktionsmix",
  hoermix: "Hörmix",
  // The code already says what these are.
  comparison: null,
  loose: null,
};

const STATUS_LABEL: Record<NoteStatus, string> = {
  offen: "Offen",
  akzeptiert: "Akzeptiert",
  abgelehnt: "Abgelehnt",
  erledigt: "Erledigt",
};

type ShareResult = { shared: Record<string, number>; changed: string[]; stems: Record<string, number>; stemsChanged: string[] };

/**
 * takeShort: a Hörmix group's take or part ("Take 1"), to tell two groups apart.
 * rec: in a song of the song order, the recording ("29.12. · Take A").
 */
type Located = { entry: ClientEntry; takeId: string; takeCode: string | null; takeLabel: string; production: boolean; takeShort: string | null; rec: string | null };

/** A file label without the version code it starts with ("V1 ohne Orgel · gleich laut" → "gleich laut"). */
const withoutCode = (label: string, code: string) => (label.startsWith(`${code} · `) ? label.slice(code.length + 3) : label);

const playable = (e: ClientEntry) => !!(e.main || e.compare);

function pickDefault(entries: ClientEntry[]): ClientEntry | undefined {
  return entries.find((e) => e.newest && playable(e)) ?? entries.find((e) => e.current && playable(e)) ?? [...entries].reverse().find((e) => e.kind === "version" && playable(e)) ?? entries[0];
}

/** Which file plays for an entry in a mode (or an explicitly chosen extra). */
function fileFor(entry: ClientEntry | undefined, mode: Mode, extraId: string | null): { file: ClientFile | null; fallback: boolean } {
  if (!entry) return { file: null, fallback: false };
  if (extraId) {
    const extra = entry.extras.find((f) => f.id === extraId);
    if (extra) return { file: extra, fallback: false };
  }
  if (mode === "matched") return entry.compare ? { file: entry.compare, fallback: false } : { file: entry.main, fallback: !!entry.main };
  return entry.main ? { file: entry.main, fallback: false } : { file: entry.compare, fallback: !!entry.compare };
}

export default function SongPanel({
  song,
  role,
  focus,
  placeholder = false,
  onShared,
  onTitle,
}: {
  song: ClientSong;
  role: Role;
  focus?: PlayerFocus | null;
  /** Test mode: enables the multitrack test hooks. */
  placeholder?: boolean;
  onShared: (shared: Record<string, number>, changed: string[], stems?: Record<string, number>, stemsChanged?: string[]) => void;
  onTitle: (songId: string, title: string) => void;
}) {
  const admin = role === "admin";
  const all = useMemo<Located[]>(
    () =>
      song.takes.flatMap((t) => {
        // In a song of the song order the recording says where a take belongs ("Aufnahme 29.12. · Teil A");
        // two earlier takes of one recording also name their take.
        const rec = t.rec ? `Aufnahme ${t.rec.label}` : null;
        const own = t.rec && !t.kind ? recTake(t, t.rec.label, song.takes.filter((o) => o.rec?.key === t.rec?.key)).sub : null;
        const where = t.rec?.label ?? null;
        return t.entries.map(
          (entry): Located =>
            t.kind === "production"
              ? { entry, takeId: t.id, takeCode: null, takeLabel: rec ?? t.label, production: true, takeShort: t.rec?.label ?? null, rec: where }
              : t.kind === "hoermix"
                ? { entry, takeId: t.id, takeCode: null, takeLabel: rec ?? t.label, production: false, takeShort: t.rec?.label ?? (t.code || t.label), rec: where }
                : {
                    entry,
                    takeId: t.id,
                    takeCode: t.code && t.code !== "A/B" && (!t.rec || own) ? t.code : null,
                    takeLabel: rec ? [rec, own].filter(Boolean).join(" · ") : t.code && t.code !== "A/B" ? `Take ${t.code}` : "",
                    production: false,
                    takeShort: t.rec?.label ?? null,
                    rec: where,
                  },
        );
      }),
    [song],
  );
  // The stored songs whose notes this panel shows (one, or several for a song of the song order).
  const songIds = useMemo(() => [...new Set(song.takes.map((t) => t.songId))].join(","), [song]);
  // The recordings of a song of the song order, in order, each with its takes;
  // recordings of the same day under one day ("29.12." with Take A and Take B).
  const recs = useMemo(() => {
    if (!song.ordered) return null;
    const out: { key: string; label: string; takes: ClientTake[] }[] = [];
    for (const t of song.takes) {
      const key = t.rec?.key ?? "";
      const at = out.find((r) => r.key === key);
      if (at) at.takes.push(t);
      else out.push({ key, label: t.rec?.label ?? "", takes: [t] });
    }
    return out;
  }, [song]);
  const days = useMemo(() => {
    const out: { day: string; parts: { key: string; part: string; label: string; takes: ClientTake[] }[] }[] = [];
    for (const r of recs ?? []) {
      const [day, ...rest] = r.label.split(" · ");
      const part = { key: r.key, part: rest.join(" · "), label: r.label, takes: r.takes };
      const at = out.find((d) => d.day === day);
      if (at) at.parts.push(part);
      else out.push({ day, parts: [part] });
    }
    return out;
  }, [recs]);
  // More than one recording: versions are named with their recording.
  const manyRecs = (recs?.length ?? 0) > 1;
  /** A version as the notes and headings name it: with its take and recording where the song has several. */
  const nameOf = (x: Located) => [song.ordered && x.takeCode ? `Take ${x.takeCode}` : null, x.entry.code, manyRecs ? x.rec : null].filter(Boolean).join(" · ");
  const focusLoc = focus && focus.songId === song.id ? all.find((x) => x.entry.id === focus.entryId) : undefined;
  // The newest Hörmix opens first, then the production mix, then the current
  // version; the earlier versions stay one tap away. A song of the song order
  // opens on its latest recording with a day (the recordings run oldest
  // first, those without a day last) and picks within it.
  const hasProduction = song.takes.some((t) => t.kind === "production" || t.kind === "hoermix");
  const latestRec = recs?.length ? ([...recs].reverse().find((r) => !r.label.startsWith("ohne Datum")) ?? recs[recs.length - 1]) : null;
  const openIn = latestRec ? latestRec.takes : song.takes;
  // Within a recording the newest Hörmix is its last one; other songs as before.
  const lookIn = latestRec ? [...openIn].reverse() : openIn;
  const firstTake =
    lookIn.find((t) => t.kind === "hoermix" && t.entries.some((e) => e.newest)) ??
    lookIn.find((t) => t.kind === "production") ??
    openIn.find((t) => t.entries.some((e) => e.current)) ??
    openIn[0];
  const [takeId, setTakeId] = useState(() => focusLoc?.takeId ?? firstTake.id);
  const [entryId, setEntryId] = useState(() => focusLoc?.entry.id ?? pickDefault(firstTake.entries)?.id ?? "");
  const [prevId, setPrevId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("matched");
  const [extraId, setExtraId] = useState<string | null>(null);

  const take = song.takes.find((t) => t.id === takeId) ?? song.takes[0];
  const loc = all.find((x) => x.entry.id === entryId) ?? all[0];
  const entry = loc?.entry;
  const prev = prevId ? all.find((x) => x.entry.id === prevId) : undefined;
  const { file, fallback } = fileFor(entry, mode, extraId);
  const canAB = all.filter((x) => playable(x.entry)).length >= 2;

  // ── Audio element ──────────────────────────────────────────────────────
  const rootRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  // What the audio element holds: file id and the release of its version
  // ("id#gen"). The same file under a new release (new import, or for a band
  // member hidden and shared again) counts as another source.
  const loaded = useRef<string | null>(null);
  const fileKeys = useMemo(() => {
    const m = new Map<string, string>();
    for (const x of all) for (const f of [x.entry.main, x.entry.compare, ...x.entry.extras]) if (f) m.set(f.id, `${f.id}#${x.entry.gen}`);
    return m;
  }, [all]);
  const fileKeysRef = useRef(fileKeys);
  fileKeysRef.current = fileKeys;
  const pendingSeek = useRef<number | null>(null);
  const stereoBtn = useRef<HTMLButtonElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  // A stop that emptied the player keeps its reason until the listener starts
  // again or loads something else, whatever catalog reads come in between
  // (also a late answer that still shows the state before the stop).
  const stopKept = useRef(false);

  // ── Tracks ("Spuren"): the multitrack player of this version ───────────
  const [playback, setPlayback] = useState<Playback>("stereo");
  const st = useStems(entry?.id, entry?.stems, { debug: placeholder });
  const stemsOn = playback === "stems" && !!entry?.stems;
  // Stems withdrawn while they were chosen: back to stereo.
  const hasStems = !!entry?.stems;
  useEffect(() => {
    if (!hasStems && playback === "stems") setPlayback("stereo");
  }, [hasStems, playback]);
  // A failed track view may rest on an old state of the version: read the
  // catalog again now, so a changed or withdrawn version closes the player
  // (see useStems) instead of failing again on "Erneut versuchen".
  const stemsFailed = st.snap?.phase === "error";
  useEffect(() => {
    if (stemsFailed) catalogStale();
  }, [stemsFailed]);

  /** Load a file; keeps the position and the play state (A/B switching). */
  const load = useCallback((fileId: string | null, opts: { keep?: boolean; at?: number; autoplay?: boolean; keepError?: boolean } = {}) => {
    const a = audioRef.current;
    if (!a) return;
    if (!opts.keepError) {
      setAudioError(null);
      stopKept.current = false;
    }
    if (!fileId) {
      a.pause();
      a.removeAttribute("src");
      a.load();
      loaded.current = null;
      setDuration(0);
      setTime(0);
      return;
    }
    const wasPlaying = !a.paused && !a.ended;
    const t = opts.at ?? (opts.keep ? a.currentTime : 0);
    const key = fileKeysRef.current.get(fileId) ?? fileId;
    if (loaded.current === key) {
      if (opts.at !== undefined) {
        a.currentTime = opts.at;
        pendingSeek.current = a.readyState < 1 ? opts.at : null;
        setTime(opts.at);
      }
      if (opts.autoplay && a.paused) a.play().catch(() => undefined);
      return;
    }
    loaded.current = key;
    pendingSeek.current = t > 0.05 ? t : null;
    const url = `/api/mixing/audio/${fileId}`;
    a.src = t > 0.05 ? `${url}#t=${t.toFixed(2)}` : url;
    setTime(t);
    // play() inside the tap handler keeps iOS happy.
    if (wasPlaying || opts.autoplay) a.play().catch(() => undefined);
  }, []);

  // Initial file (no autoplay); from the notes overview at the note's position.
  useEffect(() => {
    load(file?.id ?? null, focusLoc && focus?.pos ? { at: focus.pos } : {});
    // On a phone an opened song of the song order moves to the top, so its
    // recordings are not below the fold or under the player (no animation,
    // a single jump); without an order the list behaves as before.
    if (focusLoc || (song.ordered && window.matchMedia("(max-width: 640px)").matches))
      rootRef.current?.closest("li")?.scrollIntoView({ block: "start", behavior: "instant" });
    const a = audioRef.current;
    return () => {
      a?.pause();
    };
    // Only on mount: later switches happen in the tap handlers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The chosen version was withdrawn, or its files or its release changed
  // (catalog refresh; the file id can stay the same): the stereo player must
  // never go on with a source that is no longer the chosen one, nor play it
  // under another version's name. Stop and load what is chosen now, from the
  // start, without playing. While the tracks play, the stereo element waits
  // paused; a source no listed release has any more is dropped there too, so
  // going back to stereo (or to that version later) loads it fresh.
  const fileId = file?.id ?? null;
  const wantKey = fileId ? (fileKeys.get(fileId) ?? fileId) : null;
  const shownId = entry?.id;
  const shownTake = loc?.takeId;
  useEffect(() => {
    if (stemsOn) {
      const held = loaded.current;
      if (held && ![...fileKeys.values()].includes(held)) load(null);
      return;
    }
    if (loaded.current === wantKey) return;
    audioRef.current?.pause();
    setPlaying(false);
    // After a stop that emptied the player, its reason stays until the next start.
    load(fileId, { keepError: stopKept.current });
    if (shownId && shownId !== entryId) {
      setEntryId(shownId);
      if (shownTake) setTakeId(shownTake);
    }
  }, [wantKey, fileId, fileKeys, stemsOn, shownId, shownTake, entryId, load]);

  // A band member's stereo playback asks the server itself, independent of
  // the catalog reads and also in a hidden tab, where a fully buffered file
  // would otherwise play on: at every start and then every 12 s it asks for
  // the first byte of the file (8 s time limit). The answer names the
  // version's release (X-Mix-Entry-Gen); any other value than the one the
  // file was loaded under (new import, hide and re-share), or a refusal,
  // stops the player and empties it. The last confirmed answer is kept per
  // loaded source across pauses: without any answer for 90 s it pauses, and
  // a new start after that owes an answer within the time limit. A start that
  // still owes one (paused before it came) stops the next start at once; its
  // check runs on, and an answer lets the start after that play.
  // Answers count for the source they were asked about. A yes counts only when
  // no newer answer for it came first, and from when it was asked. A refusal,
  // another release or a sign-out counts whenever it comes, even after a newer
  // yes: the server may check requests in any order, and a refused source never
  // becomes valid again (a new share is a new release). Answers count also
  // after a pause or a forced stop: a yes then lets the next start play, a
  // refusal or another release still empties the player.
  const stereoOk = useRef<{ key: string | null; at: number; owed: boolean; seen: number }>({ key: null, at: 0, owed: false, seen: 0 });
  const stereoAsk = useRef(0);
  useEffect(() => {
    if (admin || stemsOn || !playing || !fileId) return;
    let over = false;
    let busy = false;
    const halt = (msg: string, drop: boolean) => {
      over = true;
      audioRef.current?.pause();
      setPlaying(false);
      if (drop) {
        load(null);
        stopKept.current = true;
        // The next Play needs the new state of this version, not the one held here.
        catalogStale();
      }
      setAudioError(msg);
    };
    const check = async (start: boolean) => {
      const held = loaded.current;
      if (busy || over || !held || !held.startsWith(`${fileId}#`)) return;
      if (stereoOk.current.key !== held) stereoOk.current = { key: held, at: Date.now(), owed: false, seen: 0 };
      if (start && Date.now() - stereoOk.current.at > STEREO_OFFLINE_MS) {
        if (stereoOk.current.owed) halt(OFFLINE_MSG, false);
        stereoOk.current.owed = true;
      }
      busy = true;
      const n = ++stereoAsk.current;
      const asked = Date.now();
      try {
        const res = await fetch(`/api/mixing/audio/${fileId}`, {
          headers: { Range: "bytes=0-0" },
          credentials: "same-origin",
          cache: "no-store",
          signal: timeoutSignal(CHECK_TIMEOUT_MS),
        });
        await res.body?.cancel().catch(() => undefined);
        const refused = res.status === 401 || res.status === 403 || res.status === 404 || res.status === 409 || res.status === 410;
        if (res.ok || refused) {
          if (loaded.current !== held || stereoOk.current.key !== held) return;
          if (res.ok && res.headers.get("X-Mix-Entry-Gen") === held.slice(fileId.length + 1)) {
            if (n < stereoOk.current.seen) return;
            stereoOk.current = { key: held, at: asked, owed: false, seen: n };
            setAudioError((e) => (e === OFFLINE_MSG ? null : e));
            return;
          }
          stereoOk.current.seen = Math.max(stereoOk.current.seen, n);
          if (res.ok) return halt(CHANGED_MSG, true);
          if (res.status === 401) {
            halt("Abgemeldet.", true);
            window.dispatchEvent(new Event("mix:signed-out"));
            return;
          }
          return halt(GONE_MSG, true);
        }
      } catch {
        // No answer: counts as none (time limit below).
      } finally {
        busy = false;
      }
      if (!over && stereoOk.current.key === held && Date.now() - stereoOk.current.at > STEREO_OFFLINE_MS) halt(OFFLINE_MSG, false);
    };
    void check(true);
    const id = setInterval(() => void check(false), STEREO_CHECK_MS);
    return () => {
      over = true;
      clearInterval(id);
    };
  }, [admin, stemsOn, playing, fileId, load]);

  function select(nextId: string, opts: { at?: number; autoplay?: boolean } = {}) {
    const next = all.find((x) => x.entry.id === nextId);
    if (!next) return;
    if (nextId === entryId && stemsOn) return;
    // A passage of a comparison starts at its beginning: a time from another
    // file would land somewhere in the middle (or at the end) of it.
    const keep = !entry?.marks && !next.entry.marks;
    // Another version plays in stereo again, from where the tracks were (not a passage).
    const fromStems = stemsOn ? { ...(keep ? { at: st.now() } : {}), autoplay: !!st.snap?.playing } : {};
    if (stemsOn) st.close();
    setPlayback("stereo");
    if (nextId !== entryId) {
      setPrevId(entryId);
      setEntryId(nextId);
      setTakeId(next.takeId);
    }
    setExtraId(null);
    load(fileFor(next.entry, mode, null).file?.id ?? null, { keep, ...fromStems, ...opts });
  }

  /** Stereo file or the tracks; the position carries over. */
  function choosePlayback(p: Playback) {
    if (!entry?.stems || p === playback) return;
    const a = audioRef.current;
    if (p === "stems") {
      const at = a?.currentTime ?? time;
      const was = !!a && !a.paused && !a.ended;
      a?.pause();
      setPlayback("stems");
      void preloadEngine().catch(() => undefined);
      if (st.engine) st.load({ at, play: was });
      else st.seek(at);
    } else {
      const at = st.now();
      const was = !!st.snap?.playing;
      // Also cancels a start that is still waiting for the engine code, so
      // the tracks can never begin on top of the stereo file.
      st.close();
      setPlayback("stereo");
      load(file?.id ?? null, { at, autoplay: was });
    }
  }

  function chooseTake(id: string) {
    const t = song.takes.find((x) => x.id === id);
    if (!t) return;
    setTakeId(id);
    const def = pickDefault(t.entries);
    if (def) select(def.id);
  }

  function chooseMode(m: Mode) {
    setMode(m);
    setExtraId(null);
    load(fileFor(entry, m, null).file?.id ?? null, { keep: true });
  }

  function chooseExtra(id: string | null) {
    setExtraId(id);
    load(fileFor(entry, mode, id).file?.id ?? null, { keep: false });
  }

  function togglePlay() {
    if (stemsOn) return st.toggle();
    const a = audioRef.current;
    if (!a || !file) return;
    if (!loaded.current) load(file.id);
    if (a.paused) {
      // A kept stop reason goes with the new start (the offline notice clears on the server's answer).
      stopKept.current = false;
      setAudioError((e) => (e === OFFLINE_MSG ? e : null));
      a.play().catch(() => setAudioError("Wiedergabe nicht möglich."));
    } else a.pause();
  }

  function seekTo(t: number) {
    if (stemsOn) return st.seek(Math.max(0, t));
    const a = audioRef.current;
    if (!a) return;
    const max = Number.isFinite(a.duration) && a.duration > 0 ? a.duration - 0.05 : t;
    const to = Math.max(0, Math.min(t, max));
    a.currentTime = to;
    // Before the file knows its length, this jump replaces the place the load
    // still holds (the place of the version before), which would win otherwise.
    pendingSeek.current = a.readyState < 1 ? to : null;
    setTime(a.currentTime);
  }

  /** Jump to a note: right version, right place, and play. */
  function playNote(n: ClientNote) {
    playAt(n.entryId, n.pos ?? 0);
  }

  /** Play a version from a time (a note's place, a version in a comparison). */
  function playAt(id: string, at: number) {
    if (id === entry?.id && stemsOn) {
      st.seek(at);
      st.play();
    } else if (id === entry?.id) {
      // Like the play button: an emptied player loads again, a kept stop reason goes.
      if (!loaded.current && file) load(file.id, { at });
      else seekTo(at);
      stopKept.current = false;
      setAudioError((e) => (e === OFFLINE_MSG ? e : null));
      audioRef.current?.play().catch(() => undefined);
    } else {
      select(id, { at, autoplay: true });
    }
  }

  // ── Feedback ───────────────────────────────────────────────────────────
  const [notes, setNotes] = useState<ClientNote[]>([]);
  const [ratings, setRatings] = useState<ClientRatings>({});
  const [fbError, setFbError] = useState<string | null>(null);
  // keepError: reading back after a failed write keeps that error visible.
  // Only the answer to the latest request is applied (an older answer may
  // still show what was withdrawn in between).
  const fbTicket = useRef(0);
  // The release of every listed version (stereo files and tracks) when the
  // notes on screen were asked for. A band member sees a version's notes only
  // while it is still the same release, so a re-share or new tracks under the
  // same version hide the old notes at once, also when reading them again
  // fails, until a fresh answer arrives.
  const releaseOf = useMemo(
    () => new Map<string, string>(all.map((x): [string, string] => [x.entry.id, `${x.entry.gen}:${x.entry.stems?.gen ?? "-"}`])),
    [all],
  );
  const releaseRef = useRef(releaseOf);
  releaseRef.current = releaseOf;
  const [notesFor, setNotesFor] = useState<Map<string, string>>(() => new Map());
  // While the panel is shown. A closed panel asks for nothing more: a running
  // read stops before its next group, and a rating or note that is answered
  // after closing reads nothing again (the write itself still completes).
  const shown = useRef(false);
  const loadFeedback = useCallback(async (keepError = false) => {
    if (!shown.current) return;
    const ticket = ++fbTicket.current;
    const asked = releaseRef.current;
    try {
      // The server takes at most 16 stored songs per request (a song of the
      // song order may gather more): asked in groups, one after another, so
      // one panel never has more than one request's reads running.
      const ids = songIds.split(",");
      const parts: { notes: ClientNote[]; ratings: ClientRatings }[] = [];
      for (let i = 0; i < ids.length; i += FEEDBACK_SONGS) {
        parts.push(await getJson<{ notes: ClientNote[]; ratings: ClientRatings }>(`/api/mixing/feedback?song=${ids.slice(i, i + FEEDBACK_SONGS).join(",")}`));
        if (ticket !== fbTicket.current) return;
      }
      setNotes(parts.flatMap((p) => p.notes).sort((a, b) => b.at - a.at));
      setNotesFor(asked);
      setRatings(Object.assign({}, ...parts.map((p) => p.ratings)));
      if (!keepError) setFbError(null);
    } catch (e) {
      if (ticket !== fbTicket.current) return;
      setFbError(e instanceof Error ? e.message : "Feedback nicht ladbar.");
    }
  }, [songIds]);
  // What may be seen changes with every share (catalog refresh): read the
  // notes again, so withdrawn ones disappear without reloading the page.
  const visibleKey = useMemo(() => [...releaseOf].map(([id, r]) => `${id}:${r}`).join("|"), [releaseOf]);
  // Before the first read below (effects run in this order).
  useEffect(() => {
    const open = shown;
    const tickets = fbTicket;
    open.current = true;
    return () => {
      open.current = false;
      tickets.current++;
    };
  }, []);
  useEffect(() => {
    void loadFeedback();
  }, [loadFeedback, visibleKey]);
  // A band member sees notes only on versions listed right now, under the
  // release they were read for, and notes made on the tracks only while the
  // tracks are there. The server filters the same way; this also holds until
  // it answers and when reading the notes again fails.
  const withStems = useMemo(() => new Set(all.filter((x) => x.entry.stems).map((x) => x.entry.id)), [all]);
  // The admin too sees only the notes of this panel's versions: a stored
  // song's log may hold notes on takes the song order shows under another song.
  const seenNotes = admin
    ? notes.filter((n) => releaseOf.has(n.entryId))
    : notes.filter((n) => releaseOf.has(n.entryId) && notesFor.get(n.entryId) === releaseOf.get(n.entryId) && (n.mode !== "stems" || withStems.has(n.entryId)));

  const rating = entry ? ratings[entry.id] : undefined;
  // A tap shows at once; quick taps are sent one after another, so the last
  // tap is the rating that stays. The stored state is read back after the last one.
  const rateQueue = useRef<Promise<void>>(Promise.resolve());
  const rateTicket = useRef(0);
  function rate(value: number) {
    if (!entry) return;
    const entryId = entry.id;
    const ticket = ++rateTicket.current;
    setRatings((r) => ({ ...r, [entryId]: { ...(r[entryId] ?? { avg: value, count: 1 }), mine: value } }));
    rateQueue.current = rateQueue.current.then(async () => {
      try {
        await send("/api/mixing/feedback", { entryId, kind: "rating", value });
        if (ticket === rateTicket.current) await loadFeedback();
      } catch (e) {
        setFbError(e instanceof Error ? e.message : "Nicht gespeichert.");
        // Show what is really stored once no later tap is waiting.
        if (ticket === rateTicket.current) await loadFeedback(true);
      }
    });
  }

  // A note is pinned to the moment the writer started it (focus or first
  // keystroke), not to wherever playback is when they press save.
  const [text, setText] = useState("");
  const [pinAt, setPinAt] = useState<number | null>(null);
  const [withTime, setWithTime] = useState(false);
  const [cat, setCat] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // A draft belongs to the version it is written for: choosing another version
  // keeps text, place and category there (and brings them back on return), so a
  // place on one timeline never goes with a note to another version or comparison.
  const noteFor = entry?.id ?? "";
  // What a place in a draft was taken on: the release, the file and the version
  // starts. A new import can bring the same entry back with other audio; a place
  // then no longer points at what was heard, so it goes (the text stays).
  const noteIdent = entry
    ? [entry.gen, entry.main?.id ?? "", entry.compare?.id ?? "", (entry.marks ?? []).map((m) => `${m.at}=${m.label}`).join(",")].join("|")
    : "";
  const [draftFor, setDraftFor] = useState(noteFor);
  const [draftIdent, setDraftIdent] = useState(noteIdent);
  const [drafts, setDrafts] = useState<Record<string, { text: string; pinAt: number | null; withTime: boolean; cat: string; ident: string }>>({});
  if (draftFor !== noteFor) {
    const keep = text.trim() || pinAt !== null || cat ? { text, pinAt, withTime, cat, ident: draftIdent } : null;
    const back = drafts[noteFor];
    const samePlace = back?.ident === noteIdent;
    setDrafts((d) => {
      const next = { ...d };
      delete next[noteFor];
      if (keep) next[draftFor] = keep;
      else delete next[draftFor];
      return next;
    });
    setText(back?.text ?? "");
    setPinAt(samePlace ? (back?.pinAt ?? null) : null);
    setWithTime(samePlace ? (back?.withTime ?? false) : false);
    setCat(back?.cat ?? "");
    setSaved(false);
    setDraftFor(noteFor);
    setDraftIdent(noteIdent);
  } else if (draftIdent !== noteIdent) {
    // The shown version's audio or version starts changed (catalog refresh).
    setPinAt(null);
    setWithTime(false);
    setDraftIdent(noteIdent);
  }
  // For a save that is answered after another version was chosen or the text was changed.
  const draftForRef = useRef(draftFor);
  const draftNow = useRef({ text, pinAt });
  useEffect(() => {
    draftForRef.current = draftFor;
    draftNow.current = { text, pinAt };
  }, [draftFor, text, pinAt]);
  const nowPos = () => (stemsOn ? st.now() : (audioRef.current?.currentTime ?? time));
  function capturePin() {
    if (pinAt !== null || text.trim()) return;
    const t = nowPos();
    // In a comparison even the first second says which version was playing.
    if (t > 0.5 || (entry?.marks && t > 0)) {
      setPinAt(t);
      setWithTime(true);
    }
  }
  /** What was actually playing (a version with only a level-matched file is "matched"). */
  function noteMode(): NoteMode {
    if (!entry) return null;
    if (stemsOn) {
      if (st.snap?.view !== "master") return "stems";
      const m = entry.stems?.master;
      return !m ? null : m.id === entry.compare?.id ? "matched" : "original";
    }
    return extraId || !file ? null : file.id === entry.compare?.id ? "matched" : "original";
  }

  // The listener's fader settings as a note for Mika (never applied anywhere).
  const [suggest, setSuggest] = useState<"idle" | "saving" | "saved">("idle");
  // Shown next to the button: the general feedback error sits far below.
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const stMix = st.mix;
  const curEntryId = entry?.id;
  useEffect(() => {
    setSuggest("idle");
    setSuggestError(null);
  }, [stMix, curEntryId]);
  async function saveSuggestion(textValue: string) {
    if (!entry || suggest !== "idle") return;
    setSuggest("saving");
    setSuggestError(null);
    try {
      await send("/api/mixing/feedback", { entryId: entry.id, kind: "note", text: textValue, pos: null, cat: "Balance & Raum", mode: "stems" });
      setSuggest("saved");
      await loadFeedback();
    } catch (err) {
      setSuggest("idle");
      setSuggestError(err instanceof Error ? err.message : "Nicht gespeichert.");
    }
  }

  async function addNote(e: React.FormEvent) {
    e.preventDefault();
    if (!entry || saving || text.trim().length < 2) return;
    const id = entry.id;
    const sent = { text, pinAt };
    const unchanged = (d: { text: string; pinAt: number | null } | undefined) => !!d && d.text === sent.text && d.pinAt === sent.pinAt;
    setSaving(true);
    setSaved(false);
    try {
      await send("/api/mixing/feedback", {
        entryId: id,
        kind: "note",
        text,
        pos: withTime ? (pinAt ?? nowPos()) : null,
        cat: cat || null,
        mode: noteMode(),
      });
      // The saved draft goes, also when another version is shown by now (its
      // own draft stays), but only as it was sent: text or a place changed
      // while the answer was on its way stays as a new draft.
      if (draftForRef.current === id) {
        if (unchanged(draftNow.current)) {
          setText("");
          setPinAt(null);
          setWithTime(false);
          setSaved(true);
        }
      } else
        setDrafts((d) => {
          if (!unchanged(d[id])) return d;
          const next = { ...d };
          delete next[id];
          return next;
        });
      await loadFeedback();
    } catch (err) {
      setFbError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setSaving(false);
    }
  }

  // A status click shows at once; clicks on one note are sent one after
  // another, so the last click is the status that stays. Only the answer to
  // the last click is applied, so the buttons never jump back in between.
  const statusQueue = useRef(new Map<string, { ticket: number; done: Promise<void> }>());
  function setStatus(note: ClientNote, status: NoteStatus) {
    const prev = statusQueue.current.get(note.id);
    const ticket = (prev?.ticket ?? 0) + 1;
    setNotes((list) => list.map((n) => (n.id === note.id ? { ...n, status } : n)));
    const done = (prev?.done ?? Promise.resolve()).then(async () => {
      try {
        const res = await send<{ status: NoteStatus; statusAt: number }>("/api/mixing/admin/notes", { songId: note.songId, noteId: note.id, status });
        if (statusQueue.current.get(note.id)?.ticket === ticket) {
          setNotes((list) => list.map((n) => (n.id === note.id ? { ...n, status: res.status, statusAt: res.statusAt } : n)));
        }
        setFbError(null);
      } catch (err) {
        setFbError(err instanceof Error ? err.message : "Nicht gespeichert.");
        // Show what is really stored once no later click is waiting.
        if (statusQueue.current.get(note.id)?.ticket === ticket) await loadFeedback(true);
      }
    });
    statusQueue.current.set(note.id, { ticket, done });
  }

  const [noteScope, setNoteScope] = useState<"entry" | "all">("entry");
  const shownNotes = seenNotes.filter((n) => noteScope === "all" || n.entryId === entry?.id);
  // What the transport shows: the stereo file or the tracks.
  const curTime = stemsOn ? st.time : time;
  const curDuration = stemsOn ? (st.snap?.duration ?? entry?.stems?.duration ?? 0) : duration;
  const curPlaying = stemsOn ? !!st.snap?.playing : playing;
  const curWaiting = stemsOn ? !!st.snap?.waiting : waiting;
  const markers = curDuration > 0 ? seenNotes.filter((n) => n.entryId === entry?.id && n.pos !== null && n.pos <= curDuration) : [];
  const codeOf = (id: string) => {
    const x = all.find((y) => y.entry.id === id);
    // A comparison's passage is not a version of the song.
    return x ? `${x.entry.marks ? "Hörvergleich " : ""}${nameOf(x)}` : "?";
  };
  // The version playing, named with its recording where the song has several.
  const here = loc ? nameOf(loc) : (entry?.code ?? "");
  // A comparison plays several versions one after another: which one is at a
  // time ("0:31 · 09"), for the player, a note's place and the notes list.
  const marks = !stemsOn && !extraId ? entry?.marks : undefined;
  const nowMark = markAt(marks, curTime);
  const placeOf = (id: string, pos: number) => {
    const m = markAt(all.find((x) => x.entry.id === id)?.entry.marks, pos);
    return m ? `${fmtClock(pos)} · ${m.label}` : fmtClock(pos);
  };

  // ── Admin: share + title ───────────────────────────────────────────────
  const [shareBusy, setShareBusy] = useState(false);
  const [adminError, setAdminError] = useState<string | null>(null);
  async function toggleShare() {
    if (!entry || shareBusy) return;
    setShareBusy(true);
    setAdminError(null);
    try {
      const res = await send<ShareResult>(
        "/api/mixing/admin/share",
        entry.shared ? { entryId: entry.id, shared: false } : { entryId: entry.id, shared: true, rev: entry.rev },
      );
      onShared(res.shared, res.changed, res.stems, res.stemsChanged);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setShareBusy(false);
    }
  }
  async function toggleStemsShare() {
    if (!entry?.stems || shareBusy) return;
    setShareBusy(true);
    setAdminError(null);
    try {
      const res = await send<ShareResult>(
        "/api/mixing/admin/share",
        entry.stems.shared ? { entryId: entry.id, stems: false } : { entryId: entry.id, stems: true, stemsRev: entry.stems.rev },
      );
      onShared(res.shared, res.changed, res.stems, res.stemsChanged);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setShareBusy(false);
    }
  }
  const [title, setTitle] = useState(song.title);
  const [titleSaved, setTitleSaved] = useState(false);
  async function saveTitle(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await send<{ title: string }>("/api/mixing/admin/song", { songId: song.id, title });
      onTitle(song.id, res.title);
      setTitleSaved(true);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Nicht gespeichert.");
    }
  }

  // ── Info (lazy, follows the selected version while open) ───────────────
  const [info, setInfo] = useState<Record<string, { text: string; lufs: Record<string, number> } | "loading" | "error">>({});
  const [infoOpen, setInfoOpen] = useState(false);
  const infoReq = useRef(new Set<string>());
  const entryInfo = entry ? info[entry.id] : undefined;
  const currentEntryId = entry?.id;
  useEffect(() => {
    if (!infoOpen || !currentEntryId || infoReq.current.has(currentEntryId)) return;
    const id = currentEntryId;
    infoReq.current.add(id);
    setInfo((m) => ({ ...m, [id]: "loading" }));
    getJson<{ text: string; lufs: Record<string, number> }>(`/api/mixing/info/${id}`)
      .then((data) => setInfo((m) => ({ ...m, [id]: data })))
      .catch(() => {
        infoReq.current.delete(id);
        setInfo((m) => ({ ...m, [id]: "error" }));
      });
  }, [infoOpen, currentEntryId]);
  const lufs = entryInfo && typeof entryInfo === "object" ? entryInfo.lufs : null;
  const fmtLufs = (v: number | undefined) => (v === undefined ? null : `${v.toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} LUFS`);

  if (!entry) return null;
  const hasBoth = !!(entry.main && entry.compare);
  const stemView = st.snap?.view ?? "stems";
  const masterPending = !!st.snap?.wantMaster && stemView !== "master";
  const masterPct = st.snap?.master.total ? Math.floor((st.snap.master.loaded / st.snap.master.total) * 100) : 0;
  const canPlay = stemsOn ? st.snap?.phase !== "error" : !!file;
  // Why playback stopped or cannot start, also in the dock while the panel is
  // scrolled away. The tracks' only notice is their offline pause; the dock
  // gives it in short, the panel in full.
  const nowAlert = stemsOn ? (st.snap?.error ?? (st.snap?.notice ? OFFLINE_MSG : null) ?? st.codeError) : audioError;
  const onlyFile = entry.main ?? entry.compare;
  const ratingHint = `rs-${song.id}`;

  /**
   * A/B label: add the take when the two versions sit in different takes, and
   * when both carry the same code ("Hörvergleich") say which one is the
   * production mix and which one is earlier.
   */
  const sameCode = (x: Located, other: Located) => x.takeId !== other.takeId && x.entry.code === other.entry.code;
  // Two versions still named alike (Take A · V01 on 29.12. and on 30.12.): the recording tells them apart.
  const abName = (x: Located, other: Located) => {
    const name = abNameOf(x, other);
    return x.rec && x.rec !== other.rec && name === abNameOf(other, x) ? `${name} · ${x.rec}` : name;
  };
  const abShort = (x: Located, other: Located) => {
    const name = abShortOf(x, other);
    return x.rec && x.rec !== other.rec && name === abShortOf(other, x) ? `${x.rec}·${x.entry.code}` : name;
  };
  const abNameOf = (x: Located, other: Located) =>
    x.takeCode && x.takeId !== other.takeId
      ? `Take ${x.takeCode} ${x.entry.code}`
      : sameCode(x, other) && x.production !== other.production
        ? x.production
          ? `Produktionsmix ${x.entry.code}`
          : `${x.entry.code} (bisher)`
        : sameCode(x, other) && x.takeShort
          ? `${x.entry.code} · ${x.takeShort}`
          : x.entry.code;
  const abShortOf = (x: Located, other: Located) =>
    x.takeCode && x.takeId !== other.takeId
      ? `${x.takeCode}·${x.entry.code}`
      : sameCode(x, other) && x.production !== other.production
        ? `${x.production ? "Produktion" : "Bisher"}·${x.entry.code}`
        : sameCode(x, other) && x.takeShort
          ? `${x.takeShort}·${x.entry.code}`
          : x.entry.code;

  /**
   * A take's button. Under a recording of the song order it only says what kind
   * of versions it holds (and which take, where a recording has two); with
   * several recordings its name for assistive tech also says the recording.
   */
  const takeChip = (t: ClientTake) => {
    // A comparison holds passages, not versions; a new version to compare is not (yet) the current one.
    const comparison = isComparisonTake(t);
    const hoermixName = comparison
      ? "Hörvergleich"
      : t.entries.some((e) => e.candidate)
        ? "Neu zum Vergleich"
        : t.entries.some((e) => e.newest)
          ? "Aktueller Hörmix"
          : "Hörmix";
    const inRec = t.rec ? recTake(t, t.rec.label, song.takes.filter((o) => o.rec?.key === t.rec?.key)) : null;
    const name = inRec
      ? t.kind === "hoermix"
        ? hoermixName
        : inRec.kind
      : t.kind === "production"
        ? "Produktionsmix"
        : t.kind === "hoermix"
          ? hoermixName
          : t.code
            ? t.code === "A/B"
              ? "A/B-Vergleich"
              : `Take ${t.code}`
            : hasProduction
              ? "Bisherige Versionen"
              : "Song";
    // Under a recording: the Hörmix version ("Live-2") or the take; the recording is named above.
    // A comparison: how many passages it has.
    const sub = comparison
      ? [`${t.entries.length} ${t.entries.length === 1 ? "Ausschnitt" : "Ausschnitte"}`,...(inRec ? [inRec.sub] : t.label.split(" · ").slice(1))].filter(Boolean).join(" · ")
      : inRec
        ? inRec.sub
        : t.label && t.code !== "A/B"
          ? t.label
          : null;
    return (
      <button
        key={t.id}
        type="button"
        className="mx-chip"
        aria-pressed={t.id === take.id}
        aria-label={manyRecs && t.rec ? `Aufnahme ${t.rec.label}: ${[name, sub].filter(Boolean).join(" ")}` : undefined}
        onClick={() => chooseTake(t.id)}
      >
        {name}
        {sub ? <span className="mx-chip-sub">{sub}</span> : null}
      </button>
    );
  };

  return (
    <div className="mx-panel" ref={rootRef}>
      {/* A song of the song order has its title from there. */}
      {admin && !song.ordered && (
        <details className="mx-details mb-4">
          <summary className="mono-cap">Songtitel ändern</summary>
          <form className="mx-title-form mt-2" onSubmit={saveTitle}>
            <div className="st-field grow">
              <label htmlFor={`t-${song.id}`}>Songtitel (optional, sonst Ordnername)</label>
              <input
                id={`t-${song.id}`}
                value={title}
                maxLength={80}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setTitleSaved(false);
                }}
                placeholder={song.folderLabel}
              />
            </div>
            <button className="btn-line btn-sm" type="submit" disabled={title === song.title}>
              Speichern
            </button>
            {titleSaved && (
              <span className="mx-hint" role="status">
                Gespeichert.
              </span>
            )}
          </form>
        </details>
      )}

      <div className="mx-grid">
        <section aria-label="Versionen und Player" className="min-w-0">
          {recs ? (
            // A song of the song order: its recording days, oldest first; takes or parts of a day under it.
            <div className="mx-recs">
              {days.map((d) => (
                <div key={d.day} className="mx-rec" role="group" aria-label={`Aufnahme ${d.day}`}>
                  <p className="mono-cap mx-rec-h">Aufnahme {d.day}</p>
                  {/* The parts of a day side by side where they fit (Take A, Take B), else one under the other. */}
                  <div className="mx-rec-parts">
                    {d.parts.map((p) =>
                      p.part ? (
                        <div key={p.key} className="mx-rec-part" role="group" aria-label={`Aufnahme ${p.label}`}>
                          <p className="mono mx-rec-sub">{p.part}</p>
                          <div className="mx-row">{p.takes.map(takeChip)}</div>
                        </div>
                      ) : (
                        <div key={p.key} className="mx-row mx-rec-part">
                          {p.takes.map(takeChip)}
                        </div>
                      ),
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            song.takes.length > 1 && (
              <div className="mx-row" role="group" aria-label="Take">
                {song.takes.map(takeChip)}
              </div>
            )
          )}

          {/* A Hörvergleich holds passages, not versions. */}
          <h4 className="mono-cap mt-5 text-chalk-2">
            {isComparisonTake(take) ? "Ausschnitt wählen" : "Version wählen"}
            {manyRecs && take.rec ? ` · Aufnahme ${take.rec.label}` : ""}
          </h4>
          <div className="mx-row mt-2" role="group" aria-label={isComparisonTake(take) ? "Ausschnitte" : "Versionen"}>
            {take.entries.map((e) => (
              <button
                key={e.id}
                type="button"
                className="mx-chip mx-chip-v"
                aria-pressed={e.id === entry.id}
                data-shared={admin ? (e.shared ? "yes" : "no") : undefined}
                data-current={e.current ? "yes" : undefined}
                onClick={() => select(e.id)}
                title={`${e.code} – ${e.label}${admin ? (e.shared ? " · für die Band freigegeben" : " · nicht freigegeben") : ""}`}
              >
                {e.code}
              </button>
            ))}
          </div>
          {admin && (
            <p className="mx-legend mt-2">
              <span className="mx-dot" data-shared="yes" /> für die Band freigegeben
              {take.entries.some((e) => e.current) && (
                <>
                  {" "}
                  <span className="mx-dot ml-3" data-current="yes" /> aktuelle Version laut Hörindex
                </>
              )}
            </p>
          )}

          <div className="mx-entry mt-5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tape tape-pink mono-cap">{entry.code}</span>
              {KIND_LABEL[entry.kind] && <span className="mono-cap mx-badge">{KIND_LABEL[entry.kind]}</span>}
              {entry.marks && <span className="mono-cap mx-badge">Hörvergleich</span>}
              {entry.kind !== "loose" && <span className="mono-cap mx-badge">{entry.mix}</span>}
              {entry.current && <span className="mono-cap mx-badge mx-badge-strong">Aktuelle Version</span>}
              {entry.newest && <span className="mono-cap mx-badge mx-badge-strong">Aktuelle Hörfassung</span>}
              {/* New, not better: no claim about the sound. */}
              {entry.candidate && <span className="mono-cap mx-badge mx-badge-strong">Neu zum Vergleich</span>}
              {(entry.candidate || entry.marks) && <span className="mono-cap mx-badge">Noch nicht bewerbungsfertig</span>}
              {entry.superseded && <span className="mono-cap mx-badge">Frühere Fassung</span>}
              {loc.takeLabel && <span className="mono-cap mx-badge">{loc.takeLabel}</span>}
            </div>
            <p className="mt-2 text-chalk">{entry.label}</p>
            {admin && (entry.kind === "hoermix" || entry.marks) && entry.main?.sha256 && (
              // The name also says which recording and take ("08b · Aufnahme 29.12. · Take 1" without the version).
              // A song of its own has the recording in its folder label too: named once only.
              // A comparison's passage keeps its time readable in a file name ("ab 1.27 Posaune").
              <HoermixDownload
                key={entry.main.id}
                file={entry.main}
                what={entry.marks ? "Hörvergleich" : "Hörmix"}
                name={
                  song.ordered
                    ? `${song.code} ${song.title} ${entry.code.replace(/:/g, ".")} Aufnahme ${loc.takeShort ?? ""}`
                    : `${song.code} ${song.title || song.folderLabel.replace(/ · Aufnahme [^·]*$/, "")} ${entry.code.replace(/:/g, ".")} ${loc.takeLabel.split(" · ").slice(1).join(" ")}`
                }
              />
            )}
            {admin && (
              <div className="mx-share mt-3">
                <p className="mono text-chalk-2">
                  {entry.shared
                    ? `Für die Band freigegeben seit ${fmtDate(entry.sharedAt)}`
                    : entry.changed
                      ? "Seit der Freigabe geändert – für die Band verborgen. Neu anhören, dann erneut freigeben."
                      : entry.marks
                        ? "Nicht freigegeben – nur du siehst diesen Ausschnitt."
                        : "Nicht freigegeben – nur du siehst diese Version."}
                </p>
                <button type="button" className={entry.shared ? "btn-line btn-sm" : "btn-tape btn-sm"} onClick={toggleShare} disabled={shareBusy || (!entry.shared && !playable(entry))}>
                  {entry.shared ? "Freigabe zurücknehmen" : "Für Band freigeben"}
                </button>
              </div>
            )}
            {admin && entry.stems && (
              <div className="mx-share mt-2">
                <p className="mono text-chalk-2">
                  {entry.stems.shared
                    ? `Spuren für die Band freigegeben seit ${fmtDate(entry.stems.sharedAt)}`
                    : entry.stems.changed
                      ? "Spuren seit der Freigabe geändert – für die Band verborgen. Neu anhören, dann erneut freigeben."
                      : entry.shared
                        ? "Spuren nicht freigegeben – die Band hört nur Stereo."
                        : "Spuren: erst die Version freigeben, dann die Spuren extra."}
                </p>
                {(entry.shared || entry.stems.shared) && (
                  <button type="button" className={entry.stems.shared ? "btn-line btn-sm" : "btn-tape btn-sm"} onClick={toggleStemsShare} disabled={shareBusy}>
                    {entry.stems.shared ? "Spuren-Freigabe zurücknehmen" : "Spuren freigeben"}
                  </button>
                )}
              </div>
            )}
            {adminError && <p className="st-field-error mt-2">{adminError}</p>}
          </div>

          {entry.stems && (
            <div className="mx-seg mt-5" role="group" aria-label="Wiedergabe">
              <button type="button" ref={stereoBtn} aria-pressed={!stemsOn} onClick={() => choosePlayback("stereo")}>
                Stereo
              </button>
              <button type="button" aria-pressed={stemsOn} onClick={() => choosePlayback("stems")} onPointerEnter={() => void preloadEngine().catch(() => undefined)}>
                Spuren · {entry.stems.tracks.length}
              </button>
            </div>
          )}

          {st.stale && (
            <p className="mx-hint mx-warn mt-3" role="status" data-testid="stems-stale">
              Die Spuren wurden geändert oder sind nicht mehr freigegeben.{entry.stems ? " Zum Weiterhören neu laden." : ""}
            </p>
          )}

          {stemsOn && entry.stems ? (
            <StemPanel
              stems={entry.stems}
              st={st}
              onExit={() => {
                choosePlayback("stereo");
                // The panel with the focused button goes away.
                stereoBtn.current?.focus();
              }}
              onSuggest={(t) => void saveSuggestion(t)}
              suggest={suggest}
              suggestError={suggestError}
            />
          ) : hasBoth ? (
            <>
              <div className="mx-seg mt-5" role="group" aria-label="Lautstärke-Abgleich">
                <button type="button" aria-pressed={mode === "matched" && !extraId} onClick={() => chooseMode("matched")}>
                  Pegelgleich
                </button>
                <button type="button" aria-pressed={mode === "original" && !extraId} onClick={() => chooseMode("original")}>
                  Original
                </button>
              </div>
              <p className="mx-hint mt-2">
                {extraId
                  ? "Du hörst eine weitere Datei dieser Version."
                  : mode === "matched"
                    ? "Lautheit angeglichen: Unterschiede hörst du ohne „lauter klingt besser“-Effekt."
                    : "Originale Lautheit, so wie die Datei gemischt wurde."}
              </p>
            </>
          ) : (
            <p className="mx-hint mt-4">
              {extraId
                ? "Du hörst eine weitere Datei dieser Version."
                : !onlyFile
                  ? "Zu dieser Version gibt es keine Hördatei."
                  : entry.marks
                    ? `${entry.marks.length} Fassungen nacheinander, gleich laut und nicht gemastert: ${entry.marks.map((m) => m.label).join(", ")}. Tippe auf eine Fassung, um dorthin zu springen.`
                    : entry.kind === "hoermix"
                      ? "Vor dem Mastering, nicht pegelgleich – kann leiser klingen als gemasterte Fassungen."
                      : onlyFile.role === "compare"
                        ? "Pegelgleiche Vergleichsdatei – Lautheit bereits angeglichen."
                        : "Für diese Version gibt es keine pegelgleiche Datei – du hörst das Original."}
            </p>
          )}

          {marks && (
            // A comparison: jump to each version; the one playing now is marked.
            <div className="mt-4">
              <h4 className="mono-cap text-chalk-2" id={`mk-${song.id}`}>
                Fassungen in diesem Ausschnitt
              </h4>
              <div className="mx-row mt-2" role="group" aria-labelledby={`mk-${song.id}`}>
                {marks.map((m) => (
                  <button
                    key={m.at}
                    type="button"
                    className="mx-chip mx-chip-mark"
                    aria-current={nowMark === m ? "true" : undefined}
                    onClick={() => {
                      // A place taken at another version would name the wrong one.
                      if (!text.trim()) {
                        setPinAt(null);
                        setWithTime(false);
                      }
                      playAt(entry.id, m.at);
                    }}
                    aria-label={`${m.label} ab ${fmtClock(m.at)} abspielen`}
                  >
                    <span className="mx-mark-name">{m.label}</span>
                    <span className="mx-chip-sub mono">ab {fmtClock(m.at)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {!stemsOn && entry.extras.length > 0 && (
            <div className="mt-4">
              <h4 className="mono-cap text-chalk-2">Weitere Dateien</h4>
              <div className="mx-row mt-2">
                <button type="button" className="mx-chip" aria-pressed={!extraId} onClick={() => chooseExtra(null)}>
                  {fileFor(entry, mode, null).file?.label ?? "Hauptdatei"}
                </button>
                {entry.extras.map((f) => (
                  <button key={f.id} type="button" className="mx-chip" aria-pressed={extraId === f.id} onClick={() => chooseExtra(f.id)}>
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Transport: one fixed dock at the bottom while this song is open,
              so it never covers controls and stays reachable while writing. */}
          <div className="mx-transport" role="region" aria-label={`Player ${song.code}`}>
            <div className="shell mx-transport-inner">
              <div className="mx-transport-row">
                <button type="button" className="ctl ctl-play" onClick={togglePlay} disabled={!canPlay} aria-label={curPlaying ? "Pause" : "Abspielen"}>
                  {curPlaying ? <PauseIcon /> : <PlayIcon />}
                </button>
                <button type="button" className="ctl" onClick={() => seekTo(nowPos() - 5)} disabled={!canPlay} aria-label="5 Sekunden zurück">
                  <span className="mono">−5</span>
                </button>
                <button type="button" className="ctl" onClick={() => seekTo(nowPos() + 5)} disabled={!canPlay} aria-label="5 Sekunden vor">
                  <span className="mono">+5</span>
                </button>
                {stemsOn && entry.stems?.master ? (
                  <button
                    type="button"
                    className="mx-ab"
                    // While the master still loads, a second tap stays with the tracks.
                    onClick={() => st.setView(masterPending || stemView === "master" ? "stems" : "master")}
                    disabled={!st.snap || st.snap.phase === "error" || st.snap.master.state === "unusable"}
                    aria-label={
                      masterPending
                        ? "Stereo-Master lädt – tippen, um bei den Spuren zu bleiben"
                        : `Zwischen Spuren-Summe und Stereo-Master umschalten, jetzt: ${stemView === "master" ? "Stereo-Master" : "Spuren"}`
                    }
                  >
                    <span className="mono-cap">A/B</span>
                    <span className="mono">{masterPending ? `Master ${masterPct} %` : stemView === "master" ? "Master ⇄ Spuren" : "Spuren ⇄ Master"}</span>
                  </button>
                ) : !stemsOn && canAB && (
                  <button
                    type="button"
                    className="mx-ab"
                    onClick={() => prev && select(prev.entry.id)}
                    disabled={!prev}
                    aria-label={prev ? `Zwischen ${abName(prev, loc)} und ${abName(loc, prev)} umschalten` : "A/B: zuerst eine andere Version wählen"}
                  >
                    <span className="mono-cap">A/B</span>
                    {prev ? (
                      <span className="mono">
                        {/* Narrow screens name only the version it switches to; the one playing is named below. */}
                        <span className="block truncate sm:hidden">⇄ {abShort(prev, loc)}</span>
                        <span className="hidden truncate sm:block">
                          {abShort(prev, loc)} ⇄ {abShort(loc, prev)}
                        </span>
                      </span>
                    ) : (
                      <span className="mono">
                        {/* 320 px phones: a shorter word, never cut off. */}
                        <span className="mx-ab-long">andere Version wählen</span>
                        <span className="mx-ab-narrow">andere wählen</span>
                      </span>
                    )}
                  </button>
                )}
              </div>
              <div className="mx-seekwrap">
                <span className="mono mx-time" aria-hidden="true">
                  {fmtClock(curTime)}
                </span>
                <div className="mx-seek">
                  <input
                    type="range"
                    min={0}
                    max={curDuration || 0}
                    step={0.1}
                    value={Math.min(curTime, curDuration || 0)}
                    onChange={(e) => seekTo(Number(e.target.value))}
                    disabled={!curDuration || !canPlay}
                    aria-label="Position"
                    aria-valuetext={`${fmtClock(curTime)} von ${fmtClock(curDuration)}${nowMark ? `, ${nowMark.label}` : ""}`}
                    style={{ "--fill": curDuration ? `${(curTime / curDuration) * 100}%` : "0%" } as React.CSSProperties}
                  />
                  {/* Where each version of a comparison starts (the first one is the start). */}
                  {curDuration > 0 &&
                    marks
                      ?.filter((m) => m.at > 0 && m.at < curDuration)
                      .map((m) => <span key={`m${m.at}`} className="mx-tick mx-tick-mark" style={{ left: `${(m.at / curDuration) * 100}%` }} aria-hidden="true" />)}
                  {markers.map((n) => (
                    <span key={n.id} className="mx-tick" style={{ left: `${((n.pos ?? 0) / curDuration) * 100}%` }} aria-hidden="true" />
                  ))}
                </div>
                <span className="mono mx-time" aria-hidden="true">
                  {fmtClock(curDuration || null)}
                </span>
              </div>
              <p className="mx-hint mx-now" aria-live="polite" data-alert={nowAlert ? "yes" : undefined}>
                {nowAlert ??
                  (stemsOn
                    ? curWaiting
                      ? "Lädt …"
                      : masterPending
                        ? "Stereo-Master lädt …"
                        : `${song.code} · ${here} · ${stemView === "master" ? "Stereo-Master" : `Spuren (${entry.stems?.tracks.length ?? 0})`}`
                    : waiting
                      ? "Lädt …"
                      : file
                        ? // The version playing now first: a narrow line cuts off its end.
                          `${nowMark ? `Jetzt ${nowMark.label} · ` : ""}${song.code} · ${here} · ${withoutCode(file.label, entry.code)}`
                        : "Keine Hördatei")}
              </p>
            </div>
          </div>
          <audio
            ref={audioRef}
            preload="metadata"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
            onDurationChange={(e) => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
            onLoadedMetadata={(e) => {
              const a = e.currentTarget;
              const t = pendingSeek.current;
              pendingSeek.current = null;
              if (t !== null && Math.abs(a.currentTime - t) > 0.3) a.currentTime = Math.min(t, Math.max(0, a.duration - 0.25));
            }}
            onWaiting={() => setWaiting(true)}
            onPlaying={() => setWaiting(false)}
            onCanPlay={() => setWaiting(false)}
            onError={() => {
              setWaiting(false);
              setPlaying(false);
              // A held stop reason stays: a late old catalog answer may load the
              // refused source again, and its error must not replace the reason.
              if (loaded.current && !stopKept.current) setAudioError("Audio nicht verfügbar. Seite neu laden – eventuell wurde die Freigabe zurückgenommen.");
            }}
          />

          <details className="mx-details mt-6" open={infoOpen} onToggle={(e) => setInfoOpen(e.currentTarget.open)}>
            <summary className="mono-cap">Info &amp; Methode · {entry.code}</summary>
            <div className="mt-3">
              {!entry.hasInfo && <p className="mx-hint">Zu dieser Version gibt es keine Info-Datei.</p>}
              {entryInfo === "loading" && <p className="mx-hint">Lädt …</p>}
              {entryInfo === "error" && <p className="st-field-error">Info konnte nicht geladen werden.</p>}
              {lufs && (
                <ul className="mx-lufs mono">
                  {[entry.main, entry.compare, ...entry.extras]
                    .filter((f): f is ClientFile => !!f && lufs[f.id] !== undefined)
                    .map((f) => (
                      <li key={f.id}>
                        {f.label}: {fmtLufs(lufs[f.id])}
                      </li>
                    ))}
                </ul>
              )}
              {entryInfo && typeof entryInfo === "object" && entryInfo.text && <pre className="mx-info">{entryInfo.text}</pre>}
            </div>
          </details>
        </section>

        <section aria-label="Bewertung und Notizen" className="min-w-0">
          {entry.marks ? (
            // Stars on a passage with several versions would not say which one they mean.
            <div className="mx-box">
              <h4 className="mono-cap text-chalk-2">Hörvergleich bewerten{manyRecs && loc?.rec ? ` · ${loc.rec}` : ""}</h4>
              <p className="mx-hint mt-2">
                Keine Bewertung 1–5 für den ganzen Ausschnitt – er enthält {entry.marks.length} Fassungen. Schreib eine Notiz mit Stelle: Sie sagt dann, welche Fassung gerade lief.
              </p>
            </div>
          ) : (
            <div className="mx-box">
              <h4 className="mono-cap text-chalk-2">Bewertung {here}</h4>
              <div className="mx-stars mt-2" role="group" aria-label="Bewertung 1 bis 5" aria-describedby={ratingHint}>
                {[1, 2, 3, 4, 5].map((v) => (
                  <button key={v} type="button" aria-pressed={rating?.mine === v} aria-label={`${v} von 5`} onClick={() => rate(v)} data-on={rating?.mine && v <= rating.mine ? "yes" : undefined}>
                    {v}
                  </button>
                ))}
              </div>
              <p className="mx-hint mt-2" id={ratingHint}>
                1 = überzeugt noch nicht · 5 = passt super
              </p>
              <p className="mx-hint mt-1">
                {rating ? `Ø ${rating.avg.toLocaleString("de-DE")} aus ${rating.count} ${rating.count === 1 ? "Bewertung" : "Bewertungen"}` : "Noch keine Bewertung."}
                {rating?.mine ? ` · deine: ${rating.mine}` : ""}
              </p>
              {admin && rating?.all && rating.all.length > 0 && (
                <p className="mx-hint mt-1">{rating.all.map((r) => `${r.by}: ${r.value}`).join(" · ")}</p>
              )}
            </div>
          )}

          <form className="mx-box mt-4" onSubmit={addNote}>
            <div className="st-field">
              <label htmlFor={`n-${song.id}`}>Notiz zu {entry.marks ? `Hörvergleich ${here}` : here}</label>
              <textarea
                id={`n-${song.id}`}
                value={text}
                maxLength={1500}
                onFocus={capturePin}
                onChange={(e) => {
                  if (!text.trim()) capturePin();
                  setText(e.target.value);
                  setSaved(false);
                }}
                placeholder="Was fällt dir auf? z. B. „Gesang im Refrain zu leise“"
                rows={3}
              />
              {text.trim().length === 1 && <p className="st-field-hint">Mindestens 2 Zeichen.</p>}
              {admin && <p className="st-field-hint">Deine Notizen und Bewertungen siehst nur du, nicht die Band.</p>}
            </div>
            <label className="mx-check mt-3">
              <input
                type="checkbox"
                checked={withTime}
                onChange={(e) => {
                  setWithTime(e.target.checked);
                  if (e.target.checked && pinAt === null) setPinAt(nowPos());
                }}
              />
              <span>
                An Stelle <span className="mono">{placeOf(entry.id, pinAt ?? curTime)}</span> anheften
              </span>
            </label>
            {withTime && pinAt !== null && Math.abs(curTime - pinAt) >= 1 && (
              <button type="button" className="mx-linkbtn" onClick={() => setPinAt(nowPos())}>
                Auf jetzt setzen ({placeOf(entry.id, curTime)})
              </button>
            )}
            <fieldset className="st-choices mt-3">
              <legend>Kategorie (optional)</legend>
              <div className="flex flex-wrap gap-2">
                {["", ...NOTE_CATEGORIES].map((c) => (
                  <label key={c || "none"} className="st-chip mx-chip-cat">
                    <input type="radio" name={`cat-${song.id}`} value={c} checked={cat === c} onChange={() => setCat(c)} />
                    <span>{c || "Keine"}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button className="btn-tape btn-sm" type="submit" disabled={saving || text.trim().length < 2}>
                {saving ? "Speichert …" : "Notiz speichern"}
              </button>
              {saved && <span className="mx-hint" role="status">Gespeichert.</span>}
            </div>
          </form>
          {fbError && <p className="st-field-error mt-3" role="alert">{fbError}</p>}

          <div className="mt-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="mono-cap text-chalk-2">Notizen</h4>
              <div className="mx-seg mx-seg-sm" role="group" aria-label="Welche Notizen">
                <button type="button" aria-pressed={noteScope === "entry"} onClick={() => setNoteScope("entry")}>
                  {entry.code}
                </button>
                <button type="button" aria-pressed={noteScope === "all"} onClick={() => setNoteScope("all")}>
                  Alle Versionen
                </button>
              </div>
            </div>
            {shownNotes.length === 0 ? (
              <p className="mx-hint mt-3">Noch keine Notizen.</p>
            ) : (
              <ul className="mx-notes mt-3">
                {shownNotes.map((n) => (
                  <li key={n.id} className="mx-note" data-status={n.status}>
                    <div className="mx-note-meta mono">
                      <span>{codeOf(n.entryId)}</span>
                      {n.pos !== null ? (
                        <span>
                          <button type="button" className="mx-timebtn" onClick={() => playNote(n)} aria-label={`${codeOf(n.entryId)} ab ${placeOf(n.entryId, n.pos)} abspielen`}>
                            <span aria-hidden="true">▶ </span>
                            {placeOf(n.entryId, n.pos)}
                          </button>
                        </span>
                      ) : (
                        <span>Allgemein</span>
                      )}
                      {n.cat && <span>{n.cat}</span>}
                      <span>
                        {n.by}
                        {n.mine ? " (du)" : ""}
                      </span>
                      <span>{fmtDate(n.at)}</span>
                    </div>
                    <p className="mx-note-text">{n.text}</p>
                    {admin && n.status && (
                      <div className="mx-status mt-2" role="group" aria-label="Status">
                        {(["offen", "akzeptiert", "abgelehnt", "erledigt"] as NoteStatus[]).map((s) => (
                          <button key={s} type="button" aria-pressed={n.status === s} data-s={s} onClick={() => setStatus(n, s)}>
                            {STATUS_LABEL[s]}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function PlayIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path d="M4 2.5v13l11-6.5z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path d="M4 2.5h3.5v13H4zM10.5 2.5H14v13h-3.5z" fill="currentColor" />
    </svg>
  );
}

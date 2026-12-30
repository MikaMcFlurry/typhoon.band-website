"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientEntry, ClientFile, ClientNote, ClientRatings, ClientSong, NoteStatus, Role } from "@/lib/mixing/types";
import { NOTE_CATEGORIES } from "@/lib/mixing/types";
import { fmtClock, fmtDate, getJson, send } from "./api";

type Mode = "matched" | "original";

const KIND_LABEL: Record<ClientEntry["kind"], string> = {
  version: "Eigene Version",
  candidate: "T3-Kandidat",
  comparison: "Hörvergleich",
  loose: "Vergleichsdateien",
};

const STATUS_LABEL: Record<NoteStatus, string> = {
  offen: "Offen",
  akzeptiert: "Akzeptiert",
  abgelehnt: "Abgelehnt",
  erledigt: "Erledigt",
};

type Located = { entry: ClientEntry; takeId: string; takeLabel: string };

function pickDefault(entries: ClientEntry[]): ClientEntry | undefined {
  return entries.find((e) => e.current && (e.main || e.compare)) ?? [...entries].reverse().find((e) => e.kind === "version" && (e.main || e.compare)) ?? entries[0];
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
  onShared,
  onTitle,
}: {
  song: ClientSong;
  role: Role;
  onShared: (shared: Record<string, number>) => void;
  onTitle: (songId: string, title: string) => void;
}) {
  const admin = role === "admin";
  const all = useMemo<Located[]>(
    () => song.takes.flatMap((t) => t.entries.map((entry) => ({ entry, takeId: t.id, takeLabel: t.code ? (t.code === "A/B" ? "Takes im Vergleich" : `Take ${t.code}`) : "" }))),
    [song],
  );
  const firstTake = song.takes.find((t) => t.entries.some((e) => e.current)) ?? song.takes[0];
  const [takeId, setTakeId] = useState(firstTake.id);
  const [entryId, setEntryId] = useState(() => pickDefault(firstTake.entries)?.id ?? "");
  const [prevId, setPrevId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("matched");
  const [extraId, setExtraId] = useState<string | null>(null);

  const take = song.takes.find((t) => t.id === takeId) ?? song.takes[0];
  const loc = all.find((x) => x.entry.id === entryId) ?? all[0];
  const entry = loc?.entry;
  const prev = prevId ? all.find((x) => x.entry.id === prevId) : undefined;
  const { file, fallback } = fileFor(entry, mode, extraId);

  // ── Audio element ──────────────────────────────────────────────────────
  const audioRef = useRef<HTMLAudioElement>(null);
  const loaded = useRef<string | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  /** Load a file; keeps the position and the play state (A/B switching). */
  const load = useCallback((fileId: string | null, opts: { keep?: boolean; at?: number; autoplay?: boolean } = {}) => {
    const a = audioRef.current;
    if (!a) return;
    setAudioError(null);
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
    if (loaded.current === fileId) {
      if (opts.at !== undefined) a.currentTime = opts.at;
      if (opts.autoplay && a.paused) a.play().catch(() => undefined);
      return;
    }
    loaded.current = fileId;
    pendingSeek.current = t > 0.05 ? t : null;
    const url = `/api/mixing/audio/${fileId}`;
    a.src = t > 0.05 ? `${url}#t=${t.toFixed(2)}` : url;
    setTime(t);
    // play() inside the tap handler keeps iOS happy.
    if (wasPlaying || opts.autoplay) a.play().catch(() => undefined);
  }, []);

  // Initial file (no autoplay).
  useEffect(() => {
    load(file?.id ?? null);
    const a = audioRef.current;
    return () => {
      a?.pause();
    };
    // Only on mount: later switches happen in the tap handlers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function select(nextId: string, opts: { at?: number; autoplay?: boolean } = {}) {
    const next = all.find((x) => x.entry.id === nextId);
    if (!next) return;
    if (nextId !== entryId) {
      setPrevId(entryId);
      setEntryId(nextId);
      setTakeId(next.takeId);
    }
    setExtraId(null);
    load(fileFor(next.entry, mode, null).file?.id ?? null, { keep: true, ...opts });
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
    const a = audioRef.current;
    if (!a || !file) return;
    if (!loaded.current) load(file.id);
    if (a.paused) a.play().catch(() => setAudioError("Wiedergabe nicht möglich."));
    else a.pause();
  }

  function seekTo(t: number) {
    const a = audioRef.current;
    if (!a) return;
    const max = Number.isFinite(a.duration) && a.duration > 0 ? a.duration - 0.05 : t;
    a.currentTime = Math.max(0, Math.min(t, max));
    setTime(a.currentTime);
  }

  // ── Feedback ───────────────────────────────────────────────────────────
  const [notes, setNotes] = useState<ClientNote[]>([]);
  const [ratings, setRatings] = useState<ClientRatings>({});
  const [fbError, setFbError] = useState<string | null>(null);
  const loadFeedback = useCallback(async () => {
    try {
      const data = await getJson<{ notes: ClientNote[]; ratings: ClientRatings }>(`/api/mixing/feedback?song=${song.id}`);
      setNotes(data.notes);
      setRatings(data.ratings);
      setFbError(null);
    } catch (e) {
      setFbError(e instanceof Error ? e.message : "Feedback nicht ladbar.");
    }
  }, [song.id]);
  useEffect(() => {
    void loadFeedback();
  }, [loadFeedback]);

  const rating = entry ? ratings[entry.id] : undefined;
  async function rate(value: number) {
    if (!entry) return;
    try {
      await send("/api/mixing/feedback", { entryId: entry.id, kind: "rating", value });
      await loadFeedback();
    } catch (e) {
      setFbError(e instanceof Error ? e.message : "Nicht gespeichert.");
    }
  }

  const [text, setText] = useState("");
  const [withTime, setWithTime] = useState(true);
  const [cat, setCat] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  async function addNote(e: React.FormEvent) {
    e.preventDefault();
    if (!entry || saving || text.trim().length < 2) return;
    setSaving(true);
    setSaved(false);
    try {
      await send("/api/mixing/feedback", {
        entryId: entry.id,
        kind: "note",
        text,
        pos: withTime ? audioRef.current?.currentTime ?? time : null,
        cat: cat || null,
        mode: extraId ? null : mode,
      });
      setText("");
      setSaved(true);
      await loadFeedback();
    } catch (err) {
      setFbError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setSaving(false);
    }
  }

  async function setStatus(note: ClientNote, status: NoteStatus) {
    try {
      const res = await send<{ status: NoteStatus; statusAt: number }>("/api/mixing/admin/notes", { songId: song.id, noteId: note.id, status });
      setNotes((list) => list.map((n) => (n.id === note.id ? { ...n, status: res.status, statusAt: res.statusAt } : n)));
    } catch (err) {
      setFbError(err instanceof Error ? err.message : "Nicht gespeichert.");
    }
  }

  const [noteScope, setNoteScope] = useState<"entry" | "all">("entry");
  const shownNotes = notes.filter((n) => noteScope === "all" || n.entryId === entry?.id);
  const markers = duration > 0 ? notes.filter((n) => n.entryId === entry?.id && n.pos !== null && n.pos <= duration) : [];
  const codeOf = (id: string) => all.find((x) => x.entry.id === id)?.entry.code ?? "?";

  // ── Admin: share + title ───────────────────────────────────────────────
  const [shareBusy, setShareBusy] = useState(false);
  const [adminError, setAdminError] = useState<string | null>(null);
  async function toggleShare() {
    if (!entry || shareBusy) return;
    setShareBusy(true);
    setAdminError(null);
    try {
      const res = await send<{ shared: Record<string, number> }>("/api/mixing/admin/share", { entryId: entry.id, shared: !entry.shared });
      onShared(res.shared);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setShareBusy(false);
    }
  }
  const [title, setTitle] = useState(song.title);
  async function saveTitle(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await send<{ title: string }>("/api/mixing/admin/song", { songId: song.id, title });
      onTitle(song.id, res.title);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Nicht gespeichert.");
    }
  }

  // ── Info (lazy) ────────────────────────────────────────────────────────
  const [info, setInfo] = useState<Record<string, { text: string; lufs: Record<string, number> } | "loading" | "error">>({});
  const entryInfo = entry ? info[entry.id] : undefined;
  async function loadInfo(id: string) {
    if (info[id] && info[id] !== "error") return;
    setInfo((m) => ({ ...m, [id]: "loading" }));
    try {
      const data = await getJson<{ text: string; lufs: Record<string, number> }>(`/api/mixing/info/${id}`);
      setInfo((m) => ({ ...m, [id]: data }));
    } catch {
      setInfo((m) => ({ ...m, [id]: "error" }));
    }
  }
  const lufs = entryInfo && typeof entryInfo === "object" ? entryInfo.lufs : null;
  const fmtLufs = (v: number | undefined) => (v === undefined ? null : `${v.toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} LUFS`);

  if (!entry) return null;
  const hasCompare = !!entry.compare;

  return (
    <div className="mx-panel">
      {admin && (
        <form className="mx-title-form" onSubmit={saveTitle}>
          <div className="st-field grow">
            <label htmlFor={`t-${song.id}`}>Songtitel (optional, sonst Ordnername)</label>
            <input id={`t-${song.id}`} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={song.folderLabel} />
          </div>
          <button className="btn-line btn-sm" type="submit" disabled={title === song.title}>
            Speichern
          </button>
        </form>
      )}

      <div className="mx-grid">
        <section aria-label="Versionen und Player" className="min-w-0">
          {song.takes.length > 1 && (
            <div className="mx-row" role="group" aria-label="Take">
              {song.takes.map((t) => (
                <button key={t.id} type="button" className="mx-chip" aria-pressed={t.id === take.id} onClick={() => chooseTake(t.id)}>
                  {t.code ? (t.code === "A/B" ? "A/B-Vergleich" : `Take ${t.code}`) : "Song"}
                  {t.label && t.code !== "A/B" ? <span className="mx-chip-sub">{t.label}</span> : null}
                </button>
              ))}
            </div>
          )}

          <p className="mono-cap mt-5 text-chalk-2">Version wählen</p>
          <div className="mx-row mt-2" role="group" aria-label="Versionen">
            {take.entries.map((e) => (
              <button
                key={e.id}
                type="button"
                className="mx-chip mx-chip-v"
                aria-pressed={e.id === entry.id}
                data-shared={admin ? (e.shared ? "yes" : "no") : undefined}
                data-current={e.current ? "yes" : undefined}
                onClick={() => select(e.id)}
                title={`${e.code} – ${e.label}${admin ? (e.shared ? " · für Band freigegeben" : " · nur Admin") : ""}`}
              >
                {e.code}
              </button>
            ))}
          </div>
          {admin && (
            <p className="mx-legend mt-2">
              <span className="mx-dot" data-shared="yes" /> für Band freigegeben <span className="mx-dot ml-3" data-current="yes" /> aktuelle Hörfassung
            </p>
          )}

          <div className="mx-entry mt-5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tape tape-pink mono-cap">{entry.code}</span>
              <span className="mono-cap mx-badge">{KIND_LABEL[entry.kind]}</span>
              <span className="mono-cap mx-badge">{entry.mix}</span>
              {entry.current && <span className="mono-cap mx-badge mx-badge-strong">Aktuelle Hörfassung</span>}
              {loc.takeLabel && <span className="mono-cap mx-badge">{loc.takeLabel}</span>}
            </div>
            <p className="mt-2 text-chalk">{entry.label}</p>
            {admin && (
              <div className="mx-share mt-3">
                <p className="mono text-chalk-2">
                  {entry.shared ? `Für die Band freigegeben seit ${fmtDate(entry.sharedAt)}` : "Nur für dich sichtbar"}
                </p>
                <button type="button" className={entry.shared ? "btn-line btn-sm" : "btn-tape btn-sm"} onClick={toggleShare} disabled={shareBusy || (!entry.shared && !entry.main && !entry.compare)}>
                  {entry.shared ? "Freigabe zurücknehmen" : "Für Band freigeben"}
                </button>
              </div>
            )}
            {adminError && <p className="st-field-error mt-2">{adminError}</p>}
          </div>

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
                ? hasCompare
                  ? "Lautheit angeglichen: Unterschiede hörst du ohne „lauter klingt besser“-Effekt."
                  : fallback
                    ? "Für diese Version gibt es keine pegelgleiche Datei – du hörst das Original."
                    : ""
                : fallback
                  ? "Kein Original vorhanden – du hörst die Vergleichsdatei."
                  : "Originale Lautheit, so wie die Datei gemischt wurde."}
          </p>

          {entry.extras.length > 0 && (
            <div className="mt-4">
              <p className="mono-cap text-chalk-2">Weitere Dateien</p>
              <div className="mx-row mt-2">
                <button type="button" className="mx-chip" aria-pressed={!extraId} onClick={() => chooseExtra(null)}>
                  Hauptdatei
                </button>
                {entry.extras.map((f) => (
                  <button key={f.id} type="button" className="mx-chip" aria-pressed={extraId === f.id} onClick={() => chooseExtra(f.id)}>
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Transport: sticks to the bottom while this song is in view. */}
          <div className="mx-transport mt-5">
            <div className="mx-transport-row">
              <button type="button" className="ctl ctl-play" onClick={togglePlay} disabled={!file} aria-label={playing ? "Pause" : "Abspielen"}>
                {playing ? <PauseIcon /> : <PlayIcon />}
              </button>
              <button type="button" className="ctl" onClick={() => seekTo(time - 5)} disabled={!file} aria-label="5 Sekunden zurück">
                <span className="mono">−5</span>
              </button>
              <button type="button" className="ctl" onClick={() => seekTo(time + 5)} disabled={!file} aria-label="5 Sekunden vor">
                <span className="mono">+5</span>
              </button>
              <button
                type="button"
                className="mx-ab"
                onClick={() => prev && select(prev.entry.id)}
                disabled={!prev}
                aria-label={prev ? `Zwischen ${prev.entry.code} und ${entry.code} umschalten` : "A/B: erst zwei Versionen wählen"}
              >
                <span className="mono-cap">A/B</span>
                <span className="mono">{prev ? `${prev.entry.code} ⇄ ${entry.code}` : "2 Versionen wählen"}</span>
              </button>
            </div>
            <div className="mx-seekwrap">
              <span className="mono mx-time" aria-hidden="true">
                {fmtClock(time)}
              </span>
              <div className="mx-seek">
                <input
                  type="range"
                  min={0}
                  max={duration || 0}
                  step={0.1}
                  value={Math.min(time, duration || 0)}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  disabled={!duration}
                  aria-label="Position"
                  aria-valuetext={`${fmtClock(time)} von ${fmtClock(duration)}`}
                  style={{ "--fill": duration ? `${(time / duration) * 100}%` : "0%" } as React.CSSProperties}
                />
                {markers.map((n) => (
                  <span key={n.id} className="mx-tick" style={{ left: `${((n.pos ?? 0) / duration) * 100}%` }} aria-hidden="true" />
                ))}
              </div>
              <span className="mono mx-time" aria-hidden="true">
                {fmtClock(duration || null)}
              </span>
            </div>
            <p className="mx-hint" aria-live="polite">
              {audioError ?? (waiting ? "Lädt …" : file ? `${file.label}${lufs && fmtLufs(lufs[file.id]) ? " · " + fmtLufs(lufs[file.id]) : ""}` : "Keine Hördatei")}
            </p>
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
              if (loaded.current) setAudioError("Audio nicht verfügbar. Seite neu laden – evtl. wurde die Freigabe zurückgenommen.");
            }}
          />

          <details className="mx-details mt-6" onToggle={(e) => (e.currentTarget.open ? void loadInfo(entry.id) : undefined)}>
            <summary className="mono-cap">Info &amp; Methode</summary>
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
          <div className="mx-box">
            <p className="mono-cap text-chalk-2">Bewertung {entry.code}</p>
            <div className="mx-stars mt-2" role="group" aria-label="Bewertung 1 bis 5">
              {[1, 2, 3, 4, 5].map((v) => (
                <button key={v} type="button" aria-pressed={rating?.mine === v} aria-label={`${v} von 5`} onClick={() => rate(v)} data-on={rating?.mine && v <= rating.mine ? "yes" : undefined}>
                  {v}
                </button>
              ))}
            </div>
            <p className="mx-hint mt-2">
              {rating ? `Ø ${rating.avg.toLocaleString("de-DE")} aus ${rating.count} ${rating.count === 1 ? "Bewertung" : "Bewertungen"}` : "Noch keine Bewertung."}
              {rating?.mine ? ` · deine: ${rating.mine}` : ""}
            </p>
            {admin && rating?.all && rating.all.length > 0 && (
              <p className="mx-hint mt-1">{rating.all.map((r) => `${r.by}: ${r.value}`).join(" · ")}</p>
            )}
          </div>

          <form className="mx-box mt-4" onSubmit={addNote}>
            <div className="st-field">
              <label htmlFor={`n-${song.id}`}>Notiz zu {entry.code}</label>
              <textarea
                id={`n-${song.id}`}
                value={text}
                maxLength={1500}
                onChange={(e) => {
                  setText(e.target.value);
                  setSaved(false);
                }}
                placeholder="Was fällt dir auf? z. B. „Gesang im Refrain zu leise“"
                rows={3}
              />
            </div>
            <label className="mx-check mt-3">
              <input type="checkbox" checked={withTime} onChange={(e) => setWithTime(e.target.checked)} />
              <span>
                An Stelle <span className="mono">{fmtClock(time)}</span> anheften
              </span>
            </label>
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
              <p className="mono-cap text-chalk-2">Notizen</p>
              <div className="mx-seg mx-seg-sm" role="group" aria-label="Welche Notizen">
                <button type="button" aria-pressed={noteScope === "entry"} onClick={() => setNoteScope("entry")}>
                  {entry.code}
                </button>
                <button type="button" aria-pressed={noteScope === "all"} onClick={() => setNoteScope("all")}>
                  Alle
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
                        <button type="button" className="mx-timebtn" onClick={() => (n.entryId === entry.id ? seekTo(n.pos ?? 0) : select(n.entryId, { at: n.pos ?? 0 }))}>
                          ▶ {fmtClock(n.pos)}
                        </button>
                      ) : (
                        <span>allgemein</span>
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

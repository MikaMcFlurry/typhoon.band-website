"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ClientCatalog, ClientNote, NoteStatus, TimeMark } from "@/lib/mixing/types";
import { markAt } from "@/lib/mixing/marks";
import { isComparisonTake, recTake } from "@/lib/mixing/recname";
import { fmtClock, fmtDate, getJson, send } from "./api";

const STATUSES: NoteStatus[] = ["offen", "akzeptiert", "abgelehnt", "erledigt"];
const LABEL: Record<NoteStatus, string> = { offen: "Offen", akzeptiert: "Akzeptiert", abgelehnt: "Abgelehnt", erledigt: "Erledigt" };

// Admin overview of every note. Only notes marked "akzeptiert" go into the
// export; nothing is sent or changed automatically because of a note.
export default function AdminNotes({ catalog, onOpen }: { catalog: ClientCatalog | null; onOpen: (note: ClientNote) => void }) {
  const [notes, setNotes] = useState<ClientNote[] | null>(null);
  const [filter, setFilterState] = useState<NoteStatus | "alle">("offen");
  // Notes changed in this view stay visible until the filter changes, so a
  // status click can be checked and undone right there.
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const setFilter = (f: NoteStatus | "alle") => {
    setFilterState(f);
    setTouched(new Set());
  };

  useEffect(() => {
    getJson<{ notes: ClientNote[] }>("/api/mixing/admin/notes")
      .then((d) => setNotes(d.notes))
      .catch((e) => setError(e instanceof Error ? e.message : "Nicht ladbar."));
  }, []);

  const where = useMemo(() => {
    const m = new Map<string, { song: string; version: string; marks?: TimeMark[] }>();
    for (const s of catalog?.songs ?? [])
      for (const t of s.takes) {
        // Under a recording: the recording once, then what the take holds (as the panel and the export say it).
        const inRec = t.rec
          ? recTake(
              t,
              t.rec.label,
              s.takes.filter((o) => o.rec?.key === t.rec?.key),
            )
          : null;
        const takeOf = (code: string) => {
          // A Hörmix version whose code already says its take ("08b mit Orgel" in "08b") names it once.
          const sub =
            t.kind === "hoermix" && inRec?.sub
              ? inRec.sub
                  .split(" · ")
                  .filter((p) => code !== p && !code.startsWith(`${p} `))
                  .join(" · ") || null
              : inRec?.sub;
          return t.rec && inRec
            ? [`Aufnahme ${t.rec.label}`, inRec.kind, sub].filter(Boolean).join(" · ")
            : t.kind === "production"
              ? "Produktionsmix"
              : t.kind === "hoermix"
                ? [isComparisonTake(t) ? "Hörvergleich" : "Hörmix", t.code].filter(Boolean).join(" · ")
                : t.code && t.code !== "A/B"
                  ? `Take ${t.code}`
                  : "";
        };
        for (const e of t.entries)
          m.set(e.id, { song: `${s.code} ${s.title || s.folderLabel}`, version: [takeOf(e.code), e.code].filter(Boolean).join(" · "), marks: e.marks });
      }
    return m;
  }, [catalog]);

  // A status click shows at once; clicks on one note are sent one after
  // another, so the server stores them in click order and the last click is
  // the status that stays. Only the answer to the last click is applied, so
  // the buttons never jump back in between.
  const queue = useRef(new Map<string, { ticket: number; done: Promise<void> }>());
  function setStatus(n: ClientNote, status: NoteStatus) {
    const prev = queue.current.get(n.id);
    const ticket = (prev?.ticket ?? 0) + 1;
    setNotes((list) => (list ? list.map((x) => (x.id === n.id ? { ...x, status } : x)) : list));
    setTouched((t) => new Set(t).add(n.id));
    const done = (prev?.done ?? Promise.resolve()).then(() => saveStatus(n, status, ticket));
    queue.current.set(n.id, { ticket, done });
  }

  async function saveStatus(n: ClientNote, status: NoteStatus, ticket: number) {
    try {
      const res = await send<{ status: NoteStatus; statusAt: number }>("/api/mixing/admin/notes", { songId: n.songId, noteId: n.id, status });
      if (queue.current.get(n.id)?.ticket === ticket) {
        setNotes((list) => (list ? list.map((x) => (x.id === n.id ? { ...x, status: res.status, statusAt: res.statusAt } : x)) : list));
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nicht gespeichert.");
      // Show what is really stored, unless a later click is still on its way
      // (its answer sets the status then).
      if (queue.current.get(n.id)?.ticket === ticket) {
        await getJson<{ notes: ClientNote[] }>("/api/mixing/admin/notes")
          .then((d) => setNotes(d.notes))
          .catch(() => undefined);
      }
    }
  }

  const counts = Object.fromEntries(STATUSES.map((s) => [s, notes?.filter((n) => n.status === s).length ?? 0])) as Record<NoteStatus, number>;
  const shown = (notes ?? []).filter((n) => filter === "alle" || n.status === filter || touched.has(n.id));

  return (
    <section aria-label="Notizen und Export">
      <div className="mx-box">
        <h2 className="mx-h2">Export für die nächste Mix-Version</h2>
        <p className="copy mt-2">Enthält nur Notizen mit Status „Akzeptiert“ – mit Song, Version, Zeitstelle und unverändertem Wortlaut.</p>
        {/* Plain links on purpose: these are file downloads from an API route handler, not
            pages, so client-side <Link> navigation/prefetch must not apply. */}
        {/* eslint-disable @next/next/no-html-link-for-pages */}
        <div className="mt-4 flex flex-wrap gap-3">
          <a className="btn-line btn-sm" href="/api/mixing/admin/export?format=md" download>
            Markdown laden
          </a>
          <a className="btn-line btn-sm" href="/api/mixing/admin/export?format=csv" download>
            CSV laden
          </a>
        </div>
        {/* eslint-enable @next/next/no-html-link-for-pages */}
        <p className="mx-hint mt-2">{counts.akzeptiert} akzeptiert · wird nirgendwohin gesendet.</p>
      </div>

      <h2 className="mx-h2 mt-8">Alle Notizen</h2>
      <div className="mx-row mt-3" role="group" aria-label="Filter">
        {(["offen", "akzeptiert", "abgelehnt", "erledigt", "alle"] as const).map((s) => (
          <button key={s} type="button" className="mx-chip mx-chip-n" aria-pressed={filter === s} onClick={() => setFilter(s)}>
            {s === "alle" ? `Alle (${notes?.length ?? 0})` : `${LABEL[s]} (${counts[s]})`}
          </button>
        ))}
      </div>

      {error && <p className="st-field-error mt-4" role="alert">{error}</p>}
      {!notes && !error && <p className="mx-hint mt-4">Lädt …</p>}
      {notes && shown.length === 0 && <p className="mx-hint mt-4">Keine Notizen in dieser Ansicht.</p>}

      <ul className="mx-notes mt-4">
        {shown.map((n) => {
          const w = where.get(n.entryId);
          // In a comparison the time also says which version was playing ("0:31 · 09").
          const mark = markAt(w?.marks, n.pos);
          const at = n.pos !== null ? `${fmtClock(n.pos)}${mark ? ` · ${mark.label}` : ""}` : null;
          return (
            <li key={n.id} className="mx-note" data-status={n.status}>
              <div className="mx-note-meta mono">
                <span>{w?.song ?? "Unbekannter Song"}</span>
                <span>{w?.version ?? "?"}</span>
                <span>{at ?? "Allgemein"}</span>
                {n.cat && <span>{n.cat}</span>}
                <span>{n.by}</span>
                <span>{fmtDate(n.at)}</span>
              </div>
              <p className="mx-note-text">{n.text}</p>
              <div className="mx-note-actions mt-2">
              <div className="mx-status" role="group" aria-label="Status">
                {STATUSES.map((s) => (
                  <button key={s} type="button" aria-pressed={n.status === s} data-s={s} onClick={() => setStatus(n, s)}>
                    {LABEL[s]}
                  </button>
                ))}
              </div>
              {w && (
                <button
                  type="button"
                  className="mx-linkbtn"
                  onClick={() => onOpen(n)}
                  aria-label={`${w.version}${at ? ` ab ${at}` : ""} im Player öffnen`}
                >
                  Im Player öffnen
                </button>
              )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

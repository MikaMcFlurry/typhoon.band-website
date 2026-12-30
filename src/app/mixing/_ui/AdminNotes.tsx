"use client";

import { useEffect, useMemo, useState } from "react";
import type { ClientCatalog, ClientNote, NoteStatus } from "@/lib/mixing/types";
import { fmtClock, fmtDate, getJson, send } from "./api";

const STATUSES: NoteStatus[] = ["offen", "akzeptiert", "abgelehnt", "erledigt"];
const LABEL: Record<NoteStatus, string> = { offen: "Offen", akzeptiert: "Akzeptiert", abgelehnt: "Abgelehnt", erledigt: "Erledigt" };

// Admin overview of every note. Only notes marked "akzeptiert" go into the
// export; nothing is sent or changed automatically because of a note.
export default function AdminNotes({ catalog }: { catalog: ClientCatalog | null }) {
  const [notes, setNotes] = useState<ClientNote[] | null>(null);
  const [filter, setFilter] = useState<NoteStatus | "alle">("offen");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<{ notes: ClientNote[] }>("/api/mixing/admin/notes")
      .then((d) => setNotes(d.notes))
      .catch((e) => setError(e instanceof Error ? e.message : "Nicht ladbar."));
  }, []);

  const where = useMemo(() => {
    const m = new Map<string, { song: string; version: string }>();
    for (const s of catalog?.songs ?? [])
      for (const t of s.takes)
        for (const e of t.entries)
          m.set(e.id, { song: `${s.code} ${s.title || s.folderLabel}`, version: `${t.code && t.code !== "A/B" ? `Take ${t.code} · ` : ""}${e.code}` });
    return m;
  }, [catalog]);

  async function setStatus(n: ClientNote, status: NoteStatus) {
    try {
      const res = await send<{ status: NoteStatus; statusAt: number }>("/api/mixing/admin/notes", { songId: n.songId, noteId: n.id, status });
      setNotes((list) => (list ? list.map((x) => (x.id === n.id ? { ...x, status: res.status, statusAt: res.statusAt } : x)) : list));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nicht gespeichert.");
    }
  }

  const counts = Object.fromEntries(STATUSES.map((s) => [s, notes?.filter((n) => n.status === s).length ?? 0])) as Record<NoteStatus, number>;
  const shown = (notes ?? []).filter((n) => filter === "alle" || n.status === filter);

  return (
    <section aria-label="Notizen und Export">
      <div className="mx-box">
        <p className="mono-cap text-chalk-2">Export für die nächste Mix-Version</p>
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

      <div className="mx-row mt-6" role="group" aria-label="Filter">
        {(["offen", "akzeptiert", "abgelehnt", "erledigt", "alle"] as const).map((s) => (
          <button key={s} type="button" className="mx-chip" aria-pressed={filter === s} onClick={() => setFilter(s)}>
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
          return (
            <li key={n.id} className="mx-note" data-status={n.status}>
              <div className="mx-note-meta mono">
                <span>{w?.song ?? "Unbekannter Song"}</span>
                <span>{w?.version ?? "?"}</span>
                <span>{n.pos !== null ? fmtClock(n.pos) : "allgemein"}</span>
                {n.cat && <span>{n.cat}</span>}
                <span>{n.by}</span>
                <span>{fmtDate(n.at)}</span>
              </div>
              <p className="mx-note-text">{n.text}</p>
              <div className="mx-status mt-2" role="group" aria-label="Status">
                {STATUSES.map((s) => (
                  <button key={s} type="button" aria-pressed={n.status === s} data-s={s} onClick={() => setStatus(n, s)}>
                    {LABEL[s]}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

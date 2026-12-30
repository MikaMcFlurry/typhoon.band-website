"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientCatalog, Role } from "@/lib/mixing/types";
import AdminAccess from "./AdminAccess";
import AdminNotes from "./AdminNotes";
import { fmtDate, getJson, send } from "./api";
import SongPanel from "./SongPanel";

type Tab = "mixe" | "notizen" | "zugang";
const AUTO_SYNC_AFTER = 15 * 60 * 1000;

export default function MixApp({ role, name, placeholder }: { role: Role; name: string; placeholder: boolean }) {
  const admin = role === "admin";
  const [catalog, setCatalog] = useState<ClientCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("mixe");
  const [open, setOpen] = useState<string | null>(null);
  const [sync, setSync] = useState<{ busy: boolean; msg: string | null }>({ busy: false, msg: null });
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const autoSynced = useRef(false);

  const load = useCallback(async () => {
    try {
      const data = await getJson<ClientCatalog>("/api/mixing/catalog");
      setCatalog(data);
      setError(null);
      return data;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Katalog nicht ladbar.");
      return null;
    }
  }, []);

  const runSync = useCallback(async () => {
    setSync({ busy: true, msg: "Ordner wird eingelesen …" });
    try {
      const res = await send<{ added: number; complete: boolean; warnings: string[] }>("/api/mixing/admin/sync", {});
      await load();
      setSync({
        busy: false,
        msg:
          (res.added > 0 ? `${res.added} neue Einträge – verborgen, bis du sie freigibst.` : "Keine neuen Einträge.") +
          (res.complete ? "" : " Hinweis: Nicht alle Ordner konnten vollständig gelesen werden."),
      });
    } catch (e) {
      setSync({ busy: false, msg: e instanceof Error ? e.message : "Abgleich fehlgeschlagen." });
    }
  }, [load]);

  useEffect(() => {
    const onOut = () => window.location.reload();
    window.addEventListener("mix:signed-out", onOut);
    void load().then((data) => {
      // Admin: re-read the folder automatically when the import is stale.
      if (admin && data && !autoSynced.current && (!data.importedAt || Date.now() - data.importedAt > AUTO_SYNC_AFTER)) {
        autoSynced.current = true;
        void runSync();
      }
    });
    return () => window.removeEventListener("mix:signed-out", onOut);
  }, [admin, load, runSync]);

  async function logout() {
    try {
      await send("/api/mixing/session", {}, "DELETE");
    } finally {
      window.location.reload();
    }
  }

  async function revokeAll() {
    setConfirmRevoke(false);
    try {
      await send("/api/mixing/admin/share", { revokeAll: true });
      await load();
      setSync({ busy: false, msg: "Alle Freigaben zurückgenommen. Die Band sieht nichts mehr." });
    } catch (e) {
      setSync({ busy: false, msg: e instanceof Error ? e.message : "Nicht gespeichert." });
    }
  }

  function applyShared(shared: Record<string, number>) {
    setCatalog((c) =>
      c
        ? {
            ...c,
            songs: c.songs.map((s) => ({
              ...s,
              takes: s.takes.map((t) => ({
                ...t,
                entries: t.entries.map((e) => ({ ...e, shared: e.id in shared, sharedAt: shared[e.id] ?? null })),
              })),
            })),
          }
        : c,
    );
  }

  function applyTitle(songId: string, title: string) {
    setCatalog((c) => (c ? { ...c, songs: c.songs.map((s) => (s.id === songId ? { ...s, title } : s)) } : c));
  }

  const sharedCount = catalog?.songs.reduce((n, s) => n + s.takes.reduce((m, t) => m + t.entries.filter((e) => e.shared).length, 0), 0) ?? 0;

  return (
    <div className="mx-app">
      <header className="mx-top">
        <div className="shell mx-top-inner">
          <div className="min-w-0">
            <p className="mono-cap text-chalk-2">Typhoon · Mix-Review</p>
            <p className="mx-who">
              {name} <span className="mono-cap mx-badge">{admin ? "Admin" : "Band"}</span>
            </p>
          </div>
          <button type="button" className="btn-line btn-sm" onClick={logout}>
            Abmelden
          </button>
        </div>
        {admin && (
          <nav className="shell mx-tabs" aria-label="Bereiche">
            {(
              [
                ["mixe", "Mixe"],
                ["notizen", "Notizen & Export"],
                ["zugang", "Zugang"],
              ] as [Tab, string][]
            ).map(([id, label]) => (
              <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>
        )}
      </header>

      <main className="shell mx-main">
        {(placeholder || catalog?.placeholder) && (
          <p className="mx-banner" role="note">
            Testmodus: Platzhalter-Töne statt echter Mixe.
          </p>
        )}

        {tab === "mixe" && (
          <>
            {admin ? (
              <section className="mx-box mx-import" aria-label="Import und Freigaben">
                <div className="min-w-0">
                  <p className="mono-cap text-chalk-2">Ordner &amp; Freigaben</p>
                  <p className="mono mt-2">
                    Eingelesen: {fmtDate(catalog?.importedAt)}
                    {catalog?.indexStand ? ` · Hörindex: ${catalog.indexStand}` : ""}
                  </p>
                  <p className="mono mt-1">{sharedCount === 0 ? "Die Band sieht gerade nichts." : `Die Band sieht ${sharedCount} ${sharedCount === 1 ? "Version" : "Versionen"}.`}</p>
                  {sync.msg && (
                    <p className="mx-hint mt-2" role="status">
                      {sync.msg}
                    </p>
                  )}
                  {catalog?.warnings && catalog.warnings.length > 0 && (
                    <details className="mx-details mt-2">
                      <summary className="mono-cap">{catalog.warnings.length} Hinweise beim Einlesen</summary>
                      <ul className="mx-hint mt-2 list-disc pl-5">
                        {catalog.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                <div className="mx-import-actions">
                  <button type="button" className="btn-line btn-sm" onClick={runSync} disabled={sync.busy}>
                    {sync.busy ? "Liest ein …" : "Ordner neu einlesen"}
                  </button>
                  {confirmRevoke ? (
                    <>
                      <button type="button" className="btn-tape btn-sm" onClick={revokeAll}>
                        Ja, alles verbergen
                      </button>
                      <button type="button" className="btn-line btn-sm" onClick={() => setConfirmRevoke(false)}>
                        Abbrechen
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn-line btn-sm" onClick={() => setConfirmRevoke(true)} disabled={sharedCount === 0}>
                      Alle Freigaben zurücknehmen
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <section className="mx-intro">
                <h1 className="h-stage-sm">Hallo {name}</h1>
                <p className="copy mt-3">
                  Hier hörst du die Mixe, die Mika freigegeben hat. Versionen umschalten, an einer Stelle Notizen anheften, 1–5 bewerten. Bitte nichts weitergeben.
                </p>
              </section>
            )}

            {error && (
              <p className="st-field-error mt-4" role="alert">
                {error}
              </p>
            )}
            {!catalog && !error && <p className="mx-hint mt-6">Lädt …</p>}
            {catalog && catalog.songs.length === 0 && (
              <p className="copy mt-6">
                {admin
                  ? sync.busy
                    ? "Der Ordner wird gerade eingelesen …"
                    : "Noch keine Mixe eingelesen. „Ordner neu einlesen“ startet den Import."
                  : "Gerade ist nichts freigegeben. Mika meldet sich, sobald es etwas zu hören gibt."}
              </p>
            )}

            <ul className="mx-songs">
              {catalog?.songs.map((song) => {
                const entries = song.takes.flatMap((t) => t.entries);
                const current = entries.filter((e) => e.current).map((e) => e.code);
                const isOpen = open === song.id;
                return (
                  <li key={song.id} className="mx-song" data-open={isOpen ? "yes" : undefined}>
                    <button type="button" className="mx-song-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : song.id)}>
                      <span className="mx-song-code">{song.code}</span>
                      <span className="min-w-0">
                        <span className="mx-song-title">{song.title || song.folderLabel}</span>
                        <span className="mono mx-song-meta">
                          {entries.length} {entries.length === 1 ? "Version" : "Versionen"}
                          {current.length ? ` · aktuell ${[...new Set(current)].join(", ")}` : ""}
                          {admin ? ` · ${entries.filter((e) => e.shared).length} freigegeben` : ""}
                        </span>
                      </span>
                      <span className="mx-song-arrow" aria-hidden="true">
                        {isOpen ? "–" : "+"}
                      </span>
                    </button>
                    {isOpen && <SongPanel song={song} role={role} onShared={applyShared} onTitle={applyTitle} />}
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {admin && tab === "notizen" && <AdminNotes catalog={catalog} />}
        {admin && tab === "zugang" && <AdminAccess />}
      </main>
    </div>
  );
}

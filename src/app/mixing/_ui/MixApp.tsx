"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { ClientCatalog, ClientNote, Role } from "@/lib/mixing/types";
import AdminAccess from "./AdminAccess";
import AdminNotes from "./AdminNotes";
import { isComparisonTake } from "@/lib/mixing/recname";
import { fmtDate, getJson, send } from "./api";
import SongPanel, { type PlayerFocus } from "./SongPanel";

type Tab = "mixe" | "notizen" | "zugang";
const TAB_LABEL: Record<Tab, string> = { mixe: "Mixe", notizen: "Notizen & Export", zugang: "Zugang" };
const AUTO_SYNC_AFTER = 15 * 60 * 1000;
const POLL_MS = 45_000;

export default function MixApp({ role, name, placeholder }: { role: Role; name: string; placeholder: boolean }) {
  const admin = role === "admin";
  const [catalog, setCatalog] = useState<ClientCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("mixe");
  const [open, setOpen] = useState<string | null>(null);
  const [sync, setSync] = useState<{ busy: boolean; msg: string | null }>({ busy: false, msg: null });
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [focus, setFocus] = useState<(PlayerFocus & { n: number }) | null>(null);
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
      const res = await send<{ added: number; changed: number; sharesChecked?: boolean; complete: boolean; warnings: string[] }>(
        "/api/mixing/admin/sync",
        {},
      );
      await load();
      setSync({
        busy: false,
        msg:
          (res.added > 0 ? `${res.added} neue ${res.added === 1 ? "Version" : "Versionen"} eingelesen – verborgen, bis du sie freigibst.` : "Keine neuen Versionen.") +
          (res.changed > 0 ? ` ${res.changed} freigegebene ${res.changed === 1 ? "Version hat" : "Versionen haben"} sich geändert und ${res.changed === 1 ? "ist" : "sind"} für die Band verborgen, bis du erneut freigibst.` : "") +
          (res.sharesChecked === false ? " Die Freigaben konnten gerade nicht geprüft werden; geänderte Versionen bleiben trotzdem verborgen." : "") +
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

  // Shares and imports change on the server (the admin, another device): read
  // the catalog again now and then while the page is visible, so a version or
  // stems that are gone or changed stop here as well. A failed poll keeps
  // what is shown (a signed-out session reloads the page via api.ts). A read
  // without an answer gives up after 15 s, so one hanging request never
  // stops the polls after it. A call while a read is under way (the player
  // found a change just then) reads once more after it: that read may have
  // been answered before the change.
  useEffect(() => {
    let busy = false;
    let again = false;
    let over = false;
    const poll = async () => {
      if (over || document.visibilityState !== "visible") return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const cat = await getJson<ClientCatalog>("/api/mixing/catalog", { timeoutMs: 15_000 });
        if (!over) setCatalog(cat);
      } catch {
        // keep the last state
      } finally {
        busy = false;
      }
      if (again) {
        again = false;
        void poll();
      }
    };
    const id = setInterval(() => void poll(), POLL_MS);
    const onVisible = () => void poll();
    document.addEventListener("visibilitychange", onVisible);
    // The player found a version changed or gone: read again now, not in 45 s.
    window.addEventListener("mix:stale", onVisible);
    return () => {
      over = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("mix:stale", onVisible);
    };
  }, []);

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

  function applyShared(shared: Record<string, number>, changed: string[], stems: Record<string, number> = {}, stemsChanged: string[] = []) {
    const changedSet = new Set(changed);
    const stemsChangedSet = new Set(stemsChanged);
    setCatalog((c) =>
      c
        ? {
            ...c,
            songs: c.songs.map((s) => ({
              ...s,
              takes: s.takes.map((t) => ({
                ...t,
                entries: t.entries.map((e) => ({
                  ...e,
                  shared: e.id in shared,
                  sharedAt: shared[e.id] ?? null,
                  changed: changedSet.has(e.id),
                  stems: e.stems ? { ...e.stems, shared: e.id in stems, sharedAt: stems[e.id] ?? null, changed: stemsChangedSet.has(e.id) } : e.stems,
                })),
              })),
            })),
          }
        : c,
    );
  }

  function applyTitle(songId: string, title: string) {
    setCatalog((c) => (c ? { ...c, songs: c.songs.map((s) => (s.id === songId ? { ...s, title } : s)) } : c));
  }

  /**
   * From the notes overview: open the song at that version and position. A
   * note names its stored song; the song shown may gather several (song
   * order), so it is found by the version.
   */
  function openNote(note: ClientNote) {
    const songId = catalog?.songs.find((s) => s.takes.some((t) => t.entries.some((e) => e.id === note.entryId)))?.id ?? note.songId;
    setTab("mixe");
    setOpen(songId);
    setFocus((f) => ({ songId, entryId: note.entryId, pos: note.pos, n: (f?.n ?? 0) + 1 }));
  }

  const allEntries = catalog?.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)) ?? [];
  const sharedCount = allEntries.filter((e) => e.shared).length;
  const changedCount = allEntries.filter((e) => e.changed).length;
  const docked = tab === "mixe" && !!open && !!catalog?.songs.some((s) => s.id === open);

  return (
    <div className="mx-app" data-dock={docked ? "yes" : undefined}>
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
            {(Object.keys(TAB_LABEL) as Tab[]).map((id) => (
              <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
                {TAB_LABEL[id]}
              </button>
            ))}
          </nav>
        )}
      </header>

      <main className="shell mx-main">
        {admin && <h1 className="sr-only">Mix-Review · {TAB_LABEL[tab]}</h1>}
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
                  <h2 className="mx-h2">Ordner &amp; Freigaben</h2>
                  <p className="mono mt-2">
                    Eingelesen: {fmtDate(catalog?.importedAt, { year: true })}
                    {catalog?.indexStand ? ` · Hörindex: ${catalog.indexStand}` : ""}
                  </p>
                  <p className="mono mt-1">{sharedCount === 0 ? "Die Band sieht gerade nichts." : `Die Band sieht ${sharedCount} ${sharedCount === 1 ? "Version" : "Versionen"}.`}</p>
                  {changedCount > 0 && (
                    <p className="mx-hint mx-warn mt-1">
                      {changedCount === 1 ? "1 Version hat" : `${changedCount} Versionen haben`} sich seit der Freigabe geändert und {changedCount === 1 ? "ist" : "sind"} für die Band verborgen. Neu anhören und erneut freigeben.
                    </p>
                  )}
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
                  {!(placeholder || catalog?.placeholder) && (
                    <details className="mx-details mt-2">
                      <summary className="mono-cap">Grenze dieser Freigaben</summary>
                      <p className="mx-hint mt-2">
                        Die Seite liest den Drive-Ordner über seine Link-Freigabe. Wer den Drive-Link selbst kennt, kommt dort an alle Dateien –
                        an den Freigaben hier vorbei. Ganz schließen lässt sich das erst, wenn die Link-Freigabe des Ordners endet; dann braucht
                        diese Seite einen eigenen Drive-Zugang.
                      </p>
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
                        Ja, alle Freigaben zurücknehmen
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

            {[false, true].map((unassigned) => {
              const list = catalog?.songs.filter((s) => !!s.unassigned === unassigned) ?? [];
              if (!list.length) return null;
              return (
                <Fragment key={unassigned ? "rest" : "songs"}>
                  {/* Each list under its own heading, the songs one level below. */}
                  {unassigned ? (
                    <h2 className="mono-cap mx-songs-sep">Noch keinem Lied zugeordnet</h2>
                  ) : (
                    <h2 className="sr-only">{list.some((s) => s.ordered) ? "Lieder" : "Songs"}</h2>
                  )}
                  <ul className={unassigned ? "mx-songs mx-songs-rest" : "mx-songs"}>
                    {list.map((song) => {
                      const entries = song.takes.flatMap((t) => t.entries);
                      // A song of the song order: the days it was recorded on.
                      const days = [...new Set(song.takes.map((t) => t.rec?.label.split(" · ")[0]).filter(Boolean))];
                      const versions = entries.filter((e) => e.kind === "version" || e.kind === "candidate" || e.kind === "production" || e.kind === "hoermix").length;
                      const production = song.takes.some((t) => t.kind === "production");
                      const hoermix = entries.some((e) => e.newest);
                      const toCompare = entries.some((e) => e.candidate);
                      // A Hörvergleich counts once: its passages are not comparisons of their own.
                      const hoerCmp = song.takes.filter(isComparisonTake);
                      const others = entries.length - versions - hoerCmp.reduce((n, t) => n + t.entries.length, 0);
                      // The listed current version; with several days, of which day. A newest Hörmix says enough.
                      const current = hoermix
                        ? []
                        : [
                            ...new Set(
                              song.takes.flatMap((t) =>
                                t.entries.filter((e) => e.current).map((e) => (days.length > 1 && t.rec ? `${e.code} (${t.rec.label.split(" · ")[0]})` : e.code)),
                              ),
                            ),
                          ];
                      const isOpen = open === song.id;
                      const songFocus = focus && focus.songId === song.id ? focus : null;
                      return (
                        <li key={song.id} className="mx-song" data-open={isOpen ? "yes" : undefined}>
                          <h3 className="mx-song-h">
                          <button type="button" className="mx-song-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : song.id)}>
                            <span className="mx-song-code">{song.code}</span>
                            <span className="min-w-0">
                              <span className="mx-song-title">{song.title || song.folderLabel}</span>
                              <span className="mono mx-song-meta">
                                {days.length ? `Aufnahme ${days.join(" + ")} · ` : ""}
                                {versions > 0 ? `${versions} ${versions === 1 ? "Version" : "Versionen"}` : ""}
                                {others > 0 ? `${versions > 0 ? " · " : ""}${others} ${others === 1 ? "Vergleich" : "Vergleiche"}` : ""}
                                {hoerCmp.length > 0
                                  ? `${versions + others > 0 ? " · " : ""}${hoerCmp.length} ${hoerCmp.length === 1 ? "Hörvergleich" : "Hörvergleiche"}`
                                  : ""}
                                {current.length ? ` · aktuell ${current.join(", ")}` : ""}
                                {hoermix ? " · aktueller Hörmix" : production ? " · Produktionsmix" : ""}
                                {toCompare ? " · neu zum Vergleich" : ""}
                                {admin ? ` · ${entries.filter((e) => e.shared).length} freigegeben` : ""}
                              </span>
                            </span>
                            <span className="mx-song-arrow" aria-hidden="true">
                              {isOpen ? "–" : "+"}
                            </span>
                          </button>
                          </h3>
                          {isOpen && (
                            <SongPanel
                              key={songFocus ? `${song.id}:${songFocus.n}` : song.id}
                              song={song}
                              role={role}
                              focus={songFocus}
                              placeholder={placeholder || !!catalog?.placeholder}
                              onShared={applyShared}
                              onTitle={applyTitle}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </Fragment>
              );
            })}
          </>
        )}

        {admin && tab === "notizen" && <AdminNotes catalog={catalog} onOpen={openNote} />}
        {admin && tab === "zugang" && <AdminAccess />}
      </main>
    </div>
  );
}

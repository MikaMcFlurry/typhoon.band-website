"use client";

import { useEffect, useMemo, useState } from "react";
import type { HandoffState, PackageView } from "@/lib/mixing/handoff";
import type { ClientCatalog, ClientNote } from "@/lib/mixing/types";
import { fmtClock, fmtDate, getJson, send } from "./api";

// Mika authorises accepted notes of one production version as a frozen
// change package for the mixing workflow, and can withdraw it again. The
// pick-up service on the studio PC collects it; a delivered mix appears after
// "Ordner neu einlesen" as "nicht gemastert", visible only to the admin.

const STATE_LABEL: Record<HandoffState, string> = {
  freigegeben: "Freigegeben · wartet auf Abholung",
  abgeholt: "Abgeholt",
  "in-arbeit": "In Arbeit",
  "rueckzug-angefragt": "Rückzug angefragt",
  zurueckgezogen: "Zurückgezogen",
  fehlgeschlagen: "Fehlgeschlagen",
  geliefert: "Geliefert",
};
const OPEN: ReadonlySet<HandoffState> = new Set(["freigegeben", "abgeholt", "in-arbeit"]);
const ENDED_UNUSED: ReadonlySet<HandoffState> = new Set(["zurueckgezogen", "fehlgeschlagen"]);

/** A fresh id per authorisation: a retry of the same click never makes a second package. */
function newRequestId() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Nicht möglich.");

export default function AdminHandoff({ catalog, notes }: { catalog: ClientCatalog | null; notes: ClientNote[] | null }) {
  const [packages, setPackages] = useState<PackageView[] | null>(null);
  const [entryId, setEntryId] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [requestId, setRequestId] = useState(newRequestId);
  const [confirming, setConfirming] = useState(false);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const reload = () =>
    getJson<{ packages: PackageView[] }>("/api/mixing/admin/handoff")
      .then((d) => setPackages(d.packages))
      .catch((e) => setError(message(e)));

  useEffect(() => {
    getJson<{ packages: PackageView[] }>("/api/mixing/admin/handoff")
      .then((d) => setPackages(d.packages))
      .catch((e) => setError(message(e)));
  }, []);

  // Production versions by id, with a readable name.
  const versions = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of catalog?.songs ?? [])
      for (const t of s.takes)
        if (t.kind === "production")
          for (const e of t.entries) if (e.kind === "production") m.set(e.id, `${s.code} ${s.title || s.folderLabel} · ${e.label}`);
    return m;
  }, [catalog]);

  // Accepted notes of production versions that are in no package yet (a
  // withdrawn or failed package frees its notes again).
  const byEntry = useMemo(() => {
    const taken = new Set((packages ?? []).filter((p) => !ENDED_UNUSED.has(p.state)).flatMap((p) => p.noteIds));
    const m = new Map<string, ClientNote[]>();
    for (const n of notes ?? []) {
      if (n.status !== "akzeptiert" || taken.has(n.id) || !versions.has(n.entryId)) continue;
      m.set(n.entryId, [...(m.get(n.entryId) ?? []), n]);
    }
    for (const list of m.values()) list.sort((a, b) => (a.pos ?? -1) - (b.pos ?? -1) || a.at - b.at);
    return m;
  }, [notes, packages, versions]);

  const chosen = byEntry.has(entryId) ? entryId : "";
  const list = chosen ? byEntry.get(chosen)! : [];

  function choose(id: string) {
    setEntryId(id);
    setPicked(new Set((byEntry.get(id) ?? []).map((n) => n.id)));
    setRequestId(newRequestId());
    setConfirming(false);
    setDone(null);
    setError(null);
  }

  function toggle(id: string) {
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setConfirming(false);
  }

  const chosenIds = list.filter((n) => picked.has(n.id)).map((n) => n.id);

  async function authorize() {
    if (!chosen || !chosenIds.length) return;
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ package: PackageView }>("/api/mixing/admin/handoff", { action: "authorize", entryId: chosen, noteIds: chosenIds, requestId });
      setDone(`Änderungspaket freigegeben: ${res.package.noteIds.length} Notiz${res.package.noteIds.length === 1 ? "" : "en"}, Kennung ${res.package.pkgId.slice(0, 12)}.`);
      setEntryId("");
      setPicked(new Set());
      setRequestId(newRequestId());
      setConfirming(false);
      await reload();
    } catch (e) {
      // The request id stays: trying again returns the same package.
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(pkgId: string) {
    setBusy(true);
    setError(null);
    try {
      await send("/api/mixing/admin/handoff", { action: "withdraw", pkgId });
      setWithdrawing(null);
      await reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-box mt-4" aria-labelledby="mx-handoff-h">
      <h2 className="mx-h2" id="mx-handoff-h">
        Änderungspaket an die Mischung
      </h2>
      <p className="copy mt-2">
        Akzeptierte Notizen einer Produktionsfassung als festes Paket freigeben. Der Abholdienst auf dem Studio-PC gibt es an die Mischung; die neue
        Fassung erscheint danach hier als „Mix … (nicht gemastert)“, nur für dich sichtbar.
      </p>
      <p className="mx-hint mt-1">Notiztexte bleiben Wortlaut und werden nie als Befehl ausgeführt. Spätere Notizen brauchen ein neues Paket. Kein Mastering, nichts wird geteilt.</p>

      {byEntry.size === 0 ? (
        <p className="mx-hint mt-4">{notes && packages ? "Keine akzeptierten Notizen zu Produktionsfassungen, die noch in keinem Paket sind." : "Lädt …"}</p>
      ) : (
        <div className="st-field mt-4">
          <label htmlFor="mx-handoff-entry">Fassung</label>
          <select id="mx-handoff-entry" value={chosen} onChange={(e) => choose(e.target.value)}>
            <option value="">Bitte wählen …</option>
            {[...byEntry.keys()].map((id) => (
              <option key={id} value={id}>
                {versions.get(id)} ({byEntry.get(id)!.length})
              </option>
            ))}
          </select>
        </div>
      )}

      {chosen && (
        <fieldset className="mt-4">
          <legend className="mx-hint">Notizen im Paket</legend>
          {list.map((n) => (
            <label key={n.id} className="mx-check">
              <input type="checkbox" checked={picked.has(n.id)} onChange={() => toggle(n.id)} />
              <span className="min-w-0 break-words">
                <span className="mono">{n.pos !== null ? fmtClock(n.pos) : "Allgemein"}</span>
                {n.cat ? ` · ${n.cat}` : ""} · {n.text}
              </span>
            </label>
          ))}
          {!confirming ? (
            <button type="button" className="btn-tape btn-sm mt-3" disabled={busy || !chosenIds.length} onClick={() => setConfirming(true)}>
              Paket freigeben …
            </button>
          ) : (
            <div className="mt-3" role="group" aria-label="Freigabe bestätigen">
              <p className="copy">
                {chosenIds.length} Notiz{chosenIds.length === 1 ? "" : "en"} für {versions.get(chosen)} verbindlich freigeben? Danach ist das Paket eingefroren.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className="btn-tape btn-sm" disabled={busy} onClick={authorize}>
                  {busy ? "Gibt frei …" : "Verbindlich freigeben"}
                </button>
                <button type="button" className="btn-line btn-sm" disabled={busy} onClick={() => setConfirming(false)}>
                  Abbrechen
                </button>
              </div>
            </div>
          )}
        </fieldset>
      )}

      {error && (
        <p className="st-field-error mt-3" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="mx-hint mt-3" role="status">
          {done}
        </p>
      )}

      {packages && packages.length > 0 && (
        <>
          <h3 className="mx-hint mt-6">Pakete</h3>
          <ul className="mx-notes mt-2">
            {packages.map((p) => (
              <li key={p.pkgId} className="mx-note" data-status={p.state === "geliefert" ? "akzeptiert" : ENDED_UNUSED.has(p.state) ? "erledigt" : "offen"}>
                <div className="mx-note-meta mono">
                  <span>
                    {p.nummer} {p.song}
                  </span>
                  <span>
                    V{p.version}
                    {p.variante ? ` ${p.variante}` : ""} · Aufnahme {p.datum}.
                  </span>
                  <span>
                    {p.noteIds.length} Notiz{p.noteIds.length === 1 ? "" : "en"}
                  </span>
                  <span>{fmtDate(Date.parse(p.authorizedAt))}</span>
                </div>
                <div className="mx-note-actions mt-2">
                  <span className="mx-badge mx-badge-strong">
                    {STATE_LABEL[p.state]}
                    {p.state === "geliefert" && p.delivered !== null ? ` als V${p.delivered}` : ""}
                  </span>
                  {p.state === "rueckzug-angefragt" && <span className="mx-hint">Wartet auf Antwort der Mixing-Seite.</span>}
                  {p.state === "geliefert" && p.withdrawAsked && <span className="mx-hint">War schon fertig: der Rückzug kam zu spät.</span>}
                  {OPEN.has(p.state) &&
                    (withdrawing === p.pkgId ? (
                      <span className="flex flex-wrap gap-2">
                        <button type="button" className="btn-line btn-sm" disabled={busy} onClick={() => withdraw(p.pkgId)}>
                          Ja, zurückziehen
                        </button>
                        <button type="button" className="btn-line btn-sm" disabled={busy} onClick={() => setWithdrawing(null)}>
                          Abbrechen
                        </button>
                      </span>
                    ) : (
                      <button type="button" className="btn-line btn-sm" disabled={busy} onClick={() => setWithdrawing(p.pkgId)}>
                        Zurückziehen
                      </button>
                    ))}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

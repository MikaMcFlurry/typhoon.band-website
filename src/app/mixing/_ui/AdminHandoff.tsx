"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
const notesWord = (n: number) => `${n} Notiz${n === 1 ? "" : "en"}`;
/** Long button labels wrap on narrow phones instead of widening the panel. */
const WRAP = "max-w-full whitespace-normal py-2 text-center leading-tight";

type Overview = { packages: PackageView[]; blocked?: Record<string, string> };
/** A production version: "01 Titel", "01 Titel · V3 Originalorgel (nicht gemastert)" and its full label. */
type Version = { song: string; name: string; full: string };

export default function AdminHandoff({ catalog, notes }: { catalog: ClientCatalog | null; notes: ClientNote[] | null }) {
  const [packages, setPackages] = useState<PackageView[] | null>(null);
  const [blocked, setBlocked] = useState<Record<string, string>>({});
  const [entryId, setEntryId] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [requestId, setRequestId] = useState(newRequestId);
  const [confirming, setConfirming] = useState(false);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Where keyboard focus goes after the next render (an element id).
  const focusTo = useRef<string | null>(null);

  useEffect(() => {
    if (!focusTo.current) return;
    document.getElementById(focusTo.current)?.focus();
    focusTo.current = null;
  });

  const apply = (d: Overview) => {
    setPackages(d.packages);
    setBlocked(d.blocked ?? {});
  };
  const reload = () =>
    getJson<Overview>("/api/mixing/admin/handoff")
      .then(apply)
      .catch((e) => setError(message(e)));

  useEffect(() => {
    getJson<Overview>("/api/mixing/admin/handoff")
      .then((d) => {
        setPackages(d.packages);
        setBlocked(d.blocked ?? {});
      })
      .catch((e) => setError(message(e)));
  }, []);

  // Production versions by id, with readable names (older ones too: packages name them).
  const versions = useMemo(() => {
    const m = new Map<string, Version>();
    for (const s of catalog?.songs ?? [])
      for (const t of s.takes)
        if (t.kind === "production")
          for (const e of t.entries)
            if (e.kind === "production") {
              const song = `${s.code} ${s.title || s.folderLabel}`;
              m.set(e.id, { song, name: `${song} · ${e.code}${e.mastered === false ? " (nicht gemastert)" : ""}`, full: e.label });
            }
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

  // Only a version that can get a package now can be chosen (the server says why not).
  const chosen = byEntry.has(entryId) && !blocked[entryId] ? entryId : "";
  const list = chosen ? byEntry.get(chosen)! : [];
  const version = chosen ? versions.get(chosen)! : null;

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

  function ask() {
    setConfirming(true);
    setDone(null);
    focusTo.current = "mx-handoff-ask";
  }

  function keep() {
    setConfirming(false);
    focusTo.current = "mx-handoff-go";
  }

  async function authorize() {
    if (!chosen || !chosenIds.length) return;
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ package: PackageView }>("/api/mixing/admin/handoff", { action: "authorize", entryId: chosen, noteIds: chosenIds, requestId });
      setDone(`Änderungspaket freigegeben: ${notesWord(res.package.noteIds.length)}. Es wartet jetzt auf Abholung.`);
      setEntryId("");
      setPicked(new Set());
      setRequestId(newRequestId());
      setConfirming(false);
      focusTo.current = "mx-handoff-status";
      await reload();
    } catch (e) {
      // The request id stays: trying again returns the same package.
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  function askWithdraw(pkgId: string) {
    setWithdrawing(pkgId);
    setDone(null);
    setError(null);
    focusTo.current = `mx-wd-ask-${pkgId}`;
  }

  function keepPackage(pkgId: string) {
    setWithdrawing(null);
    focusTo.current = `mx-wd-${pkgId}`;
  }

  async function withdraw(pkgId: string) {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await send<{ state: HandoffState }>("/api/mixing/admin/handoff", { action: "withdraw", pkgId });
      setDone(
        res.state === "zurueckgezogen"
          ? "Paket zurückgezogen. Die Notizen sind wieder frei."
          : "Rückzug angefragt. Die Mischung bestätigt ihn oder liefert die schon fertige Fassung.",
      );
      setWithdrawing(null);
      focusTo.current = "mx-handoff-status";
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
        Akzeptierte Notizen einer Produktionsfassung als festes Paket an die Mischung freigeben. Der Abholdienst auf dem Studio-PC holt es ab; die neue
        Fassung erscheint danach unter „Mixe“ als „Mix … (nicht gemastert)“, nur für dich sichtbar.
      </p>
      <p className="mx-hint mt-1">
        Notiztexte werden unverändert als Text weitergegeben, nie als Befehl ausgeführt. Spätere Notizen brauchen ein neues Paket. Kein Mastering, nicht für
        die Band freigegeben.
      </p>

      {byEntry.size === 0 ? (
        <p className="mx-hint mt-4">{notes && packages ? "Gerade keine freien akzeptierten Notizen zu einer Produktionsfassung." : "Lädt …"}</p>
      ) : (
        <div className="st-field mt-4">
          <label htmlFor="mx-handoff-entry">Fassung</label>
          <select id="mx-handoff-entry" value={chosen} onChange={(e) => choose(e.target.value)} aria-describedby={version ? "mx-handoff-full" : undefined}>
            <option value="">Bitte wählen …</option>
            {[...byEntry.keys()].map((id) => (
              <option key={id} value={id} disabled={!!blocked[id]}>
                {versions.get(id)!.name} ({byEntry.get(id)!.length}){blocked[id] ? ` – ${blocked[id]}` : ""}
              </option>
            ))}
          </select>
          {version && (
            <p className="mx-hint mt-1 break-words" id="mx-handoff-full">
              {version.full}
            </p>
          )}
        </div>
      )}

      {chosen && version && (
        <fieldset className="mt-4">
          <legend className="mono-cap text-chalk-2">Notizen im Paket</legend>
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
            <button type="button" id="mx-handoff-go" className={`btn-tape btn-sm mt-3 ${WRAP}`} disabled={busy || !chosenIds.length} onClick={ask}>
              An die Mischung freigeben …
            </button>
          ) : (
            <div className="mt-3" role="group" aria-label="Freigabe bestätigen">
              <p className="copy" id="mx-handoff-ask" tabIndex={-1}>
                {notesWord(chosenIds.length)} für „{version.name}“ verbindlich freigeben? Danach ist das Paket eingefroren.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className={`btn-tape btn-sm ${WRAP}`} disabled={busy} onClick={authorize}>
                  {busy ? "Gibt frei …" : "Verbindlich an die Mischung freigeben"}
                </button>
                <button type="button" className="btn-line btn-sm" disabled={busy} onClick={keep}>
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
      {/* Always there, so screen readers announce what changes in it. */}
      <p className={done ? "mx-hint mt-3" : "sr-only"} role="status" id="mx-handoff-status" tabIndex={-1}>
        {done}
      </p>

      {packages && packages.length > 0 && (
        <>
          <h3 className="mono-cap mt-6 text-chalk-2">Pakete</h3>
          <ul className="mx-notes mt-2">
            {packages.map((p) => {
              const song = versions.get(p.entryId)?.song ?? `${p.nummer} ${p.song}`;
              const what = `${song} V${p.version}${p.variante ? ` ${p.variante}` : ""}`;
              const active = OPEN.has(p.state) || p.state === "rueckzug-angefragt" || p.state === "geliefert";
              return (
                <li
                  key={p.pkgId}
                  className="mx-note"
                  data-status={p.state === "geliefert" ? "akzeptiert" : p.state === "fehlgeschlagen" ? "abgelehnt" : p.state === "zurueckgezogen" ? "erledigt" : "offen"}
                >
                  <div className="mx-note-meta mono">
                    <span>{song}</span>
                    <span>
                      V{p.version}
                      {p.variante ? ` ${p.variante}` : ""}
                    </span>
                    <span>Aufnahme {p.datum}.</span>
                    <span>{notesWord(p.noteIds.length)}</span>
                    <span>{fmtDate(Date.parse(p.authorizedAt))}</span>
                  </div>
                  <div className="mx-note-actions mt-2">
                    <span className={active ? "mx-badge mx-badge-strong" : "mx-badge"}>
                      {STATE_LABEL[p.state]}
                      {p.state === "geliefert" && p.delivered !== null ? ` als V${p.delivered}` : ""}
                    </span>
                    {p.state === "rueckzug-angefragt" && <span className="mx-hint">Wartet auf Bestätigung aus der Mischung.</span>}
                    {p.state === "geliefert" && p.withdrawAsked && <span className="mx-hint">War schon fertig: Der Rückzug kam zu spät.</span>}
                    {p.state === "fehlgeschlagen" && <span className="mx-hint">Die Notizen sind wieder frei für ein neues Paket.</span>}
                    {OPEN.has(p.state) &&
                      (withdrawing === p.pkgId ? (
                        <div className="w-full" role="group" aria-label={`Rückzug bestätigen: ${what}`}>
                          <p className="copy" id={`mx-wd-ask-${p.pkgId}`} tabIndex={-1}>
                            {p.state === "freigegeben"
                              ? "Paket sofort zurückziehen? Deine Notizen bleiben erhalten und können neu gewählt werden."
                              : "Rückzug anfragen? Falls die Mischung schneller fertig wird, erscheint die neue Fassung trotzdem."}
                          </p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button type="button" className={`btn-tape btn-sm ${WRAP}`} disabled={busy} onClick={() => withdraw(p.pkgId)}>
                              {p.state === "freigegeben" ? "Ja, zurückziehen" : "Ja, Rückzug anfragen"}
                            </button>
                            <button type="button" className="btn-line btn-sm" disabled={busy} onClick={() => keepPackage(p.pkgId)}>
                              Abbrechen
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button type="button" id={`mx-wd-${p.pkgId}`} className="btn-line btn-sm" disabled={busy} onClick={() => askWithdraw(p.pkgId)}>
                          Zurückziehen<span className="sr-only">: {what}</span>
                        </button>
                      ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

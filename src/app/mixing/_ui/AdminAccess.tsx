"use client";

import { useCallback, useEffect, useState } from "react";
import { fmtDate, getJson, send } from "./api";

// A long random password from the browser's CSPRNG (never sent anywhere
// until Mika saves it). Unambiguous characters only, easy to dictate.
function suggestion(len = 24) {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const out: string[] = [];
  const buf = new Uint32Array(len * 2);
  crypto.getRandomValues(buf);
  for (const v of buf) {
    if (v >= Math.floor(2 ** 32 / alphabet.length) * alphabet.length) continue;
    out.push(alphabet[v % alphabet.length]);
    if (out.length === len) break;
  }
  return out.join("").replace(/(.{6})(?=.)/g, "$1-");
}

export default function AdminAccess() {
  const [sessions, setSessions] = useState<{ name: string; created: number; expires: number }[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);

  const load = useCallback(() => {
    getJson<{ band: { name: string; created: number; expires: number }[] }>("/api/mixing/admin/access")
      .then((d) => setSessions(d.band))
      .catch((e) => setError(e instanceof Error ? e.message : "Nicht ladbar."));
  }, []);
  useEffect(load, [load]);

  async function endBand() {
    setConfirmEnd(false);
    setError(null);
    try {
      await send("/api/mixing/admin/access", { action: "end-band-sessions" });
      setMsg("Alle Band-Sitzungen beendet.");
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nicht gespeichert.");
    }
  }

  return (
    <section aria-label="Zugang">
      <div className="mx-box">
        <h2 className="mono-cap text-chalk-2">Angemeldete Band-Geräte</h2>
        {!sessions && !error && <p className="mx-hint mt-2">Lädt …</p>}
        {sessions && sessions.length === 0 && <p className="mx-hint mt-2">Gerade ist niemand aus der Band angemeldet.</p>}
        {sessions && sessions.length > 0 && (
          <ul className="mono mt-3 space-y-1">
            {sessions.map((s, i) => (
              <li key={i}>
                {s.name} · seit {fmtDate(s.created)} · gültig bis {fmtDate(s.expires, { year: true })}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          {confirmEnd ? (
            <>
              <button type="button" className="btn-tape btn-sm" onClick={endBand}>
                Ja, alle abmelden
              </button>
              <button type="button" className="btn-line btn-sm" onClick={() => setConfirmEnd(false)}>
                Abbrechen
              </button>
            </>
          ) : (
            <button type="button" className="btn-line btn-sm" onClick={() => setConfirmEnd(true)} disabled={!sessions?.length}>
              Alle Band-Sitzungen beenden
            </button>
          )}
        </div>
        {msg && (
          <p className="mx-hint mt-3" role="status">
            {msg}
          </p>
        )}
        {error && (
          <p className="st-field-error mt-3" role="alert">
            {error}
          </p>
        )}
      </div>

      <PasswordForm
        kind="band"
        title="Band-Passwort ändern"
        hint="Danach sind alle Band-Geräte abgemeldet. Das neue Passwort gibst du der Band selbst weiter."
        onDone={load}
      />
      <PasswordForm kind="admin" title="Admin-Passwort ändern" hint="Danach bist du überall abgemeldet und meldest dich mit dem neuen Passwort an." onDone={() => window.location.reload()} />
    </section>
  );
}

function PasswordForm({ kind, title, hint, onDone }: { kind: "band" | "admin"; title: string; hint: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [current, setCurrent] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // The new band password stays on screen (this page only) until hidden, so
  // it can be copied and passed on; it is never stored in the browser.
  const [savedBand, setSavedBand] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const min = kind === "admin" ? 20 : 16;

  async function copy(value: string, what: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
    } catch {
      setCopied(null);
      setError("Kopieren nicht möglich – bitte von Hand markieren.");
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setDone(null);
    setCopied(null);
    try {
      await send("/api/mixing/admin/access", { action: `${kind}-password`, password, current });
      if (kind === "band") setSavedBand(password);
      setPassword("");
      setCurrent("");
      setShow(false);
      setDone(kind === "band" ? "Band-Passwort geändert, alle Band-Geräte abgemeldet." : "Admin-Passwort geändert.");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mx-box mt-4" onSubmit={submit}>
      <h2 className="mono-cap text-chalk-2">{title}</h2>
      <p className="mx-hint mt-1">{hint}</p>
      <div className="st-field mt-4">
        <label htmlFor={`pw-${kind}`}>Neues Passwort (mind. {min} Zeichen)</label>
        <input
          id={`pw-${kind}`}
          type={show ? "text" : "password"}
          autoComplete="new-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setCopied(null);
          }}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-line btn-sm"
          onClick={() => {
            setPassword(suggestion(kind === "admin" ? 30 : 24));
            setShow(true);
            setCopied(null);
          }}
        >
          Vorschlag erzeugen
        </button>
        <button type="button" className="btn-line btn-sm" onClick={() => setShow((v) => !v)}>
          {show ? "Verbergen" : "Anzeigen"}
        </button>
        <button type="button" className="btn-line btn-sm" onClick={() => copy(password, "neu")} disabled={!password}>
          {copied === "neu" ? "Kopiert" : "Kopieren"}
        </button>
      </div>
      <div className="st-field mt-4">
        <label htmlFor={`cur-${kind}`}>Aktuelles Admin-Passwort</label>
        <input id={`cur-${kind}`} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      </div>
      {error && (
        <p className="st-field-error mt-3" role="alert">
          {error}
        </p>
      )}
      <button className="btn-tape btn-sm mt-4" type="submit" disabled={busy || password.length < min || !current}>
        {busy ? "Speichert …" : "Passwort ändern"}
      </button>
      {done && (
        <p className="mx-hint mt-3" role="status">
          {done}
        </p>
      )}
      {savedBand && (
        <div className="mx-saved mt-3">
          <p className="mx-hint">Neues Band-Passwort:</p>
          <p className="mono mx-secret">{savedBand}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className="btn-line btn-sm" onClick={() => copy(savedBand, "band")}>
              {copied === "band" ? "Kopiert" : "Kopieren"}
            </button>
            <button
              type="button"
              className="btn-line btn-sm"
              onClick={() => {
                setSavedBand(null);
                setCopied(null);
              }}
            >
              Ausblenden
            </button>
          </div>
        </div>
      )}
    </form>
  );
}

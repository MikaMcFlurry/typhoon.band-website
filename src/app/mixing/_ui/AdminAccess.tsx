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

  const load = useCallback(() => {
    getJson<{ band: { name: string; created: number; expires: number }[] }>("/api/mixing/admin/access")
      .then((d) => setSessions(d.band))
      .catch((e) => setError(e instanceof Error ? e.message : "Nicht ladbar."));
  }, []);
  useEffect(load, [load]);

  async function endBand() {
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
        <p className="mono-cap text-chalk-2">Angemeldete Band-Geräte</p>
        {!sessions && !error && <p className="mx-hint mt-2">Lädt …</p>}
        {sessions && sessions.length === 0 && <p className="mx-hint mt-2">Gerade ist niemand aus der Band angemeldet.</p>}
        {sessions && sessions.length > 0 && (
          <ul className="mono mt-3 space-y-1">
            {sessions.map((s, i) => (
              <li key={i}>
                {s.name} · seit {fmtDate(s.created)} · gültig bis {fmtDate(s.expires)}
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="btn-line btn-sm mt-4" onClick={endBand} disabled={!sessions?.length}>
          Alle Band-Sitzungen beenden
        </button>
      </div>

      <PasswordForm
        kind="band"
        title="Band-Passwort ändern"
        hint="Danach sind alle Band-Geräte abgemeldet. Das neue Passwort gibst du der Band selbst weiter."
        onDone={(m) => {
          setMsg(m);
          load();
        }}
      />
      <PasswordForm kind="admin" title="Admin-Passwort ändern" hint="Danach bist du überall abgemeldet und meldest dich mit dem neuen Passwort an." onDone={() => window.location.reload()} />

      {msg && (
        <p className="mx-hint mt-4" role="status">
          {msg}
        </p>
      )}
      {error && (
        <p className="st-field-error mt-4" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function PasswordForm({ kind, title, hint, onDone }: { kind: "band" | "admin"; title: string; hint: string; onDone: (msg: string) => void }) {
  const [password, setPassword] = useState("");
  const [current, setCurrent] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const min = kind === "admin" ? 20 : 16;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await send("/api/mixing/admin/access", { action: `${kind}-password`, password, current });
      setPassword("");
      setCurrent("");
      onDone(kind === "band" ? "Band-Passwort geändert, alle Band-Geräte abgemeldet." : "Admin-Passwort geändert.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nicht gespeichert.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mx-box mt-4" onSubmit={submit}>
      <p className="mono-cap text-chalk-2">{title}</p>
      <p className="mx-hint mt-1">{hint}</p>
      <div className="st-field mt-4">
        <label htmlFor={`pw-${kind}`}>Neues Passwort (mind. {min} Zeichen)</label>
        <input id={`pw-${kind}`} type={show ? "text" : "password"} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-line btn-sm"
          onClick={() => {
            setPassword(suggestion(kind === "admin" ? 30 : 24));
            setShow(true);
          }}
        >
          Vorschlag erzeugen
        </button>
        <button type="button" className="btn-line btn-sm" onClick={() => setShow((v) => !v)}>
          {show ? "Verbergen" : "Anzeigen"}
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
    </form>
  );
}

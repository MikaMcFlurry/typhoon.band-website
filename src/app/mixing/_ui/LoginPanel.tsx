"use client";

import { useState } from "react";
import { send } from "./api";

// Band: separate band password + a short self-chosen name (labels feedback,
// no proof of identity). Admin: Mika's own password.
export default function LoginPanel() {
  const [role, setRole] = useState<"band" | "admin">("band");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await send("/api/mixing/session", { role, name: role === "band" ? name : undefined, password });
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Anmeldung fehlgeschlagen.");
      setBusy(false);
    }
  }

  return (
    <main className="mx-gate">
      <form className="mx-gate-box" onSubmit={submit} noValidate>
        <p className="mono-cap text-chalk-2">Typhoon · privat</p>
        <h1 className="h-stage-sm mt-3">Mix-Review</h1>
        <p className="copy mt-3">Neue Mixe anhören, vergleichen und Notizen hinterlassen.</p>

        <fieldset className="st-choices mt-7">
          <legend>Zugang</legend>
          <div className="flex flex-wrap gap-2">
            <label className="st-chip">
              <input type="radio" name="role" value="band" checked={role === "band"} onChange={() => setRole("band")} />
              <span>Band</span>
            </label>
            <label className="st-chip">
              <input type="radio" name="role" value="admin" checked={role === "admin"} onChange={() => setRole("admin")} />
              <span>Admin</span>
            </label>
          </div>
        </fieldset>

        {role === "band" && (
          <div className="st-field mt-6">
            <label htmlFor="mx-name">Dein Name</label>
            <input
              id="mx-name"
              autoComplete="username"
              maxLength={40}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Jonas"
              required
            />
            <p className="st-field-hint">Steht an deinen Notizen. Kurz reicht.</p>
          </div>
        )}

        <div className="st-field mt-6">
          <label htmlFor="mx-pw">{role === "band" ? "Band-Passwort" : "Admin-Passwort"}</label>
          <input
            id="mx-pw"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>

        {error && (
          <p className="st-field-error mt-4" role="alert">
            {error}
          </p>
        )}

        <button className="btn-tape mt-7 w-full" type="submit" disabled={busy || !password || (role === "band" && name.trim().length < 2)}>
          {busy ? "Prüfe …" : "Anmelden"}
        </button>
        <p className="st-field-hint mt-5">Nur für Typhoon. Die Mixe sind unveröffentlicht und nicht zum Weitergeben gedacht.</p>
      </form>
    </main>
  );
}

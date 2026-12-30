"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { send } from "./api";

type Role = "band" | "admin";

// Band: separate band password + a short self-chosen name (labels feedback,
// no proof of identity). Admin: Mika's own password.
//
// The fields are uncontrolled on purpose: on a slow phone people start typing
// before the page is interactive, and a controlled field would be emptied when
// React takes over. The state below only drives the button; the values sent
// are read from the fields themselves.
export default function LoginPanel() {
  const form = useRef<HTMLFormElement>(null);
  const [role, setRole] = useState<Role>("band");
  const [nameOk, setNameOk] = useState(false);
  const [hasPassword, setHasPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sync = useCallback(() => {
    const f = form.current;
    if (!f) return;
    const value = (id: string) => f.querySelector<HTMLInputElement>("#" + id)?.value ?? "";
    setRole(f.querySelector<HTMLInputElement>("input[name=role]:checked")?.value === "admin" ? "admin" : "band");
    setNameOk(value("mx-name").trim().length >= 2);
    setHasPassword(!!value("mx-pw"));
  }, []);
  // Pick up whatever was typed or chosen before hydration.
  useEffect(() => sync(), [sync]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const f = form.current;
    const password = f?.querySelector<HTMLInputElement>("#mx-pw")?.value ?? "";
    const name = f?.querySelector<HTMLInputElement>("#mx-name")?.value ?? "";
    const as: Role = f?.querySelector<HTMLInputElement>("input[name=role]:checked")?.value === "admin" ? "admin" : "band";
    if (!password || (as === "band" && name.trim().length < 2)) return;
    setBusy(true);
    setError(null);
    try {
      await send("/api/mixing/session", { role: as, name: as === "band" ? name : undefined, password });
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Anmeldung fehlgeschlagen.");
      setBusy(false);
    }
  }

  return (
    <main className="mx-gate">
      <form ref={form} className="mx-gate-box" onSubmit={submit} onInput={sync} onChange={sync} noValidate>
        <h1 className="h-stage-sm">Typhoon Mix-Review</h1>
        <p className="copy mt-3">Neue Mixe anhören, vergleichen und Notizen hinterlassen.</p>

        <fieldset className="st-choices mt-7">
          <legend>Zugang</legend>
          <div className="flex flex-wrap gap-2">
            <label className="st-chip mx-role">
              <input type="radio" name="role" value="band" defaultChecked />
              <span>Band</span>
            </label>
            <label className="st-chip mx-role">
              <input type="radio" name="role" value="admin" />
              <span>Admin</span>
            </label>
          </div>
        </fieldset>

        {role === "band" && (
          <div className="st-field mt-6">
            <label htmlFor="mx-name">Dein Name</label>
            <input id="mx-name" name="name" autoComplete="username" maxLength={40} placeholder="z. B. Jonas" required />
            <p className="st-field-hint">Steht an deinen Notizen. Mindestens 2 Zeichen, kurz reicht.</p>
          </div>
        )}

        <div className="st-field mt-6">
          <label htmlFor="mx-pw">{role === "band" ? "Band-Passwort" : "Admin-Passwort"}</label>
          <input id="mx-pw" name="password" type="password" autoComplete="current-password" required />
        </div>

        {error && (
          <p className="st-field-error mt-4" role="alert">
            {error}
          </p>
        )}

        <button className="btn-tape mt-7 w-full" type="submit" disabled={busy || !hasPassword || (role === "band" && !nameOk)}>
          {busy ? "Prüfe …" : "Anmelden"}
        </button>
        <p className="st-field-hint mt-5">Nur für Typhoon. Die Mixe sind unveröffentlicht und nicht zum Weitergeben gedacht.</p>
      </form>
    </main>
  );
}

"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { ClientFile } from "@/lib/mixing/types";

// Admin only: download a whole Hörmix (or Hörvergleich) through the same auth-checked audio
// route the player uses (it sends at most 3 MiB per answer). The parts must
// be one file (same X-Mix-File on every part, no gaps) and the result must
// have exactly the size and sha256 that the server recorded after the upload;
// otherwise nothing is saved.

const PART = 3 * 1024 * 1024;
/** One part (3 MiB) may take this long, also on a slow mobile connection. */
const PART_MS = 120_000;

type State = { phase: "idle" } | { phase: "busy"; pct: number } | { phase: "done" } | { phase: "error"; text: string };

/** A message for the admin; never a browser's own (English) error text. */
class Shown extends Error {}

type What = "Hörmix" | "Hörvergleich";

function fileName(raw: string, what: What) {
  const clean = raw
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return `${clean || what} (${what}, nicht gemastert).mp3`;
}

async function sha256Hex(data: ArrayBuffer) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function statusText(status: number) {
  if (status === 401) {
    window.dispatchEvent(new Event("mix:signed-out"));
    return "Bitte neu anmelden.";
  }
  if (status === 404) return "Die Datei ist nicht mehr da. Seite neu laden.";
  return `Der Server antwortet gerade nicht (Fehler ${status}). Bitte gleich noch einmal.`;
}

export default function HoermixDownload({ file, name, what = "Hörmix" }: { file: ClientFile; name: string; what?: What }) {
  const [state, setState] = useState<State>({ phase: "idle" });
  const abort = useRef<AbortController | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const descId = useId();
  useEffect(() => () => abort.current?.abort(), []);
  const busy = state.phase === "busy";

  async function run() {
    if (abort.current && !abort.current.signal.aborted) return;
    const ctl = new AbortController();
    abort.current = ctl;
    setState({ phase: "busy", pct: 0 });
    try {
      const parts: Uint8Array[] = [];
      let got = 0;
      let tag: string | null = null;
      while (got < file.size) {
        const end = Math.min(file.size - 1, got + PART - 1);
        // Each part gives up on its own after a while (a connection that hangs).
        const part = new AbortController();
        const stop = () => part.abort();
        const timer = setTimeout(stop, PART_MS);
        ctl.signal.addEventListener("abort", stop, { once: true });
        let buf: Uint8Array;
        try {
          let res: Response;
          try {
            res = await fetch(`/api/mixing/audio/${encodeURIComponent(file.id)}`, {
              headers: { range: `bytes=${got}-${end}` },
              cache: "no-store",
              credentials: "same-origin",
              signal: part.signal,
            });
          } catch {
            throw new Shown(part.signal.aborted && !ctl.signal.aborted ? "Keine Antwort mehr. Bitte noch einmal versuchen." : "Verbindung unterbrochen. Bitte noch einmal versuchen.");
          }
          if (res.status !== 206) {
            await res.body?.cancel().catch(() => undefined);
            throw new Shown(statusText(res.status));
          }
          const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
          const partTag = res.headers.get("x-mix-file");
          if (!m || Number(m[1]) !== got || Number(m[3]) !== file.size || (tag !== null && partTag !== tag)) throw new Shown("Die Teile passen nicht zusammen. Bitte noch einmal.");
          tag = partTag;
          try {
            buf = new Uint8Array(await res.arrayBuffer());
          } catch {
            throw new Shown("Verbindung unterbrochen. Bitte noch einmal versuchen.");
          }
          if (buf.length !== Number(m[2]) - Number(m[1]) + 1 || buf.length === 0) throw new Shown("Ein Teil kam unvollständig an. Bitte noch einmal.");
        } finally {
          clearTimeout(timer);
          ctl.signal.removeEventListener("abort", stop);
        }
        parts.push(buf);
        got += buf.length;
        setState({ phase: "busy", pct: Math.floor((got / file.size) * 100) });
      }
      const blob = new Blob(parts as BlobPart[], { type: "audio/mpeg" });
      if (blob.size !== file.size) throw new Shown("Die Größe stimmt nicht. Nichts gespeichert.");
      if (file.sha256 && (await sha256Hex(await blob.arrayBuffer())) !== file.sha256) throw new Shown("Die Prüfsumme stimmt nicht. Nichts gespeichert.");
      if (ctl.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName(name, what);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState({ phase: "done" });
    } catch (e) {
      if (ctl.signal.aborted) return;
      setState({ phase: "error", text: e instanceof Shown ? e.message : "Download fehlgeschlagen. Bitte noch einmal." });
    } finally {
      if (abort.current === ctl) abort.current = null;
    }
  }

  function cancel() {
    abort.current?.abort();
    abort.current = null;
    setState({ phase: "idle" });
    // The cancel button goes away: back to the download button.
    button.current?.focus();
  }

  const mb = (file.size / 1024 / 1024).toFixed(1).replace(".", ",");
  return (
    <div className="mx-share mt-3">
      <p className="mono text-chalk-2" id={descId}>
        {busy
          ? `Lädt … ${state.pct} %`
          : state.phase === "done"
            ? "Vollständig geladen und geprüft (Größe und Prüfsumme)."
            : `Nur für dich: ganze Datei herunterladen (${mb} MB, MP3).`}
      </p>
      {/* Only the steps, never the running percentages, go to screen readers. */}
      <p className="sr-only" role="status">
        {busy ? "Download läuft." : state.phase === "done" ? "Download fertig und geprüft." : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        {/* Stays focusable while busy (a disabled button would drop the focus). */}
        <button
          type="button"
          ref={button}
          className="btn-line btn-sm"
          onClick={() => void run()}
          aria-disabled={busy}
          aria-describedby={descId}
        >
          {busy ? "Lädt …" : "Herunterladen"}
        </button>
        {busy && (
          <button type="button" className="btn-line btn-sm" onClick={cancel}>
            Abbrechen
          </button>
        )}
      </div>
      {state.phase === "error" && (
        // A row of its own in the wrapping .mx-share line.
        <p className="st-field-error basis-full" role="alert">
          Download abgebrochen: {state.text}
        </p>
      )}
    </div>
  );
}

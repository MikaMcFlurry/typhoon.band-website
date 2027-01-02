"use client";

import { useEffect, useRef, useState } from "react";
import type { ClientFile } from "@/lib/mixing/types";

// Admin only: download a whole Hörmix through the same auth-checked audio
// route the player uses (it sends at most 3 MiB per answer). The parts must
// be one file (same X-Mix-File on every part, no gaps) and the result must
// have exactly the size and sha256 that the server recorded after the upload;
// otherwise nothing is saved.

const PART = 3 * 1024 * 1024;

type State = { phase: "idle" } | { phase: "busy"; pct: number } | { phase: "done" } | { phase: "error"; text: string };

function fileName(raw: string) {
  const clean = raw
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return `${clean || "Hörmix"} (Hörmix, nicht gemastert).mp3`;
}

async function sha256Hex(data: ArrayBuffer) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default function HoermixDownload({ file, name }: { file: ClientFile; name: string }) {
  const [state, setState] = useState<State>({ phase: "idle" });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  async function run() {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setState({ phase: "busy", pct: 0 });
    try {
      const parts: Uint8Array[] = [];
      let got = 0;
      let tag: string | null = null;
      while (got < file.size) {
        const end = Math.min(file.size - 1, got + PART - 1);
        const res = await fetch(`/api/mixing/audio/${encodeURIComponent(file.id)}`, {
          headers: { range: `bytes=${got}-${end}` },
          cache: "no-store",
          credentials: "same-origin",
          signal: ctl.signal,
        });
        if (res.status !== 206) throw Error(res.status === 401 ? "Bitte neu anmelden." : `Server antwortet ${res.status}.`);
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
        const partTag = res.headers.get("x-mix-file");
        if (!m || Number(m[1]) !== got || Number(m[3]) !== file.size || (tag !== null && partTag !== tag)) throw Error("Teile passen nicht zusammen.");
        tag = partTag;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length !== Number(m[2]) - Number(m[1]) + 1 || buf.length === 0) throw Error("Teil unvollständig.");
        parts.push(buf);
        got += buf.length;
        setState({ phase: "busy", pct: Math.floor((got / file.size) * 100) });
      }
      const blob = new Blob(parts as BlobPart[], { type: "audio/mpeg" });
      if (blob.size !== file.size) throw Error("Größe stimmt nicht.");
      if (file.sha256 && (await sha256Hex(await blob.arrayBuffer())) !== file.sha256) throw Error("Prüfsumme stimmt nicht.");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName(name);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState({ phase: "done" });
    } catch (e) {
      if (ctl.signal.aborted) return;
      setState({ phase: "error", text: e instanceof Error && e.message ? e.message : "Download fehlgeschlagen." });
    }
  }

  const mb = (file.size / 1024 / 1024).toFixed(1).replace(".", ",");
  return (
    <div className="mx-share mt-3">
      <p className="mono text-chalk-2" role="status" aria-live="polite">
        {state.phase === "busy"
          ? `Lädt … ${state.pct} %`
          : state.phase === "done"
            ? "Vollständig geladen und geprüft (Größe und Prüfsumme)."
            : state.phase === "error"
              ? `Download abgebrochen: ${state.text}`
              : `Nur für dich: ganze Datei herunterladen (${mb} MB, MP3).`}
      </p>
      <button type="button" className="btn-line btn-sm" onClick={run} disabled={state.phase === "busy"}>
        Herunterladen
      </button>
    </div>
  );
}

"use client";

import { useState } from "react";
import type { ClientStems } from "@/lib/mixing/types";
import { FADER_MAX, FADER_MIN, trackMix, type StemMix, type Stems } from "./useStems";

const nf1 = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function fmtDb(v: number) {
  if (Math.abs(v) < 0.05) return "0 dB";
  return `${v > 0 ? "+" : "−"}${nf1.format(Math.abs(v))} dB`;
}

export function fmtPan(p: number) {
  const v = Math.round(p * 100);
  if (v === 0) return "Mitte";
  return v < 0 ? `L ${-v}` : `R ${v}`;
}

function fmtMb(bytes: number) {
  return `${nf1.format(bytes / (1024 * 1024))} MB`;
}

const fmtLufs = (v: number) => `${nf1.format(v).replace("-", "−")} LUFS`;

type Loudness = { state: "idle" | "measuring" | "done" | "error"; progress: number; stems: number | null; master: number | null };

/** What the level match did, in words: which side was turned down and by how much. */
function loudnessText(l: Loudness, masterState: string | undefined, masterPct: number) {
  if (l.state === "done" && l.stems !== null && l.master !== null) {
    const diff = l.master - l.stems;
    const values = `Summe ${fmtLufs(l.stems)}, Master ${fmtLufs(l.master)}`;
    if (Math.abs(diff) < 0.05) return `${values} – beide sind bereits gleich laut.`;
    const side = diff > 0 ? "der Master" : "die Spuren-Summe";
    return `${values} – zum Vergleich ist ${side} um ${nf1.format(Math.abs(diff))} dB leiser gestellt (gemessen mit allen Fadern auf 0 dB).`;
  }
  if (l.state === "measuring") return `Lautheit wird gemessen … ${Math.floor(l.progress * 100)} %`;
  if (l.state === "error") return "Lautheit ließ sich nicht messen.";
  if (masterState === "checking") return "Master wird geprüft …";
  return `Master lädt … ${masterPct} %`;
}

/** The listener's deviations from the neutral mix, as note text for Mika. */
export function suggestionText(stems: ClientStems, mix: StemMix): string | null {
  const lines: string[] = [];
  const solo = stems.tracks.filter((t) => trackMix(mix, t.id).solo);
  for (const t of stems.tracks) {
    const m = trackMix(mix, t.id);
    const parts: string[] = [];
    if (m.mute) parts.push("stumm");
    if (Math.abs(m.gainDb) >= 0.05) parts.push(fmtDb(m.gainDb));
    if (Math.round(m.pan * 100) !== 0) parts.push(`Panorama ${fmtPan(m.pan)}`);
    if (parts.length) lines.push(`${t.label}: ${parts.join(", ")}`);
  }
  if (solo.length) lines.push(`Nur angehört (Solo): ${solo.map((t) => t.label).join(", ")}`);
  if (!lines.length) return null;
  return ["Mix-Vorschlag aus dem Spuren-Mixer (meine Fader gegenüber dem Original):", ...lines].join("\n").slice(0, 1500);
}

export default function StemPanel({
  stems,
  st,
  onExit,
  onSuggest,
  suggest,
  suggestError,
}: {
  stems: ClientStems;
  st: Stems;
  onExit: () => void;
  onSuggest: (text: string) => void;
  suggest: "idle" | "saving" | "saved";
  suggestError: string | null;
}) {
  const [panOpen, setPanOpen] = useState(false);
  const snap = st.snap;
  const n = stems.tracks.length;
  const total = stems.tracks.reduce((a, t) => a + t.size, 0);
  const started = !!snap && snap.phase !== "idle";
  const error = snap?.phase === "error" ? snap.error : null;
  const loadedPct = snap && snap.totalBytes ? Math.floor((snap.loadedBytes / snap.totalBytes) * 100) : 0;
  const allLoaded = !!snap && snap.loadedBytes >= snap.totalBytes;
  const master = snap?.master;
  const masterPct = master && master.total ? Math.floor((master.loaded / master.total) * 100) : 0;
  const unusable = master?.state === "unusable";
  const canPan = snap?.canPan ?? true;
  const text = suggestionText(stems, st.mix);
  const anySolo = stems.tracks.some((t) => trackMix(st.mix, t.id).solo);
  const neutral = !text && st.mix.volumeDb === 0;
  const loudness = snap?.loudness;
  // Only coarse steps go to screen readers, never the running percentages.
  const announce = !snap
    ? ""
    : [
        snap.phase === "loading" ? "Spuren werden geladen." : snap.phase === "ready" ? (allLoaded ? "Alle Spuren geladen." : "Spuren spielbar, lädt weiter.") : "",
        unusable ? "Stereo-Master hier nicht vergleichbar." : "",
        snap.leveled && loudness?.state === "done" ? "Lautheit gemessen." : snap.leveled && loudness?.state === "error" ? "Lautheit ließ sich nicht messen." : "",
      ]
        .filter(Boolean)
        .join(" ");

  return (
    <div className="mx-stems mt-5">
      <p className="mx-hint">
        {n} {n === 1 ? "Spur" : "Spuren"}, zeitgleich exportiert ·{" "}
        {stems.sum === "premaster"
          ? "zusammen ergeben sie den Premaster (Mix vor dem Mastering)."
          : "zusammen ergeben sie den fertigen Master."}
      </p>

      {!started && (
        <div className="mt-3">
          <p className="mono text-chalk-2 mx-stem-names">{stems.tracks.map((t) => t.label).join(" · ")}</p>
          <button type="button" className="btn-tape btn-sm mt-3" onClick={() => st.load()}>
            Spuren laden ({fmtMb(total)})
          </button>
          {st.codeError && (
            <p className="st-field-error mt-2" role="alert">
              {st.codeError}
            </p>
          )}
          <p className="mx-hint mt-2">Lädt nach und nach in kleinen Teilen. Im Mobilfunknetz zählt das zum Datenvolumen.</p>
        </div>
      )}

      <p className="sr-only" role="status">
        {announce}
      </p>

      {error && (
        <div className="mt-3">
          <p className="st-field-error" role="alert">
            {error}
          </p>
          <div className="mx-stem-actions mt-2">
            <button type="button" className="btn-tape btn-sm" onClick={st.retry}>
              Erneut versuchen
            </button>
            <button type="button" className="btn-line btn-sm" onClick={onExit}>
              Zurück zu Stereo
            </button>
          </div>
        </div>
      )}

      {started && !error && snap.notice && (
        <p className="st-field-error mt-3" role="alert">
          {snap.notice}
        </p>
      )}

      {started && !error && (
        <>
          <div className="mx-load mt-3">
            <div
              className="mx-bar"
              role="progressbar"
              aria-label="Spuren geladen"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={loadedPct}
              style={{ "--fill": `${loadedPct}%` } as React.CSSProperties}
            />
            <p className="mono mx-hint mt-1">
              {snap.phase === "loading"
                ? `Lädt Spuren … ${loadedPct} %`
                : allLoaded
                  ? n === 1
                    ? "Die Spur ist geladen."
                    : `Alle ${n} Spuren geladen.`
                  : `Spielbar · lädt weiter … ${loadedPct} %`}
            </p>
          </div>

          {stems.master && (
            <div className="mt-4">
              <div className="mx-seg" role="group" aria-label="Spuren oder Stereo-Master">
                <button type="button" aria-pressed={snap.view === "stems" && !snap.wantMaster} onClick={() => st.setView("stems")}>
                  Spuren
                </button>
                <button type="button" aria-pressed={snap.view === "master" || snap.wantMaster} onClick={() => st.setView("master")} disabled={unusable}>
                  {snap.wantMaster && snap.view !== "master" ? `Master ${masterPct} %` : "Stereo-Master"}
                </button>
              </div>
              <p className="mx-hint mt-2">
                {unusable
                  ? `Stereo-Master hier nicht vergleichbar: ${master?.reason ?? "passt nicht zu den Spuren"}.`
                  : snap.wantMaster
                    ? "Der unveränderte Stereo-Master lädt und wird auf die Spuren ausgerichtet …"
                    : snap.view === "master"
                      ? "Du hörst den unveränderten Stereo-Master – Fader wirken hier nicht."
                      : stems.sum === "premaster"
                        ? "Die Summe der Spuren ist der Premaster: wegen Bus-Kompression und Limiter klingt sie nicht exakt wie der Master."
                        : "Du hörst die Summe der Spuren mit deinen Fadern."}
              </p>
              <label className="mx-check mt-1">
                <input type="checkbox" checked={snap.leveled} disabled={unusable} onChange={(e) => st.setLeveled(e.target.checked)} />
                <span>Gleich laut vergleichen</span>
              </label>
              {snap.leveled && <p className="mx-hint">{loudnessText(snap.loudness, master?.state, masterPct)}</p>}
            </div>
          )}

          {/* While the unchanged master plays, the strips stay usable but look parked. */}
          <div className="mx-mixer mt-5" role="group" aria-label="Spuren-Mixer" data-bypass={snap.view === "master" ? "yes" : undefined}>
            {stems.tracks.map((t) => {
              const m = trackMix(st.mix, t.id);
              // Same rule as the engine: with any solo, exactly the solo tracks play.
              const off = anySolo ? !m.solo : m.mute;
              return (
                <div key={t.id} className="mx-strip" data-off={off ? "yes" : undefined}>
                  <div className="mx-strip-name">
                    <span className="mx-strip-label" title={t.label}>
                      {t.label}
                    </span>
                    {t.group !== t.label && <span className="mono mx-strip-group">{t.group}</span>}
                  </div>
                  {/* Mute and solo exclude each other, so a lit button always means what it shows. */}
                  <button
                    type="button"
                    className="mx-ms"
                    data-k="m"
                    aria-pressed={m.mute}
                    aria-label={`${t.label} stumm`}
                    onClick={() => st.setTrack(t.id, m.mute ? { mute: false } : { mute: true, solo: false })}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className="mx-ms"
                    data-k="s"
                    aria-pressed={m.solo}
                    aria-label={`${t.label} solo`}
                    onClick={() => st.setTrack(t.id, m.solo ? { solo: false } : { solo: true, mute: false })}
                  >
                    S
                  </button>
                  <Fader
                    label={`Lautstärke ${t.label}`}
                    value={m.gainDb}
                    onChange={(v) => st.setTrack(t.id, { gainDb: v })}
                  />
                  {panOpen && canPan && <PanSlider label={`Panorama ${t.label}`} value={m.pan} onChange={(v) => st.setTrack(t.id, { pan: v })} />}
                </div>
              );
            })}
            <div className="mx-strip mx-strip-sum">
              <div className="mx-strip-name">
                <span className="mx-strip-label" title="Gesamtpegel">
                Gesamtpegel
              </span>
                <span className="mono mx-strip-group">nur Abhörlautstärke</span>
              </div>
              <Fader label="Gesamtpegel" value={st.mix.volumeDb} onChange={(v) => st.setVolume(v)} />
            </div>
          </div>

          <div className="mx-stem-actions mt-3">
            <button type="button" className="btn-line btn-sm" onClick={st.reset} disabled={neutral}>
              Zurücksetzen
            </button>
            {canPan && (
              <label className="mx-check">
                <input type="checkbox" checked={panOpen} onChange={(e) => setPanOpen(e.target.checked)} />
                <span>Panorama</span>
              </label>
            )}
            <button type="button" className="btn-line btn-sm" onClick={() => text && onSuggest(text)} disabled={!text || suggest !== "idle"}>
              {suggest === "saving" ? "Speichert …" : "Als Mix-Vorschlag speichern"}
            </button>
            {suggest === "saved" && (
              <span className="mx-hint" role="status">
                Als Notiz gespeichert.
              </span>
            )}
          </div>
          {suggestError && (
            <p className="st-field-error mt-2" role="alert">
              {suggestError}
            </p>
          )}
          <p className="mx-hint mt-2">
            Fader, Stumm, Solo und Panorama sind nur deine Ansicht in diesem Browser – die Originale bleiben unverändert. „Als Mix-Vorschlag speichern“ legt deine Abweichungen als Notiz
            (Balance &amp; Raum) für Mika ab.
          </p>
        </>
      )}
    </div>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  zero,
  text,
  resetLabel,
  pan,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** Where 0 sits on the scale (0..1). */
  zero: number;
  text: string;
  resetLabel: string;
  pan?: boolean;
  onChange: (v: number) => void;
}) {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <div className={pan ? "mx-fader mx-pan" : "mx-fader"}>
      <div className="mx-range">
        <span className="mx-zero" aria-hidden="true" style={{ "--zero": String(zero) } as React.CSSProperties} />
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label={label}
          aria-valuetext={text}
          style={{ "--fill": `${fill}%` } as React.CSSProperties}
        />
      </div>
      <button type="button" className="mx-db mono" onClick={() => onChange(0)} disabled={Math.abs(value) < 0.005} aria-label={resetLabel} title={resetLabel}>
        {text}
      </button>
    </div>
  );
}

const GAIN_ZERO = (0 - FADER_MIN) / (FADER_MAX - FADER_MIN);

function Fader({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return <Slider label={label} value={value} min={FADER_MIN} max={FADER_MAX} step={0.5} zero={GAIN_ZERO} text={fmtDb(value)} resetLabel={`${label} auf 0 dB`} onChange={onChange} />;
}

function PanSlider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return <Slider pan label={label} value={value} min={-1} max={1} step={0.05} zero={0.5} text={fmtPan(value)} resetLabel={`${label} auf Mitte`} onChange={onChange} />;
}

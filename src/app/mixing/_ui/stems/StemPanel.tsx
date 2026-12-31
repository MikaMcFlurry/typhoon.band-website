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
}: {
  stems: ClientStems;
  st: Stems;
  onExit: () => void;
  onSuggest: (text: string) => void;
  suggest: "idle" | "saving" | "saved";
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
          <p className="mx-hint mt-2">Lädt nach und nach in kleinen Teilen. Im Mobilfunknetz zählt das zum Datenvolumen.</p>
        </div>
      )}

      {error && (
        <div className="mt-3" role="alert">
          <p className="st-field-error">{error}</p>
          <button type="button" className="btn-line btn-sm mt-2" onClick={onExit}>
            Zurück zu Stereo
          </button>
        </div>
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
            <p className="mono mx-hint mt-1" aria-live="polite">
              {snap.phase === "loading"
                ? `Lädt Spuren … ${loadedPct} %`
                : allLoaded
                  ? `Alle ${n} Spuren geladen.`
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
              {snap.leveled && (
                <p className="mx-hint mono">
                  {snap.loudness.state === "done" && snap.loudness.stems !== null && snap.loudness.master !== null
                    ? `Summe ${fmtLufs(snap.loudness.stems)} · Master ${fmtLufs(snap.loudness.master)} – die lautere Seite ist um ${nf1.format(Math.abs(snap.loudness.master - snap.loudness.stems))} dB leiser gestellt (gemessen mit Fadern auf 0 dB).`
                    : snap.loudness.state === "measuring"
                      ? `Lautheit wird gemessen … ${Math.floor(snap.loudness.progress * 100)} %`
                      : snap.loudness.state === "error"
                        ? "Lautheit ließ sich nicht messen."
                        : `Master lädt … ${masterPct} %`}
                </p>
              )}
            </div>
          )}

          <div className="mx-mixer mt-5" role="group" aria-label="Spuren-Mixer">
            {stems.tracks.map((t) => {
              const m = trackMix(st.mix, t.id);
              const off = m.mute || (anySolo && !m.solo);
              return (
                <div key={t.id} className="mx-strip" data-off={off ? "yes" : undefined}>
                  <div className="mx-strip-name">
                    <span className="mx-strip-label">{t.label}</span>
                    {t.group !== t.label && <span className="mono mx-strip-group">{t.group}</span>}
                  </div>
                  <button type="button" className="mx-ms" data-k="m" aria-pressed={m.mute} aria-label={`${t.label} stumm`} onClick={() => st.setTrack(t.id, { mute: !m.mute })}>
                    M
                  </button>
                  <button type="button" className="mx-ms" data-k="s" aria-pressed={m.solo} aria-label={`${t.label} solo`} onClick={() => st.setTrack(t.id, { solo: !m.solo })}>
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
                <span className="mx-strip-label">Gesamtpegel</span>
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
            <button type="button" className="btn-line btn-sm" onClick={() => text && onSuggest(text)} disabled={!text || suggest === "saving"}>
              {suggest === "saving" ? "Speichert …" : "Als Mix-Vorschlag speichern"}
            </button>
            {suggest === "saved" && (
              <span className="mx-hint" role="status">
                Als Notiz gespeichert.
              </span>
            )}
          </div>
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
      <button type="button" className="mx-db mono" onClick={() => onChange(0)} disabled={Math.abs(value) < 0.005} aria-label={resetLabel}>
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

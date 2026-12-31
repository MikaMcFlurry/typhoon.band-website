"use client";

// React side of the multitrack player: one engine per version, created on a
// tap (it downloads the tracks), destroyed when the version changes or the
// panel closes. Fader settings are the listener's own view and stay in this
// browser (localStorage); the originals never change.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientStems } from "@/lib/mixing/types";
import type { EngineSnapshot, StemEngine, TrackMix, View } from "./engine";

type EngineModule = typeof import("./engine");

export type StemMix = { tracks: Record<string, TrackMix>; volumeDb: number };

export const FADER_MIN = -30;
export const FADER_MAX = 6;
export const NEUTRAL: TrackMix = { gainDb: 0, mute: false, solo: false, pan: 0 };
const EMPTY: StemMix = { tracks: {}, volumeDb: 0 };

let mod: EngineModule | null = null;
let modPromise: Promise<EngineModule> | null = null;

/** Load the engine code ahead (when the listener picks the track view). */
export function preloadEngine(): Promise<EngineModule> {
  modPromise ??= import("./engine").then((m) => (mod = m));
  return modPromise;
}

const storeKey = (entryId: string) => `tymix-stems:${entryId}`;

const clamp = (v: unknown, lo: number, hi: number, def: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def);

function readMix(entryId: string | undefined, ids: Set<string>): StemMix {
  if (!entryId || typeof window === "undefined") return EMPTY;
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(storeKey(entryId)) ?? "null");
    if (!raw || typeof raw !== "object") return EMPTY;
    const r = raw as { tracks?: unknown; volumeDb?: unknown };
    const tracks: Record<string, TrackMix> = {};
    if (r.tracks && typeof r.tracks === "object") {
      for (const [id, v] of Object.entries(r.tracks as Record<string, unknown>)) {
        if (!ids.has(id) || !v || typeof v !== "object") continue;
        const m = v as Record<string, unknown>;
        tracks[id] = {
          gainDb: clamp(m.gainDb, FADER_MIN, FADER_MAX, 0),
          mute: m.mute === true,
          solo: m.solo === true,
          pan: clamp(m.pan, -1, 1, 0),
        };
      }
    }
    return { tracks, volumeDb: clamp(r.volumeDb, FADER_MIN, FADER_MAX, 0) };
  } catch {
    return EMPTY;
  }
}

function writeMix(entryId: string, mix: StemMix) {
  try {
    const neutral = isNeutral(mix);
    if (neutral) window.localStorage.removeItem(storeKey(entryId));
    else window.localStorage.setItem(storeKey(entryId), JSON.stringify(mix));
  } catch {
    // Private mode or full storage: the setting just isn't kept.
  }
}

export function trackMix(mix: StemMix, id: string): TrackMix {
  return mix.tracks[id] ?? NEUTRAL;
}

export function isNeutral(mix: StemMix) {
  return mix.volumeDb === 0 && Object.values(mix.tracks).every((t) => t.gainDb === 0 && !t.mute && !t.solo && t.pan === 0);
}

export type Stems = {
  engine: StemEngine | null;
  snap: EngineSnapshot | null;
  time: number;
  mix: StemMix;
  /** Create the engine and start loading (call from a tap). */
  load: (opts?: { at?: number; play?: boolean }) => void;
  toggle: () => void;
  play: () => void;
  pause: () => void;
  seek: (sec: number) => void;
  /** Position now (seconds), also between two renders. */
  now: () => number;
  setView: (v: View) => void;
  setLeveled: (on: boolean) => void;
  setTrack: (id: string, patch: Partial<TrackMix>) => void;
  setVolume: (db: number) => void;
  reset: () => void;
};

export function useStems(entryId: string | undefined, stems: ClientStems | null | undefined, opts: { debug: boolean }): Stems {
  const [engine, setEngine] = useState<StemEngine | null>(null);
  const engineRef = useRef<StemEngine | null>(null);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [time, setTime] = useState(0);
  const ids = useRef(new Set<string>());
  ids.current = new Set(stems?.tracks.map((t) => t.id) ?? []);
  const [mix, setMix] = useState<StemMix>(() => readMix(entryId, ids.current));
  const mixRef = useRef(mix);
  mixRef.current = mix;
  /** Where to start once loaded (position carried over from stereo). */
  const startAt = useRef(0);

  // A new version: drop the old engine and its data, read this one's mix.
  const stemsRef = useRef(stems);
  stemsRef.current = stems;
  useEffect(() => {
    setMix(readMix(entryId, new Set(stemsRef.current?.tracks.map((t) => t.id) ?? [])));
    setTime(0);
    startAt.current = 0;
    return () => {
      engineRef.current?.destroy();
      engineRef.current = null;
      setEngine(null);
      setSnap(null);
      if (opts.debug) delete (window as unknown as { __tymixStems?: StemEngine }).__tymixStems;
    };
  }, [entryId, opts.debug]);

  // Snapshot and position.
  useEffect(() => {
    if (!engine) return;
    const update = () => {
      setSnap(engine.snapshot());
      setTime(engine.time());
    };
    update();
    return engine.subscribe(update);
  }, [engine]);
  const playing = !!snap?.playing;
  useEffect(() => {
    if (!engine || !playing) return;
    const id = setInterval(() => setTime(engine.time()), 200);
    return () => clearInterval(id);
  }, [engine, playing]);

  const create = useCallback(
    (m: EngineModule, at: number, play: boolean) => {
      const s = stemsRef.current;
      if (!s || !entryId || engineRef.current) return;
      const e = new m.StemEngine({
        sampleRate: s.sampleRate,
        duration: s.duration,
        tracks: s.tracks.map((t) => ({ id: t.id, label: t.label, size: t.size })),
        master: s.master ? { id: s.master.id, label: s.master.label, size: s.master.size } : null,
        url: (id) => `/api/mixing/audio/${id}`,
        // Small requests in the test mode exercise loading in parts.
        chunk: opts.debug ? 64 * 1024 : 1 << 20,
        debug: opts.debug,
      });
      e.setMix(mixRef.current.tracks, mixRef.current.volumeDb);
      engineRef.current = e;
      if (opts.debug) (window as unknown as { __tymixStems?: StemEngine }).__tymixStems = e;
      e.start();
      if (at > 0) e.seek(at);
      if (play) e.play();
      setEngine(e);
    },
    [entryId, opts.debug],
  );

  const load = useCallback(
    (o: { at?: number; play?: boolean } = {}) => {
      if (engineRef.current) {
        if (o.at !== undefined) engineRef.current.seek(o.at);
        if (o.play) engineRef.current.play();
        return;
      }
      const at = o.at ?? startAt.current;
      // Synchronously when the code is there: the tap still counts as a
      // gesture for the audio context (iOS).
      if (mod) return create(mod, at, !!o.play);
      void preloadEngine().then((m) => create(m, at, !!o.play));
    },
    [create],
  );

  const toggle = useCallback(() => {
    const e = engineRef.current;
    if (!e) return load({ play: true });
    e.toggle();
  }, [load]);

  const play = useCallback(() => {
    const e = engineRef.current;
    if (!e) return load({ play: true });
    e.play();
  }, [load]);

  const pause = useCallback(() => engineRef.current?.pause(), []);

  const seek = useCallback((sec: number) => {
    const e = engineRef.current;
    if (!e) {
      startAt.current = Math.max(0, sec);
      setTime(startAt.current);
      return;
    }
    e.seek(sec);
    setTime(e.time());
  }, []);

  const now = useCallback(() => engineRef.current?.time() ?? startAt.current, []);
  const setView = useCallback((v: View) => engineRef.current?.setView(v), []);
  const setLeveled = useCallback((on: boolean) => engineRef.current?.setLeveled(on), []);

  const commit = useCallback(
    (next: StemMix) => {
      setMix(next);
      engineRef.current?.setMix(next.tracks, next.volumeDb);
      if (entryId) writeMix(entryId, next);
    },
    [entryId],
  );
  const setTrack = useCallback(
    (id: string, patch: Partial<TrackMix>) => {
      const cur = mixRef.current;
      commit({ ...cur, tracks: { ...cur.tracks, [id]: { ...trackMix(cur, id), ...patch } } });
    },
    [commit],
  );
  const setVolume = useCallback((db: number) => commit({ ...mixRef.current, volumeDb: db }), [commit]);
  const reset = useCallback(() => commit(EMPTY), [commit]);

  return { engine, snap, time, mix, load, toggle, play, pause, seek, now, setView, setLeveled, setTrack, setVolume, reset };
}

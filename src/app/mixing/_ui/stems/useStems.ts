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
  modPromise ??= import("./engine").then(
    (m) => (mod = m),
    (e: unknown) => {
      // A failed download is not kept: the next tap tries again.
      modPromise = null;
      throw e;
    },
  );
  return modPromise;
}

const CODE_ERROR = "Der Mehrspur-Player ließ sich nicht laden. Bitte noch einmal tippen.";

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
    // Mute and solo exclude each other on one track (see setTrack callers).
    for (const t of Object.values(tracks)) if (t.solo) t.mute = false;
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
  /** An open player was closed because the stems changed or were withdrawn. */
  stale: boolean;
  /** The player code could not be downloaded; the next tap tries again. */
  codeError: string | null;
  /** Create the engine and start loading (call from a tap). */
  load: (opts?: { at?: number; play?: boolean }) => void;
  /** Leaving the track view: pause, forget a pending start, drop a failed engine. */
  close: () => void;
  /** After an error: a new engine from where playback was. */
  retry: () => void;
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
  const entryRef = useRef(entryId);
  entryRef.current = entryId;
  /** Counts engine lifetimes: a late engine import must not start an old one. */
  const life = useRef(0);
  /** The stems (`gen`) the current engine was made for. */
  const engineGen = useRef<string | null>(null);
  /** The stems changed or were withdrawn while an engine was open or a start waited for it. */
  const [stale, setStale] = useState(false);
  /** What the listener asked for while the engine code was still loading,
   *  for which version and which stems (`gen`): it starts only for those. */
  const pending = useRef<{ at: number; play: boolean; entryId: string | undefined; gen: string | null } | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const drop = useCallback(() => {
    life.current++;
    pending.current = null;
    setCodeError(null);
    engineRef.current?.destroy();
    engineRef.current = null;
    engineGen.current = null;
    setEngine(null);
    setSnap(null);
    if (opts.debug) delete (window as unknown as { __tymixStems?: StemEngine }).__tymixStems;
  }, [opts.debug]);
  useEffect(() => {
    setMix(readMix(entryId, new Set(stemsRef.current?.tracks.map((t) => t.id) ?? [])));
    setTime(0);
    setStale(false);
    startAt.current = 0;
    return drop;
  }, [entryId, drop]);

  // The stems changed (new import) or are no longer shared: the open engine
  // must not go on with what it has loaded, and a start still waiting for the
  // engine code must not begin later (also not after a new share).
  const gen = stems?.gen ?? null;
  useEffect(() => {
    if (engineRef.current ? engineGen.current === gen : !pending.current || pending.current.gen === gen) return;
    drop();
    setStale(true);
    setTime(0);
    startAt.current = 0;
  }, [gen, drop]);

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

  /** Creates the engine for the pending request, if one is still wanted. */
  const create = useCallback(
    (m: EngineModule) => {
      const p = pending.current;
      pending.current = null;
      const s = stemsRef.current;
      if (!p || !entryId || engineRef.current) return;
      // Only for the version and the stems it was asked for: after a change,
      // a withdrawal or a new share in between it never starts.
      if (p.entryId !== entryId || p.entryId !== entryRef.current) return;
      if (!s || p.gen !== s.gen) {
        setStale(true);
        return;
      }
      const { at, play } = p;
      const e = new m.StemEngine({
        sampleRate: s.sampleRate,
        duration: s.duration,
        tracks: s.tracks.map((t) => ({ id: t.id, label: t.label, size: t.size })),
        master: s.master ? { id: s.master.id, label: s.master.label, size: s.master.size } : null,
        url: (id) => `/api/mixing/audio/${id}`,
        gen: s.gen,
        // Small requests in the test mode exercise loading in parts.
        chunk: opts.debug ? 64 * 1024 : 1 << 20,
        debug: opts.debug,
      });
      e.setMix(mixRef.current.tracks, mixRef.current.volumeDb);
      engineRef.current = e;
      engineGen.current = s.gen;
      setStale(false);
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
      // Taps while the engine code loads add up: "Spuren laden", then Play
      // starts playing once it is there.
      const before = pending.current;
      const g = stemsRef.current?.gen ?? null;
      const same = before && before.entryId === entryId && before.gen === g ? before : null;
      pending.current = { at: o.at ?? same?.at ?? startAt.current, play: !!o.play || !!same?.play, entryId, gen: g };
      // Synchronously when the code is there: the tap still counts as a
      // gesture for the audio context (iOS).
      setCodeError(null);
      if (mod) return create(mod);
      if (before) return;
      // Leaving the track view, another version or closing the song
      // (a new lifetime) cancels the start.
      const lifetime = life.current;
      preloadEngine().then(
        (m) => {
          if (lifetime === life.current) create(m);
        },
        () => {
          // Without the code nothing starts: say so, and let the next tap try again.
          if (lifetime !== life.current) return;
          pending.current = null;
          setCodeError(CODE_ERROR);
        },
      );
    },
    [create, entryId],
  );

  const close = useCallback(() => {
    const e = engineRef.current;
    if (!e) {
      life.current++;
      pending.current = null;
      setCodeError(null);
      return;
    }
    // A failed engine is not kept: back in the track view it starts afresh.
    if (e.snapshot().phase === "error") drop();
    else e.pause();
  }, [drop]);

  const retry = useCallback(() => {
    const e = engineRef.current;
    const at = e ? e.time() : startAt.current;
    drop();
    startAt.current = at;
    load({ at });
  }, [drop, load]);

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

  const pause = useCallback(() => {
    if (engineRef.current) engineRef.current.pause();
    else if (pending.current) pending.current = { ...pending.current, play: false };
  }, []);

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

  return { engine, snap, time, mix, stale, codeError, load, close, retry, toggle, play, pause, seek, now, setView, setLeveled, setTrack, setVolume, reset };
}

"use client";

// Multitrack player for the separately exported tracks ("Spuren") of one
// version. All tracks play from one AudioContext clock, sample-exact:
//
// - Every track is an MP3 listening copy. It is loaded in byte ranges through
//   the auth-checked audio route (never all at once in one request), scanned
//   for frame offsets (Mp3Scanner) and decoded in short slices of whole
//   frames ("segments"). A segment of every track covers exactly the same
//   samples, so one segment of all tracks is started with the same `when`
//   and offset, and the next one starts exactly where the last one ends.
// - A slice starts PRE frames early (bit reservoir, filter state) and ends
//   POST frames late; from the decoded slice exactly the segment's samples
//   are cut. How many samples a decoder drops at the start or end of a
//   slice is measured, not assumed; a self-check compares assembled
//   segments with one continuous decode and refuses to play on a mismatch.
// - The stereo master (for A/B) is loaded only on request. It is aligned
//   only when sample rate, frame count and encoder delay match the tracks
//   exactly and a normalised cross-correlation with the track sum peaks at
//   (almost) zero offset at every measured place. Stems and master are
//   separate groups; only one is ever audible: a switch fades one out, then
//   the other in (switch.ts), never both at once.
// - Every chunk of a track must come from the same imported file (header
//   X-Mix-File) and be given under the same release the player was opened
//   with (header X-Mix-Gen: files, stems and shares). Playback starts only
//   with a recent yes from the server and asks again every few seconds
//   while playing, so a withdrawn or changed release stops the player also
//   when everything is loaded; without any answer for long (no connection)
//   it pauses. See docs/mixing-review.md for the exact times.
// - Nothing about the originals changes: fader, mute, solo and pan are a
//   personal view of the listener.

import { LoudnessMeter } from "@/lib/mixing/loudness";
import { FRAME_SAMPLES, Mp3Scanner } from "@/lib/mixing/mp3";
import { applyEnvelope, planSwitch, rampTo, type Groups } from "./switch";

export const SEG_FRAMES = 96;
const PRE_FRAMES = 8;
const POST_FRAMES = 2;
const SEG = SEG_FRAMES * FRAME_SAMPLES;
/** Seconds between a tap and the first scheduled sample. */
const LEAD = 0.12;
/** Seconds of audio scheduled in advance. */
const AHEAD = 2.5;
const PUMP_MS = 100;
const PARALLEL = 4;
const DECODE_PARALLEL = 4;
const SEAM_TOLERANCE = 2e-4;
/** How far the master may lie off the tracks and still count as aligned. */
const MAX_LAG = 2;
/** Seconds for a full fade when switching between stems and master. */
const FADE = 0.025;
/** A segment that would start sooner than this is not started late. */
const LATE = 0.02;
/** Playback starts (play, resume) only with a yes from the server this recent. */
const VERIFY_MS = 15_000;
/**
 * While playing, the server is asked again this often (also in a hidden
 * tab); shorter than VERIFY_MS, so a jump during playback rarely waits.
 */
const REVERIFY_MS = 12_000;
/** Playing this long without a yes from the server (no connection) pauses. */
const OFFLINE_MS = 90_000;
/** Failed checks in a row before a waiting start gives up. */
const VERIFY_TRIES = 3;
/** A check without an answer after this long counts as failed. */
const VERIFY_TIMEOUT_MS = 8_000;

const OFFLINE = "Keine Verbindung zum Server: Die Freigabe lässt sich gerade nicht prüfen, deshalb ist die Wiedergabe angehalten. Gleich noch einmal abspielen.";
const GONE = "Spuren nicht (mehr) verfügbar – eventuell wurde die Freigabe zurückgenommen. Seite neu laden.";
const CHANGED = "Eine Spur hat sich geändert. Seite neu laden.";
const RELEASE = "Freigabe oder Dateien dieser Version haben sich geändert. Seite neu laden.";
const MISFIT = "Die Spuren sind kürzer oder länger als angegeben. Bitte Mika Bescheid geben.";

/** Let the page breathe during long computations (not throttled like timers). */
function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => {
      c.port1.close();
      resolve();
    };
    c.port2.postMessage(0);
  });
}

export type StemSpec = { id: string; label: string; size: number };
export type TrackMix = { gainDb: number; mute: boolean; solo: boolean; pan: number };
export type View = "stems" | "master";

export type MasterState = "none" | "idle" | "loading" | "checking" | "ready" | "unusable";

export type EngineSnapshot = {
  phase: "idle" | "loading" | "ready" | "error";
  error: string | null;
  /** Why playback stopped by itself (no connection); cleared by play. */
  notice: string | null;
  loadedBytes: number;
  totalBytes: number;
  /** The listener wants playback (also while it is buffering). */
  playing: boolean;
  waiting: boolean;
  duration: number;
  /** Seconds from the start that every track has loaded. */
  buffered: number;
  view: View;
  master: { state: MasterState; loaded: number; total: number; reason: string | null };
  /** The master was asked for and is still loading. */
  wantMaster: boolean;
  leveled: boolean;
  loudness: { state: "idle" | "measuring" | "done" | "error"; progress: number; stems: number | null; master: number | null };
  canPan: boolean;
};

export type EngineOptions = {
  sampleRate: number;
  /** Duration from the manifest, until the real one is known. */
  duration: number;
  tracks: StemSpec[];
  master: StemSpec | null;
  url: (id: string) => string;
  /**
   * The release the player was opened under (the catalog's stems.gen). Every
   * track answer must carry the same (header X-Mix-Gen), else it stops.
   */
  gen: string;
  /** Bytes per range request. */
  chunk?: number;
  /** Test hooks (placeholder mode only). */
  debug?: boolean;
};

class Fatal extends Error {}
/** A track failed while the master was being checked. */
class StemFault extends Error {}

type Graph = {
  ctx: BaseAudioContext;
  out: GainNode;
  stemsLevel: GainNode;
  stemsGroup: GainNode;
  masterLevel: GainNode;
  masterGroup: GainNode;
  inputs: Map<Track, AudioNode>;
  gains: Map<Track, GainNode>;
  pans: Map<Track, StereoPannerNode>;
};

class Track {
  /** The file's bytes; allocated with the first chunk (the master only on request). */
  buf: Uint8Array | null = null;
  /** X-Mix-File of the first answer: every later one must carry the same. */
  tag: string | null = null;
  have = 0;
  inflight = false;
  done = false;
  fails = 0;
  readonly scan = new Mp3Scanner();
  /** Samples a decoder drops from a slice that starts at frame 0. */
  m0: number | null = null;
  readonly segs = new Map<number, AudioBuffer>();
  readonly pending = new Map<number, Promise<AudioBuffer>>();
  constructor(
    readonly spec: StemSpec,
    readonly isMaster: boolean,
  ) {}
  /** Timeline length in samples (once loaded). */
  get total() {
    return this.scan.frames * FRAME_SAMPLES - (this.m0 ?? 0);
  }
  /** Can segment k be cut from what is loaded? */
  canDecode(k: number) {
    if (this.done) return k * SEG_FRAMES < this.scan.frames;
    return this.scan.frames >= (k + 1) * SEG_FRAMES + POST_FRAMES;
  }
}

const dbToGain = (db: number) => Math.pow(10, db / 20);

/** Schedule the A/B switch on the two group gains; returns the new envelopes. */
function switchGroups(g: { stemsGroup: GainNode; masterGroup: GainNode }, cur: Groups | null, now: number, fade: number, view: View): Groups {
  const next = planSwitch(now, fade, cur ?? { stems: [], master: [] }, view);
  applyEnvelope(g.stemsGroup.gain, next.stems);
  applyEnvelope(g.masterGroup.gain, next.master);
  return next;
}

function decodeBytes(ctx: BaseAudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    // The callback form also works in older Safari versions.
    const p = ctx.decodeAudioData(bytes, resolve, (e) => reject(e ?? Error("decode")));
    if (p && typeof p.catch === "function") p.catch(() => undefined);
  });
}

export class StemEngine {
  readonly sr: number;
  private readonly opts: EngineOptions;
  private readonly stems: Track[];
  private readonly master: Track | null;
  private ctx: AudioContext | null = null;
  private decoder: OfflineAudioContext | null = null;
  private graph: Graph | null = null;
  private abort = new AbortController();
  private listeners = new Set<() => void>();
  private snap: EngineSnapshot;
  private destroyed = false;
  private calibrated = false;
  private finalized = false;
  private masterChecked = false;
  private wantMasterLoad = false;
  /** Switch to the master as soon as it is checked (the listener asked). */
  private switchWhenReady = false;
  private decoding = 0;
  private decodeQueue: (() => void)[] = [];

  // Playback state (timeline samples).
  private intend = false;
  private waiting = false;
  private pausedAt = 0;
  private t0 = 0;
  private pos0 = 0;
  private nextSeg = 0;
  private scheduledEnd = 0;
  private masterFrom = Infinity;
  private sources = new Set<AudioBufferSourceNode>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private view: View = "stems";
  private leveled = false;
  private loud: { stems: number; master: number } | null = null;
  private mix: Record<string, TrackMix> = {};
  private volumeDb = 0;
  /** What is scheduled on the group and level gains of the live graph. */
  private groupEnv: Groups = { stems: [{ t: 0, v: 1 }], master: [{ t: 0, v: 0 }] };
  private levelEnv: Groups = { stems: [{ t: 0, v: 1 }], master: [{ t: 0, v: 1 }] };
  /** When the server last confirmed access to the tracks (performance.now()). */
  private verifiedAt = -Infinity;
  private verifying = false;
  /** Checks without an answer in a row, and when the next one may go out. */
  private verifyFails = 0;
  private verifyAfter = 0;

  /** Test hooks; only filled with `debug`. */
  readonly debugLog: { run: number; k: number; track: string; at: number; offset: number; t0: number; pos0: number }[] = [];
  /** Counts playback starts (play, resume, seek, recovery), for the log. */
  private runs = 0;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.sr = opts.sampleRate;
    this.stems = opts.tracks.map((t) => new Track(t, false));
    this.master = opts.master ? new Track(opts.master, true) : null;
    this.snap = this.build();
  }

  // ── Public API ───────────────────────────────────────────────────────────

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  snapshot() {
    return this.snap;
  }

  /** Start loading. Call from a tap: it creates the audio context. */
  start() {
    if (this.ctx || this.destroyed) return;
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC || typeof OfflineAudioContext === "undefined") throw new Fatal("Dieser Browser kann keine Mehrspur-Wiedergabe.");
      try {
        this.ctx = new AC({ sampleRate: this.sr, latencyHint: "playback" });
      } catch {
        this.ctx = new AC();
      }
      this.decoder = new OfflineAudioContext(1, 1, this.sr);
      // iOS: play also with the ring/silent switch on silent (Safari 17+).
      const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
      if (session) {
        try {
          session.type = "playback";
        } catch {
          // optional
        }
      }
      this.graph = this.buildGraph(this.ctx);
      this.applyMix();
      this.applyGroups(0);
      void this.ctx.suspend().catch(() => undefined);
    } catch (e) {
      return this.fail(e instanceof Fatal ? e.message : "Mehrspur-Wiedergabe konnte nicht starten.");
    }
    this.snap = { ...this.snap, phase: "loading" };
    this.emit();
    this.pumpDownloads();
  }

  /** Call from a tap. */
  play() {
    if (!this.ctx || this.snap.phase === "error" || this.intend) return;
    // Still inside the tap (iOS needs that for the audio context).
    void this.ctx.resume().catch(() => undefined);
    if (this.pausedAt >= this.totalSamples() - 1) this.pausedAt = 0;
    this.intend = true;
    this.waiting = true;
    this.timer ??= setInterval(this.pump, PUMP_MS);
    // A new attempt: the server is asked right away if the last yes is old
    // (all loaded, a long pause); playback only starts after a yes.
    this.verifyFails = 0;
    this.verifyAfter = 0;
    if (this.snap.notice) this.snap = { ...this.snap, notice: null };
    this.pump();
    this.emit();
  }

  pause() {
    if (!this.intend) return;
    this.pausedAt = this.curSample();
    this.intend = false;
    this.waiting = false;
    this.stopSources();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.ctx?.suspend().catch(() => undefined);
    this.emit();
  }

  toggle() {
    if (this.intend) this.pause();
    else this.play();
  }

  /** Jump to a time (seconds); playback continues there. */
  seek(sec: number) {
    const total = this.totalSamples();
    const sample = Math.max(0, Math.min(Math.round(sec * this.sr), total - 1));
    this.pausedAt = sample;
    if (this.intend) {
      this.stopSources();
      this.waiting = true;
      this.pump();
    }
    this.emit();
  }

  /** Current position in seconds. */
  time() {
    return this.curSample() / this.sr;
  }

  /** Load the master (on request only: it costs extra data). */
  private loadMaster() {
    if (!this.master || this.snap.master.state === "unusable" || this.snap.master.state === "ready") return;
    this.wantMasterLoad = true;
    this.updateMasterState();
    this.pumpDownloads();
    void this.progress();
  }

  setView(v: View) {
    if (v === "master") {
      if (!this.master) return;
      if (this.snap.master.state !== "ready") {
        if (this.snap.master.state === "unusable") return;
        this.switchWhenReady = true;
        this.snap = { ...this.snap, wantMaster: true };
        this.loadMaster();
        this.emit();
        return;
      }
    }
    this.switchWhenReady = false;
    this.snap = { ...this.snap, wantMaster: false };
    if (v === this.view) return this.emit();
    this.view = v;
    // The master must already run along from here; otherwise restart at the
    // current position with it.
    if (v === "master" && this.intend && !this.waiting && this.masterFrom > this.curSample()) {
      const at = this.curSample();
      this.stopSources();
      this.pausedAt = at;
      this.waiting = true;
      this.pump();
    }
    this.applyGroups(FADE);
    this.emit();
  }

  setMix(mix: Record<string, TrackMix>, volumeDb: number) {
    this.mix = mix;
    this.volumeDb = volumeDb;
    this.applyMix();
  }

  /** Level stems and master to the same loudness (measured once). */
  setLeveled(on: boolean) {
    this.leveled = on;
    this.snap = { ...this.snap, leveled: on };
    if (on && !this.loud) {
      if (this.snap.master.state === "ready") void this.measure();
      else this.loadMaster();
    }
    this.applyGroups(FADE);
    this.emit();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort.abort();
    if (this.timer) clearInterval(this.timer);
    this.stopSources();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.graph = null;
    for (const t of this.all()) {
      t.segs.clear();
      t.pending.clear();
      t.buf = null;
    }
    this.listeners.clear();
  }

  // ── Snapshot ─────────────────────────────────────────────────────────────

  private all() {
    return this.master ? [...this.stems, this.master] : this.stems;
  }

  private build(): EngineSnapshot {
    return {
      phase: "idle",
      error: null,
      notice: null,
      loadedBytes: 0,
      totalBytes: this.stems.reduce((a, t) => a + t.spec.size, 0),
      playing: false,
      waiting: false,
      duration: this.opts.duration,
      buffered: 0,
      view: "stems",
      master: { state: this.master ? "idle" : "none", loaded: 0, total: this.master?.spec.size ?? 0, reason: null },
      wantMaster: false,
      leveled: false,
      loudness: { state: "idle", progress: 0, stems: null, master: null },
      canPan: typeof StereoPannerNode !== "undefined",
    };
  }

  private emit() {
    const allDone = this.stems.every((t) => t.done);
    const buffered = allDone && this.calibrated ? this.totalSamples() : Math.min(...this.stems.map((t) => Math.max(0, t.scan.frames - POST_FRAMES) * FRAME_SAMPLES));
    this.snap = {
      ...this.snap,
      loadedBytes: this.stems.reduce((a, t) => a + t.have, 0),
      playing: this.intend,
      waiting: this.intend && this.waiting,
      duration: this.totalSamples() / this.sr,
      buffered: buffered / this.sr,
      view: this.view,
      master: { ...this.snap.master, loaded: this.master?.have ?? 0 },
    };
    for (const fn of this.listeners) fn();
  }

  private fail(msg: string) {
    if (this.destroyed) return;
    this.abort.abort();
    // Kept for "Erneut versuchen": it starts again where playback stopped.
    this.pausedAt = this.curSample();
    this.intend = false;
    this.stopSources();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.snap = { ...this.snap, phase: "error", error: msg };
    this.emit();
  }

  private totalSamples() {
    if (this.finalized) return Math.min(...this.stems.map((t) => t.total));
    return Math.round(this.opts.duration * this.sr);
  }

  // ── Download ─────────────────────────────────────────────────────────────

  private pumpDownloads() {
    if (this.destroyed || this.snap.phase === "error") return;
    let active = this.all().filter((t) => t.inflight).length;
    while (active < PARALLEL) {
      let next: Track | null = null;
      for (const t of this.stems) {
        if (t.done || t.inflight) continue;
        if (!next || t.have / t.spec.size < next.have / next.spec.size) next = t;
      }
      // The master is the lowest priority and only loaded on request.
      const m = this.master;
      if (!next && m && this.wantMasterLoad && !m.done && !m.inflight && this.stems.every((t) => t.done || t.inflight)) next = m;
      if (!next) break;
      active++;
      void this.fetchChunk(next);
    }
  }

  private async fetchChunk(t: Track) {
    t.inflight = true;
    const start = t.have;
    const end = Math.min(t.spec.size, start + (this.opts.chunk ?? 1 << 20)) - 1;
    let status = 0;
    const askedAt = performance.now();
    try {
      const res = await fetch(this.opts.url(t.spec.id), {
        headers: { Range: `bytes=${start}-${end}` },
        credentials: "same-origin",
        cache: "no-store",
        signal: this.abort.signal,
      });
      status = res.status;
      this.checkAnswer(t, res);
      if (res.status !== 206) throw Error("status " + res.status);
      const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      if (!cr || Number(cr[1]) !== start || Number(cr[3]) !== t.spec.size) throw new Fatal("Unerwartete Antwort beim Laden der Spuren. Seite neu laden.");
      const data = new Uint8Array(await res.arrayBuffer());
      if (!data.length || data.length !== Number(cr[2]) - start + 1 || start + data.length > t.spec.size) throw Error("short");
      if (this.destroyed) return;
      t.buf ??= new Uint8Array(t.spec.size);
      t.buf.set(data, start);
      t.have = start + data.length;
      t.fails = 0;
      // Only a track answer says the tracks may be played; the master is an
      // entry file and is no proof that the tracks are still shared.
      if (!t.isMaster) this.verifiedAt = Math.max(this.verifiedAt, askedAt);
    } catch (e) {
      t.inflight = false;
      if (this.destroyed || this.abort.signal.aborted) return;
      // The master is only the comparison: when it fails, the tracks play on.
      // A lost session (401) still ends everything.
      if (t.isMaster && status !== 401) {
        if (e instanceof Fatal) {
          this.masterUnusable(status === 404 ? "nicht mehr verfügbar" : e.message === CHANGED ? "wurde inzwischen ersetzt" : "unerwartete Antwort vom Server");
          // Ask about the tracks too, so a withdrawn release stops them now.
          void this.verify();
          return;
        }
        if (++t.fails > 4) return this.masterUnusable("ließ sich wegen Netzwerkfehlern nicht laden");
        setTimeout(() => this.pumpDownloads(), 800 * 2 ** t.fails);
        return;
      }
      if (e instanceof Fatal) return this.fail(e.message);
      if (++t.fails > 4) return this.fail("Netzwerkfehler beim Laden der Spuren. Später erneut versuchen.");
      setTimeout(() => this.pumpDownloads(), 800 * 2 ** t.fails);
      return;
    }
    t.inflight = false;
    if (this.destroyed || !t.buf) return;
    const final = t.have === t.spec.size;
    t.scan.scan(t.buf, t.have, final);
    const label = t.isMaster ? "Master" : `Spur „${t.spec.label}“`;
    if (t.scan.error) {
      if (t.isMaster) return this.masterUnusable("Datei lässt sich nicht lesen");
      return this.fail(`${label}: ${t.scan.error}`);
    }
    if (t.scan.sampleRate && t.scan.sampleRate !== this.sr) {
      if (t.isMaster) return this.masterUnusable(`andere Abtastrate (${t.scan.sampleRate} Hz)`);
      return this.fail(`${label} hat ${t.scan.sampleRate} Hz statt der angegebenen ${this.sr} Hz. Bitte Mika Bescheid geben.`);
    }
    if (final) t.done = true;
    if (!this.checkEarly()) return;
    this.updateMasterState();
    this.emit();
    this.pumpDownloads();
    void this.progress();
  }

  /**
   * Refuse an answer that is not (or no longer) this track: access gone,
   * file replaced, or a chunk of another import than the ones before.
   */
  private checkAnswer(t: Track, res: Response) {
    if (res.status === 404 || res.status === 401) throw new Fatal(GONE);
    if (res.status === 409) throw new Fatal(CHANGED);
    if (res.status !== 206) return;
    // A track answer names the release it was given under; any other than
    // the one this player was opened with (new import, replaced master or
    // track, hidden and shared again) ends the player.
    if (!t.isMaster && res.headers.get("x-mix-gen") !== this.opts.gen) throw new Fatal(RELEASE);
    const tag = res.headers.get("x-mix-file") ?? "";
    if (t.tag === null) t.tag = tag;
    else if (t.tag !== tag) throw new Fatal(CHANGED);
  }

  /**
   * Ask the server whether these stems may still be played (one byte of a
   * track: for a band member the server checks the version's and its stems'
   * share). A refusal ends the player; no answer counts as no yes.
   */
  private async verify() {
    if (this.verifying || this.destroyed || performance.now() < this.verifyAfter) return;
    this.verifying = true;
    const t = this.stems[0];
    // A yes counts from when it was asked, not from when it arrived; a check
    // that hangs is given up after VERIFY_TIMEOUT_MS and counts as no answer.
    const askedAt = performance.now();
    const ctl = new AbortController();
    const cancel = () => ctl.abort();
    this.abort.signal.addEventListener("abort", cancel);
    const timer = setTimeout(cancel, VERIFY_TIMEOUT_MS);
    let ok = false;
    let refused: string | null = null;
    try {
      const res = await fetch(this.opts.url(t.spec.id), {
        headers: { Range: "bytes=0-0" },
        credentials: "same-origin",
        cache: "no-store",
        signal: ctl.signal,
      });
      // Status and headers decide; the one byte is not needed.
      try {
        this.checkAnswer(t, res);
        ok = res.status === 206;
      } catch (e) {
        if (e instanceof Fatal) refused = e.message;
      }
      void res.body?.cancel().catch(() => undefined);
    } catch {
      // No answer (network, timeout).
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", cancel);
    }
    this.verifying = false;
    if (this.destroyed || this.abort.signal.aborted || this.snap.phase === "error") return;
    if (refused) return this.fail(refused);
    if (ok) {
      this.verifiedAt = Math.max(this.verifiedAt, askedAt);
      this.verifyFails = 0;
      this.verifyAfter = 0;
    } else {
      this.verifyFails++;
      this.verifyAfter = performance.now() + Math.min(8000, 1000 * 2 ** this.verifyFails);
      // A start that cannot be confirmed does not wait forever.
      if (this.intend && this.waiting && this.verifyFails >= VERIFY_TRIES) return this.offline();
    }
    if (this.intend) this.pump();
  }

  /** No yes from the server for too long: pause and say why. */
  private offline() {
    this.pause();
    this.snap = { ...this.snap, notice: OFFLINE };
    this.emit();
  }

  /** Checks as soon as the first frames or the info frames are there. */
  private checkEarly() {
    // Every track must be encoded with the same delay, or they cannot line up.
    if (this.stems.every((t) => t.scan.sampleRate > 0) && new Set(this.stems.map((t) => t.scan.info?.delay ?? null)).size > 1) {
      this.fail("Die Spuren sind unterschiedlich kodiert (Encoder-Versatz). Bitte Mika Bescheid geben.");
      return false;
    }
    const counts = this.stems.map((t) => t.scan.info?.frames ?? null);
    if (counts.every((c) => c !== null)) {
      const min = Math.min(...(counts as number[]));
      const max = Math.max(...(counts as number[]));
      if (max !== min) {
        this.fail("Die Spuren sind unterschiedlich lang – nicht zeitgleich exportiert. Bitte Mika Bescheid geben.");
        return false;
      }
      const sec = (min * FRAME_SAMPLES) / this.sr;
      if (Math.abs(sec - this.opts.duration) > 0.3) {
        this.fail(MISFIT);
        return false;
      }
    }
    return true;
  }

  private updateMasterState() {
    const m = this.master;
    if (!m || this.snap.master.state === "unusable" || this.snap.master.state === "ready" || this.snap.master.state === "checking") return;
    const state: MasterState = this.wantMasterLoad ? (m.done ? "checking" : "loading") : "idle";
    this.snap = { ...this.snap, master: { ...this.snap.master, state } };
  }

  private masterUnusable(reason: string) {
    this.snap = { ...this.snap, wantMaster: false, master: { ...this.snap.master, state: "unusable", reason } };
    this.wantMasterLoad = false;
    this.switchWhenReady = false;
    if (this.view === "master") {
      this.view = "stems";
      this.applyGroups(FADE);
    }
    if (this.leveled) this.setLeveled(false);
    this.emit();
  }

  // ── Readiness, checks ──────────────────────────────────────────────────

  private progressBusy = false;
  private async progress() {
    if (this.progressBusy || this.destroyed) return;
    this.progressBusy = true;
    try {
      if (!this.calibrated && this.stems.every((t) => t.canDecode(1) || (t.done && t.canDecode(0)))) {
        if (new Set(this.stems.map((t) => t.scan.info?.delay ?? null)).size > 1) throw new Fatal("Die Spuren sind unterschiedlich kodiert (Encoder-Versatz). Bitte Mika Bescheid geben.");
        for (const t of this.stems) await this.selfCheck(t);
        // Every track must lose the same samples in the decoder, or their
        // timelines would not line up.
        if (new Set(this.stems.map((t) => t.m0)).size > 1) throw new Fatal("Die Spuren lassen sich nicht sample-genau ausrichten. Bitte Mika Bescheid geben.");
        this.calibrated = true;
        // Mono tracks are known now (panner compensation).
        this.applyMix();
        this.snap = { ...this.snap, phase: "ready" };
        this.emit();
        if (this.intend) this.pump();
      }
      if (this.calibrated && !this.finalized && this.stems.every((t) => t.done)) {
        await this.finalize();
      }
      if (this.finalized && this.master?.done && !this.masterChecked && this.snap.master.state !== "unusable") {
        this.masterChecked = true;
        await this.checkMaster();
      }
    } catch (e) {
      this.fail(e instanceof Fatal ? e.message : "Die Spuren lassen sich in diesem Browser nicht dekodieren.");
    } finally {
      this.progressBusy = false;
    }
    // Something may have arrived while checking.
    if (!this.destroyed && this.snap.phase !== "error" && this.needsProgress()) void this.progress();
  }

  private needsProgress() {
    if (!this.calibrated) return this.stems.every((t) => t.canDecode(1) || (t.done && t.canDecode(0)));
    if (!this.finalized) return this.stems.every((t) => t.done);
    return !!this.master?.done && !this.masterChecked && this.snap.master.state !== "unusable";
  }

  /** Assembled segments 0 and 1 must equal one continuous decode. */
  private async selfCheck(t: Track) {
    await this.ensureSeg(t, 0);
    const frames = t.scan.frames;
    const need = 2 * SEG_FRAMES + POST_FRAMES;
    if (frames < need && !t.done) return;
    if (frames < 2 * SEG_FRAMES + 1) return; // too short for a seam
    const s0 = await this.ensureSeg(t, 0);
    const s1 = await this.ensureSeg(t, 1);
    const endF = Math.min(need, frames);
    const raw = await this.decodeRange(t, 0, endF);
    const m = endF * FRAME_SAMPLES - raw.length;
    const o = (t.m0 ?? 0) - m;
    const len = Math.min(2 * SEG, s0.length + s1.length);
    if (o < 0 || raw.length - o < len) throw new Fatal("Die Spuren lassen sich in diesem Browser nicht nahtlos zusammensetzen.");
    for (let c = 0; c < raw.numberOfChannels; c++) {
      const r = raw.getChannelData(c);
      const a = s0.getChannelData(c);
      const b = s1.getChannelData(c);
      for (let i = 0; i < len; i++) {
        const v = i < SEG ? a[i] : b[i - SEG];
        if (Math.abs(v - r[o + i]) > SEAM_TOLERANCE) throw new Fatal("Die Spuren lassen sich in diesem Browser nicht nahtlos zusammensetzen.");
      }
    }
  }

  /** All tracks loaded: lengths, encoder delay and a seam in the middle. */
  private async finalize() {
    const frames = this.stems.map((t) => t.scan.frames);
    if (new Set(frames).size > 1) throw new Fatal("Die Spuren sind unterschiedlich lang – nicht zeitgleich exportiert.");
    const delays = this.stems.map((t) => t.scan.info?.delay ?? null);
    if (new Set(delays).size > 1) throw new Fatal("Die Spuren sind unterschiedlich kodiert (Encoder-Versatz). Bitte Mika Bescheid geben.");
    const info = this.stems[0].scan.info;
    let samples = this.stems[0].scan.frames * FRAME_SAMPLES;
    if (info?.delay != null && info.padding != null) samples -= info.delay + info.padding;
    if (Math.abs(samples / this.sr - this.opts.duration) > 0.25) throw new Fatal(MISFIT);
    // A seam in the middle of the song, on the first track.
    const t = this.stems[0];
    const segs = Math.ceil(t.total / SEG);
    const k = Math.floor(segs / 2) - 1;
    if (k >= 1 && k + 2 < segs) {
      const a = await this.decodeSeg(t, k);
      const b = await this.decodeSeg(t, k + 1);
      const startF = k * SEG_FRAMES - PRE_FRAMES;
      const endF = (k + 2) * SEG_FRAMES + POST_FRAMES;
      const raw = await this.decodeRange(t, startF, endF);
      const m = (endF - startF) * FRAME_SAMPLES - raw.length;
      const o = PRE_FRAMES * FRAME_SAMPLES + (t.m0 ?? 0) - m;
      if (o < 0 || raw.length - o < 2 * SEG) throw new Fatal("Die Spuren lassen sich in diesem Browser nicht nahtlos zusammensetzen.");
      for (let c = 0; c < raw.numberOfChannels; c++) {
        const r = raw.getChannelData(c);
        const x = a.getChannelData(c);
        const y = b.getChannelData(c);
        for (let i = 0; i < 2 * SEG; i++) {
          if (Math.abs((i < SEG ? x[i] : y[i - SEG]) - r[o + i]) > SEAM_TOLERANCE) throw new Fatal("Die Spuren lassen sich in diesem Browser nicht nahtlos zusammensetzen.");
        }
      }
    }
    this.finalized = true;
    this.emit();
  }

  /** Is the master aligned with the tracks? Only then it can be compared. */
  private async checkMaster() {
    const m = this.master!;
    this.snap = { ...this.snap, master: { ...this.snap.master, state: "checking" } };
    this.emit();
    const ref = this.stems[0];
    if (m.scan.frames !== ref.scan.frames) return this.masterUnusable("andere Länge als die Spuren");
    if ((m.scan.info?.delay ?? null) !== (ref.scan.info?.delay ?? null)) return this.masterUnusable("anders kodiert, Zeitversatz möglich");
    try {
      await this.selfCheck(m);
    } catch {
      return this.masterUnusable("lässt sich nicht nahtlos dekodieren");
    }
    if (m.m0 !== ref.m0) return this.masterUnusable("lässt sich nicht sample-genau ausrichten");
    let lag: number | null;
    try {
      lag = await this.masterLag();
    } catch (e) {
      if (this.destroyed) return;
      if (e instanceof StemFault) return this.fail(e.message);
      // Only the comparison is lost; the tracks play on.
      return this.masterUnusable("lässt sich hier nicht dekodieren");
    }
    if (lag === null) return this.masterUnusable("passt nicht eindeutig zu diesen Spuren");
    if (Math.abs(lag) > MAX_LAG) return this.masterUnusable(`liegt ${((Math.abs(lag) / this.sr) * 1000).toFixed(1).replace(".", ",")} ms versetzt zu den Spuren`);
    this.snap = { ...this.snap, master: { ...this.snap.master, state: "ready", reason: null } };
    this.wantMasterLoad = false;
    this.emit();
    if (this.leveled && !this.loud) void this.measure();
    if (this.switchWhenReady) this.setView("master");
  }

  /**
   * Offset (samples) of the master against the track sum: at three places
   * the lag with the highest normalised cross-correlation. Null when a place
   * has no clear match or the places disagree; otherwise the largest offset
   * found, so every place must lie within MAX_LAG for the master to count.
   */
  private async masterLag(): Promise<number | null> {
    const total = this.totalSamples();
    const W = 8192;
    const L = 1024;
    const lags: number[] = [];
    for (const f of [0.3, 0.5, 0.7]) {
      const at = Math.max(L, Math.min(Math.round(total * f), total - W - L - 1));
      if (at < L || at + W + L > total) continue;
      // A track that cannot be decoded is the tracks' fault, not the
      // master's: it ends the player instead of only the comparison.
      let sum: Float32Array;
      try {
        sum = await this.mono(this.stems, at - L, W + 2 * L);
      } catch (e) {
        throw new StemFault(e instanceof Fatal ? e.message : "Eine Spur lässt sich in diesem Browser nicht dekodieren.");
      }
      const mas = await this.mono([this.master!], at - L, W + 2 * L);
      let ea = 0;
      for (let i = 0; i < W; i++) ea += sum[L + i] * sum[L + i];
      if (ea <= 1e-9) continue; // silence says nothing
      let best = -Infinity;
      let bestLag = 0;
      for (let lag = -L; lag <= L; lag++) {
        // About 2049 × 8192 multiplications per place: keep the page responsive.
        if ((lag + L) % 128 === 127) {
          await yieldTask();
          if (this.destroyed) return null;
        }
        let acc = 0;
        let e = 0;
        for (let i = 0; i < W; i++) {
          const v = mas[L + i + lag];
          acc += sum[L + i] * v;
          e += v * v;
        }
        if (e <= 1e-9) continue;
        const r = acc / Math.sqrt(ea * e);
        if (r > best) {
          best = r;
          bestLag = lag;
        }
      }
      if (best === -Infinity) continue;
      if (best < 0.5) return null;
      lags.push(bestLag);
    }
    if (!lags.length) return null;
    // Every informative place must point to the same offset.
    if (Math.max(...lags) - Math.min(...lags) > MAX_LAG) return null;
    return lags.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
  }

  /** Mono sum of tracks over timeline samples [from, from + len). */
  private async mono(tracks: Track[], from: number, len: number) {
    const out = new Float32Array(len);
    for (const t of tracks) {
      const data = await this.readRange(t, from, len);
      const scale = data.length === 1 ? 1 : 0.5;
      for (const ch of data) for (let i = 0; i < len; i++) out[i] += ch[i] * scale;
    }
    return out;
  }

  /** Decoded samples of a track over timeline [from, from + len). */
  private async readRange(t: Track, from: number, len: number): Promise<Float32Array[]> {
    let out: Float32Array[] | null = null;
    for (let k = Math.floor(from / SEG); k * SEG < from + len; k++) {
      if (!t.canDecode(k)) break;
      const seg = t.segs.get(k) ?? (await this.decodeSeg(t, k));
      out ??= Array.from({ length: seg.numberOfChannels }, () => new Float32Array(len));
      const a = Math.max(from, k * SEG);
      const b = Math.min(from + len, k * SEG + seg.length);
      for (let c = 0; c < seg.numberOfChannels; c++) {
        out[c].set(seg.getChannelData(c).subarray(a - k * SEG, b - k * SEG), a - from);
      }
    }
    return out ?? [new Float32Array(len)];
  }

  /** Integrated loudness of the stem sum (faders at 0 dB) and the master. */
  private async measure() {
    const master = this.master;
    if (this.snap.loudness.state === "measuring" || !master || this.snap.master.state !== "ready") return;
    this.snap = { ...this.snap, loudness: { state: "measuring", progress: 0, stems: null, master: null } };
    this.emit();
    try {
      const total = this.totalSamples();
      const ms = new LoudnessMeter(this.sr, 2);
      const mm = new LoudnessMeter(this.sr, 2);
      const segs = Math.ceil(total / SEG);
      for (let k = 0; k < segs; k++) {
        if (this.destroyed) return;
        const len = Math.min(SEG, total - k * SEG);
        const l = new Float32Array(len);
        const r = new Float32Array(len);
        for (const t of this.stems) {
          const seg = t.segs.get(k) ?? (await this.decodeSeg(t, k));
          const a = seg.getChannelData(0);
          const b = seg.numberOfChannels > 1 ? seg.getChannelData(1) : a;
          for (let i = 0; i < len; i++) {
            l[i] += a[i];
            r[i] += b[i];
          }
        }
        ms.push([l, r], len);
        const mseg = master.segs.get(k) ?? (await this.decodeSeg(master, k));
        const ma = mseg.getChannelData(0).subarray(0, len);
        mm.push([ma, mseg.numberOfChannels > 1 ? mseg.getChannelData(1).subarray(0, len) : ma], len);
        this.snap = { ...this.snap, loudness: { ...this.snap.loudness, progress: (k + 1) / segs } };
        if (k % 4 === 3) this.emit();
      }
      const stemsLufs = ms.integrated();
      const masterLufs = mm.integrated();
      if (!Number.isFinite(stemsLufs) || !Number.isFinite(masterLufs)) throw Error("silent");
      this.loud = { stems: stemsLufs, master: masterLufs };
      this.snap = { ...this.snap, loudness: { state: "done", progress: 1, stems: stemsLufs, master: masterLufs } };
    } catch {
      this.snap = { ...this.snap, loudness: { state: "error", progress: 0, stems: null, master: null } };
    }
    this.applyGroups(FADE);
    this.emit();
  }

  // ── Decoding ─────────────────────────────────────────────────────────────

  private async withDecodeSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.decoding >= DECODE_PARALLEL) await new Promise<void>((r) => this.decodeQueue.push(r));
    this.decoding++;
    try {
      return await fn();
    } finally {
      this.decoding--;
      this.decodeQueue.shift()?.();
    }
  }

  private decodeRange(t: Track, startF: number, endF: number) {
    if (!t.buf) return Promise.reject(Error("gone"));
    const bytes = t.buf.slice(t.scan.byteAt(startF), t.scan.byteAt(endF));
    return this.withDecodeSlot(() => decodeBytes(this.decoder!, bytes.buffer));
  }

  /** Decode segment k: timeline samples [k·SEG, k·SEG + SEG). */
  private async decodeSeg(t: Track, k: number): Promise<AudioBuffer> {
    if (k > 0 && t.m0 === null) await this.ensureSeg(t, 0);
    const frames = t.scan.frames;
    const startF = Math.max(0, k * SEG_FRAMES - PRE_FRAMES);
    const endF = Math.min((k + 1) * SEG_FRAMES + POST_FRAMES, frames);
    const raw = await this.decodeRange(t, startF, endF);
    if (raw.sampleRate !== this.sr) throw new Fatal("Der Browser hat die Abtastrate verändert.");
    const m = (endF - startF) * FRAME_SAMPLES - raw.length;
    if (k === 0 && t.m0 === null) t.m0 = m;
    const o = (k * SEG_FRAMES - startF) * FRAME_SAMPLES + (t.m0 ?? m) - m;
    const last = t.done && (k + 1) * SEG_FRAMES >= frames;
    const want = last ? t.total - k * SEG : SEG;
    const len = Math.min(want, raw.length - o);
    // Only right at the end of a fully loaded file may a slice come up short
    // (fewer frames after it); the rest of that segment stays silent.
    if (o < 0 || want <= 0 || len <= 0 || (len < want && !t.done)) throw new Fatal("Die Spuren lassen sich in diesem Browser nicht nahtlos zusammensetzen.");
    const out = this.decoder!.createBuffer(raw.numberOfChannels, want, this.sr);
    for (let c = 0; c < raw.numberOfChannels; c++) out.getChannelData(c).set(raw.getChannelData(c).subarray(o, o + len));
    return out;
  }

  /** Segment k of a track, decoded once and kept while it is needed. */
  private ensureSeg(t: Track, k: number): Promise<AudioBuffer> {
    const have = t.segs.get(k);
    if (have) return Promise.resolve(have);
    let p = t.pending.get(k);
    if (!p) {
      p = this.decodeSeg(t, k).then(
        (buf) => {
          t.pending.delete(k);
          if (!this.destroyed) t.segs.set(k, buf);
          return buf;
        },
        (e) => {
          t.pending.delete(k);
          throw e;
        },
      );
      t.pending.set(k, p);
    }
    return p;
  }

  // ── Playback ─────────────────────────────────────────────────────────────

  private buildGraph(ctx: BaseAudioContext): Graph {
    const out = ctx.createGain();
    out.connect(ctx.destination);
    const stemsGroup = ctx.createGain();
    const masterGroup = ctx.createGain();
    stemsGroup.connect(out);
    masterGroup.connect(out);
    const stemsLevel = ctx.createGain();
    const masterLevel = ctx.createGain();
    stemsLevel.connect(stemsGroup);
    masterLevel.connect(masterGroup);
    const inputs = new Map<Track, AudioNode>();
    const gains = new Map<Track, GainNode>();
    const pans = new Map<Track, StereoPannerNode>();
    for (const t of this.stems) {
      const g = ctx.createGain();
      if (typeof StereoPannerNode !== "undefined") {
        const p = ctx.createStereoPanner();
        g.connect(p);
        p.connect(stemsLevel);
        pans.set(t, p);
      } else {
        g.connect(stemsLevel);
      }
      inputs.set(t, g);
      gains.set(t, g);
    }
    if (this.master) inputs.set(this.master, masterLevel);
    return { ctx, out, stemsLevel, stemsGroup, masterLevel, masterGroup, inputs, gains, pans };
  }

  private applyMix(graph = this.graph, smooth = true) {
    if (!graph) return;
    const now = graph.ctx.currentTime;
    const set = (p: AudioParam, v: number) => (smooth ? p.setTargetAtTime(v, now, 0.015) : (p.value = v));
    const anySolo = this.stems.some((t) => this.mix[t.spec.id]?.solo);
    for (const t of this.stems) {
      const m = this.mix[t.spec.id];
      // With any solo, exactly the solo tracks play (solo wins over mute).
      const off = anySolo ? !m?.solo : !!m?.mute;
      // A mono track through a stereo panner gets −3 dB per side at the
      // centre; √2 brings it back to how it plays without a panner.
      const mono = t.scan.channels === 1 && graph.pans.has(t) ? Math.SQRT2 : 1;
      set(graph.gains.get(t)!.gain, off ? 0 : dbToGain(m?.gainDb ?? 0) * mono);
      const p = graph.pans.get(t);
      if (p) set(p.pan, Math.max(-1, Math.min(1, m?.pan ?? 0)));
    }
    set(graph.out.gain, dbToGain(this.volumeDb));
  }

  /**
   * Group and level gains. Only one group is ever audible: switching fades
   * the audible one out and only then the other in (switch.ts), also when
   * the listener switches back in the middle of it. `fade` 0: at once.
   */
  private applyGroups(fade: number, graph = this.graph, view = this.view) {
    if (!graph) return;
    const now = graph.ctx.currentTime;
    const live = graph === this.graph;
    const groups = switchGroups(graph, live ? this.groupEnv : null, now, live ? fade : 0, view);
    // Levelled: only the louder side is turned down.
    let s = 1;
    let m = 1;
    if (this.leveled && this.loud) {
      const d = this.loud.master - this.loud.stems;
      if (d > 0) m = dbToGain(-d);
      else s = dbToGain(d);
    }
    const levels: Groups = {
      stems: rampTo(live ? this.levelEnv.stems : [], now, live ? fade : 0, s),
      master: rampTo(live ? this.levelEnv.master : [], now, live ? fade : 0, m),
    };
    applyEnvelope(graph.stemsLevel.gain, levels.stems);
    applyEnvelope(graph.masterLevel.gain, levels.master);
    if (live) {
      this.groupEnv = groups;
      this.levelEnv = levels;
    }
  }

  private masterArmed() {
    return this.snap.master.state === "ready" && !!this.master;
  }

  private segCount() {
    return this.finalized ? Math.ceil(this.totalSamples() / SEG) : Number.MAX_SAFE_INTEGER;
  }

  private curSample() {
    if (!this.intend || this.waiting || !this.ctx) return this.pausedAt;
    const s = this.pos0 + Math.round((this.ctx.currentTime - this.t0) * this.sr);
    return Math.max(this.pos0, Math.min(s, this.scheduledEnd));
  }

  private segReady(k: number) {
    if (k >= this.segCount()) return true;
    if (!this.stems.every((t) => t.segs.has(k))) return false;
    // While the master is what is heard, it must not drop out (where it has
    // the segment at all).
    const m = this.master;
    if (this.view === "master" && this.masterArmed() && m && m.canDecode(k) && !m.segs.has(k)) return false;
    return true;
  }

  private request(k: number) {
    if (k >= this.segCount()) return;
    const tracks = this.masterArmed() ? this.all() : this.stems;
    for (const t of tracks) {
      if (!t.segs.has(k) && !t.pending.has(k) && t.canDecode(k)) {
        this.ensureSeg(t, k).catch((e) => {
          if (this.destroyed) return;
          // A master that will not decode is only left out of the comparison.
          if (t.isMaster) return this.masterUnusable("lässt sich hier nicht dekodieren");
          this.fail(e instanceof Fatal ? e.message : "Die Spuren lassen sich in diesem Browser nicht dekodieren.");
        });
      }
    }
  }

  private pump = () => {
    if (!this.intend || !this.ctx || this.destroyed || !this.calibrated) return;
    // Access is asked again while playing, independent of the page's catalog
    // poll (which pauses in a hidden tab). Starting needs a recent yes;
    // playing on without any yes for long pauses.
    const age = performance.now() - this.verifiedAt;
    if (age > (this.waiting ? VERIFY_MS : REVERIFY_MS)) void this.verify();
    if (!this.waiting && age > OFFLINE_MS) return this.offline();
    const now = this.ctx.currentTime;
    const cur = this.curSample();
    const curSeg = Math.floor(cur / SEG);
    for (let k = curSeg; k <= curSeg + 2; k++) this.request(k);
    // Keep only what is needed around the play position (also after a jump
    // back); started buffers stay alive through their source nodes.
    for (const t of this.all()) for (const k of t.segs.keys()) if (k < curSeg || k > curSeg + 2) t.segs.delete(k);

    if (this.waiting) {
      const k = Math.floor(this.pausedAt / SEG);
      if (this.pausedAt >= this.totalSamples() && this.finalized) return this.finish();
      if (this.segReady(k) && this.segReady(k + 1) && !this.verifying && performance.now() - this.verifiedAt <= VERIFY_MS) this.startAt(this.pausedAt);
      else this.emit();
      return;
    }
    while (this.nextSeg < this.segCount() && this.whenOf(this.nextSeg) < now + AHEAD) {
      if (!this.segReady(this.nextSeg)) break;
      // Too late to join seamlessly (the page was busy): rather restart at
      // the exact position than start late, out of step with the clock.
      if (this.whenOfSample(Math.max(this.nextSeg * SEG, this.pos0)) < now + LATE) return this.underrun();
      this.scheduleSeg(this.nextSeg);
      this.nextSeg++;
    }
    if (this.nextSeg >= this.segCount()) {
      if (now >= this.whenOfSample(this.scheduledEnd)) this.finish();
      return;
    }
    // Underrun: the scheduled audio is about to end and the next is missing.
    if (!this.segReady(this.nextSeg) && now >= this.whenOf(this.nextSeg) - 0.03) this.underrun();
  };

  /** Stop where playback is right now and wait: nothing skipped or repeated. */
  private underrun() {
    this.pausedAt = this.curSample();
    this.stopSources();
    this.waiting = true;
    this.emit();
  }

  private whenOf(k: number) {
    return this.whenOfSample(k * SEG);
  }

  private whenOfSample(s: number) {
    return this.t0 + (s - this.pos0) / this.sr;
  }

  private startAt(sample: number) {
    const ctx = this.ctx!;
    this.stopSources();
    const rate = ctx.sampleRate;
    this.t0 = Math.ceil((ctx.currentTime + LEAD) * rate) / rate;
    this.pos0 = sample;
    this.runs++;
    this.scheduledEnd = sample;
    this.nextSeg = Math.floor(sample / SEG);
    this.masterFrom = Infinity;
    this.waiting = false;
    this.pump();
    this.emit();
  }

  private scheduleSeg(k: number) {
    const graph = this.graph!;
    const start = Math.max(k * SEG, this.pos0);
    const at = this.t0 + (start - this.pos0) / this.sr;
    let end = start;
    for (const t of this.stems) end = Math.max(end, this.startSource(graph, t, t.segs.get(k)!, k, start, at));
    // The master runs along (silent while the stems are heard) so A/B
    // switches without a restart. `masterFrom`: since when it runs without
    // a gap; a missing segment breaks that and a switch restarts.
    const m = this.master;
    if (m && this.masterArmed()) {
      const buf = m.segs.get(k);
      if (buf) {
        if (this.masterFrom === Infinity) this.masterFrom = start;
        this.startSource(graph, m, buf, k, start, at);
      } else {
        this.masterFrom = Infinity;
      }
    }
    this.scheduledEnd = end;
  }

  /** Start one segment buffer; returns the timeline sample where it ends. */
  private startSource(graph: Graph, t: Track, buf: AudioBuffer, k: number, start: number, at: number, live = true) {
    const offset = start - k * SEG;
    if (offset >= buf.length) return k * SEG + buf.length;
    const src = graph.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(graph.inputs.get(t)!);
    src.start(at, offset / this.sr);
    if (live) {
      this.sources.add(src);
      src.onended = () => {
        this.sources.delete(src);
        src.disconnect();
      };
      if (this.opts.debug) this.debugLog.push({ run: this.runs, k, track: t.spec.id, at, offset, t0: this.t0, pos0: this.pos0 });
    }
    return k * SEG + buf.length;
  }

  private stopSources() {
    for (const s of this.sources) {
      try {
        s.onended = null;
        s.stop();
        s.disconnect();
      } catch {
        // already stopped
      }
    }
    this.sources.clear();
  }

  private finish() {
    this.intend = false;
    this.waiting = false;
    this.pausedAt = this.totalSamples();
    this.stopSources();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.ctx?.suspend().catch(() => undefined);
    this.emit();
  }

  // ── Test hooks (placeholder mode) ───────────────────────────────────────

  /**
   * Render [from, from + len) through the same graph and scheduling as live
   * playback, offline. Used by the browser tests to compare with a
   * continuous decode. Like live playback, a ready master runs along in
   * its own group, so the render also shows that only one side is heard.
   */
  async debugRender(from: number, len: number, view: View = "stems"): Promise<Float32Array[]> {
    if (!this.opts.debug) throw Error("debug off");
    if (view === "master" && !this.masterArmed()) throw Error("master not ready");
    const off = new OfflineAudioContext(2, len, this.sr);
    const graph = this.buildGraph(off);
    this.applyMix(graph, false);
    this.applyGroups(0, graph, view);
    const tracks = this.masterArmed() ? this.all() : this.stems;
    for (let k = Math.floor(from / SEG); k * SEG < from + len; k++) {
      const start = Math.max(k * SEG, from);
      const at = (start - from) / this.sr;
      for (const t of tracks) {
        if (!t.canDecode(k)) continue;
        const buf = t.segs.get(k) ?? (await this.decodeSeg(t, k));
        this.startSource(graph, t, buf, k, start, at, false);
      }
    }
    const res = await off.startRendering();
    return [res.getChannelData(0), res.getChannelData(1)];
  }

  /**
   * Render the two group gains through the same switching code as live
   * playback, offline, with the switches (`at` seconds, target view)
   * happening while it renders. Channel 0: stems group, 1: master group.
   * Null where the browser cannot suspend an offline render.
   */
  async debugSwitchRender(switches: { at: number; view: View }[], seconds: number): Promise<Float32Array[] | null> {
    if (!this.opts.debug) throw Error("debug off");
    const off = new OfflineAudioContext(2, Math.ceil(seconds * this.sr), this.sr);
    if (typeof off.suspend !== "function" || typeof off.createConstantSource !== "function") return null;
    const g = { stemsGroup: off.createGain(), masterGroup: off.createGain() };
    const merge = off.createChannelMerger(2);
    const one = off.createConstantSource();
    one.connect(g.stemsGroup);
    one.connect(g.masterGroup);
    g.stemsGroup.connect(merge, 0, 0);
    g.masterGroup.connect(merge, 0, 1);
    merge.connect(off.destination);
    let env = switchGroups(g, null, 0, 0, "stems");
    for (const s of switches) {
      void off.suspend(s.at).then(() => {
        env = switchGroups(g, env, off.currentTime, FADE, s.view);
        void off.resume();
      });
    }
    one.start(0);
    const res = await off.startRendering();
    return [res.getChannelData(0), res.getChannelData(1)];
  }

  debugInfo() {
    return {
      seg: SEG,
      total: this.totalSamples(),
      calibrated: this.calibrated,
      finalized: this.finalized,
      m0: this.all().map((t) => t.m0),
      frames: this.all().map((t) => t.scan.frames),
      delays: this.all().map((t) => t.scan.info?.delay ?? null),
      channels: this.all().map((t) => t.scan.channels),
      ctxRate: this.ctx?.sampleRate ?? null,
      pos0: this.pos0,
      t0: this.t0,
    };
  }

  /** Test hook: ask the server now, as the periodic check does. */
  async debugVerify() {
    if (!this.opts.debug) throw Error("debug off");
    this.verifyAfter = 0;
    await this.verify();
    return { verifiedAgo: performance.now() - this.verifiedAt, fails: this.verifyFails, error: this.snap.error };
  }
}

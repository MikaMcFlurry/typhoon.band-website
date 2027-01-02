// MPEG-1 Layer III frame scanner for the multitrack player (client and tests).
//
// It finds the byte offset of every audio frame so the player can decode a
// song in short slices of whole frames and place each slice at an exact
// sample position. Only what sample-exact sync needs is read: no audio is
// decoded here.
// - ID3v2 tags at the start are skipped; ID3v1/APE/Lyrics tags end the scan.
// - The Xing/Info/VBRI frame is not audio: it is skipped and its frame count
//   and encoder delay/padding (LAME tag) are kept for checks. Slices never
//   contain it, so no decoder applies "gapless" trimming to any of them.
// - Only MPEG-1 Layer III (32/44.1/48 kHz, 1152 samples per frame) is taken.
//   Anything else, a changing sample rate or a broken frame chain is an error.

export const FRAME_SAMPLES = 1152;

const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const RATES = [44100, 48000, 32000];
/** How far junk before the first frame is searched. */
const MAX_LEAD = 64 * 1024;

export type FrameHeader = { sampleRate: number; channels: 1 | 2; length: number };

/** Parse a frame header at `pos`, or null if there is none. */
export function frameHeader(buf: Uint8Array, pos: number): FrameHeader | null {
  if (pos + 4 > buf.length) return null;
  const b1 = buf[pos + 1];
  const b2 = buf[pos + 2];
  if (buf[pos] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  if (((b1 >> 3) & 3) !== 3 || ((b1 >> 1) & 3) !== 1) return null; // MPEG-1, Layer III
  const br = BITRATES[(b2 >> 4) & 15];
  const sampleRate = RATES[(b2 >> 2) & 3];
  if (!br || !sampleRate) return null;
  const padding = (b2 >> 1) & 1;
  const channels = ((buf[pos + 3] >> 6) & 3) === 3 ? 1 : 2;
  return { sampleRate, channels, length: Math.floor((144000 * br) / sampleRate) + padding };
}

function ascii(buf: Uint8Array, pos: number, text: string) {
  if (pos + text.length > buf.length) return false;
  for (let i = 0; i < text.length; i++) if (buf[pos + i] !== text.charCodeAt(i)) return false;
  return true;
}

const u32 = (b: Uint8Array, p: number) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;

/** Xing/Info/VBRI header inside the first frame, if it is an info frame. */
export function infoFrame(buf: Uint8Array, pos: number, h: FrameHeader): { frames: number | null; delay: number | null; padding: number | null } | null {
  const end = pos + h.length;
  const x = pos + 4 + (h.channels === 1 ? 17 : 32);
  if (ascii(buf, x, "Xing") || ascii(buf, x, "Info")) {
    const flags = u32(buf, x + 4);
    let p = x + 8;
    let frames: number | null = null;
    if (flags & 1) {
      frames = u32(buf, p);
      p += 4;
    }
    if (flags & 2) p += 4;
    if (flags & 4) p += 100;
    if (flags & 8) p += 4;
    // LAME-style extension: encoder name, …, 12 bits delay + 12 bits padding.
    let delay: number | null = null;
    let padding: number | null = null;
    if (p + 24 <= end && /^[A-Za-z]{3}/.test(String.fromCharCode(buf[p], buf[p + 1], buf[p + 2]))) {
      delay = (buf[p + 21] << 4) | (buf[p + 22] >> 4);
      padding = ((buf[p + 22] & 0x0f) << 8) | buf[p + 23];
    }
    return { frames, delay, padding };
  }
  if (ascii(buf, pos + 36, "VBRI")) return { frames: u32(buf, pos + 36 + 14), delay: null, padding: null };
  return null;
}

/**
 * Incremental scanner. Feed it the file buffer and how many bytes from the
 * start are loaded; call again as more arrive, with `final` once all are in.
 */
export class Mp3Scanner {
  sampleRate = 0;
  channels: 1 | 2 = 2;
  /** Byte offset of each audio frame (the info frame excluded). */
  readonly offsets: number[] = [];
  /** Byte offset just after the last complete audio frame. */
  end = 0;
  done = false;
  error: string | null = null;
  info: { frames: number | null; delay: number | null; padding: number | null } | null = null;
  private pos = 0;
  private phase: "id3" | "sync" | "frames" = "id3";

  get frames() {
    return this.offsets.length;
  }

  /** Byte offset where frame `i` starts (`frames` = end of the last frame). */
  byteAt(i: number) {
    return i < this.offsets.length ? this.offsets[i] : this.end;
  }

  scan(buf: Uint8Array, available: number, final: boolean) {
    if (this.done || this.error) return;
    const avail = Math.min(available, buf.length);
    const view = avail === buf.length ? buf : buf.subarray(0, avail);
    for (;;) {
      if (this.phase === "id3") {
        if (this.pos + 10 > avail) return this.finish(final, "Datei zu kurz");
        if (!ascii(view, this.pos, "ID3")) {
          this.phase = "sync";
          continue;
        }
        const s = view.subarray(this.pos + 6, this.pos + 10);
        if (s.some((b) => b & 0x80)) return this.fail("Ungültiger ID3-Kopf");
        const size = (s[0] << 21) | (s[1] << 14) | (s[2] << 7) | s[3];
        this.pos += 10 + size + (view[this.pos + 5] & 0x10 ? 10 : 0);
        continue;
      }
      if (this.phase === "sync") {
        // First frame: a valid header followed by a second one.
        const limit = Math.min(avail - 4, this.pos + MAX_LEAD);
        let found = -1;
        for (let i = this.pos; i <= limit; i++) {
          const h = frameHeader(view, i);
          if (!h) continue;
          const next = i + h.length;
          if (next + 4 > avail) {
            if (!final) return; // wait for more bytes
            if (next === avail) found = i;
            break;
          }
          const h2 = frameHeader(view, next);
          if (h2 && h2.sampleRate === h.sampleRate) {
            found = i;
            break;
          }
        }
        if (found < 0) {
          if (!final && avail - this.pos < MAX_LEAD + 8192) return;
          return this.fail("Keine MP3-Frames gefunden (nur MPEG-1 Layer III)");
        }
        const h = frameHeader(view, found)!;
        this.sampleRate = h.sampleRate;
        this.channels = h.channels;
        this.pos = found;
        this.phase = "frames";
        const inf = infoFrame(view, found, h);
        if (inf) {
          this.info = inf;
          this.pos += h.length;
        }
        continue;
      }
      // Audio frames.
      if (this.pos + 4 > avail) return this.finish(final, null);
      if (ascii(view, this.pos, "TAG") || ascii(view, this.pos, "APETAGEX") || ascii(view, this.pos, "LYRICS")) {
        this.done = true;
        return;
      }
      const h = frameHeader(view, this.pos);
      if (!h) {
        // A few stray bytes after the last frame are tolerated.
        if (avail - this.pos < 2048 && this.offsets.length) {
          if (!final) return; // more bytes decide
          this.done = true;
          return;
        }
        return this.fail(`Ungültiger Frame bei Byte ${this.pos}`);
      }
      if (h.sampleRate !== this.sampleRate) return this.fail("Abtastrate wechselt innerhalb der Datei");
      if (this.pos + h.length > avail) return this.finish(final, null); // incomplete last frame is dropped
      this.offsets.push(this.pos);
      this.pos += h.length;
      this.end = this.pos;
    }
  }

  private finish(final: boolean, error: string | null) {
    if (!final) return;
    if (error && this.phase !== "frames") return this.fail(error);
    if (this.phase !== "frames") return this.fail("Keine MP3-Frames gefunden");
    this.done = true;
  }

  private fail(msg: string) {
    this.error = msg;
  }
}

/** Scan a complete file in one go. */
export function scanMp3(buf: Uint8Array) {
  const s = new Mp3Scanner();
  s.scan(buf, buf.length, true);
  return s;
}

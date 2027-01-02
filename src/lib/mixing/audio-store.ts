import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { HM_MAX_BYTES, HM_SRC, isHoermixSrc, SHA_RE } from "./hoermix.ts";
import type { AudioChunk, Source, SourceListing } from "./types.ts";

// Private storage for uploaded Hörmix files (see hoermix.ts). Objects are
// content-addressed ("h/<sha256>.mp3") and written by the server only: the
// admin's tool uploads each file to a staging object of its own ("u/<upload
// id>.mp3", one ticket, one path), and the server moves it to its place only
// after hashing it in full. Production uses a private Supabase bucket of its
// own (audio-supabase.ts); local runs and tests use a directory. Nothing here
// hands out a link that plays or downloads a file: reads go through the
// auth-checked audio route only.

export type Usage = { buckets: { name: string; public: boolean; files: number; bytes: number; complete: boolean }[] };
export type Privacy = "private" | "public" | "missing";

/** Where the admin's tool sends the bytes of one file (one staging path). */
export type UploadTarget =
  | { kind: "supabase"; url: string; anonKey: string; bucket: string; path: string; token: string }
  | { kind: "local"; path: string; token: string };

export interface AudioStore {
  readonly kind: "supabase" | "dir";
  /** Ready for uploads: creates the private bucket once, never changes an existing one. */
  ensure(): Promise<"created" | "exists">;
  /** Is the bucket there and private? (read fresh; a private answer may be reused for a minute) */
  privacy(): Promise<Privacy>;
  /** Size of the stored object, or null. */
  stat(sha: string): Promise<{ size: number } | null>;
  /** Inclusive byte range. */
  read(sha: string, range: { start: number; end: number } | null, signal?: AbortSignal): Promise<AudioChunk>;
  /** sha256 and byte count of the stored object, read in full; null when missing. */
  digest(sha: string, signal?: AbortSignal): Promise<{ sha256: string; size: number } | null>;
  /** Upload target for the staging object of one upload id (never the file's own place). */
  uploadTarget(tid: string, size: number): Promise<UploadTarget>;
  /** sha256 and byte count of a staged upload, read in full; null when missing. */
  digestStaged(tid: string, signal?: AbortSignal): Promise<{ sha256: string; size: number } | null>;
  /** Move a checked staged upload to its place; when the file is there already, that one stays. */
  adopt(tid: string, sha: string): Promise<void>;
  /** Delete staged uploads (missing ones are fine). */
  dropStaged(tids: string[]): Promise<void>;
  /** The staged uploads and when they were written. */
  listStaged(): Promise<{ tid: string; at: number }[]>;
  remove(sha: string): Promise<void>;
  usage(): Promise<Usage>;
}

export const TID_RE = /^[0-9a-f]{32}$/;

export const objectPath = (sha: string) => {
  if (!SHA_RE.test(sha)) throw Error("Invalid audio id");
  return `h/${sha}.mp3`;
};

export const stagePath = (tid: string) => {
  if (!TID_RE.test(tid)) throw Error("Invalid upload id");
  return `u/${tid}.mp3`;
};

/**
 * Stops everything that would store, check, import or play a Hörmix while
 * the audio bucket is public or missing.
 */
export async function assertPrivate(audio: AudioStore) {
  const p = await audio.privacy();
  if (p === "public") throw Error("Audio bucket is public");
  if (p === "missing") throw Error("Audio bucket missing");
}

/** Is a 206 answer exactly the part that was asked for? */
export function rangeMatches(range: { start: number; end: number }, got: { start: number; end: number; total: number }) {
  return got.total > 0 && got.start === range.start && got.end === Math.min(range.end, got.total - 1) && got.end >= got.start;
}

/**
 * The catalog's source with Hörmix files on top: ids "hm:<sha256>" are read
 * from the audio store, everything else from the folder source as before.
 */
export class HoermixSource implements Source {
  readonly kind: Source["kind"];
  private readonly base: Source;
  private readonly audio: AudioStore | null;

  constructor(base: Source, audio: AudioStore | null) {
    this.base = base;
    this.audio = audio;
    this.kind = base.kind;
  }

  listFolder(id: string): Promise<SourceListing> {
    if (id.startsWith(HM_SRC)) return Promise.reject(Error("Invalid folder id"));
    return this.base.listFolder(id);
  }

  fetchText(id: string, maxBytes: number): Promise<string> {
    if (id.startsWith(HM_SRC)) return Promise.reject(Error("Invalid file id"));
    return this.base.fetchText(id, maxBytes);
  }

  fetchAudio(id: string, range: { start: number; end: number } | null, signal?: AbortSignal): Promise<AudioChunk> {
    if (!id.startsWith(HM_SRC)) return this.base.fetchAudio(id, range, signal);
    if (!isHoermixSrc(id)) return Promise.reject(Error("Invalid file id"));
    if (!this.audio) return Promise.reject(Error("Hoermix audio unavailable"));
    return this.audio.read(id.slice(HM_SRC.length), range, signal);
  }
}

// ── Local directory (tests and local runs only) ───────────────────────────
type Ticket = { hash: string; size: number; exp: number };
const TICKET_MS = 2 * 60 * 60 * 1000;

async function hashOf(path: string) {
  try {
    const data = await readFile(path);
    return { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
  } catch {
    return null;
  }
}

export class DirAudioStore implements AudioStore {
  readonly kind = "dir" as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private file(sha: string) {
    return join(this.root, ...objectPath(sha).split("/"));
  }

  private staged(tid: string) {
    return join(this.root, ...stagePath(tid).split("/"));
  }

  private ticketFile(tid: string) {
    return join(this.root, "tickets", `${stagePath(tid).slice(2, -4)}.json`);
  }

  async ensure() {
    await mkdir(join(this.root, "h"), { recursive: true });
    await mkdir(join(this.root, "u"), { recursive: true });
    await mkdir(join(this.root, "tickets"), { recursive: true });
    return "exists" as const;
  }

  async privacy(): Promise<Privacy> {
    return "private";
  }

  async stat(sha: string) {
    try {
      const s = await stat(this.file(sha));
      return s.isFile() ? { size: s.size } : null;
    } catch {
      return null;
    }
  }

  async read(sha: string, range: { start: number; end: number } | null): Promise<AudioChunk> {
    const fh = await open(this.file(sha), "r");
    try {
      const s = await fh.stat();
      const total = s.size;
      const start = range ? range.start : 0;
      const end = range ? Math.min(range.end, total - 1) : total - 1;
      if (!(start >= 0 && start <= end && end < total)) throw Error("Audio range invalid");
      const buf = Buffer.alloc(end - start + 1);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      if (bytesRead !== buf.length) throw Error("Audio read short");
      // Whole seconds, like an HTTP Last-Modified.
      const modified = Math.floor(s.mtimeMs / 1000) * 1000;
      return { status: range ? 206 : 200, body: new Uint8Array(buf), start, end, total, type: "audio/mpeg", modified };
    } finally {
      await fh.close();
    }
  }

  digest(sha: string) {
    return hashOf(this.file(sha));
  }

  digestStaged(tid: string) {
    return hashOf(this.staged(tid));
  }

  async uploadTarget(tid: string, size: number): Promise<UploadTarget> {
    await this.ensure();
    const token = randomBytes(24).toString("base64url");
    const ticket: Ticket = { hash: createHash("sha256").update(token).digest("hex"), size, exp: Date.now() + TICKET_MS };
    await writeFile(this.ticketFile(tid), JSON.stringify(ticket), { flag: "wx" });
    return { kind: "local", path: `/api/mixing/hoermix-upload/${tid}`, token };
  }

  /**
   * The local stand-in for a signed upload URL: the ticket's token, once,
   * only for its staging path and size, never over an existing object.
   */
  async acceptUpload(tid: string, token: string, body: ReadableStream<Uint8Array>): Promise<"ok" | "denied" | "exists" | "size"> {
    let ticket: Ticket | null = null;
    try {
      ticket = JSON.parse(await readFile(this.ticketFile(tid), "utf8")) as Ticket;
    } catch {
      return "denied";
    }
    const given = createHash("sha256").update(token).digest();
    const want = Buffer.from(ticket.hash, "hex");
    if (want.length !== given.length || !timingSafeEqual(want, given) || Date.now() > ticket.exp) return "denied";
    await rm(this.ticketFile(tid), { force: true });
    const dest = this.staged(tid);
    const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`;
    let count = 0;
    const limit = ticket.size;
    try {
      await pipeline(
        Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>),
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            count += chunk.length;
            cb(count > limit || count > HM_MAX_BYTES ? Error("too large") : null, chunk);
          },
        }),
        createWriteStream(tmp, { flags: "wx" }),
      );
      if (count !== limit) return "size";
      try {
        await link(tmp, dest);
      } catch {
        return "exists";
      }
      return "ok";
    } catch {
      return "size";
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async adopt(tid: string, sha: string) {
    const from = this.staged(tid);
    try {
      await link(from, this.file(sha));
    } catch (e) {
      // Already in its place (the same bytes: it is content-addressed).
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw Error("Storage move failed");
    }
    await rm(from, { force: true });
  }

  async dropStaged(tids: string[]) {
    for (const tid of tids) await rm(this.staged(tid), { force: true });
  }

  async listStaged() {
    const out: { tid: string; at: number }[] = [];
    let names: string[] = [];
    try {
      names = await readdir(join(this.root, "u"));
    } catch {
      return out;
    }
    for (const name of names) {
      const tid = name.slice(0, -4);
      if (!name.endsWith(".mp3") || !TID_RE.test(tid)) continue;
      try {
        out.push({ tid, at: (await stat(join(this.root, "u", name))).mtimeMs });
      } catch {
        // gone in the meantime
      }
    }
    return out;
  }

  async remove(sha: string) {
    await rm(this.file(sha), { force: true });
  }

  async usage(): Promise<Usage> {
    let files = 0;
    let bytes = 0;
    try {
      for (const name of await readdir(join(this.root, "h"))) {
        if (!name.endsWith(".mp3")) continue;
        files++;
        bytes += (await stat(join(this.root, "h", name))).size;
      }
    } catch {
      // empty
    }
    return { buckets: [{ name: "local", public: false, files, bytes, complete: true }] };
  }
}

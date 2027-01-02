import { open, readdir, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { AudioChunk, Source, SourceItem, SourceListing } from "./types.ts";

// A local folder as the source, for isolated tests of the handoff workflow
// on the studio PC only (MIXING_SOURCE=dir with MIXING_DIR_ROOT; never on
// Vercel, see runtime.ts). Read-only, confined to the root folder. Ids are
// "dirsrc-" + base64url of the path below the root.

const PREFIX = "dirsrc-";
const MIME: Record<string, string> = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".txt": "text/plain", ".json": "application/json" };

export const DIR_ROOT_ID = idOf("");

export function idOf(rel: string): string {
  return PREFIX + Buffer.from("./" + rel, "utf8").toString("base64url");
}

export class DirSource implements Source {
  readonly kind = "dir" as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** The path of an id, only inside the root (also after links). */
  private async pathOf(id: string): Promise<{ path: string; rel: string }> {
    if (!id.startsWith(PREFIX)) throw Error("Invalid file id");
    const raw = Buffer.from(id.slice(PREFIX.length), "base64url").toString("utf8");
    if (!raw.startsWith("./") || idOf(raw.slice(2)) !== id) throw Error("Invalid file id");
    const rel = raw.slice(2);
    if (rel.split("/").some((p) => p === ".." || p === "." || (rel && !p))) throw Error("Invalid file id");
    const root = await realpath(this.root);
    const path = await realpath(resolve(root, ...(rel ? rel.split("/") : [])));
    if (path !== root && !path.startsWith(root + sep)) throw Error("Invalid file id");
    return { path, rel };
  }

  async listFolder(id: string): Promise<SourceListing> {
    const { path, rel } = await this.pathOf(id);
    const entries = await readdir(path, { withFileTypes: true });
    const items: SourceItem[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".") || !(e.isDirectory() || e.isFile())) continue;
      const s = await stat(join(path, e.name));
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      items.push({
        id: idOf(childRel),
        name: e.name.normalize("NFC"),
        mime: e.isDirectory() ? "application/vnd.google-apps.folder" : (MIME[extname(e.name).toLowerCase()] ?? "application/octet-stream"),
        size: e.isDirectory() ? 0 : s.size,
        modified: Math.floor(s.mtimeMs),
        folder: e.isDirectory(),
      });
    }
    return { items, complete: true };
  }

  async fetchText(id: string, maxBytes: number): Promise<string> {
    const { path } = await this.pathOf(id);
    const s = await stat(path);
    if (!s.isFile() || s.size > maxBytes) throw Error("Text too large");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(s.size);
      await fh.read(buf, 0, s.size, 0);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  }

  async fetchAudio(id: string, range: { start: number; end: number } | null): Promise<AudioChunk> {
    const { path } = await this.pathOf(id);
    if (extname(path).toLowerCase() !== ".mp3") throw Error("Unknown audio");
    const s = await stat(path);
    const total = s.size;
    if (!s.isFile() || total <= 0) throw Error("Unknown audio");
    const start = range ? range.start : 0;
    const end = range ? Math.min(range.end, total - 1) : total - 1;
    if (start < 0 || start > end) throw Error("Bad range");
    const fh = await open(path, "r");
    try {
      const body = new Uint8Array(end - start + 1);
      const { bytesRead } = await fh.read(body, 0, body.byteLength, start);
      if (bytesRead !== body.byteLength) throw Error("Short read");
      // The file's own time, like Drive's Last-Modified: the playback and
      // hash binding (catalog.ts) need it, a replaced file gets another one.
      return { status: range ? 206 : 200, body, start, end, total, type: "audio/mpeg", modified: Math.floor(s.mtimeMs) };
    } finally {
      await fh.close();
    }
  }
}

import type { AudioChunk, Source, SourceItem, SourceListing } from "./types.ts";

// Read-only access to the already shared Google Drive folder of finished
// mixes. The server reads the folder listing embedded in the Drive page (the
// same pattern as /api/demo-sync) and proxies file bytes. Drive ids, links
// and metadata never reach a client: callers map them to opaque ids first.
// No OAuth, no new permissions; never evaluates any script from Drive.

const ID_RE = /^[\w-]{10,100}$/;
const FOLDER_MIME = "application/vnd.google-apps.folder";

const JS_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

/**
 * Undo the escapes of a single-quoted JavaScript string in one pass. Drive
 * writes the listing as such a string: brackets and quotes as \xNN, and the
 * listing's own JSON escapes with a doubled backslash ("\\u0026" for "&",
 * "\\\x22" for a quote inside a name). Decoding only \xNN would leave those
 * as literal text, so a folder named "Mixing & Mastering" would not match.
 * A backslash before a line break is a line continuation and is dropped.
 * Escapes a strict-mode string may not hold (\x or \u without enough hex
 * digits, legacy octal) make the listing unreadable instead of changing names.
 */
export function unescapeJsString(s: string): string {
  return s.replace(
    /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|(\r\n|[\s\S]))/g,
    (_, hex: string | undefined, uni: string | undefined, ch: string | undefined) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (uni) return String.fromCharCode(parseInt(uni, 16));
      const c = ch ?? "";
      if (c === "\r\n" || c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") return "";
      if (c === "x" || c === "u" || /[1-9]/.test(c)) throw Error("Drive listing unreadable");
      return JS_ESCAPES[c] ?? c;
    },
  );
}

/** The raw (still escaped) listing string, up to its closing quote. */
function listingLiteral(html: string): string | null {
  const marker = "_DRIVE_ivd'] = '";
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const from = start + marker.length;
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (c === "\\") i++;
    else if (c === "'") return html.slice(from, i);
  }
  return null;
}

export function decodeListing(html: string, folderId: string): SourceListing {
  const literal = listingLiteral(html);
  if (literal === null) throw Error("Drive listing unavailable");
  const raw = unescapeJsString(literal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "[[],null]");
  } catch {
    throw Error("Drive listing unreadable");
  }
  if (!Array.isArray(parsed)) throw Error("Drive listing unreadable");
  const rows = Array.isArray(parsed[0]) ? (parsed[0] as unknown[]) : [];
  const items: SourceItem[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [id, parents, name, mime] = row as [unknown, unknown, unknown, unknown];
    if (typeof id !== "string" || !ID_RE.test(id) || typeof name !== "string" || typeof mime !== "string") continue;
    if (!Array.isArray(parents) || !parents.includes(folderId)) continue;
    const modified = Number(row[10]);
    const size = Number(row[13] ?? 0);
    items.push({
      id,
      name: name.normalize("NFC").trim(),
      mime,
      size: Number.isSafeInteger(size) && size > 0 ? size : 0,
      modified: Number.isSafeInteger(modified) ? modified : 0,
      folder: mime === FOLDER_MIME,
    });
  }
  return { items, complete: !parsed[1] };
}

function usercontent(id: string) {
  return "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(id) + "&export=download&confirm=t";
}

export class DriveSource implements Source {
  readonly kind = "drive" as const;

  async listFolder(id: string): Promise<SourceListing> {
    if (!ID_RE.test(id)) throw Error("Invalid folder id");
    const res = await fetch("https://drive.google.com/drive/folders/" + id, {
      cache: "no-store",
      redirect: "follow",
      headers: { "Accept-Language": "de-DE,de;q=0.9" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw Error("Drive listing failed");
    return decodeListing(await res.text(), id);
  }

  async fetchText(id: string, maxBytes: number): Promise<string> {
    if (!ID_RE.test(id)) throw Error("Invalid file id");
    const res = await fetch(usercontent(id), { cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (!res.ok || !res.body) throw Error("Drive text failed");
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("text/html")) throw Error("Drive text unavailable");
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw Error("Drive text too large");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw Error("Drive text too large");
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }

  async fetchAudio(id: string, range: { start: number; end: number } | null, signal?: AbortSignal): Promise<AudioChunk> {
    if (!ID_RE.test(id)) throw Error("Invalid file id");
    const headers: Record<string, string> = {};
    if (range) headers.Range = `bytes=${range.start}-${range.end}`;
    const res = await fetch(usercontent(id), {
      cache: "no-store",
      headers,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    });
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!res.body || (res.status !== 200 && res.status !== 206) || type !== "audio/mpeg") {
      await res.body?.cancel().catch(() => undefined);
      throw Error("Drive audio unavailable");
    }
    // Drive sends the file's modification time (whole seconds); it matches
    // the listing's time, so a file replaced after the import is recognised
    // even when its size stayed the same.
    const lm = Date.parse(res.headers.get("last-modified") ?? "");
    const modified = Number.isFinite(lm) ? lm : undefined;
    if (res.status === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      if (!m) {
        await res.body.cancel().catch(() => undefined);
        throw Error("Drive range missing");
      }
      return { status: 206, body: res.body, start: Number(m[1]), end: Number(m[2]), total: Number(m[3]), type, modified };
    }
    const total = Number(res.headers.get("content-length") ?? 0);
    if (range || !Number.isSafeInteger(total) || total <= 0) {
      // Asked for a range but got the whole file: refuse rather than stream
      // an unbounded body.
      await res.body.cancel().catch(() => undefined);
      throw Error("Drive range ignored");
    }
    return { status: 200, body: res.body, start: 0, end: total - 1, total, type, modified };
  }
}

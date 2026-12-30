// Request guards and response helpers for /api/mixing/*. Plain Web APIs only,
// so the logic is unit-testable outside Next.js.

export const PRIVATE_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  Vary: "Cookie",
};

export function json(data: unknown, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...PRIVATE_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export function fail(status: number, message: string, extra?: Record<string, string>): Response {
  return json({ error: message }, status, extra);
}

/**
 * CSRF / abuse guard for state-changing requests. Requires a same-origin
 * browser request (Fetch Metadata and Origin), a JSON body and a custom
 * header that cross-site forms cannot send without a CORS preflight.
 */
export function mutationProblem(req: Request): string | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return "cross-site";
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || !host) return "origin";
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return "origin";
  }
  if (originHost !== host) return "origin";
  if (req.headers.get("x-mix") !== "1") return "header";
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return "type";
  return null;
}

/** Read a small JSON body with a hard size cap. */
export async function readBody<T = Record<string, unknown>>(req: Request, maxBytes = 8192): Promise<T | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    buf.set(c, at);
    at += c.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(buf));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim().slice(0, 64);
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim().slice(0, 64);
  return "local";
}

export function isSecureRequest(req: Request): boolean {
  const proto = req.headers.get("x-forwarded-proto");
  if (proto) return proto.split(",")[0].trim() === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

// ── Range ─────────────────────────────────────────────────────────────────
export type ByteRange = { start: number; end: number };

/**
 * Parse a single "bytes=" range against a known size. Returns null when no
 * usable range was sent (serve the whole file), "invalid" for an
 * unsatisfiable one. Multiple ranges are not supported and fall back to the
 * first one.
 */
export function parseRange(header: string | null, size: number): ByteRange | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*(?:,.*)?$/i.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  let start: number;
  let end: number;
  if (a === "") {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "invalid";
  }
  if (size <= 0 || start >= size || end < start) return "invalid";
  return { start, end };
}

/** Cap one response so a single function invocation stays short. */
export function capRange(range: ByteRange, maxBytes: number): ByteRange {
  return { start: range.start, end: Math.min(range.end, range.start + maxBytes - 1) };
}

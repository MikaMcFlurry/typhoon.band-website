"use client";

// Small fetch helpers for /api/mixing. Mutations carry the custom header and
// a JSON body the server-side CSRF check requires.

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** An AbortSignal that fires after ms (also where AbortSignal.timeout is missing). */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

async function handle<T>(res: Response): Promise<T> {
  let data: unknown = null;
  let unread = false;
  try {
    data = await res.json();
  } catch {
    // Non-JSON error page, or a body cut off (time limit, connection).
    unread = true;
  }
  // A success whose body did not arrive whole is no answer: never hand on
  // null as if it were the data.
  if (res.ok && unread) throw new ApiError(res.status, "Antwort unvollständig.");
  if (!res.ok) {
    const msg = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : "Fehler " + res.status;
    if (res.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("mix:signed-out"));
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

/** timeoutMs: give up (reject) when no full answer arrived by then. */
export async function getJson<T>(path: string, opts: { timeoutMs?: number } = {}): Promise<T> {
  const signal = opts.timeoutMs ? timeoutSignal(opts.timeoutMs) : undefined;
  return handle<T>(await fetch(path, { credentials: "same-origin", cache: "no-store", signal }));
}

export async function send<T>(path: string, body: unknown, method: "POST" | "DELETE" = "POST"): Promise<T> {
  return handle<T>(
    await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "x-mix": "1" },
      body: JSON.stringify(body ?? {}),
    }),
  );
}

export function fmtClock(sec: number | null | undefined) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "–:––";
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const dateFmt = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const dateYearFmt = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
export function fmtDate(ms: number | null | undefined, opts: { year?: boolean } = {}) {
  return ms ? (opts.year ? dateYearFmt : dateFmt).format(ms) : "–";
}

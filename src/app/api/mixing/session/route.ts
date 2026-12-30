import { checkPassword, cleanName, createSession, endSession, readAccess, readSession, sessionRoom, startAttempt } from "@/lib/mixing/access";
import { clientIp, fail, json, mutationProblem, readBody } from "@/lib/mixing/http";
import { clearCookies, cookieValue, guard, mixContext, sessionCookie } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  return json({ role: g.session.role, name: g.session.role === "admin" ? "Mika" : g.session.name });
}

// Login. Band: self-declared name + band password. Admin: admin password.
export async function POST(req: Request) {
  const ctx = mixContext();
  if ("disabled" in ctx) return fail(404, "Nicht verfügbar.");
  if (mutationProblem(req)) return fail(403, "Anfrage abgelehnt.");
  const ip = clientIp(req);
  try {
    const body = await readBody(req, 2048);
    if (!body || (body.role !== "admin" && body.role !== "band")) return fail(400, "Ungültige Anfrage.");
    const role = body.role;
    const name = role === "admin" ? "Mika" : cleanName(body.name);
    if (!name) return fail(400, "Bitte einen kurzen Namen angeben (2–40 Zeichen, nur Buchstaben, Zahlen, Leerzeichen).");
    if (!(await readAccess(ctx.store))) return fail(503, "Der Bereich ist noch nicht eingerichtet.");
    // Counted before the password check, so parallel guesses count too.
    const attempt = await startAttempt(ctx.store, ip);
    if (attempt.wait) {
      const min = Math.ceil(attempt.wait / 60);
      return fail(429, `Zu viele Versuche. Bitte in ${min} ${min === 1 ? "Minute" : "Minuten"} erneut versuchen.`, { "Retry-After": String(attempt.wait) });
    }
    const access = await checkPassword(ctx.store, role, body.password);
    if (!access) {
      await attempt.fail();
      await new Promise((r) => setTimeout(r, 250 + Math.random() * 250));
      return fail(401, role === "admin" ? "Das Passwort stimmt nicht." : "Das Band-Passwort stimmt nicht.");
    }
    await attempt.release();
    if (!(await sessionRoom(ctx.store, role))) {
      return fail(429, "Zu viele aktive Band-Anmeldungen. Mika kann unter „Zugang“ alle Band-Sitzungen beenden.");
    }
    const { cookie, session } = await createSession(ctx.store, role, name, access);
    const res = json({ ok: true, role, name: role === "admin" ? "Mika" : name });
    res.headers.append("Set-Cookie", sessionCookie(req, cookie, Math.floor((session.expires - Date.now()) / 1000)));
    return res;
  } catch {
    return fail(503, "Anmeldung gerade nicht möglich.");
  }
}

// Logout: removes the server-side session, then the cookie.
export async function DELETE(req: Request) {
  const ctx = mixContext();
  if ("disabled" in ctx) return fail(404, "Nicht verfügbar.");
  if (mutationProblem(req)) return fail(403, "Anfrage abgelehnt.");
  try {
    const session = await readSession(ctx.store, cookieValue(req.headers.get("cookie"), !!process.env.VERCEL));
    if (session) await endSession(ctx.store, session);
  } catch {
    return fail(503, "Abmelden gerade nicht möglich.");
  }
  const res = json({ ok: true });
  for (const c of clearCookies(req)) res.headers.append("Set-Cookie", c);
  return res;
}

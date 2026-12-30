import { changePassword, checkPassword, endAllSessions, listSessions, startAttempt } from "@/lib/mixing/access";
import { clientIp, fail, json, readBody } from "@/lib/mixing/http";
import { clearCookies, guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin only: who is signed in as band member, password rotation and
// ending all band sessions. The band password never leaves the server.
export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  try {
    return json({ band: await listSessions(g.ctx.store, "band") });
  } catch {
    return fail(503, "Gerade nicht erreichbar.");
  }
}

// { action: "band-password", password, current }
// { action: "admin-password", password, current }
// { action: "end-band-sessions" }
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 2048);
  if (!body) return fail(400, "Ungültige Anfrage.");
  try {
    if (body.action === "end-band-sessions") {
      await endAllSessions(ctx.store, "band");
      return json({ ok: true });
    }
    if (body.action === "band-password" || body.action === "admin-password") {
      // Changing a password always needs the current admin password, so a
      // stolen admin cookie alone cannot lock Mika out.
      // Per-address limit only: a flood of failed logins elsewhere must not
      // block a signed-in admin from changing a password.
      const attempt = await startAttempt(ctx.store, clientIp(req), Date.now(), { global: false });
      if (attempt.wait) return fail(429, "Zu viele Versuche. Bitte später erneut versuchen.", { "Retry-After": String(attempt.wait) });
      if (!(await checkPassword(ctx.store, "admin", body.current))) {
        await attempt.fail();
        return fail(403, "Das aktuelle Admin-Passwort stimmt nicht.");
      }
      await attempt.release();
      const role = body.action === "band-password" ? "band" : "admin";
      const problem = await changePassword(ctx.store, role, body.password);
      if (problem) return fail(400, problem);
      const res = json({ ok: true, signedOut: role === "admin" });
      // A new admin password ends all admin sessions, including this one.
      if (role === "admin") for (const c of clearCookies(req)) res.headers.append("Set-Cookie", c);
      return res;
    }
    return fail(400, "Ungültige Anfrage.");
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

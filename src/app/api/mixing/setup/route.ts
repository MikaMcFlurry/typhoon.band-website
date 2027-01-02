import { initAccess, startAttemptSafe } from "@/lib/mixing/access";
import { safeEqual, sha256 } from "@/lib/mixing/crypto";
import { DIR_ROOT_ID } from "@/lib/mixing/dirsource";
import { clientIp, fail, json, readBody } from "@/lib/mixing/http";
import { PLACEHOLDER_ROOT } from "@/lib/mixing/placeholder";
import { mixContext } from "@/lib/mixing/runtime";
import { SETUP_DIGEST } from "@/lib/mixing/setup-digest";
import { ensurePrivateBucket } from "@/lib/mixing/store-supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One-time bootstrap of the mix review area: creates the private bucket and
// stores the password hashes and the source folder reference. Requires the
// private setup token; closes for good once a configuration exists.
export async function POST(req: Request) {
  const ctx = mixContext();
  if ("disabled" in ctx) return fail(404, "Nicht verfügbar.");
  // The store may not exist before the first setup: then nothing is counted.
  const attempt = await startAttemptSafe(ctx.store, clientIp(req));
  if (attempt.wait) return fail(429, "Zu viele Versuche.", { "Retry-After": String(attempt.wait) });

  const auth = req.headers.get("authorization") ?? "";
  const digest = ctx.production ? SETUP_DIGEST : process.env.MIXING_SETUP_TOKEN_SHA256 ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[0-9a-f]{64}$/.test(digest) || given.length < 32 || !safeEqual(sha256(given), digest)) {
    await attempt.fail().catch(() => undefined);
    return fail(403, "Abgelehnt.");
  }
  await attempt.release();

  const body = await readBody(req, 4096);
  if (!body) return fail(400, "Ungültige Anfrage.");
  let root = ctx.source.kind === "dir" ? DIR_ROOT_ID : PLACEHOLDER_ROOT;
  if (ctx.source.kind === "drive") {
    if (typeof body.root !== "string" || !/^[\w-]{10,100}$/.test(body.root)) return fail(400, "Ordner fehlt.");
    root = body.root;
  }

  try {
    if (ctx.store.kind === "supabase") await ensurePrivateBucket();
    const result = await initAccess(ctx.store, { adminPassword: body.adminPassword, bandPassword: body.bandPassword, root });
    if (result === "ok") return json({ ok: true }, 201);
    if (result === "exists") return fail(409, "Bereits eingerichtet.");
    return fail(400, result);
  } catch {
    return fail(503, "Einrichtung fehlgeschlagen.");
  }
}

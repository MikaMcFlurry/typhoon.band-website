import { readAccess } from "@/lib/mixing/access";
import { loadTitles } from "@/lib/mixing/catalog";
import { acceptResult, authorize, listPackages, moveTo, readPackage, withdraw, type HandoffState, type Outcome } from "@/lib/mixing/handoff";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Admin only: change packages for the mixing workflow (see handoff.ts).
// Mika authorises and withdraws them in the portal; the pick-up script on the
// studio PC, signed in as admin, copies them to the local queue, reports
// their state and uploads the delivery receipts. Nothing here sends anything
// to anyone, starts mastering or shares a version with the band.

const SCRIPT_STATES: readonly HandoffState[] = ["in-arbeit", "fehlgeschlagen", "zurueckgezogen"];

function answer<T>(out: Outcome<T>, status = 200): Response {
  return out.ok ? json({ ok: true, ...out.value }, status) : fail(out.status, out.text);
}

export async function GET(req: Request) {
  const g = await guard(req, { role: "admin" });
  if (g instanceof Response) return g;
  const { store } = g.ctx;
  try {
    const pkgId = new URL(req.url).searchParams.get("pkg");
    if (pkgId !== null) {
      const found = await readPackage(store, pkgId);
      return found ? json(found) : fail(404, "Paket nicht gefunden.");
    }
    return json({ packages: await listPackages(store) });
  } catch {
    return fail(503, "Der Speicher ist gerade nicht erreichbar.");
  }
}

export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const body = await readBody(req, 64 * 1024);
  if (!body || typeof body.action !== "string") return fail(400, "Ungültige Anfrage.");
  try {
    switch (body.action) {
      case "authorize": {
        const [access, titles] = await Promise.all([readAccess(ctx.store), loadTitles(ctx.store)]);
        if (!access) return fail(503, "Nicht eingerichtet.");
        const out = await authorize(ctx.store, ctx.source, access.idKey, titles, { entryId: body.entryId, noteIds: body.noteIds, requestId: body.requestId });
        return out.ok ? json({ ok: true, package: out.value }, 201) : fail(out.status, out.text);
      }
      case "withdraw":
        return answer(await withdraw(ctx.store, body.pkgId));
      case "ack":
        if (typeof body.pkgId !== "string") return fail(400, "Ungültige Anfrage.");
        return answer(await moveTo(ctx.store, body.pkgId, "abgeholt"));
      case "state":
        if (typeof body.pkgId !== "string" || !SCRIPT_STATES.includes(body.state as HandoffState)) return fail(400, "Ungültige Anfrage.");
        return answer(await moveTo(ctx.store, body.pkgId, body.state as HandoffState));
      case "result":
        return answer(await acceptResult(ctx.store, body.manifest));
      default:
        return fail(400, "Ungültige Anfrage.");
    }
  } catch {
    return fail(503, "Speichern gerade nicht möglich.");
  }
}

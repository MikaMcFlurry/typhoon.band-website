import { DirAudioStore, TID_RE } from "@/lib/mixing/audio-store";
import { fail, json } from "@/lib/mixing/http";
import { mixContext } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// LOCAL RUNS AND TESTS ONLY: the stand-in for the private bucket's signed
// upload URL for one staging object (see audio-store.ts). On Vercel it does
// not exist; production uploads go straight to the private bucket, never
// through this app.
export async function PUT(req: Request, { params }: { params: Promise<{ tid: string }> }) {
  if (process.env.VERCEL) return fail(404, "Nicht verfügbar.");
  const ctx = mixContext();
  if ("disabled" in ctx || !(ctx.audio instanceof DirAudioStore)) return fail(404, "Nicht verfügbar.");
  const { tid } = await params;
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!TID_RE.test(tid) || !token || type !== "audio/mpeg" || !req.body) return fail(400, "Ungültige Anfrage.");
  const result = await ctx.audio.acceptUpload(tid, token, req.body);
  if (result === "ok") return json({ ok: true });
  if (result === "exists") return fail(409, "Existiert bereits.");
  if (result === "size") return fail(413, "Größe stimmt nicht.");
  return fail(403, "Kein gültiges Ticket.");
}

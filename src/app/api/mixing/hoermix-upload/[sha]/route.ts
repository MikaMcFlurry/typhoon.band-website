import { DirAudioStore } from "@/lib/mixing/audio-store";
import { fail, json } from "@/lib/mixing/http";
import { SHA_RE } from "@/lib/mixing/hoermix";
import { mixContext } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// LOCAL RUNS AND TESTS ONLY: the stand-in for the private bucket's signed
// upload URL (see audio-store.ts). On Vercel it does not exist; production
// uploads go straight to the private bucket, never through this app.
export async function PUT(req: Request, { params }: { params: Promise<{ sha: string }> }) {
  if (process.env.VERCEL) return fail(404, "Nicht verfügbar.");
  const ctx = mixContext();
  if ("disabled" in ctx || !(ctx.audio instanceof DirAudioStore)) return fail(404, "Nicht verfügbar.");
  const { sha } = await params;
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!SHA_RE.test(sha) || !token || type !== "audio/mpeg" || !req.body) return fail(400, "Ungültige Anfrage.");
  const result = await ctx.audio.acceptUpload(sha, token, req.body);
  if (result === "ok") return json({ ok: true });
  if (result === "exists") return fail(409, "Existiert bereits.");
  if (result === "size") return fail(413, "Größe stimmt nicht.");
  return fail(403, "Kein gültiges Ticket.");
}

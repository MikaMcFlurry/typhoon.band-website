import { publicEnv } from "@/lib/env";
import { readAccess } from "@/lib/mixing/access";
import { AUDIO_BUCKET } from "@/lib/mixing/audio-supabase";
import { loadCatalog } from "@/lib/mixing/catalog";
import { hoermixAdmin, type AdminBody } from "@/lib/mixing/hoermix-admin";
import { fail, json, readBody } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Admin only: the upload of finished Hörmix files from the studio PC (see
// hoermix.ts, hoermix-admin.ts and tools/mixing-hoermix). The bytes never
// pass through this route: it hands out an upload target for one staging
// object of the private audio bucket, then reads the staged object back in
// full and moves it to its place (recorded as verified) only when its sha256
// and size are exactly the ones announced. Nothing here shares anything with
// the band. Everything but "status", "prepare" and "remove" stops while the
// audio bucket is public or missing.
//
//   { action: "status", usage?: true }          what is stored and verified, bucket state
//   { action: "verified" }                      the verified files (sha256, size)
//   { action: "prepare" }                       private audio bucket (once)
//   { action: "ticket", sha256, size }          ticket + upload target, or "verified"/"uploaded"
//   { action: "verify", sha256, size, ticket? } hash the staged upload (or the stored file)
//   { action: "plan", manifest, mode? }         where the sets would go (nothing saved)
//   { action: "manifest", manifest, mode? }     save the list; then "Einlesen" (sync)
//                                               mode "merge" (default): only these sets change
//   { action: "remove", sha256 }                delete a stored file and its check

export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const audio = ctx.audio;
  if (!audio) return fail(404, "Hörmix-Speicher ist hier nicht eingerichtet.");
  const body = await readBody<AdminBody>(req, 64 * 1024);
  if (!body || typeof body.action !== "string") return fail(400, "Ungültige Anfrage.");
  try {
    const r = await hoermixAdmin(body, {
      store: ctx.store,
      audio,
      loadCatalog: () => loadCatalog(ctx.store, 0),
      idKey: async () => (await readAccess(ctx.store))?.idKey ?? null,
      // Public values (the website's own Supabase URL and anon key).
      probe: audio.kind === "supabase" ? { url: publicEnv.supabaseUrl, anonKey: publicEnv.supabaseAnonKey, bucket: AUDIO_BUCKET } : undefined,
      signal: req.signal,
    });
    return json(r.body, r.status);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const cause = /^Audio bucket is public$/.test(message)
      ? "bucket-public"
      : /^Audio bucket missing$/.test(message)
        ? "bucket-missing"
        : /^Storage /.test(message)
          ? "storage"
          : "unknown";
    console.error("mixing hoermix failed:", cause);
    if (cause === "bucket-public") return fail(409, "Der Audio-Speicher ist öffentlich – abgebrochen, nichts gespeichert oder geprüft.");
    if (cause === "bucket-missing") return fail(409, "Der Audio-Speicher ist noch nicht eingerichtet (prepare).");
    return fail(502, "Speicher gerade nicht erreichbar. Bitte gleich noch einmal.");
  }
}

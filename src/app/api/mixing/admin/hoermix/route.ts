import { publicEnv } from "@/lib/env";
import { readAccess } from "@/lib/mixing/access";
import { AUDIO_BUCKET } from "@/lib/mixing/audio-supabase";
import { loadCatalog } from "@/lib/mixing/catalog";
import { fail, json, readBody } from "@/lib/mixing/http";
import {
  HM_MANIFEST_KEY,
  HM_MAX_BYTES,
  HM_OK_PREFIX,
  importHoermix,
  okKey,
  parseManifest,
  parseOkName,
  readHoermix,
  SHA_RE,
} from "@/lib/mixing/hoermix";
import { guard } from "@/lib/mixing/runtime";
import { putJSON } from "@/lib/mixing/store";
import type { Catalog } from "@/lib/mixing/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Admin only: the upload of finished Hörmix files from the studio PC (see
// hoermix.ts and tools/mixing-hoermix). The bytes never pass through this
// route: it hands out a one-path upload ticket of the private audio bucket,
// then reads the stored object back in full and records it as verified only
// when its sha256 and size are exactly the ones announced. Nothing here
// shares anything with the band.
//
//   { action: "status", usage?: true }         what is stored and verified
//   { action: "verified" }                     the verified files (sha256, size)
//   { action: "prepare" }                      private audio bucket (once)
//   { action: "ticket", sha256, size }         upload target, or "verified"/"uploaded"
//   { action: "verify", sha256, size }         hash the stored object
//   { action: "plan", manifest }               where the sets would go (nothing saved)
//   { action: "manifest", manifest }           save the list; then "Einlesen" (sync)
//   { action: "remove", sha256 }               delete a stored file and its check

type Body = { action?: unknown; sha256?: unknown; size?: unknown; manifest?: unknown; usage?: unknown };

export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  const audio = ctx.audio;
  if (!audio) return fail(404, "Hörmix-Speicher ist hier nicht eingerichtet.");
  const body = await readBody<Body>(req, 64 * 1024);
  if (!body || typeof body.action !== "string") return fail(400, "Ungültige Anfrage.");

  const sha = typeof body.sha256 === "string" && SHA_RE.test(body.sha256) ? body.sha256 : null;
  const size = typeof body.size === "number" && Number.isSafeInteger(body.size) && body.size > 0 && body.size <= HM_MAX_BYTES ? body.size : null;
  const okNames = async (of: string) =>
    (await ctx.store.list(HM_OK_PREFIX)).filter((e) => !e.dir && parseOkName(e.name)?.sha === of).map((e) => `${HM_OK_PREFIX}/${e.name}`);

  try {
    switch (body.action) {
      case "status": {
        const hm = await readHoermix(ctx.store);
        return json({
          ok: true,
          store: audio.kind,
          verified: hm.verified.size,
          manifest: hm.manifest ? { at: hm.manifest.at, sets: hm.manifest.sets.length } : null,
          problem: hm.problem,
          // Public values (the website's own Supabase URL and anon key): the
          // tool checks that the bucket cannot be read with them.
          ...(audio.kind === "supabase" ? { probe: { url: publicEnv.supabaseUrl, anonKey: publicEnv.supabaseAnonKey, bucket: AUDIO_BUCKET } } : {}),
          ...(body.usage === true ? { usage: await audio.usage() } : {}),
        });
      }
      case "verified": {
        const hm = await readHoermix(ctx.store);
        return json({ ok: true, files: [...hm.verified].map(([sha256, v]) => ({ sha256, size: v.size, at: v.at })) });
      }
      case "prepare":
        return json({ ok: true, bucket: await audio.ensure() });
      case "ticket": {
        if (!sha || !size) return fail(400, "sha256 oder Größe ungültig.");
        const [stored, oks] = await Promise.all([audio.stat(sha), okNames(sha)]);
        const verified = oks.map((k) => parseOkName(k.slice(HM_OK_PREFIX.length + 1))).some((o) => o?.size === size);
        if (stored && verified && stored.size === size) return json({ ok: true, state: "verified" });
        // A check without its object (or of another size) is void.
        if (oks.length) await ctx.store.del(oks);
        if (stored) return json({ ok: true, state: "uploaded" });
        await audio.ensure();
        return json({ ok: true, state: "upload", target: await audio.uploadTarget(sha, size) });
      }
      case "verify": {
        if (!sha || !size) return fail(400, "sha256 oder Größe ungültig.");
        const got = await audio.digest(sha, req.signal);
        if (!got) return json({ ok: false, reason: "missing" }, 422);
        if (got.sha256 !== sha || got.size !== size) {
          // Not the announced file: it must not stay under this name.
          await audio.remove(sha);
          return json({ ok: false, reason: got.size !== size ? "size" : "hash" }, 422);
        }
        const old = await okNames(sha);
        const at = Date.now();
        await putJSON(ctx.store, okKey(sha, size, at), { sha256: sha, size, at });
        if (old.length) await ctx.store.del(old);
        return json({ ok: true, at });
      }
      case "plan":
      case "manifest": {
        const parsed = parseManifest(body.manifest);
        if ("error" in parsed) return fail(400, `Hörmix-Liste: ${parsed.error}.`);
        const [hm, stored, access] = await Promise.all([readHoermix(ctx.store), loadCatalog(ctx.store, 0), readAccess(ctx.store)]);
        if (!access) return fail(503, "Nicht eingerichtet.");
        const copy: Catalog = stored
          ? (JSON.parse(JSON.stringify(stored)) as Catalog)
          : { v: 1, importedAt: 0, complete: false, warnings: [], indexName: null, indexStand: null, songs: [] };
        copy.warnings = [];
        // The same ids as the next "Einlesen" (the stored catalog is also last time's).
        const placements = importHoermix(parsed.manifest, hm.verified, access.idKey, copy, stored);
        if (body.action === "manifest") await putJSON(ctx.store, HM_MANIFEST_KEY, parsed.manifest);
        return json({ ok: true, saved: body.action === "manifest", placements, warnings: copy.warnings, catalog: !!stored });
      }
      case "remove": {
        if (!sha) return fail(400, "sha256 ungültig.");
        const oks = await okNames(sha);
        if (oks.length) await ctx.store.del(oks);
        await audio.remove(sha);
        return json({ ok: true });
      }
      default:
        return fail(400, "Unbekannte Aktion.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const cause = /^Audio bucket is public$/.test(message) ? "bucket-public" : /^Storage /.test(message) ? "storage" : "unknown";
    console.error("mixing hoermix failed:", cause);
    if (cause === "bucket-public") return fail(409, "Der Audio-Speicher ist öffentlich – abgebrochen, nichts hochgeladen.");
    return fail(502, "Speicher gerade nicht erreichbar. Bitte gleich noch einmal.");
  }
}

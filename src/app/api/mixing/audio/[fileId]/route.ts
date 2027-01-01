import { checkSourceFile, fileTag, findFile, loadCatalog, shareTime, stemsShareTimes } from "@/lib/mixing/catalog";
import { capRange, fail, parseRange, PRIVATE_HEADERS } from "@/lib/mixing/http";
import { guard } from "@/lib/mixing/runtime";
import { entryGen, stemsGen } from "@/lib/mixing/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Auth-checked audio stream with Range/seek support.
// - Every request (also every range request of a running playback) checks
//   the server-side session and, for band members, the share of the entry
//   freshly in the store. A revoked share stops playback at the next chunk.
// - Bytes are proxied from the private source; no source link or id is ever
//   sent to the client. Each response carries at most CHUNK bytes, so one
//   function call stays short and nothing is offered as a download.
const CHUNK = 3 * 1024 * 1024;

export async function GET(req: Request, { params }: { params: Promise<{ fileId: string }> }) {
  const g = await guard(req);
  if (g instanceof Response) return g;
  const { ctx, session } = g;
  const { fileId } = await params;

  let loc: ReturnType<typeof findFile> = null;
  // For a stem: the release it is played under right now (the same value as
  // the catalog's stems.gen). The multitrack player compares it on every
  // answer, also its periodic check, and stops on any other value: a new
  // import, a replaced master or stem, or a hide and re-share in between.
  let gen: string | null = null;
  // For a file of the version itself (stereo, compare, master): the release
  // of the version (the catalog's entry gen). The band's stereo player
  // compares it with the release it loaded the file under, from its very
  // first check on: a new import or a hide and re-share stops it.
  let entryRelease: string | null = null;
  try {
    const catalog = await loadCatalog(ctx.store);
    loc = catalog ? findFile(catalog, fileId) : null;
    if (!loc) {
      // A sync on another instance may have added the file just now: the
      // admin reads the stored catalog, a band session at most every 5 s.
      const fresh = await loadCatalog(ctx.store, session.role === "admin" ? 0 : 5000);
      loc = fresh ? findFile(fresh, fileId) : null;
    }
    // Band: the version must be shared, and for a stem also its stems.
    if (loc && session.role === "admin") {
      if (loc.stem) gen = stemsGen(loc.entry, true, undefined, undefined);
      else entryRelease = entryGen(loc.entry, true, undefined);
    } else if (loc?.stem) {
      const times = await stemsShareTimes(ctx.store, loc.entry);
      if (times) gen = stemsGen(loc.entry, false, times.entryAt, times.stemsAt);
      else loc = null;
    } else if (loc) {
      const at = await shareTime(ctx.store, loc.entry);
      if (at === null) loc = null;
      else entryRelease = entryGen(loc.entry, false, at);
    }
  } catch {
    return fail(503, "Gerade nicht erreichbar.");
  }
  // Hidden and unknown files answer the same way.
  if (!loc || loc.file.size <= 0) return fail(404, "Nicht gefunden.");

  const size = loc.file.size;
  const requested = parseRange(req.headers.get("range"), size);
  if (requested === "invalid") return fail(416, "Ungültiger Bereich.", { "Content-Range": `bytes */${size}` });
  // Without a Range header the first chunk is sent as a partial response;
  // media elements always continue with range requests.
  const range = capRange(requested ?? { start: 0, end: size - 1 }, CHUNK);

  let chunk: Awaited<ReturnType<typeof ctx.source.fetchAudio>>;
  try {
    chunk = await ctx.source.fetchAudio(loc.file.src, range, req.signal);
  } catch {
    return fail(502, "Audio gerade nicht erreichbar.");
  }
  // A file replaced in the source since the import is not the approved one,
  // also when its size stayed the same (bound Last-Modified, see catalog).
  // Only the admin binds a file on first fetch; the band needs a binding.
  let same: boolean;
  try {
    same = await checkSourceFile(ctx.store, loc.file, chunk, { bind: session.role === "admin" });
  } catch {
    if (chunk.body instanceof ReadableStream) await chunk.body.cancel().catch(() => undefined);
    return fail(503, "Gerade nicht erreichbar.");
  }
  if (!same) {
    if (chunk.body instanceof ReadableStream) await chunk.body.cancel().catch(() => undefined);
    return fail(409, "Datei hat sich geändert. Bitte neu einlesen.");
  }
  const length = chunk.end - chunk.start + 1;
  return new Response(chunk.body as BodyInit, {
    status: 206,
    headers: {
      ...PRIVATE_HEADERS,
      "Content-Type": chunk.type,
      "Content-Length": String(length),
      "Content-Range": `bytes ${chunk.start}-${chunk.end}/${chunk.total}`,
      "Accept-Ranges": "bytes",
      "Content-Disposition": "inline",
      "Cross-Origin-Resource-Policy": "same-origin",
      // Same on every chunk of one imported file: the multitrack player
      // refuses to put chunks of two different imports together.
      "X-Mix-File": fileTag(loc.file),
      ...(gen ? { "X-Mix-Gen": gen } : {}),
      ...(entryRelease ? { "X-Mix-Entry-Gen": entryRelease } : {}),
    },
  });
}

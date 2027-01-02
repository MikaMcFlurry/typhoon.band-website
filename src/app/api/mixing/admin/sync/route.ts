import { housekeeping, readAccess, readSourceConfig } from "@/lib/mixing/access";
import { liveShares, shareDocs, syncCatalog } from "@/lib/mixing/catalog";
import { pendingImports, proofContext } from "@/lib/mixing/handoff";
import { fail, json } from "@/lib/mixing/http";
import { readProductionConfig } from "@/lib/mixing/production";
import { guard } from "@/lib/mixing/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Admin only: re-read the authorised source folder. New versions appear in
// the admin view and stay hidden from the band until shared explicitly.
export async function POST(req: Request) {
  const g = await guard(req, { role: "admin", mutation: true });
  if (g instanceof Response) return g;
  const { ctx } = g;
  let result: Awaited<ReturnType<typeof syncCatalog>>;
  let proof: Awaited<ReturnType<typeof proofContext>> | null;
  try {
    const [access, source, production] = await Promise.all([
      readAccess(ctx.store),
      readSourceConfig(ctx.store),
      readProductionConfig(ctx.store),
    ]);
    if (!access || !source) return fail(503, "Nicht eingerichtet.");
    // Mixes without master count only with their delivery receipt (handoff.ts).
    proof = production ? await proofContext(ctx.store, ctx.source, access.idKey) : null;
    result = await syncCatalog(ctx.store, ctx.source, source.root, access.idKey, production && { ...production, proof });
  } catch (error) {
    // Logs and the admin see only a fixed cause, never ids or file names.
    const cause = syncFailure(error);
    console.error("mixing sync failed:", cause.log);
    return fail(502, cause.text);
  }
  if (!result.ok) return fail(409, "Der Abgleich läuft bereits.");

  // From here on the new catalog is saved; nothing below may report the old
  // state as kept.
  await housekeeping(ctx.store).catch(() => undefined);
  // Count shared versions whose contents changed: they are hidden again until
  // re-shared. The band side checks every share against the current contents
  // on each request anyway, so this count is information only.
  let changed = 0;
  let sharesChecked = true;
  try {
    changed = liveShares(result.catalog, await shareDocs(ctx.store)).changed.size;
  } catch {
    sharesChecked = false;
    console.error("mixing sync: shares unreadable after save:", "storage");
  }
  // Accepted deliveries this catalog does not list yet: the pick-up re-reads
  // until `pending` is 0, so a delivery is never left waiting unnoticed.
  const pending = proof ? pendingImports(proof.delivered, result.catalog) : { open: 0, old: 0 };
  return json({
    ok: true,
    added: result.added,
    changed,
    sharesChecked,
    importedAt: result.catalog.importedAt,
    complete: result.catalog.complete,
    warnings: result.catalog.warnings,
    pending: pending.open,
    pendingOld: pending.old,
  });
}

/** Fixed texts and log classes only: no error text from outside reaches them. */
function syncFailure(error: unknown): { log: string; text: string } {
  const message = error instanceof Error ? error.message : "";
  const name = (error as { name?: unknown } | null)?.name;
  if (message === 'Ordner "Mixing & Mastering" nicht gefunden') {
    return {
      log: "folder-missing",
      text: "Im freigegebenen Drive-Ordner fehlt der Ordner „Mixing & Mastering“. Der bisherige Stand bleibt erhalten.",
    };
  }
  if (/^Drive (listing|text|audio)\b|^Invalid (folder|file) id$/.test(message) || name === "TimeoutError") {
    return { log: "drive", text: "Der Drive-Ordner ist gerade nicht lesbar. Der bisherige Stand bleibt erhalten." };
  }
  if (/^Storage /.test(message)) {
    return { log: "storage", text: "Der Speicher ist gerade nicht erreichbar. Bitte gleich noch einmal einlesen." };
  }
  return { log: "unknown", text: "Abgleich fehlgeschlagen. Bitte gleich noch einmal einlesen." };
}

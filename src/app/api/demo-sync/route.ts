import { revalidatePublicHome } from "@/lib/admin/revalidate";
import { getAdminSupabase, type AdminSupabase } from "@/lib/supabase/admin";
import { AUDIO_MAX_BYTES } from "@/lib/validation/upload";
import { digest, download, listDemos, processBatch, songKey, sourceFor } from "./drive";

export const maxDuration = 90;

async function sync(db: AdminSupabase, source: NonNullable<ReturnType<typeof sourceFor>>) {
  const demos = await listDemos(source, AUDIO_MAX_BYTES);
  if (!demos.length) return 0;

  // Receipts survive Admin edits, hiding and deletion. Never overwrite a
  // song, even if a different Drive export has the same normalised title.
  const keyFor = (id: string) => "drive-demo-" + digest(id);
  const receipts = await db.from("site_settings").select("key,value")
    .like("key", "drive-demo-%").eq("is_public", false);
  if (receipts.error || receipts.data.length >= 1000) throw Error("Receipt read failed");
  const done = new Set(receipts.data.map((r) => r.key));
  const hashes = new Set(receipts.data.map((r) => r.value));
  const pending = demos.filter((d) => !done.has(keyFor(d.id)));
  if (!pending.length) return 0;

  let added = 0;
  await processBatch(pending, async (demo) => {
    const slug = songKey(demo.title).slice(0, 80);
    if (!slug) throw Error("Missing slug");
    const rows = await db.from("songs").select("title,slug,sort_order,audio_url");
    if (rows.error || !rows.data.length || rows.data.length >= 1000) throw Error("Catalogue read failed");
    const audio = await download(demo);
    const hash = digest(audio);
    const path = "drive/" + hash + ".mp3";
    const bucket = db.storage.from("audio-demos");
    const url = bucket.getPublicUrl(path).data.publicUrl;
    const duplicate = hashes.has(hash) || rows.data.some((row) =>
      songKey(row.title) === songKey(demo.title) || songKey(row.slug) === slug || row.audio_url === url);

    if (!duplicate) {
      // Re-read the listing after download to reject a changed/moved file.
      const current = (await listDemos(source, AUDIO_MAX_BYTES)).find((item) => item.id === demo.id);
      if (!current || current.modified !== demo.modified || current.size !== demo.size ||
          current.title !== demo.title) throw Error("Drive file changed");
      const upload = await bucket.upload(path, audio, { contentType: "audio/mpeg", upsert: false });
      if (upload.error) {
        // A previous attempt may have uploaded successfully before a timeout.
        const existing = await bucket.download(path);
        if (existing.error || digest(Buffer.from(await existing.data.arrayBuffer())) !== hash) {
          throw Error("Storage write failed");
        }
      }
      const insert = await db.from("songs").insert({
        title: demo.title, slug, audio_url: url, status: "demo",
        is_streamable: true, is_downloadable: false, is_visible: true, is_featured: false,
        sort_order: Math.max(...rows.data.map((r) => r.sort_order)) + 1,
      });
      if (insert.error) throw Error("Song insert failed");
      added++;
      revalidatePublicHome();
    }
    const receipt = await db.from("site_settings").insert({
      key: keyFor(demo.id), value: hash, is_public: false,
    });
    if (receipt.error) throw Error("Receipt write failed");
    hashes.add(hash);
  });
  return added;
}

export async function POST(request: Request) {
  const source = sourceFor(request.headers.get("authorization"));
  if (!source || process.env.VERCEL_ENV !== "production") return new Response(null, { status: 403 });
  const db = getAdminSupabase();
  if (!db) return new Response(null, { status: 503 });
  try {
    return Response.json({ added: await sync(db, source) });
  } catch {
    // No upstream response, Drive metadata or credentials in public CI logs.
    return Response.json({ error: "Demo import failed" }, { status: 502 });
  }
}

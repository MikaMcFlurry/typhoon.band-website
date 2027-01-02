import "server-only";

import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { publicEnv, readServerEnv } from "@/lib/env";
import { objectPath, type AudioStore, type UploadTarget, type Usage } from "./audio-store.ts";
import { HM_MAX_BYTES } from "./hoermix.ts";
import type { AudioChunk } from "./types.ts";

// Private Supabase bucket for uploaded Hörmix files, in the website's existing
// Supabase project, next to the metadata bucket "mix-review" (which stays as
// it is). Created non-public, only for audio/mpeg, with NO storage policies:
// anon and logged-in website users cannot list, read or write it, only the
// service role used here can. The admin's tool gets a signed upload URL for
// exactly one new path (valid 2 h, upload only, no overwrite); files are read
// only through the auth-checked audio route of /mixing. No public or signed
// download link is ever created.

export const AUDIO_BUCKET = "mix-audio";
const TIMEOUT_MS = 20_000;

let client: SupabaseClient | null = null;

function env() {
  const e = readServerEnv();
  if (!e.supabaseUrl || !e.supabaseServiceRoleKey) throw Error("Storage not configured");
  return e;
}

function storage() {
  if (!client) {
    const e = env();
    client = createClient(e.supabaseUrl, e.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        headers: { "X-Client-Info": "typhoon-band-website/mix-audio" },
        fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }),
      },
    });
  }
  return client.storage;
}

function signalFor(signal?: AbortSignal, ms = TIMEOUT_MS) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

/** GET of the stored object with the service role (the same headers supabase-js sends). */
function getObject(sha: string, headers: Record<string, string>, signal: AbortSignal) {
  const e = env();
  const base = e.supabaseUrl.replace(/\/+$/, "");
  return fetch(`${base}/storage/v1/object/authenticated/${AUDIO_BUCKET}/${objectPath(sha)}`, {
    cache: "no-store",
    headers: { apikey: e.supabaseServiceRoleKey, Authorization: `Bearer ${e.supabaseServiceRoleKey}`, ...headers },
    signal,
  });
}

export class SupabaseAudioStore implements AudioStore {
  readonly kind = "supabase" as const;

  async ensure(): Promise<"created" | "exists"> {
    const s = storage();
    const existing = await s.getBucket(AUDIO_BUCKET);
    if (existing.data) {
      if (existing.data.public) throw Error("Audio bucket is public");
      return "exists";
    }
    const { error } = await s.createBucket(AUDIO_BUCKET, {
      public: false,
      fileSizeLimit: HM_MAX_BYTES,
      allowedMimeTypes: ["audio/mpeg"],
    });
    if (error) {
      // Created in the meantime: check it again, never change it.
      const again = await s.getBucket(AUDIO_BUCKET);
      if (again.data && !again.data.public) return "exists";
      throw Error("Storage bucket creation failed");
    }
    return "created";
  }

  async stat(sha: string) {
    const path = objectPath(sha);
    const { data, error } = await storage().from(AUDIO_BUCKET).list("h", { limit: 2, search: path.slice(2) });
    if (error) throw Error("Storage list failed");
    const item = (data ?? []).find((i) => i.name === path.slice(2) && i.id !== null);
    if (!item) return null;
    const size = Number((item.metadata as { size?: unknown } | null)?.size);
    return Number.isSafeInteger(size) ? { size } : { size: -1 };
  }

  async read(sha: string, range: { start: number; end: number } | null, signal?: AbortSignal): Promise<AudioChunk> {
    const res = await getObject(sha, range ? { Range: `bytes=${range.start}-${range.end}` } : {}, signalFor(signal));
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!res.body || (res.status !== 200 && res.status !== 206) || type !== "audio/mpeg") {
      await res.body?.cancel().catch(() => undefined);
      throw Error("Storage audio unavailable");
    }
    const lm = Date.parse(res.headers.get("last-modified") ?? "");
    const modified = Number.isFinite(lm) ? lm : undefined;
    if (res.status === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      if (!m) {
        await res.body.cancel().catch(() => undefined);
        throw Error("Storage range missing");
      }
      return { status: 206, body: res.body, start: Number(m[1]), end: Number(m[2]), total: Number(m[3]), type, modified };
    }
    const total = Number(res.headers.get("content-length") ?? 0);
    if (!Number.isSafeInteger(total) || total <= 0) {
      await res.body.cancel().catch(() => undefined);
      throw Error("Storage size missing");
    }
    if (range) {
      // The whole file although a range was asked: only fine when the range
      // is the whole file; otherwise refuse rather than stream too much.
      if (!(range.start === 0 && range.end >= total - 1)) {
        await res.body.cancel().catch(() => undefined);
        throw Error("Storage range ignored");
      }
    }
    return { status: 200, body: res.body, start: 0, end: total - 1, total, type, modified };
  }

  async digest(sha: string, signal?: AbortSignal) {
    const res = await getObject(sha, {}, signalFor(signal, 50_000));
    if (res.status === 400 || res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      throw Error("Storage audio unavailable");
    }
    const hash = createHash("sha256");
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > HM_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw Error("Storage object too large");
      }
      hash.update(value);
    }
    return { sha256: hash.digest("hex"), size };
  }

  async uploadTarget(sha: string): Promise<UploadTarget> {
    const path = objectPath(sha);
    const { data, error } = await storage().from(AUDIO_BUCKET).createSignedUploadUrl(path);
    if (error || !data?.token) throw Error("Storage upload ticket failed");
    if (!publicEnv.supabaseAnonKey) throw Error("Storage not configured");
    return { kind: "supabase", url: readServerEnv().supabaseUrl, anonKey: publicEnv.supabaseAnonKey, bucket: AUDIO_BUCKET, path, token: data.token };
  }

  async remove(sha: string) {
    const { error } = await storage().from(AUDIO_BUCKET).remove([objectPath(sha)]);
    if (error) throw Error("Storage delete failed");
  }

  /** What the project's buckets hold (count and bytes), read within a time budget. */
  async usage(): Promise<Usage> {
    const s = storage();
    const until = Date.now() + 25_000;
    const { data: buckets, error } = await s.listBuckets();
    if (error) throw Error("Storage list failed");
    const out: Usage = { buckets: [] };
    for (const b of buckets ?? []) {
      let files = 0;
      let bytes = 0;
      let complete = true;
      const walk = async (prefix: string, depth: number) => {
        for (let offset = 0; ; offset += 1000) {
          if (Date.now() > until || files > 50_000) {
            complete = false;
            return;
          }
          const { data, error: e } = await s.from(b.name).list(prefix, { limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
          if (e) {
            complete = false;
            return;
          }
          for (const item of data ?? []) {
            if (item.id === null) {
              if (depth < 6) await walk(prefix ? `${prefix}/${item.name}` : item.name, depth + 1);
              else complete = false;
            } else {
              files++;
              const size = Number((item.metadata as { size?: unknown } | null)?.size);
              if (Number.isFinite(size)) bytes += size;
            }
          }
          if (!data || data.length < 1000) return;
        }
      };
      await walk("", 0);
      out.buckets.push({ name: b.name, public: !!b.public, files, bytes, complete });
    }
    return out;
  }
}

import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { readServerEnv } from "@/lib/env";
import { token } from "./crypto.ts";
import { checkKey, type ListEntry, type ListOptions, type Store } from "./store.ts";

// Private Supabase Storage bucket used as a server-only document store for
// the mix review area. The bucket is created non-public and gets NO storage
// policies, so anon and authenticated website users (including website
// admins/editors) cannot list, read or write it; only the service role used
// here can. Objects are tiny JSON files. Every request bypasses HTTP caches
// (no-store fetch, max-age=0 objects) so a revoked share or session is gone
// on the next request.

export const MIX_BUCKET = "mix-review";

let client: SupabaseClient | null = null;

function storage() {
  if (!client) {
    const env = readServerEnv();
    if (!env.supabaseUrl || !env.supabaseServiceRoleKey) throw Error("Storage not configured");
    client = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        headers: { "X-Client-Info": "typhoon-band-website/mix-review" },
        fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }),
      },
    });
  }
  return client.storage;
}

type StorageError = { message?: string; status?: number; statusCode?: string | number };

function isNotFound(error: unknown) {
  const e = error as StorageError;
  return (
    Number(e?.statusCode) === 404 ||
    e?.status === 404 ||
    /not[\s_-]?found/i.test(e?.message ?? "")
  );
}

function isDuplicate(error: unknown) {
  const e = error as StorageError;
  return Number(e?.statusCode) === 409 || /already exists|duplicate/i.test(e?.message ?? "");
}

export class SupabaseStore implements Store {
  readonly kind = "supabase" as const;

  async get(key: string) {
    // A fresh nonce per read: a revoked share or ended session is never
    // served from an edge cache.
    const { data, error } = await storage().from(MIX_BUCKET).download(checkKey(key), { cacheNonce: token(9) });
    if (error) {
      if (isNotFound(error)) return null;
      throw Error("Storage read failed");
    }
    return new Uint8Array(await data.arrayBuffer());
  }

  async put(key: string, data: string | Uint8Array, opts?: { ifAbsent?: boolean }) {
    const body = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const { error } = await storage()
      .from(MIX_BUCKET)
      .upload(checkKey(key), body, {
        upsert: !opts?.ifAbsent,
        contentType: "application/json",
        cacheControl: "0",
      });
    if (error) {
      if (opts?.ifAbsent && isDuplicate(error)) return false;
      throw Error("Storage write failed");
    }
    return true;
  }

  async del(keys: string[]) {
    if (!keys.length) return;
    const { error } = await storage().from(MIX_BUCKET).remove(keys.map(checkKey));
    if (error) throw Error("Storage delete failed");
  }

  async list(prefix: string, opts?: ListOptions) {
    const out: ListEntry[] = [];
    if (opts?.newest) {
      // One request for the last N names (+1 for a possible placeholder entry).
      const { data, error } = await storage()
        .from(MIX_BUCKET)
        .list(checkKey(prefix), { limit: opts.newest + 1, offset: 0, sortBy: { column: "name", order: "desc" } });
      if (error) throw Error("Storage list failed");
      for (const item of data ?? []) {
        if (item.name === ".emptyFolderPlaceholder") continue;
        out.push({ name: item.name, dir: item.id === null });
      }
      return out.slice(0, opts.newest).reverse();
    }
    // Page until the listing is exhausted; never return a silently cut list.
    for (let offset = 0; ; offset += 1000) {
      if (offset >= 500_000) throw Error("Storage list too long");
      const { data, error } = await storage()
        .from(MIX_BUCKET)
        .list(checkKey(prefix), { limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
      if (error) throw Error("Storage list failed");
      for (const item of data ?? []) {
        if (item.name === ".emptyFolderPlaceholder") continue;
        out.push({ name: item.name, dir: item.id === null });
      }
      if (!data || data.length < 1000) break;
    }
    return out;
  }
}

/** Create the private bucket once (setup). Never changes an existing bucket. */
export async function ensurePrivateBucket(): Promise<"created" | "exists"> {
  const s = storage();
  const existing = await s.getBucket(MIX_BUCKET);
  if (existing.data) {
    if (existing.data.public) throw Error("Bucket is public");
    return "exists";
  }
  const { error } = await s.createBucket(MIX_BUCKET, {
    public: false,
    fileSizeLimit: 1024 * 1024,
    allowedMimeTypes: ["application/json"],
  });
  if (error && !isDuplicate(error)) throw Error("Bucket creation failed");
  return "created";
}

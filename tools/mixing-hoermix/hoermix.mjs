#!/usr/bin/env node
// Upload finished Hörmix exports from the studio PC into the private audio
// storage of /mixing, verify every byte, and publish them for the admin only.
// Nothing here shares anything with the band; that stays Mika's click.
//
//   node tools/mixing-hoermix/hoermix.mjs <command> --base <url> --plan <plan.json> --password-file <file> [--only key,key] [--usage]
//
// Commands:
//   status    what is stored and verified (--usage: bytes per bucket)
//   prepare   create the private audio bucket once (never changes an existing one)
//   upload    hash each planned file, upload it straight to the private bucket
//             (one-path ticket, no overwrite), let the server hash it back
//   plan      where the verified sets would go in the catalog (nothing saved)
//   publish   save the list of verified sets and re-read the catalog
//   check     download every published Hörmix through the portal in 3 MiB
//             parts and compare size and sha256; seek past 3 MiB; anonymous
//             requests must fail
//   remove    --sha <sha256>: delete one stored file and its check
//
// The plan file lives outside the repository (song titles, file names):
//   { "root": "<folder with the finished MP3 exports>",
//     "sets": [ { "key": "lied-08b", "day": "29.12", "code": "01", "title": "Örnek Şarkı", "song": "ornek-sarki",
//                 "join": null, "take": null, "version": "08b", "newest": true, "note": null,
//                 "variants": [ { "key": "mit-orgel", "label": "mit Orgel", "file": "Lied-08b.mp3" }, … ] } ] }
//
// The admin password is read from a file and never printed; neither are the
// upload tickets.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const PART = 3 * 1024 * 1024;
const ALLOWED_BASE = /^(https:\/\/www\.typhoon\.band|http:\/\/(localhost|127\.0\.0\.1):\d{2,5})$/;

export function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

export async function hashFile(path) {
  const data = await readFile(path);
  return { sha256: createHash("sha256").update(data).digest("hex"), size: data.length, data };
}

/** An admin session against the portal (cookie kept in memory only). */
export async function login(base, password) {
  if (!ALLOWED_BASE.test(base)) throw Error("base not allowed: " + base);
  const origin = new URL(base).origin;
  let cookie = "";
  async function req(path, { method = "GET", body, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    if (method !== "GET") {
      h.origin = origin;
      h["x-mix"] = "1";
      h["content-type"] = "application/json";
      h["sec-fetch-site"] = "same-origin";
    }
    const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      if (name === "tymix" || name === "__Host-tymix") cookie = pair.slice(i + 1) ? pair : "";
    }
    return res;
  }
  const res = await req("/api/mixing/session", { method: "POST", body: { role: "admin", password } });
  if (res.status !== 200 || !cookie) throw Error(`admin login failed (${res.status})`);
  return {
    req,
    async post(body) {
      const r = await req("/api/mixing/admin/hoermix", { method: "POST", body });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    },
    async logout() {
      await req("/api/mixing/session", { method: "DELETE", body: {} }).catch(() => undefined);
    },
  };
}

/** Send the bytes to the target the server handed out. */
export async function sendBytes(base, target, data) {
  if (target.kind === "local") {
    const res = await fetch(`${base}${target.path}?token=${encodeURIComponent(target.token)}`, {
      method: "PUT",
      headers: { "content-type": "audio/mpeg" },
      body: data,
    });
    if (res.status !== 200) throw Error(`local upload ${res.status}`);
    return;
  }
  if (target.kind === "supabase") {
    const { createClient } = await import("@supabase/supabase-js");
    const sb = createClient(target.url, target.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await sb.storage.from(target.bucket).uploadToSignedUrl(target.path, target.token, data, { contentType: "audio/mpeg", upsert: false });
    if (error) throw Error(`upload refused (${error.statusCode ?? error.status ?? "?"})`);
    return;
  }
  throw Error("unknown upload target");
}

/** Upload one file (if needed) and have the server verify it. Returns the final state. */
export async function uploadOne(session, base, file, log = () => undefined) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const t = await session.post({ action: "ticket", sha256: file.sha256, size: file.size });
    if (t.status !== 200) throw Error(`ticket ${t.status}: ${t.data.error ?? ""}`);
    if (t.data.state === "verified") return "verified-before";
    if (t.data.state === "upload") {
      try {
        await sendBytes(base, t.data.target, file.data);
      } catch (e) {
        log(`  upload attempt ${attempt} failed: ${e.message}`);
        continue;
      }
    }
    const v = await session.post({ action: "verify", sha256: file.sha256, size: file.size });
    if (v.status === 200 && v.data.ok) return "verified";
    log(`  verify attempt ${attempt}: ${v.status} ${v.data.reason ?? v.data.error ?? ""}`);
  }
  throw Error("not verified after 3 attempts");
}

export function loadPlanSets(plan, only) {
  const keys = only ? new Set(String(only).split(",")) : null;
  return plan.sets.filter((s) => !keys || keys.has(s.key));
}

export async function planFiles(plan, sets) {
  const out = [];
  for (const set of sets) {
    for (const v of set.variants) {
      const path = isAbsolute(v.file) ? v.file : join(plan.root, v.file);
      out.push({ set, variant: v, path, name: basename(path) });
    }
  }
  return out;
}

/** The manifest of the given sets, with only the variants that are verified on the server. */
export async function manifestOf(session, files) {
  const r = await session.post({ action: "verified" });
  if (r.status !== 200 || !Array.isArray(r.data.files)) throw Error(`verified ${r.status}`);
  const ok = new Map(r.data.files.map((f) => [f.sha256, f.size]));
  const bySet = new Map();
  for (const f of files) {
    const h = f.hash ?? (f.hash = await hashFile(f.path));
    if (ok.get(h.sha256) !== h.size) continue;
    const { key: _k, variants: _v, ...rest } = f.set;
    const entry = bySet.get(f.set) ?? { ...rest, variants: [] };
    entry.variants.push({ key: f.variant.key, label: f.variant.label, sha256: h.sha256, size: h.size, name: f.name });
    bySet.set(f.set, entry);
  }
  return { sets: [...bySet.values()] };
}

/** Download a file through the portal's audio route and hash it. */
export async function downloadVia(session, fileId, size) {
  const hash = createHash("sha256");
  let got = 0;
  let tag = null;
  while (got < size) {
    const end = Math.min(size - 1, got + PART - 1);
    const res = await session.req(`/api/mixing/audio/${fileId}`, { headers: { range: `bytes=${got}-${end}` } });
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
    if (res.status !== 206 || !m || Number(m[1]) !== got || Number(m[3]) !== size) throw Error(`part at ${got}: ${res.status}`);
    const t = res.headers.get("x-mix-file");
    if (tag !== null && t !== tag) throw Error("parts of different files");
    tag = t;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== Number(m[2]) - Number(m[1]) + 1) throw Error("short part");
    hash.update(buf);
    got += buf.length;
  }
  return { sha256: hash.digest("hex"), size: got };
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  const base = String(a.base ?? "");
  if (!cmd || !base) throw Error("usage: hoermix.mjs <status|prepare|upload|plan|publish|check|remove> --base <url> --password-file <file> [--plan <plan.json>]");
  if (!a["password-file"]) throw Error("--password-file missing");
  const password = (await readFile(String(a["password-file"]), "utf8")).replace(/\r?\n$/, "");
  const plan = a.plan ? JSON.parse(await readFile(String(a.plan), "utf8")) : null;
  const session = await login(base, password);
  const log = (s) => console.log(s);
  try {
    if (cmd === "status") {
      const r = await session.post({ action: "status", ...(a.usage ? { usage: true } : {}) });
      const { probe: _p, ...shown } = r.data;
      log(JSON.stringify({ status: r.status, ...shown }, null, 2));
      return;
    }
    if (cmd === "prepare") {
      const r = await session.post({ action: "prepare" });
      log(`prepare: ${r.status} ${JSON.stringify(r.data)}`);
      return;
    }
    if (cmd === "remove") {
      const r = await session.post({ action: "remove", sha256: String(a.sha ?? "") });
      log(`remove: ${r.status} ${JSON.stringify(r.data)}`);
      return;
    }
    if (!plan) throw Error("--plan missing");
    const files = await planFiles(plan, loadPlanSets(plan, a.only));
    if (cmd === "upload") {
      let n = 0;
      for (const f of files) {
        const s = await stat(f.path);
        f.hash = await hashFile(f.path);
        if (f.hash.size !== s.size) throw Error(`${f.name}: changed while reading`);
        const state = await uploadOne(session, base, { sha256: f.hash.sha256, size: f.hash.size, data: f.hash.data }, log);
        n++;
        log(`${String(n).padStart(2)}/${files.length} ${f.name}  ${f.hash.size} B  sha256 ${f.hash.sha256.slice(0, 12)}…  ${state}`);
      }
      return;
    }
    if (cmd === "plan" || cmd === "publish") {
      const manifest = await manifestOf(session, files);
      const all = cmd === "publish" ? await manifestOf(session, await planFiles(plan, plan.sets)) : manifest;
      const r = await session.post({ action: cmd === "plan" ? "plan" : "manifest", manifest: all });
      log(`${cmd}: ${r.status} saved=${r.data.saved ?? false} catalog=${r.data.catalog ?? "?"}`);
      for (const p of r.data.placements ?? []) log(`  ${p.day} ${p.code}${p.take ? " " + p.take : ""} ${p.version} → ${p.song} (${p.how}) ${p.ready}/${p.of} verified`);
      for (const w of r.data.warnings ?? []) log(`  ! ${w}`);
      if (r.status !== 200) throw Error(r.data.error ?? "refused");
      if (cmd === "publish") {
        const s = await session.req("/api/mixing/admin/sync", { method: "POST", body: {} });
        const d = await s.json().catch(() => ({}));
        log(`sync: ${s.status} added=${d.added ?? "?"} complete=${d.complete ?? "?"}`);
        for (const w of d.warnings ?? []) log(`  ! ${w}`);
        if (s.status !== 200) throw Error("sync failed");
      }
      return;
    }
    if (cmd === "check") {
      const want = new Map();
      for (const f of files) {
        f.hash ??= await hashFile(f.path);
        want.set(f.hash.sha256, f);
      }
      const cat = await (await session.req("/api/mixing/catalog")).json();
      const status = (await session.post({ action: "status" })).data;
      // Straight at the private bucket, without the service role: must fail.
      const direct = async (sha) => {
        const p = status.probe;
        if (!p) return "n/a";
        const urls = [
          [`${p.url}/storage/v1/object/public/${p.bucket}/h/${sha}.mp3`, {}],
          [`${p.url}/storage/v1/object/authenticated/${p.bucket}/h/${sha}.mp3`, { apikey: p.anonKey, authorization: `Bearer ${p.anonKey}` }],
          [`${p.url}/storage/v1/object/${p.bucket}/h/${sha}.mp3`, { apikey: p.anonKey, authorization: `Bearer ${p.anonKey}` }],
        ];
        const codes = [];
        for (const [u, h] of urls) {
          const r = await fetch(u, { headers: { ...h, range: "bytes=0-1" } });
          await r.body?.cancel();
          codes.push(r.status);
        }
        return codes.some((c) => c === 200 || c === 206) ? `OPEN ${codes.join("/")}` : `closed ${codes.join("/")}`;
      };
      let ok = 0;
      let bad = 0;
      const seen = new Set();
      for (const song of cat.songs ?? [])
        for (const take of song.takes)
          for (const e of take.entries) {
            if (e.kind !== "hoermix" || !e.main?.sha256 || !want.has(e.main.sha256)) continue;
            seen.add(e.main.sha256);
            const f = want.get(e.main.sha256);
            const got = await downloadVia(session, e.main.id, e.main.size);
            const same = got.sha256 === f.hash.sha256 && got.size === f.hash.size;
            // Seek past the first 3 MiB.
            let seek = "n/a";
            if (e.main.size > PART + 1000) {
              const at = e.main.size - 1000;
              const r = await session.req(`/api/mixing/audio/${e.main.id}`, { headers: { range: `bytes=${at}-` } });
              const buf = new Uint8Array(await r.arrayBuffer());
              seek = r.status === 206 && buf.length === 1000 && buf.every((b, i) => b === f.hash.data[at + i]) ? "ok" : `FAIL ${r.status}`;
            }
            // Anonymous: no audio.
            const anon = await fetch(`${base}/api/mixing/audio/${e.main.id}`, { headers: { range: "bytes=0-1" } });
            await anon.body?.cancel();
            const bucket = await direct(e.main.sha256);
            const line = `${song.title || song.folderLabel} · ${e.code}: download ${same ? "ok" : "FAIL"} (${got.size} B), seek ${seek}, anonymous ${anon.status}, bucket ${bucket}, shared ${e.shared ? "YES" : "no"}`;
            if (same && (seek === "ok" || seek === "n/a") && anon.status === 401 && !bucket.startsWith("OPEN")) ok++;
            else bad++;
            log(line);
          }
      const missing = [...want.keys()].filter((k) => !seen.has(k));
      log(`check: ${ok} ok, ${bad} failed, ${missing.length} planned file(s) not in the catalog`);
      for (const k of missing) log(`  not published: ${want.get(k).name}`);
      if (bad) process.exitCode = 1;
      return;
    }
    throw Error("unknown command " + cmd);
  } finally {
    await session.logout();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error("hoermix:", e.message);
    process.exit(1);
  });
}

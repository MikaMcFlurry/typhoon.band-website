#!/usr/bin/env node
// Upload finished Hörmix exports from the studio PC into the private audio
// storage of /mixing, verify every byte, and publish them for the admin only.
// Nothing here shares anything with the band; that stays Mika's click.
//
//   node tools/mixing-hoermix/hoermix.mjs <command> --base <url> --plan <plan.json> --password-file <file> [--only key,key] [--usage] [--replace]
//
// Commands:
//   status    what is stored and verified, whether the bucket is private (--usage: bytes per bucket)
//   prepare   create the private audio bucket once (never changes an existing one)
//   upload    hash each planned file, upload it to a staging object of the
//             private bucket (one ticket, one path), let the server hash it
//             and move it to its place
//   plan      where the selected sets would go in the catalog (nothing saved)
//   publish   put the selected sets into the stored list (a set of the same
//             day, number, take and version is replaced, all others stay;
//             --replace: the selected sets become the whole list), then
//             re-read the catalog. Refused unless every selected file is verified.
//   check     download every selected Hörmix through the portal in 3 MiB
//             parts and compare size and sha256; seek past 3 MiB; anonymous
//             and direct bucket requests must fail. Fails when a selected
//             file is not in the catalog or a probe gives no clear answer.
//   remove    --sha <sha256>: delete one stored file and its check
//   order     --order <lieder.json> [--check]: store the song order (titles and
//             which recordings belong to which song; --check: only report);
//             without --order: show where the stored takes go now
//
// The plan file lives outside the repository (song titles, file names):
//   { "root": "<folder with the finished MP3 exports>",
//     "sets": [ { "key": "01-08b", "day": "29.12", "code": "01", "title": "Örnek Şarkı", "song": "ornek-sarki",
//                 "join": null, "take": null, "version": "08b", "newest": true, "note": null,
//                 "variants": [ { "key": "mit-orgel", "label": "mit Orgel", "file": "Lied-08b.mp3" }, … ] } ] }
// Optional per set: "candidate": true (a new version to compare; the newest stays
// the current one) or "kind": "vergleich" (level-matched comparison passages, not a
// version; each variant one passage with "marks": [ { "at": 0, "label": "V1" }, … ],
// 2–8 version starts in seconds, the first at 0).
//
// Output names a file only by its place in the plan ("S3/V2": set 3, variant 2),
// and otherwise prints running numbers, sizes, checked day and number fields
// and fixed error classes: never a key, a take, a title, a file name, a path,
// a hash, the password or an upload ticket. Set keys (used with --only) are
// number and version only.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const PART = 3 * 1024 * 1024;
const ALLOWED_BASE = /^(https:\/\/www\.typhoon\.band|http:\/\/(localhost|127\.0\.0\.1):\d{2,5})$/;
const SET_KEY_RE = /^\d{1,2}[a-z]?-[a-z0-9]{1,12}$/;
const VARIANT_KEY_RE = /^[a-z][a-z-]{0,23}$/;
const REASONS = new Set(["ticket", "missing", "size", "hash"]);

/** An error whose message is fit to print (fixed text, keys and numbers only). */
export function fail(message) {
  const e = Error(message);
  e.printable = true;
  return e;
}

/** What may be printed of an error: its own text when fit, else its class only. */
export const shown = (e) => (e?.printable ? e.message : `unexpected error (${typeof e?.name === "string" ? e.name.replace(/[^A-Za-z]/g, "").slice(0, 30) : "?"})`);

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

/** sha256 and size, read as a stream (nothing kept in memory). */
export async function hashFile(path) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}

/** An admin session against the portal (cookie kept in memory only). */
export async function login(base, password) {
  if (!ALLOWED_BASE.test(base)) throw fail("base not allowed");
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
  if (res.status !== 200 || !cookie) throw fail(`admin login failed (${res.status})`);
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

/** Send the bytes to the staging target the server handed out. */
export async function sendBytes(base, target, data) {
  if (target?.kind === "local") {
    const res = await fetch(`${base}${target.path}?token=${encodeURIComponent(target.token)}`, {
      method: "PUT",
      headers: { "content-type": "audio/mpeg" },
      body: data,
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 200) throw fail(`local upload ${res.status}`);
    return;
  }
  if (target?.kind === "supabase") {
    const { createClient } = await import("@supabase/supabase-js");
    const sb = createClient(target.url, target.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await sb.storage.from(target.bucket).uploadToSignedUrl(target.path, target.token, data, { contentType: "audio/mpeg", upsert: false });
    if (error) throw fail(`upload refused (${String(error.statusCode ?? error.status ?? "?").replace(/[^0-9A-Za-z]/g, "").slice(0, 8)})`);
    return;
  }
  throw fail("unknown upload target");
}

/** Upload one file (if needed) and have the server verify it. Returns the final state. */
export async function uploadOne(session, base, file, log = () => undefined, label = "file") {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const t = await session.post({ action: "ticket", sha256: file.sha256, size: file.size });
    if (t.status !== 200) throw fail(`${label}: ticket refused (${t.status})`);
    if (t.data.state === "verified") return "verified-before";
    let ticket;
    if (t.data.state === "upload") {
      ticket = t.data.ticket;
      try {
        await sendBytes(base, t.data.target, file.data);
      } catch (e) {
        log(`  ${label}: upload attempt ${attempt} failed: ${shown(e)}`);
        continue;
      }
    }
    const v = await session.post({ action: "verify", sha256: file.sha256, size: file.size, ...(ticket ? { ticket } : {}) });
    if (v.status === 200 && v.data.ok) return "verified";
    log(`  ${label}: check attempt ${attempt}: ${v.status} ${REASONS.has(v.data.reason) ? v.data.reason : "refused"}`);
  }
  throw fail(`${label}: not verified after 3 attempts`);
}

export function loadPlanSets(plan, only) {
  if (!plan || !Array.isArray(plan.sets)) throw fail("plan: sets missing");
  const keys = only ? new Set(String(only).split(",")) : null;
  const sets = plan.sets.filter((s) => !keys || keys.has(s?.key));
  if (keys) for (const k of keys) if (!sets.some((s) => s.key === k)) throw fail("plan: a set given with --only is not in the plan");
  return sets;
}

/**
 * The files of the given sets, each labelled by its place in the whole plan
 * ("S3/V2"), so a label stays the same with or without --only.
 */
export function planFiles(plan, sets) {
  const out = [];
  for (const set of sets) {
    const s = `S${plan.sets.indexOf(set) + 1}`;
    if (!SET_KEY_RE.test(set?.key ?? "")) throw fail(`plan: ${s}: key must be number and version only, like "03-v1"`);
    if (!Array.isArray(set.variants)) throw fail(`plan: ${s}: variants missing`);
    for (const [j, v] of set.variants.entries()) {
      if (!VARIANT_KEY_RE.test(v?.key ?? "") || typeof v.file !== "string") throw fail(`plan: ${s}/V${j + 1}: key or file invalid`);
      const path = isAbsolute(v.file) ? v.file : join(String(plan.root ?? ""), v.file);
      out.push({ set, variant: v, path, name: basename(path), label: `${s}/V${j + 1}` });
    }
  }
  return out;
}

const DAY_RE = /^\d{2}\.\d{2}$/;
const CODE_RE = /^\d{1,2}[A-Z]?(?:\+[A-Z])?$/;
const SONG_CODE_RE = /^[0-9A-Z+]{1,6}$/;
const HOW = new Set(["production", "main", "own", "kept"]);
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : "?");

/**
 * One placement of the server's plan, with only checked fields: day, number,
 * whether it has a take (not the take's text), the song's number, how it was
 * placed and how many of its files are verified.
 */
export function placementLine(p, i) {
  const f = (re, v) => (typeof v === "string" && re.test(v) ? v : "?");
  return `  #${i + 1} ${f(DAY_RE, p?.day)} ${f(CODE_RE, p?.code)}${p?.take ? " (take)" : ""} → song ${f(SONG_CODE_RE, p?.songCode)} (${HOW.has(p?.how) ? p.how : "?"}) ${count(p?.ready)}/${count(p?.of)} verified`;
}

/** sha256 and size of a planned file (hashed once per run). */
async function hashOf(f) {
  if (!f.hash) {
    try {
      f.hash = await hashFile(f.path);
    } catch {
      throw fail(`${f.label}: file unreadable`);
    }
  }
  return f.hash;
}

/**
 * The manifest of the given files that the server has verified, and the
 * labels of those it has not.
 */
export async function manifestOf(session, files) {
  const r = await session.post({ action: "verified" });
  if (r.status !== 200 || !Array.isArray(r.data.files)) throw fail(`verified list unavailable (${r.status})`);
  const ok = new Map(r.data.files.map((f) => [f.sha256, f.size]));
  const bySet = new Map();
  const missing = [];
  for (const f of files) {
    const h = await hashOf(f);
    if (ok.get(h.sha256) !== h.size) {
      missing.push(f.label);
      continue;
    }
    const { key: _k, variants: _v, ...rest } = f.set;
    const entry = bySet.get(f.set) ?? { ...rest, variants: [] };
    entry.variants.push({
      key: f.variant.key,
      label: f.variant.label,
      sha256: h.sha256,
      size: h.size,
      name: f.name,
      // Jump marks of a comparison; the server checks them.
      ...(f.variant.marks !== undefined ? { marks: f.variant.marks } : {}),
    });
    bySet.set(f.set, entry);
  }
  return { manifest: { sets: [...bySet.values()] }, missing };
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
    if (res.status !== 206 || !m || Number(m[1]) !== got || Number(m[3]) !== size) {
      await res.body?.cancel().catch(() => undefined);
      throw fail(`part at ${got}: ${res.status}`);
    }
    const t = res.headers.get("x-mix-file");
    if (tag !== null && t !== tag) throw fail("parts of different files");
    tag = t;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== Number(m[2]) - Number(m[1]) + 1) throw fail("short part");
    hash.update(buf);
    got += buf.length;
  }
  return { sha256: hash.digest("hex"), size: got };
}

/** Bytes of a local file at a position (for the seek check). */
async function bytesAt(path, at, length) {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, at);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Straight at the private bucket, without the service role: every answer must be a refusal. */
async function probeBucket(probe, sha) {
  if (!probe) return "n/a";
  const urls = [
    [`${probe.url}/storage/v1/object/public/${probe.bucket}/h/${sha}.mp3`, {}],
    [`${probe.url}/storage/v1/object/authenticated/${probe.bucket}/h/${sha}.mp3`, { apikey: probe.anonKey, authorization: `Bearer ${probe.anonKey}` }],
    [`${probe.url}/storage/v1/object/${probe.bucket}/h/${sha}.mp3`, { apikey: probe.anonKey, authorization: `Bearer ${probe.anonKey}` }],
  ];
  const codes = [];
  for (const [u, h] of urls) {
    try {
      const r = await fetch(u, { headers: { ...h, range: "bytes=0-1" }, signal: AbortSignal.timeout(20_000) });
      await r.body?.cancel().catch(() => undefined);
      codes.push(r.status);
    } catch {
      codes.push("err");
    }
  }
  if (codes.some((c) => c === 200 || c === 206)) return `OPEN ${codes.join("/")}`;
  if (codes.every((c) => [400, 401, 403, 404].includes(c))) return `closed ${codes.join("/")}`;
  return `UNCLEAR ${codes.join("/")}`;
}

const SOURCE_KEY_RE = /^(main|prod|hm):[0-9A-Z.:+/]{1,20}$/;
const SOURCE_KEY = String.raw`(?:main|prod|hm):[0-9A-Z.:+/]{1,20}`;
// The only forms a take or part is printed in, as a whole: "Take A",
// "Teil 2", "Schluss", "Teil B (Schluss)", "Take A und B im Vergleich",
// "Schnitt aus Teil A + B" (one capital letter or a number of one or two
// digits each). Anything else could be a title ("SOS", "S O S") and is not printed.
const PART_X = String.raw`(?:[A-Z]|\d{1,2})`;
const PART_NAME = String.raw`(?:Take|Teil) ${PART_X}`;
const PART_ONE = String.raw`(?:${PART_NAME}|Schluss|Anfang|Ende)`;
const PART_RE = new RegExp(String.raw`^(?:${PART_ONE}(?: \(${PART_ONE}\))?|${PART_NAME} und ${PART_X} im Vergleich|Schnitt aus ${PART_NAME} \+ ${PART_X})$`);
const partShown = (part) => PART_RE.test(part);
/** A recording's day and its take or part ("29.12. · Teil B (Schluss)"), or null: never a title. */
export function recLabelShown(label) {
  if (typeof label !== "string" || !label) return null;
  // "29.12.", "29.12. · Take A", "ohne Datum · Schluss", or (an older server) only the part.
  const m = /^(?:(\d{2}\.\d{2}\.|ohne Datum)(?: · (.+))?|(.+))$/.exec(label);
  const day = m[1];
  const part = m[2] ?? m[3];
  if (part === undefined) return label;
  return partShown(part) ? label : [day, "(part)"].filter(Boolean).join(" · ");
}
// The order's refusals as the server words them (numbers and source keys
// only); any other text is not printed.
const ORDER_ERROR_RE = new RegExp(
  String.raw`^(?:Ungültige Anfrage\.|Speichern gerade nicht möglich\.|Liedordnung gerade nicht lesbar\.|Liedordnung: (?:Aktion ungültig|songs fehlt|1–\d{1,2} Lieder|(?:Lied \d{1,2}(?:, Aufnahme \d{1,2})?: )(?:ungültig|Nummer ungültig oder doppelt|Titel ungültig|1–\d{1,2} (?:Aufnahmen|Quellen)|Tag ungültig|Teil ungültig|Tag und Teil doppelt|Quelle ungültig|Quelle ${SOURCE_KEY} doppelt|Tag fehlt für ${SOURCE_KEY}|Tag passt nicht zu ${SOURCE_KEY})))$`,
);
export const orderErrorShown = (e) => (typeof e !== "string" ? "" : ORDER_ERROR_RE.test(e) ? e : "(text not shown)");

/**
 * Where the stored takes go under a song order: per song its number, per
 * recording the day and take or part (when it is one of the plain forms),
 * the kinds of takes with their number of versions, and the order's sources
 * no stored take has. Never a title or a folder label.
 */
export function orderLines(report) {
  if (!report || typeof report !== "object") return ["  (no report)"];
  const out = [];
  const takes = (list) =>
    (Array.isArray(list) ? list : [])
      .map((t) => `${["main", "production", "hoermix"].includes(t?.kind) ? t.kind : "?"}(${count(t?.entries)})`)
      .join(" ");
  for (const s of Array.isArray(report.songs) ? report.songs : []) {
    const nr = typeof s?.nr === "string" && /^\d{2}$/.test(s.nr) ? s.nr : "??";
    for (const [i, r] of (Array.isArray(s?.recordings) ? s.recordings : []).entries()) {
      const label = recLabelShown(r?.label) ?? `recording ${i + 1}`;
      out.push(`  ${nr} · ${label}: ${takes(r?.takes)}`);
    }
  }
  const rest = Array.isArray(report.unassigned) ? report.unassigned : [];
  out.push(`  unassigned: ${rest.length} stored song(s), ${rest.reduce((n, s) => n + (Array.isArray(s?.takes) ? s.takes.length : 0), 0)} take(s)`);
  for (const s of rest) out.push(`    ${typeof s?.code === "string" && /^[0-9A-Z+/]{1,12}$/.test(s.code) ? s.code : "?"}: ${takes(s?.takes)}`);
  const unused = (Array.isArray(report.unused) ? report.unused : []).filter((k) => typeof k === "string" && SOURCE_KEY_RE.test(k));
  out.push(`  sources without a take: ${unused.length ? unused.join(", ") : "none"}`);
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  const base = String(a.base ?? "");
  if (!cmd || !base) throw fail("usage: hoermix.mjs <status|prepare|upload|plan|publish|check|remove|order> --base <url> --password-file <file> [--plan <plan.json>] [--only key,key] [--order <lieder.json>]");
  if (!a["password-file"]) throw fail("--password-file missing");
  let password;
  try {
    password = (await readFile(String(a["password-file"]), "utf8")).replace(/\r?\n$/, "");
  } catch {
    throw fail("password file unreadable");
  }
  let plan = null;
  if (a.plan) {
    let text;
    try {
      text = await readFile(String(a.plan), "utf8");
    } catch {
      throw fail("plan file unreadable");
    }
    try {
      plan = JSON.parse(text);
    } catch {
      throw fail("plan file is not valid JSON");
    }
  }
  const session = await login(base, password);
  const log = (s) => console.log(s);
  try {
    if (cmd === "status") {
      const r = await session.post({ action: "status", ...(a.usage ? { usage: true } : {}) });
      const { probe: _p, ...shownData } = r.data;
      log(JSON.stringify({ status: r.status, ...shownData }, null, 2));
      if (r.status !== 200) process.exitCode = 1;
      return;
    }
    if (cmd === "prepare") {
      const r = await session.post({ action: "prepare" });
      log(`prepare: ${r.status} ${JSON.stringify(r.data)}`);
      if (r.status !== 200) process.exitCode = 1;
      return;
    }
    if (cmd === "remove") {
      const r = await session.post({ action: "remove", sha256: String(a.sha ?? "") });
      log(`remove: ${r.status} ${JSON.stringify(r.data)}`);
      if (r.status !== 200) process.exitCode = 1;
      return;
    }
    if (cmd === "order") {
      let r;
      if (a.order === undefined || a.order === true) {
        r = await session.req("/api/mixing/admin/lieder");
      } else {
        let doc;
        try {
          doc = JSON.parse(await readFile(String(a.order), "utf8"));
        } catch {
          throw fail("order file unreadable or not valid JSON");
        }
        r = await session.req("/api/mixing/admin/lieder", { method: "POST", body: { songs: doc?.songs, ...(a.check ? { check: true } : {}) } });
      }
      const d = await r.json().catch(() => ({}));
      log(`order: ${r.status} saved=${d.saved === true}${typeof d.error === "string" ? " " + orderErrorShown(d.error) : ""}`);
      for (const line of orderLines(d.report)) log(line);
      if (r.status !== 200) process.exitCode = 1;
      return;
    }
    if (!plan) throw fail("--plan missing");
    const files = planFiles(plan, loadPlanSets(plan, a.only));
    if (!files.length) throw fail("no files selected");
    if (cmd === "upload") {
      let n = 0;
      for (const f of files) {
        n++;
        // Read once, at upload time: the bytes sent are the bytes hashed.
        let data;
        try {
          const s = await stat(f.path);
          data = await readFile(f.path);
          if (data.length !== s.size) throw Error("changed");
        } catch {
          throw fail(`${f.label}: file unreadable or changed while reading`);
        }
        const file = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length, data };
        const state = await uploadOne(session, base, file, log, f.label);
        log(`${String(n).padStart(2)}/${files.length} ${f.label}  ${file.size} B  ${state}`);
      }
      return;
    }
    if (cmd === "plan" || cmd === "publish") {
      const { manifest, missing } = await manifestOf(session, files);
      for (const m of missing) log(`  not verified: ${m}`);
      if (cmd === "publish" && missing.length) throw fail(`publish refused: ${missing.length} selected file(s) not verified, upload them first`);
      const r = await session.post({ action: cmd === "plan" ? "plan" : "manifest", manifest, mode: a.replace ? "replace" : "merge" });
      // Warnings as a count only: their text names takes and versions. The
      // admin page shows them in full.
      const warnings = Array.isArray(r.data.warnings) ? r.data.warnings.length : 0;
      log(`${cmd}: ${r.status} saved=${r.data.saved === true} sets=${count(r.data.sets)} catalog=${r.data.catalog === true} warnings=${warnings}`);
      for (const [i, p] of (Array.isArray(r.data.placements) ? r.data.placements : []).entries()) log(placementLine(p, i));
      // The server's refusals are fixed texts (set and variant by number only).
      if (r.status !== 200) throw fail(`${cmd} refused (${r.status})${typeof r.data.error === "string" ? ": " + r.data.error : ""}`);
      if (cmd === "publish") {
        const s = await session.req("/api/mixing/admin/sync", { method: "POST", body: {} });
        const d = await s.json().catch(() => ({}));
        const n = Array.isArray(d.warnings) ? d.warnings.length : 0;
        log(`sync: ${s.status} added=${count(d.added)} complete=${d.complete === true} warnings=${n}`);
        if (s.status !== 200) throw fail(`sync failed (${s.status})`);
      }
      return;
    }
    if (cmd === "check") {
      const want = new Map();
      for (const f of files) want.set((await hashOf(f)).sha256, f);
      const catRes = await session.req("/api/mixing/catalog");
      if (catRes.status !== 200) throw fail(`catalog unavailable (${catRes.status})`);
      const cat = await catRes.json();
      const st = await session.post({ action: "status" });
      if (st.status !== 200) throw fail(`status unavailable (${st.status})`);
      if (st.data.bucket !== "private") throw fail(`audio bucket is ${st.data.bucket === "public" ? "PUBLIC" : "not ready"}`);
      if (st.data.store === "supabase" && !st.data.probe) throw fail("bucket probe data missing");
      let ok = 0;
      let bad = 0;
      const seen = new Set();
      for (const song of cat.songs ?? [])
        for (const take of song.takes ?? [])
          for (const e of take.entries ?? []) {
            // Hörmixe and their comparisons.
            if ((e.kind !== "hoermix" && e.kind !== "comparison") || !e.main?.sha256 || !want.has(e.main.sha256) || seen.has(e.main.sha256)) continue;
            seen.add(e.main.sha256);
            const f = want.get(e.main.sha256);
            try {
              const got = await downloadVia(session, e.main.id, e.main.size);
              const same = got.sha256 === f.hash.sha256 && got.size === f.hash.size;
              // Seek past the first 3 MiB.
              let seek = "n/a";
              if (e.main.size > PART + 1000) {
                const at = e.main.size - 1000;
                const r = await session.req(`/api/mixing/audio/${e.main.id}`, { headers: { range: `bytes=${at}-` } });
                const buf = Buffer.from(await r.arrayBuffer());
                seek = r.status === 206 && buf.equals(await bytesAt(f.path, at, 1000)) && buf.length === 1000 ? "ok" : `FAIL ${r.status}`;
              }
              // Anonymous: no audio.
              const anon = await fetch(`${base}/api/mixing/audio/${e.main.id}`, { headers: { range: "bytes=0-1" } });
              await anon.body?.cancel().catch(() => undefined);
              const bucket = await probeBucket(st.data.probe, e.main.sha256);
              const good = same && (seek === "ok" || seek === "n/a") && anon.status === 401 && (bucket === "n/a" || bucket.startsWith("closed"));
              if (good) ok++;
              else bad++;
              log(`${f.label}: download ${same ? "ok" : "FAIL"} (${got.size} B), seek ${seek}, anonymous ${anon.status}, bucket ${bucket}, shared ${e.shared ? "YES" : "no"}`);
            } catch (err) {
              bad++;
              log(`${f.label}: FAIL ${shown(err)}`);
            }
          }
      const missing = [...want.keys()].filter((k) => !seen.has(k));
      log(`check: ${ok} ok, ${bad} failed, ${missing.length} planned file(s) not in the catalog`);
      for (const k of missing) log(`  not published: ${want.get(k).label}`);
      if (bad || missing.length) process.exitCode = 1;
      return;
    }
    throw fail("unknown command");
  } finally {
    await session.logout();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error("hoermix:", shown(e));
    // Not process.exit(): on Windows (Node 24) a forced exit while a fetch
    // connection is still closing can abort the process (libuv assertion)
    // instead of ending it with code 1. Let it end by itself.
    process.exitCode = 1;
  });
}

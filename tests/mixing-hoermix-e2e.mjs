// End-to-end test of the Hörmix upload, import and playback against a
// running LOCAL server started with MIXING_AUDIO_DIR (placeholder source,
// FileStore, set up with the local fixture passwords). Drives the real tool
// (tools/mixing-hoermix/hoermix.mjs) and checks every access rule around it.
// Never point this at production.
//
//   node tests/mixing-hoermix-e2e.mjs <base> <admin pw> <band pw> <work dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { downloadVia, login } from "../tools/mixing-hoermix/hoermix.mjs";

const [BASE, ADMIN_PW, BAND_PW, WORK] = process.argv.slice(2);
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(BASE ?? "") || !ADMIN_PW || !BAND_PW || !WORK) throw Error("usage: <local base> <admin pw> <band pw> <work dir>");
const PART = 3 * 1024 * 1024;
const origin = new URL(BASE).origin;

let failures = 0;
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push("ok   " + name);
  } catch (e) {
    failures++;
    results.push("FAIL " + name + " — " + (e?.message ?? e));
  }
}

function client() {
  let cookie = "";
  async function req(path, { method = "GET", body, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    if (method !== "GET" && !raw) {
      h.origin ??= origin;
      h["x-mix"] ??= "1";
      h["content-type"] ??= "application/json";
      h["sec-fetch-site"] ??= "same-origin";
    }
    const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const [name, value] = pair.split("=");
      if (name === "tymix" || name === "__Host-tymix") cookie = value ? `${name}=${value}` : "";
    }
    return res;
  }
  return { req, get cookie() { return cookie; } };
}
const anon = client();
const admin = client();
const band = client();
const sha = (b) => createHash("sha256").update(b).digest("hex");
const HM = "/api/mixing/admin/hoermix";

/**
 * A silent, playable MP3 (MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, mono):
 * empty frames whose ancillary bytes carry the frame number, so a part read
 * from the wrong place never matches by chance.
 */
function silentMp3(frames, salt) {
  const buf = Buffer.alloc(frames * 417);
  for (let i = 0; i < frames; i++) {
    const at = i * 417;
    buf.writeUInt32BE(0xfffb90c4, at);
    buf.writeUInt32BE((i ^ salt) >>> 0, at + 413);
  }
  return buf;
}

async function tool(...args) {
  try {
    const r = await promisify(execFile)(process.execPath, ["tools/mixing-hoermix/hoermix.mjs", ...args, "--base", BASE, "--password-file", PWFILE], { maxBuffer: 4 << 20 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

// ── Fixtures ──────────────────────────────────────────────────────────────
const DIR = join(WORK, "hoermix-export");
await mkdir(DIR, { recursive: true });
const BIG = silentMp3(9000, 0x5a5a); // 3.75 MB, past the 3 MiB part size
const SMALL = silentMp3(2600, 0x1234);
await writeFile(join(DIR, "Testlied-08b.mp3"), BIG);
await writeFile(join(DIR, "Testlied-08b-Ohne-Orgel.mp3"), SMALL);
const PWFILE = join(WORK, "hoermix-admin-pw.txt");
await writeFile(PWFILE, ADMIN_PW + "\n");
const PLAN = join(WORK, "hoermix-plan.json");
await writeFile(
  PLAN,
  JSON.stringify({
    root: DIR,
    sets: [
      {
        key: "testlied-08b", day: "29.12", code: "01", title: "Testlied", song: "testlied", join: null, take: null, version: "08b", newest: true, note: null,
        variants: [
          { key: "mit-orgel", label: "mit Orgel", file: "Testlied-08b.mp3" },
          { key: "ohne-orgel", label: "ohne Orgel", file: "Testlied-08b-Ohne-Orgel.mp3" },
        ],
      },
    ],
  }),
);

async function loginAs(c, role, password, name) {
  const res = await c.req("/api/mixing/session", { method: "POST", body: { role, password, name } });
  assert.equal(res.status, 200, `${role} login`);
}
async function catalogOf(c) {
  const res = await c.req("/api/mixing/catalog");
  assert.equal(res.status, 200);
  return res.json();
}
const entriesOf = (cat) => cat.songs.flatMap((s) => s.takes.flatMap((t) => t.entries.map((e) => ({ song: s, take: t, entry: e }))));
const hoermixOf = (cat) => entriesOf(cat).filter((x) => x.entry.kind === "hoermix");
async function sync() {
  const res = await admin.req("/api/mixing/admin/sync", { method: "POST", body: {} });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

await loginAs(admin, "admin", ADMIN_PW);
await loginAs(band, "band", BAND_PW, "Band Test");

await check("Hörmix admin API: anonymous 401, band 403, CSRF guarded, bad input refused", async () => {
  assert.equal((await anon.req(HM, { method: "POST", body: { action: "status" } })).status, 401);
  assert.equal((await band.req(HM, { method: "POST", body: { action: "status" } })).status, 403);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "status" }, headers: { "x-mix": "0" } })).status, 403);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "status" }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "nope" } })).status, 400);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "ticket", sha256: "../x", size: 10 } })).status, 400);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "ticket", sha256: sha("x"), size: 41 * 1024 * 1024 } })).status, 400);
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "manifest", manifest: { sets: [{ day: "29.12", code: "<b>" }] } } })).status, 400);
});

await check("tool: status and prepare (password never printed)", async () => {
  const s = await tool("status");
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /"store": "dir"/);
  assert.doesNotMatch(s.out, new RegExp(ADMIN_PW));
  const p = await tool("prepare");
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /prepare: 200/);
});

await check("production folder and first import (no Hörmix yet)", async () => {
  const res = await admin.req("/api/mixing/admin/production", { method: "POST", body: { folder: "ph-produktion", archiveDate: "29.12" } });
  assert.equal(res.status, 200, await res.clone().text());
  await sync();
  assert.equal(hoermixOf(await catalogOf(admin)).length, 0);
});

await check("tool upload: hashed, sent with a one-path ticket, verified by the server; again: nothing sent", async () => {
  const u = await tool("upload", "--plan", PLAN);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, / 1\/2 Testlied-08b\.mp3 .* verified\b/);
  assert.match(u.out, / 2\/2 Testlied-08b-Ohne-Orgel\.mp3 .* verified\b/);
  assert.doesNotMatch(u.out, /token/i);
  const again = await tool("upload", "--plan", PLAN);
  assert.equal(again.code, 0, again.out);
  assert.equal((again.out.match(/verified-before/g) ?? []).length, 2, again.out);
  const v = await (await admin.req(HM, { method: "POST", body: { action: "verified" } })).json();
  assert.deepEqual(v.files.map((f) => f.sha256).sort(), [sha(BIG), sha(SMALL)].sort());
});

await check("local upload stand-in: wrong token, wrong type, reuse and a swapped file are refused", async () => {
  const data = silentMp3(300, 0x777);
  const h = sha(data);
  const t = await (await admin.req(HM, { method: "POST", body: { action: "ticket", sha256: h, size: data.length } })).json();
  assert.equal(t.state, "upload");
  assert.equal(t.target.kind, "local");
  const put = (token, body, type = "audio/mpeg") =>
    fetch(`${BASE}${t.target.path}?token=${encodeURIComponent(token)}`, { method: "PUT", headers: { "content-type": type }, body });
  assert.equal((await put("x".repeat(32), data)).status, 403);
  assert.equal((await put(t.target.token, data, "text/plain")).status, 400);
  // Same size, other bytes: stored, but the server's own hash throws it out.
  const swapped = Buffer.from(data);
  swapped[1000] ^= 0xff;
  assert.equal((await put(t.target.token, swapped)).status, 200);
  assert.equal((await put(t.target.token, data)).status, 403, "ticket used up");
  const v = await admin.req(HM, { method: "POST", body: { action: "verify", sha256: h, size: data.length } });
  assert.equal(v.status, 422);
  assert.equal((await v.json()).reason, "hash");
  const t2 = await (await admin.req(HM, { method: "POST", body: { action: "ticket", sha256: h, size: data.length } })).json();
  assert.equal(t2.state, "upload", "the swapped file was deleted");
  // Nothing of it shows up anywhere.
  const verified = await (await admin.req(HM, { method: "POST", body: { action: "verified" } })).json();
  assert.ok(!verified.files.some((f) => f.sha256 === h));
});

await check("tool plan: where the sets go, nothing saved", async () => {
  const p = await tool("plan", "--plan", PLAN);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /plan: 200 saved=false/);
  assert.match(p.out, /29\.12 01 08b → .*\(production\) 2\/2 verified/);
  await sync();
  assert.equal(hoermixOf(await catalogOf(admin)).length, 0);
});

let big = null;
let small = null;
let songId = "";
await check("tool publish: both variants in the admin view, newest first, earlier versions marked", async () => {
  const p = await tool("publish", "--plan", PLAN);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /manifest: 200 saved=true|publish: 200 saved=true/);
  assert.match(p.out, /sync: 200/);
  const cat = await catalogOf(admin);
  const hm = hoermixOf(cat);
  assert.equal(hm.length, 2);
  const song = hm[0].song;
  songId = song.id;
  assert.equal(song.takes[0].kind, "hoermix", "the Hörmix comes first");
  big = hm.find((x) => x.entry.main.sha256 === sha(BIG)).entry;
  small = hm.find((x) => x.entry.main.sha256 === sha(SMALL)).entry;
  assert.equal(big.code, "08b mit Orgel");
  assert.equal(small.code, "08b ohne Orgel");
  assert.equal(big.newest, true);
  assert.equal(big.shared, false);
  assert.equal(big.main.size, BIG.length);
  assert.match(big.mix, /nicht gemastert/);
  assert.match(big.label, /Aufnahme 29\.12\./);
  const earlier = song.takes.filter((t) => t.kind !== "hoermix").flatMap((t) => t.entries).filter((e) => !["comparison", "loose"].includes(e.kind));
  assert.ok(earlier.length > 0 && earlier.every((e) => e.superseded === true && e.current === false));
});

await check("band: no trace of an unshared Hörmix", async () => {
  const cat = await catalogOf(band);
  assert.equal(hoermixOf(cat).length, 0);
  assert.ok(!JSON.stringify(cat).includes(sha(BIG)));
  assert.ok(!entriesOf(cat).some((x) => x.entry.superseded));
  assert.equal((await band.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: "bytes=0-1" } })).status, 404);
  assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: big.id, kind: "note", text: "versteckt", pos: 1 } })).status, 404);
  assert.equal((await anon.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: "bytes=0-1" } })).status, 401);
});

await check("admin: plays, seeks past 3 MiB, downloads every byte", async () => {
  const first = await admin.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: "bytes=0-1023" } });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-type"), "audio/mpeg");
  assert.match(first.headers.get("cache-control") ?? "", /no-store/);
  assert.match(first.headers.get("content-disposition") ?? "", /^inline/);
  assert.ok(Buffer.from(await first.arrayBuffer()).equals(BIG.subarray(0, 1024)));
  const at = PART + 123_457;
  const seek = await admin.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: `bytes=${at}-` } });
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get("content-range"), `bytes ${at}-${BIG.length - 1}/${BIG.length}`);
  assert.ok(Buffer.from(await seek.arrayBuffer()).equals(BIG.subarray(at)));
  const s = await login(BASE, ADMIN_PW);
  try {
    assert.deepEqual(await downloadVia(s, big.main.id, big.main.size), { sha256: sha(BIG), size: BIG.length });
    assert.deepEqual(await downloadVia(s, small.main.id, small.main.size), { sha256: sha(SMALL), size: SMALL.length });
  } finally {
    await s.logout();
  }
});

await check("tool check: download, seek and anonymous access for every published file", async () => {
  const c = await tool("check", "--plan", PLAN);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /check: 2 ok, 0 failed, 0 planned file\(s\) not in the catalog/);
  assert.match(c.out, /seek ok, anonymous 401, bucket n\/a, shared no/);
});

let noteId = "";
await check("timestamp note belongs to the Hörmix version", async () => {
  const r = await admin.req("/api/mixing/feedback", { method: "POST", body: { entryId: big.id, kind: "note", text: "Bläser ab 2:05 zu laut", pos: 125.4, cat: "Bläser", mode: "original" } });
  assert.equal(r.status, 201, await r.clone().text());
  noteId = (await r.json()).id;
  const fb = await (await admin.req(`/api/mixing/feedback?song=${songId}`)).json();
  const n = fb.notes.find((x) => x.id === noteId);
  assert.equal(n.entryId, big.id);
  assert.equal(n.pos, 125.4);
});

await check("share with the band: it plays (also past 3 MiB) without the file hash; unshare: gone", async () => {
  const res = await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: big.id, shared: true, rev: big.rev } });
  assert.equal(res.status, 200, await res.clone().text());
  const cat = await catalogOf(band);
  const hm = hoermixOf(cat);
  assert.deepEqual(hm.map((x) => x.entry.id), [big.id], "only the shared variant");
  assert.equal(hm[0].entry.main.sha256, undefined);
  assert.equal(hm[0].entry.newest, true);
  const at = BIG.length - 5000;
  const r = await band.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: `bytes=${at}-` } });
  assert.equal(r.status, 206);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(BIG.subarray(at)));
  assert.equal((await band.req(`/api/mixing/audio/${small.main.id}`, { headers: { range: "bytes=0-1" } })).status, 404);
  const fb = await (await band.req(`/api/mixing/feedback?song=${songId}`)).json();
  assert.ok(fb.notes.every((x) => x.entryId !== small.id));
  const off = await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: big.id, shared: false } });
  assert.equal(off.status, 200);
  assert.equal((await band.req(`/api/mixing/audio/${big.main.id}`, { headers: { range: "bytes=0-1" } })).status, 404);
  assert.equal(hoermixOf(await catalogOf(band)).length, 0);
});

await check("share and note survive a new import; a removed file leaves and comes back under the same version", async () => {
  const cat0 = hoermixOf(await catalogOf(admin));
  const b0 = cat0.find((x) => x.entry.id === big.id).entry;
  assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: big.id, shared: true, rev: b0.rev } })).status, 200);
  await sync();
  assert.deepEqual(hoermixOf(await catalogOf(band)).map((x) => x.entry.id), [big.id]);
  // Remove the small file: gone after the next import, with a warning.
  const rm = await tool("remove", "--sha", sha(SMALL));
  assert.equal(rm.code, 0, rm.out);
  const s1 = await sync();
  assert.ok(s1.warnings.some((w) => /noch nicht geprüft/.test(w)), JSON.stringify(s1.warnings));
  assert.deepEqual(hoermixOf(await catalogOf(admin)).map((x) => x.entry.id), [big.id]);
  // Uploaded and published again: the same version id, so its notes stay.
  assert.equal((await tool("upload", "--plan", PLAN)).code, 0);
  assert.equal((await tool("publish", "--plan", PLAN)).code, 0);
  const back = hoermixOf(await catalogOf(admin));
  assert.deepEqual(back.map((x) => x.entry.id).sort(), [big.id, small.id].sort());
  const fb = await (await admin.req(`/api/mixing/feedback?song=${songId}`)).json();
  assert.ok(fb.notes.some((x) => x.id === noteId && x.entryId === big.id));
  // The band still has exactly the shared one.
  assert.deepEqual(hoermixOf(await catalogOf(band)).map((x) => x.entry.id), [big.id]);
});

console.log(results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall ok");
process.exit(failures ? 1 : 0);

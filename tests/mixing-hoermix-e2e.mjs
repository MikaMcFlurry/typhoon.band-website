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

/** Every output of the tool, checked at the end for names, paths and hashes. */
const outputs = [];
async function tool(...args) {
  let r;
  try {
    const x = await promisify(execFile)(process.execPath, ["tools/mixing-hoermix/hoermix.mjs", ...args, "--base", BASE, "--password-file", PWFILE], { maxBuffer: 4 << 20 });
    r = { code: 0, out: x.stdout + x.stderr };
  } catch (e) {
    r = { code: typeof e.code === "number" ? e.code : 1, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
  outputs.push(r.out);
  return r;
}

// ── Fixtures ──────────────────────────────────────────────────────────────
const DIR = join(WORK, "hoermix-export");
await mkdir(DIR, { recursive: true });
const BIG = silentMp3(9000, 0x5a5a); // 3.75 MB, past the 3 MiB part size
const SMALL = silentMp3(2600, 0x1234);
await writeFile(join(DIR, "Testlied-08b.mp3"), BIG);
await writeFile(join(DIR, "Testlied-08b-Ohne-Orgel.mp3"), SMALL);
const THIRD = silentMp3(1200, 0x4242);
await writeFile(join(DIR, "Zweitlied-Live-2.mp3"), THIRD);
const PWFILE = join(WORK, "hoermix-admin-pw.txt");
await writeFile(PWFILE, ADMIN_PW + "\n");
const PLAN = join(WORK, "hoermix-plan.json");
await writeFile(
  PLAN,
  JSON.stringify({
    root: DIR,
    sets: [
      {
        key: "01-08b", day: "29.12", code: "01", title: "Testlied", song: "testlied", join: null, take: null, version: "08b", newest: true, note: null,
        variants: [
          { key: "mit-orgel", label: "mit Orgel", file: "Testlied-08b.mp3" },
          { key: "ohne-orgel", label: "ohne Orgel", file: "Testlied-08b-Ohne-Orgel.mp3" },
        ],
      },
    ],
  }),
);

// The same set plus one more that is published only later. Its key, take and
// variant key are words the output must never show.
const PLAN2 = join(WORK, "hoermix-plan2.json");
{
  const p = JSON.parse(await (await import("node:fs/promises")).readFile(PLAN, "utf8"));
  p.sets.push({
    key: "02-geheimtake", day: "29.12", code: "02", title: "Zweitlied", song: "zweitlied", join: null, take: "Take Geheimprobe", version: "Live-2", newest: true, note: null,
    variants: [{ key: "geheim-mix", label: "mit Orgel", file: "Zweitlied-Live-2.mp3" }],
  });
  await writeFile(PLAN2, JSON.stringify(p));
}

// A new version to compare and a comparison of the same recording, published
// after the song order: two passages, each several versions one after another.
const NEW = silentMp3(1500, 0x0909);
const CMP_A = silentMp3(1400, 0x0a0a); // about 36 s
const CMP_B = silentMp3(1000, 0x0b0b);
await writeFile(join(DIR, "Testlied-09.mp3"), NEW);
await writeFile(join(DIR, "Testlied-Vergleich-Strophe.mp3"), CMP_A);
await writeFile(join(DIR, "Testlied-Vergleich-Blaeser.mp3"), CMP_B);
const PLAN3 = join(WORK, "hoermix-plan3.json");
{
  const p = JSON.parse(await (await import("node:fs/promises")).readFile(PLAN, "utf8"));
  const base = { day: "29.12", code: "01", title: "Testlied", song: "testlied", join: null, take: null };
  p.sets.push(
    { ...base, key: "01-09", version: "09", newest: false, candidate: true, note: "neuer Raum", variants: [{ key: "raum", label: "mit Raum", file: "Testlied-09.mp3" }] },
    {
      ...base,
      key: "01-vgl09",
      kind: "vergleich",
      version: "Vergleich-09",
      newest: false,
      note: "Reihenfolge: V1, 08b, 09, Assistenten",
      variants: [
        {
          key: "strophe",
          label: "ab 0:16 Strophe",
          file: "Testlied-Vergleich-Strophe.mp3",
          marks: [
            { at: 0, label: "V1" },
            { at: 9, label: "08b" },
            { at: 18, label: "09" },
            { at: 27, label: "Assistenten" },
          ],
        },
        { key: "blaeser", label: "ab 1:27 Bläser", file: "Testlied-Vergleich-Blaeser.mp3", marks: [{ at: 0, label: "V1" }, { at: 13, label: "09" }] },
      ],
    },
  );
  await writeFile(PLAN3, JSON.stringify(p));
}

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
  assert.equal((await admin.req(HM, { method: "POST", body: { action: "verify", sha256: sha("x"), size: 10, ticket: "../x" } })).status, 400);
  const unknown = await admin.req(HM, { method: "POST", body: { action: "verify", sha256: sha("x"), size: 10, ticket: `${"a".repeat(32)}-${Date.now() + 1000}` } });
  assert.equal(unknown.status, 422);
  assert.equal((await unknown.json()).reason, "ticket");
});

await check("tool: status and prepare (password never printed)", async () => {
  const s = await tool("status");
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /"store": "dir"/);
  assert.match(s.out, /"bucket": "private"/);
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

await check("tool upload: hashed, sent to a staging path with a one-use ticket, verified by the server; again: nothing sent", async () => {
  const u = await tool("upload", "--plan", PLAN);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, / 1\/2 S1\/V1 +\d+ B +verified\b/);
  assert.match(u.out, / 2\/2 S1\/V2 +\d+ B +verified\b/);
  assert.doesNotMatch(u.out, /token/i);
  const again = await tool("upload", "--plan", PLAN);
  assert.equal(again.code, 0, again.out);
  assert.equal((again.out.match(/verified-before/g) ?? []).length, 2, again.out);
  const v = await (await admin.req(HM, { method: "POST", body: { action: "verified" } })).json();
  assert.deepEqual(v.files.map((f) => f.sha256).sort(), [sha(BIG), sha(SMALL)].sort());
});

await check("local upload stand-in: staging path only, wrong token/type, reuse and a swapped file are refused; a ticket is checked once", async () => {
  const data = silentMp3(300, 0x777);
  const h = sha(data);
  const ticket = async () => (await admin.req(HM, { method: "POST", body: { action: "ticket", sha256: h, size: data.length } })).json();
  const verify = (t, of = h) => admin.req(HM, { method: "POST", body: { action: "verify", sha256: of, size: data.length, ...(t ? { ticket: t } : {}) } });
  const t = await ticket();
  assert.equal(t.state, "upload");
  assert.match(t.ticket, /^[0-9a-f]{32}-\d{13}$/);
  assert.equal(t.target.kind, "local");
  assert.equal(t.target.path, `/api/mixing/hoermix-upload/${t.ticket.slice(0, 32)}`, "a staging path, never the file's own place");
  const put = (target, token, body, type = "audio/mpeg") =>
    fetch(`${BASE}${target.path}?token=${encodeURIComponent(token)}`, { method: "PUT", headers: { "content-type": type }, body });
  assert.equal((await put(t.target, "x".repeat(32), data)).status, 403);
  assert.equal((await put(t.target, t.target.token, data, "text/plain")).status, 400);
  assert.equal((await fetch(`${BASE}/api/mixing/hoermix-upload/${h}?token=x`, { method: "PUT", headers: { "content-type": "audio/mpeg" }, body: data })).status, 400, "no upload to a file id");
  // Same size, other bytes: staged, but the server's own hash throws it out.
  const swapped = Buffer.from(data);
  swapped[1000] ^= 0xff;
  assert.equal((await put(t.target, t.target.token, swapped)).status, 200);
  assert.equal((await put(t.target, t.target.token, data)).status, 403, "token used up");
  const v = await verify(t.ticket);
  assert.equal(v.status, 422);
  assert.equal((await v.json()).reason, "hash");
  const again = await verify(t.ticket);
  assert.equal(again.status, 422);
  assert.equal((await again.json()).reason, "ticket", "a ticket is checked once");
  const direct = await verify(null);
  assert.equal(direct.status, 422);
  assert.equal((await direct.json()).reason, "missing", "nothing reached the file's place");
  // A ticket is bound to its file: the right bytes under another file's ticket do not count.
  const t2 = await ticket();
  assert.equal(t2.state, "upload", "the swapped file was deleted");
  assert.equal((await put(t2.target, t2.target.token, data)).status, 200);
  const other = await verify(t2.ticket, sha("another file"));
  assert.equal(other.status, 422);
  assert.equal((await other.json()).reason, "ticket");
  assert.equal((await (await verify(t2.ticket)).json()).reason, "ticket", "used up by the wrong check");
  // Nothing of it shows up anywhere.
  const verified = await (await admin.req(HM, { method: "POST", body: { action: "verified" } })).json();
  assert.ok(!verified.files.some((f) => f.sha256 === h));
  assert.equal((await ticket()).state, "upload");
});

await check("tool plan: where the sets go, nothing saved", async () => {
  const p = await tool("plan", "--plan", PLAN);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /plan: 200 saved=false sets=1/);
  assert.match(p.out, /  #1 29\.12 01 → song [0-9A-Z+]+ \(production\) 2\/2 verified/);
  await sync();
  assert.equal(hoermixOf(await catalogOf(admin)).length, 0);
});

let big = null;
let small = null;
let songId = "";
await check("tool publish: both variants in the admin view, newest first, earlier versions marked", async () => {
  const p = await tool("publish", "--plan", PLAN);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /publish: 200 saved=true sets=1/);
  assert.match(p.out, /sync: 200 added=\d+ complete=\S+ warnings=\d+/);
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

await check("tool check: download, seek and anonymous access for every published file; a planned file not published fails it", async () => {
  const c = await tool("check", "--plan", PLAN);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /check: 2 ok, 0 failed, 0 planned file\(s\) not in the catalog/);
  assert.match(c.out, /S1\/V1: download ok \(\d+ B\), seek ok, anonymous 401, bucket n\/a, shared no/);
  const more = await tool("check", "--plan", PLAN2);
  assert.equal(more.code, 1, more.out);
  assert.match(more.out, /check: 2 ok, 0 failed, 1 planned file\(s\) not in the catalog/);
  assert.match(more.out, /not published: S2\/V1/);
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
  // Publishing with a selected file not verified is refused; the list stays.
  const early = await tool("publish", "--plan", PLAN);
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, /not verified: S1\/V2/);
  assert.match(early.out, /publish refused/);
  assert.doesNotMatch(early.out, /saved=true/);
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

await check("publish merges: another set leaves the published one as it is", async () => {
  // The second set uploaded and published on its own: the first stays in the list.
  const u = await tool("upload", "--plan", PLAN2, "--only", "02-geheimtake");
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, / 1\/1 S2\/V1 +\d+ B +verified\b/, "labelled by its place in the whole plan");
  const p = await tool("publish", "--plan", PLAN2, "--only", "02-geheimtake");
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /publish: 200 saved=true sets=2/);
  assert.match(p.out, /  #\d 29\.12 02 \(take\) → song [0-9A-Z+]+ \(\w+\) 1\/1 verified/);
  const ids = hoermixOf(await catalogOf(admin)).map((x) => x.entry.id);
  assert.ok(ids.includes(big.id) && ids.includes(small.id) && ids.length === 3, JSON.stringify(ids));
  // --replace: the selected sets become the whole list.
  const r = await tool("publish", "--plan", PLAN, "--replace");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /publish: 200 saved=true sets=1/);
  assert.deepEqual(hoermixOf(await catalogOf(admin)).map((x) => x.entry.id).sort(), [big.id, small.id].sort());
});

// The song order: titles and which recordings belong together. Titles hold
// "Geheim", which the tool output must never show (checked at the end).
const ORDER = join(WORK, "lieder.json");
await writeFile(
  ORDER,
  JSON.stringify({
    songs: [
      { nr: "01", title: "Örnek Geheimtitel", recordings: [{ day: "29.12", part: null, sources: ["main:01", "prod:29.12:01", "hm:29.12:01"] }] },
      {
        nr: "02",
        title: "Geheimtitel Zwei",
        recordings: [
          { day: "30.12", part: null, sources: ["prod:30.12:03"] },
          { day: "29.12", part: "Take A", sources: ["main:02/A"] },
          { day: "29.12", part: "Take B", sources: ["main:02/B"] },
        ],
      },
      { nr: "03", title: "Geheimtitel Drei", recordings: [{ day: "31.12", part: null, sources: ["hm:31.12:40"] }] },
    ],
  }),
);
await check("song order: admin only; checked, saved and cleared; same versions, notes and shares under the song's title", async () => {
  const L = "/api/mixing/admin/lieder";
  assert.equal((await anon.req(L)).status, 401);
  assert.equal((await band.req(L)).status, 403);
  assert.equal((await band.req(L, { method: "POST", body: { clear: true } })).status, 403);
  assert.equal((await admin.req(L, { method: "POST", body: { clear: true }, headers: { "x-mix": "0" } })).status, 403);
  const badSrc = await admin.req(L, { method: "POST", body: { songs: [{ nr: "01", title: "X", recordings: [{ day: "29.12", sources: ["drive:abc"] }] }] } });
  assert.equal(badSrc.status, 400);
  assert.match((await badSrc.json()).error, /Quelle ungültig/);
  const before = await catalogOf(admin);
  const ids = (cat) => entriesOf(cat).map((x) => x.entry.id).sort();

  const c = await tool("order", "--order", ORDER, "--check");
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /order: 200 saved=false/);
  assert.match(c.out, /  01 · 29\.12\.: main\(\d+\) production\(\d+\) hoermix\(2\)/);
  assert.match(c.out, /  02 · 29\.12\. · Take A: main\(\d+\)\n  02 · 29\.12\. · Take B: main\(\d+\)\n  02 · 30\.12\.: production\(\d+\)/, "by day, though listed last");
  assert.match(c.out, /  unassigned: 2 stored song\(s\), 2 take\(s\)/);
  assert.match(c.out, /  sources without a take: hm:31\.12:40/);
  assert.ok(!(await catalogOf(admin)).songs.some((s) => s.ordered), "a check saves nothing");

  const s = await tool("order", "--order", ORDER);
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /order: 200 saved=true/);
  // Unclear actions are refused before anything changes: a check never
  // stores or clears (the order is still there below).
  // A misspelt field ("chek") refuses the whole request, also next to a valid list.
  const valid = [{ nr: "01", title: "X", recordings: [{ day: null, sources: ["main:01"] }] }];
  for (const body of [{ check: true, clear: true }, { clear: true, songs: [] }, { check: "ja", songs: [] }, { clear: "ja" }, { chek: true, songs: valid }, { clear: true, chek: true }]) {
    const r = await admin.req(L, { method: "POST", body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match((await r.json()).error, /Aktion ungültig/);
  }
  const mixed = await admin.req(L, {
    method: "POST",
    body: { check: true, songs: [{ nr: "01", title: "X", recordings: [{ day: "29.12", sources: ["prod:29.12:01", "hm:30.12:01"] }] }] },
  });
  assert.equal(mixed.status, 400);
  assert.match((await mixed.json()).error, /Tag passt nicht zu hm:30\.12:01/);
  const g = await tool("order");
  assert.equal(g.code, 0, g.out);
  assert.match(g.out, /  01 · 29\.12\.: main/);

  const cat = await catalogOf(admin);
  assert.deepEqual(ids(cat), ids(before), "every version once, none lost");
  assert.deepEqual(
    cat.songs.map((x) => [x.code, x.title, !!x.ordered, !!x.unassigned]).slice(0, 2),
    [
      ["01", "Örnek Geheimtitel", true, false],
      ["02", "Geheimtitel Zwei", true, false],
    ],
  );
  assert.deepEqual(
    cat.songs.filter((x) => x.unassigned).map((x) => x.code),
    ["02", "03"],
  );
  const s01 = cat.songs[0];
  assert.notEqual(s01.id, songId, "a song of the order has an id of its own");
  assert.ok(s01.takes.every((t) => t.rec?.label === "29.12." && t.songId === songId), "its takes still name their stored song");
  assert.deepEqual(
    s01.takes.map((t) => t.kind ?? "main"),
    ["main", "production", "hoermix"],
    "earlier versions first, the Hörmix last",
  );
  assert.deepEqual(
    cat.songs[1].takes.map((t) => t.rec.label),
    ["29.12. · Take A", "29.12. · Take B", "30.12."],
  );
  assert.equal(new Set(cat.songs[1].takes.map((t) => t.songId)).size, 2, "song 02 gathers two stored songs");
  // Notes: read from the stored songs, the old note still there.
  const stored = [...new Set(cat.songs[1].takes.map((t) => t.songId))];
  assert.equal((await admin.req(`/api/mixing/feedback?song=${stored.join(",")}`)).status, 200);
  const fb = await (await admin.req(`/api/mixing/feedback?song=${songId},${songId}`)).json();
  assert.ok(fb.notes.some((x) => x.id === noteId && x.entryId === big.id));
  assert.equal((await admin.req(`/api/mixing/feedback?song=${s01.id}`)).status, 404, "no notes kept under the order's id");
  assert.equal((await admin.req(`/api/mixing/feedback?song=${Array(17).fill(songId).map((x, i) => x.slice(0, 20) + String(i).padStart(2, "0")).join(",")}`)).status, 400);
  // Band: the shared Hörmix only, under the song's title.
  const bcat = await catalogOf(band);
  assert.deepEqual(hoermixOf(bcat).map((x) => x.entry.id), [big.id]);
  const home = hoermixOf(bcat)[0].song;
  assert.equal(home.title, "Örnek Geheimtitel");
  assert.equal(home.ordered, true);
  assert.ok(!entriesOf(bcat).some((x) => x.entry.id === small.id));
  const bfb = await band.req(`/api/mixing/feedback?song=${[...new Set(home.takes.map((t) => t.songId))].join(",")}`);
  assert.equal(bfb.status, 200);
  assert.ok((await bfb.json()).notes.every((x) => x.entryId !== small.id));
  // Cleared: the view as before; saved again for the browser check.
  const off = await admin.req(L, { method: "POST", body: { clear: true } });
  assert.equal(off.status, 200);
  const plain = await catalogOf(admin);
  assert.ok(!plain.songs.some((x) => x.ordered || x.unassigned));
  assert.deepEqual(plain.songs.map((x) => x.id), before.songs.map((x) => x.id));
  assert.equal((await tool("order", "--order", ORDER)).code, 0);
  const bad = await tool("order", "--order", join(WORK, "Geheimordner", "lieder.json"));
  assert.equal(bad.code, 1);
  assert.match(bad.out, /hoermix: order file unreadable or not valid JSON/);
});

await check("a new version to compare and a comparison: after the current Hörmix, with jump marks; shares and notes as they were", async () => {
  const only = ["--only", "01-09,01-vgl09"];
  const u = await tool("upload", "--plan", PLAN3, ...only);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, / 3\/3 S3\/V2 +\d+ B +verified\b/);
  const p = await tool("publish", "--plan", PLAN3, ...only);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /publish: 200 saved=true sets=3/);
  const cat = await catalogOf(admin);
  const s01 = cat.songs[0];
  assert.deepEqual(
    s01.takes.map((t) => t.kind ?? "main"),
    ["main", "production", "hoermix", "hoermix", "hoermix"],
  );
  const [cur, neu, vgl] = s01.takes.filter((t) => t.kind === "hoermix");
  assert.ok(cur.entries.some((e) => e.id === big.id && e.newest === true), "the current Hörmix stays the current one");
  assert.ok(neu.entries.length === 1 && neu.entries.every((e) => e.candidate === true && !e.newest && !e.superseded));
  assert.deepEqual(
    vgl.entries.map((e) => [e.kind, e.code, e.marks.map((m) => m.at).join("/")]),
    [
      ["comparison", "ab 0:16 Strophe", "0/9/18/27"],
      ["comparison", "ab 1:27 Bläser", "0/13"],
    ],
  );
  const cmp = vgl.entries[0];
  assert.equal(cmp.mix, "MP3 · gleich laut · nicht gemastert");
  assert.equal(cmp.main.sha256, sha(CMP_A));
  assert.equal(cmp.superseded, undefined);
  // The band: still exactly the shared one.
  const bcat = await catalogOf(band);
  assert.deepEqual(hoermixOf(bcat).map((x) => x.entry.id), [big.id]);
  assert.ok(!entriesOf(bcat).some((x) => x.entry.id === cmp.id || x.entry.id === neu.entries[0].id));
  assert.equal((await band.req(`/api/mixing/audio/${cmp.main.id}`, { headers: { range: "bytes=0-1" } })).status, 404);
  // A note on the comparison; accepted, the export says which version was playing.
  const r = await admin.req("/api/mixing/feedback", { method: "POST", body: { entryId: cmp.id, kind: "note", text: "Raum zu groß", pos: 19.5 } });
  assert.equal(r.status, 201, await r.clone().text());
  const nid = (await r.json()).id;
  const st = await admin.req("/api/mixing/admin/notes", { method: "POST", body: { songId, noteId: nid, status: "akzeptiert" } });
  assert.equal(st.status, 200, await st.clone().text());
  const csv = await (await admin.req("/api/mixing/admin/export?format=csv")).text();
  assert.match(csv, /"0:19 · 09"/);
  // The old note is still on the current Hörmix.
  const fb = await (await admin.req(`/api/mixing/feedback?song=${songId}`)).json();
  assert.ok(fb.notes.some((x) => x.id === noteId && x.entryId === big.id));
  // Download, seek and anonymous access for the new files too.
  const c = await tool("check", "--plan", PLAN3, ...only);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /check: 3 ok, 0 failed, 0 planned file\(s\) not in the catalog/);
});

await check("tool errors name no path or file: missing file, bad plan, wrong key", async () => {
  const gone = join(WORK, "hoermix-gone-plan.json");
  await writeFile(gone, JSON.stringify({ root: join(DIR, "Geheimordner"), sets: [{ key: "05-live2", variants: [{ key: "mit-orgel", label: "mit Orgel", file: "Geheimlied.mp3" }] }] }));
  const a = await tool("upload", "--plan", gone);
  assert.equal(a.code, 1);
  assert.match(a.out, /hoermix: S1\/V1: file unreadable/);
  const broken = join(WORK, "hoermix-broken-plan.json");
  await writeFile(broken, '{"root": "Geheimordner", "sets": [ Geheimlied');
  const b = await tool("plan", "--plan", broken);
  assert.equal(b.code, 1);
  assert.match(b.out, /hoermix: plan file is not valid JSON/);
  const named = join(WORK, "hoermix-named-plan.json");
  await writeFile(named, JSON.stringify({ root: DIR, sets: [{ key: "geheimlied-live2", variants: [] }] }));
  const c = await tool("upload", "--plan", named);
  assert.equal(c.code, 1);
  assert.match(c.out, /key must be number and version only/);
  const d = await tool("upload", "--plan", join(WORK, "Geheimordner", "nicht-da.json"));
  assert.equal(d.code, 1);
  assert.match(d.out, /hoermix: plan file unreadable/);
  const e = await tool("plan", "--plan", PLAN, "--only", "07-geheim");
  assert.equal(e.code, 1);
  assert.match(e.out, /hoermix: plan: a set given with --only is not in the plan/);
});

await check("tool output never names a title, a file, a path, a hash, a ticket or the password", async () => {
  const all = outputs.join("\n");
  assert.ok(outputs.length >= 15, String(outputs.length));
  for (const secret of ["Testlied", "Zweitlied", "Geheim", "geheim", "08b", "Live-2", "live2", "orgel", ".mp3", "Orgel.", DIR, WORK, ADMIN_PW, sha(BIG).slice(0, 8), sha(SMALL).slice(0, 8), sha(THIRD).slice(0, 8)]) {
    assert.ok(!all.includes(secret), `output contains ${secret === ADMIN_PW ? "the password" : JSON.stringify(secret)}`);
  }
  assert.doesNotMatch(all, /token|[0-9a-f]{32}-\d{13}/i);
  assert.doesNotMatch(all, /[A-Za-z]:\\|\/Users\//);
});

console.log(results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall ok");
process.exit(failures ? 1 : 0);

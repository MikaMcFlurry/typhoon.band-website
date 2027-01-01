// End-to-end access test for /mixing against a running LOCAL server
// (placeholder audio, FileStore). Two sessions (admin + band) plus an
// anonymous client. Never point this at production.
//
//   MIXING_E2E_BASE=http://localhost:3100 MIXING_E2E_TOKEN=<setup token> \
//   node tests/mixing-e2e.mjs phase1      # fresh store
//   (restart the server)
//   node tests/mixing-e2e.mjs phase2      # persistence after restart
//
// Test passwords below are local-only fixtures.
import assert from "node:assert/strict";

const BASE = process.env.MIXING_E2E_BASE ?? "http://localhost:3100";
const TOKEN = process.env.MIXING_E2E_TOKEN ?? "";
const ADMIN_PW = "local-Admin-Fixture-2468-abc";
const BAND_PW = "local-Band-Fixture-1357";
const phase = process.argv[2] ?? "phase1";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw Error("Only for local servers");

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

function client(label) {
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
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [pair] = c.split(";");
      const [name, value] = pair.split("=");
      if (name === "tymix" || name === "__Host-tymix") cookie = value ? `${name}=${value}` : "";
    }
    return res;
  }
  return { label, req, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

const anon = client("anon");
const admin = client("admin");
const band = client("band");
const json = async (res) => res.json();

async function login(c, role, password, name) {
  const res = await c.req("/api/mixing/session", { method: "POST", body: { role, password, name } });
  assert.equal(res.status, 200, `${role} login`);
  assert.ok(c.cookie, "cookie set");
}

async function adminCatalog() {
  const res = await admin.req("/api/mixing/catalog");
  assert.equal(res.status, 200);
  return json(res);
}
function entries(cat) {
  return cat.songs.flatMap((s) => s.takes.flatMap((t) => t.entries.map((e) => ({ song: s, take: t, entry: e }))));
}

if (phase === "phase1") {
  await check("setup refused without / with wrong token", async () => {
    assert.equal((await anon.req("/api/mixing/setup", { method: "POST", body: {}, raw: true, headers: { "content-type": "application/json" } })).status, 403);
    assert.equal((await anon.req("/api/mixing/setup", { method: "POST", raw: true, body: { adminPassword: ADMIN_PW, bandPassword: BAND_PW }, headers: { authorization: "Bearer " + "0".repeat(64), "content-type": "application/json" } })).status, 403);
  });
  await check("setup with token (create once)", async () => {
    const res = await anon.req("/api/mixing/setup", { method: "POST", raw: true, body: { adminPassword: ADMIN_PW, bandPassword: BAND_PW }, headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" } });
    assert.equal(res.status, 201, await res.text());
    const again = await anon.req("/api/mixing/setup", { method: "POST", raw: true, body: { adminPassword: "x-Other-Admin-Pass-999999", bandPassword: "x-Other-Band-777777" }, headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" } });
    assert.equal(again.status, 409);
  });

  await check("anonymous: page shows only the login, APIs and audio denied", async () => {
    const page = await anon.req("/mixing");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.match(page.headers.get("cache-control") ?? "", /no-store/);
    const html = await page.text();
    assert.match(html, /Band-Passwort|Anmelden/);
    assert.doesNotMatch(html, /Testblock|Platzhalter, kein echtes Audio/);
    for (const p of ["/api/mixing/catalog", "/api/mixing/audio/AAAAAAAAAAAAAAAAAAAAAA", "/api/mixing/info/AAAAAAAAAAAAAAAAAAAAAA", "/api/mixing/feedback?song=AAAAAAAAAAAAAAAAAAAAAA", "/api/mixing/admin/notes", "/api/mixing/admin/export", "/api/mixing/admin/access"]) {
      const res = await anon.req(p);
      assert.equal(res.status, 401, p);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/, p);
    }
    assert.equal((await anon.req("/api/mixing/admin/share", { method: "POST", body: { revokeAll: true } })).status, 401);
  });

  await check("login: CSRF guards, wrong password, invalid name", async () => {
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "Jo", password: BAND_PW }, headers: { "x-mix": "0" } })).status, 403);
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "Jo", password: BAND_PW }, headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "Jo", password: BAND_PW }, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "<b>x</b>", password: BAND_PW } })).status, 400);
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "admin", password: BAND_PW } })).status, 401, "band password is not admin");
    assert.equal((await anon.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "Jo", password: ADMIN_PW } })).status, 401, "admin password is not band");
  });

  await login(admin, "admin", ADMIN_PW);
  await login(band, "band", BAND_PW, "Jonas Test");

  await check("admin import: all versions in admin view, all hidden", async () => {
    const sync = await admin.req("/api/mixing/admin/sync", { method: "POST", body: {} });
    assert.equal(sync.status, 200, await sync.clone().text());
    const cat = await adminCatalog();
    assert.equal(cat.role, "admin");
    assert.equal(cat.songs.length, 3);
    assert.ok(entries(cat).every((x) => x.entry.shared === false), "nothing shared after import");
  });

  const cat = await adminCatalog();
  const v01 = entries(cat).find((x) => x.song.code === "01" && x.entry.code === "V01");
  const v02 = entries(cat).find((x) => x.song.code === "01" && x.entry.code === "V02");
  const songId = v01.song.id;

  await check("band: hidden mixes are neither listed nor playable; admin routes forbidden", async () => {
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.equal(bc.role, "band");
    assert.deepEqual(bc.songs, []);
    assert.equal(bc.warnings, undefined);
    assert.equal((await band.req(`/api/mixing/audio/${v01.entry.main.id}`, { headers: { range: "bytes=0-1023" } })).status, 404);
    assert.equal((await band.req(`/api/mixing/audio/${v01.entry.compare.id}`)).status, 404);
    assert.equal((await band.req(`/api/mixing/info/${v01.entry.id}`)).status, 404);
    assert.equal((await band.req(`/api/mixing/feedback?song=${songId}`)).status, 404);
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: v01.entry.id, kind: "note", text: "versteckt" } })).status, 404);
    for (const [p, body] of [
      ["/api/mixing/admin/share", { entryId: v01.entry.id, shared: true }],
      ["/api/mixing/admin/share", { revokeAll: true }],
      ["/api/mixing/admin/sync", {}],
      ["/api/mixing/admin/notes", { songId, noteId: "x", status: "akzeptiert" }],
      ["/api/mixing/admin/song", { songId, title: "x" }],
      ["/api/mixing/admin/access", { action: "end-band-sessions" }],
    ]) {
      assert.equal((await band.req(p, { method: "POST", body })).status, 403, p);
    }
    for (const p of ["/api/mixing/admin/notes", "/api/mixing/admin/export?format=csv", "/api/mixing/admin/access"]) {
      assert.equal((await band.req(p)).status, 403, p);
    }
  });

  await check("a share must name the reviewed contents (rev)", async () => {
    assert.match(v01.entry.rev ?? "", /^[0-9a-f]{32}$/, "admin view carries the content fingerprint");
    for (const body of [{ entryId: v01.entry.id, shared: true }, { entryId: v01.entry.id, shared: true, rev: "0".repeat(32) }]) {
      assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body })).status, 409, JSON.stringify(body));
    }
    assert.deepEqual((await json(await band.req("/api/mixing/catalog"))).songs, [], "still hidden");
  });

  await check("admin shares V01: band sees exactly V01 and can stream ranges", async () => {
    const res = await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v01.entry.id, shared: true, rev: v01.entry.rev } });
    assert.equal(res.status, 200);
    const bc = await json(await band.req("/api/mixing/catalog"));
    const be = entries(bc);
    assert.deepEqual(be.map((x) => x.entry.id), [v01.entry.id]);
    assert.equal(be[0].entry.shared, undefined, "band gets no share flags");
    assert.equal(be[0].entry.rev, undefined, "band gets no fingerprints");
    const a = await band.req(`/api/mixing/audio/${v01.entry.compare.id}`, { headers: { range: "bytes=0-1023" } });
    assert.equal(a.status, 206);
    assert.match(a.headers.get("content-range") ?? "", /^bytes 0-1023\/\d+$/);
    assert.equal((await a.arrayBuffer()).byteLength, 1024);
    assert.match(a.headers.get("cache-control") ?? "", /no-store/);
    assert.match(a.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.equal(a.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.doesNotMatch(a.headers.get("content-disposition") ?? "", /attachment/);
    const seek = await band.req(`/api/mixing/audio/${v01.entry.main.id}`, { headers: { range: "bytes=500000-" } });
    assert.equal(seek.status, 206);
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(seek.headers.get("content-range") ?? "");
    assert.ok(m && Number(m[1]) === 500000 && Number(m[2]) === Number(m[3]) - 1, "seek to the end");
    await seek.arrayBuffer();
    const bad = await band.req(`/api/mixing/audio/${v01.entry.main.id}`, { headers: { range: "bytes=99999999-" } });
    assert.equal(bad.status, 416);
    assert.equal((await band.req(`/api/mixing/audio/${v02.entry.main.id}`, { headers: { range: "bytes=0-1" } })).status, 404, "V02 still hidden");
    const info = await json(await band.req(`/api/mixing/info/${v01.entry.id}`));
    assert.doesNotMatch(info.text, /\.txt|\.json|\.mp3/i, "info carries no source file names");
  });

  let noteId = "";
  await check("band feedback on the shared version; no status visible", async () => {
    const r1 = await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: v01.entry.id, kind: "note", text: "=Gesang bei 0:12 zu leise", pos: 12.3, cat: "Gesang", mode: "matched" } });
    assert.equal(r1.status, 201);
    noteId = (await r1.json()).id;
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: v01.entry.id, kind: "rating", value: 4 } })).status, 201);
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: v01.entry.id, kind: "rating", value: 9 } })).status, 400);
    const fb = await json(await band.req(`/api/mixing/feedback?song=${songId}`));
    assert.equal(fb.notes.length, 1);
    assert.equal(fb.notes[0].by, "Jonas Test");
    assert.equal(fb.notes[0].status, undefined);
    assert.equal(fb.ratings[v01.entry.id].mine, 4);
  });

  await check("admin accepts the note; export holds only accepted notes", async () => {
    await admin.req("/api/mixing/feedback", { method: "POST", body: { entryId: v02.entry.id, kind: "note", text: "Nur intern, nicht akzeptiert" } });
    const st = await admin.req("/api/mixing/admin/notes", { method: "POST", body: { songId, noteId, status: "akzeptiert" } });
    assert.equal(st.status, 200);
    const all = await json(await admin.req("/api/mixing/admin/notes"));
    assert.equal(all.notes.length, 2);
    const md = await (await admin.req("/api/mixing/admin/export?format=md")).text();
    assert.match(md, /=Gesang bei 0:12 zu leise/);
    assert.match(md, /0:12/);
    assert.doesNotMatch(md, /Nur intern/);
    const csvRes = await admin.req("/api/mixing/admin/export?format=csv");
    assert.match(csvRes.headers.get("content-disposition") ?? "", /attachment/);
    assert.match(await csvRes.text(), /"'=Gesang/);
    const fb = await json(await band.req(`/api/mixing/feedback?song=${songId}`));
    assert.equal(fb.notes.length, 1, "band does not see notes on hidden V02");
  });

  await check("revoking V01 blocks the band immediately (list, audio, info, feedback)", async () => {
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v01.entry.id, shared: false } })).status, 200);
    assert.deepEqual((await json(await band.req("/api/mixing/catalog"))).songs, []);
    assert.equal((await band.req(`/api/mixing/audio/${v01.entry.compare.id}`, { headers: { range: "bytes=1024-2047" } })).status, 404);
    assert.equal((await band.req(`/api/mixing/info/${v01.entry.id}`)).status, 404);
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: v01.entry.id, kind: "rating", value: 2 } })).status, 404);
  });

  await check("leave V02 shared for the restart check", async () => {
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v02.entry.id, shared: true, rev: v02.entry.rev } })).status, 200);
  });

  await check("Mika's own notes and ratings stay admin-only on a shared version", async () => {
    assert.equal((await admin.req("/api/mixing/feedback", { method: "POST", body: { entryId: v02.entry.id, kind: "rating", value: 1 } })).status, 201);
    const fb = await json(await band.req(`/api/mixing/feedback?song=${songId}`));
    assert.ok(!fb.notes.some((n) => /Nur intern/.test(n.text) || n.byRole === "admin"), "band sees no admin note");
    assert.equal(fb.ratings[v02.entry.id], undefined, "band sees no admin rating");
    const fa = await json(await admin.req(`/api/mixing/feedback?song=${songId}`));
    assert.ok(fa.notes.some((n) => /Nur intern/.test(n.text)));
    assert.equal(fa.ratings[v02.entry.id].mine, 1);
  });

  await check("production folder: admin only, validated, the id is never echoed", async () => {
    const P = "/api/mixing/admin/production";
    assert.equal((await anon.req(P)).status, 401);
    assert.equal((await band.req(P)).status, 403);
    assert.equal((await band.req(P, { method: "POST", body: { folder: "ph-produktion", archiveDate: "29.12" } })).status, 403);
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "ph-produktion" }, headers: { "x-mix": "0" } })).status, 403, "CSRF header");
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "ph-produktion" }, headers: { origin: "https://evil.example" } })).status, 403, "origin");
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "../etc" } })).status, 400);
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "ph-produktion", archiveDate: "31.13" } })).status, 400);
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "ph-unbekannt-0" } })).status, 422);
    assert.equal((await admin.req(P, { method: "POST", body: { folder: "ph-produktion", archiveDate: 2912 } })).status, 400, "date must be text");
    const res = await admin.req(P, { method: "POST", body: { folder: "https://drive.google.com/drive/folders/ph-produktion?usp=sharing", archiveDate: "29.12." } });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.doesNotMatch(text, /ph-produktion/);
    assert.deepEqual(JSON.parse(text), { ok: true, configured: true, archiveDate: "29.12" });
    const got = await (await admin.req(P)).text();
    assert.doesNotMatch(got, /ph-produktion/);
    assert.deepEqual(JSON.parse(got), { configured: true, archiveDate: "29.12" });
  });

  let prodEntry = null;
  await check("production import: admin sees and plays the new group; band sees nothing new; earlier versions and ratings kept", async () => {
    const before = await adminCatalog();
    const fbBefore = await json(await admin.req(`/api/mixing/feedback?song=${songId}`));
    const sync = await admin.req("/api/mixing/admin/sync", { method: "POST", body: {} });
    const sj = await json(sync);
    assert.equal(sync.status, 200, JSON.stringify(sj));
    assert.equal(sj.added, 5);
    assert.equal(sj.changed, 0, "no earlier share changed");
    const after = await adminCatalog();
    const old = (c) => entries(c).filter((x) => x.take.kind !== "production").map((x) => [x.song.id, x.entry.id, x.entry.rev, x.entry.shared]);
    assert.deepEqual(old(after), old(before), "earlier versions, fingerprints and shares unchanged");
    assert.deepEqual((await json(await admin.req(`/api/mixing/feedback?song=${songId}`))).ratings, fbBefore.ratings, "ratings unchanged");
    const s1 = after.songs.find((s) => s.id === songId);
    assert.equal(s1.takes[0].kind, "production");
    assert.deepEqual(s1.takes[0].entries.map((e) => e.code), ["V1 Originalorgel", "V1 ohne Orgel", "V1 neue Orgel", "Hörvergleich"]);
    prodEntry = s1.takes[0].entries[0];
    assert.equal(prodEntry.kind, "production");
    assert.equal(prodEntry.shared, false);
    assert.equal(prodEntry.mix, "Hörmix (MP3)");
    assert.equal(after.songs.length, 4);
    assert.ok(after.songs.some((s) => s.folderLabel === "Zweites Testlied (Platzhalter) · Aufnahme 30.12."));
    assert.ok(after.warnings.some((w) => /unvollständige Fassung/.test(w)));
    assert.doesNotMatch(JSON.stringify(after), /ph-p|\.wav|Premaster/);
    const a = await admin.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-1023" } });
    assert.equal(a.status, 206);
    await a.arrayBuffer();
    const c = await admin.req(`/api/mixing/audio/${prodEntry.compare.id}`, { headers: { range: "bytes=0-99" } });
    assert.equal(c.status, 206);
    await c.arrayBuffer();
    const info = await json(await admin.req(`/api/mixing/info/${prodEntry.id}`));
    assert.match(info.text, /Produktionsmix V1/);
    assert.match(info.text, /Änderungsbericht/);
    assert.doesNotMatch(info.text, /\.txt|example\.invalid/);
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id), [v02.entry.id], "band: still only V02");
    assert.equal((await band.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-99" } })).status, 404);
    assert.equal((await band.req(`/api/mixing/info/${prodEntry.id}`)).status, 404);
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: prodEntry.id, kind: "rating", value: 5 } })).status, 404);
  });

  await check("production: sharing one variant shows exactly it; revoking hides it again", async () => {
    assert.ok(prodEntry, "production entry");
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: prodEntry.id, shared: true, rev: prodEntry.rev } })).status, 200);
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id).sort(), [v02.entry.id, prodEntry.id].sort());
    const t = bc.songs[0].takes.find((x) => x.kind === "production");
    assert.deepEqual(t.entries.map((e) => e.code), ["V1 Originalorgel"]);
    const a = await band.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-99" } });
    assert.equal(a.status, 206);
    await a.arrayBuffer();
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: prodEntry.id, kind: "rating", value: 5 } })).status, 201);
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: prodEntry.id, shared: false } })).status, 200);
    assert.deepEqual(entries(await json(await band.req("/api/mixing/catalog"))).map((x) => x.entry.id), [v02.entry.id]);
    assert.equal((await band.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-99" } })).status, 404);
    const fa = await json(await admin.req(`/api/mixing/feedback?song=${songId}`));
    assert.equal(fa.ratings[prodEntry.id]?.count, 1, "the rating stays after the revoke");
  });

  await check("logout ends the server session", async () => {
    const c = client("tmp");
    await login(c, "band", BAND_PW, "Temp");
    const old = c.cookie;
    assert.equal((await c.req("/api/mixing/session", { method: "DELETE", body: {} })).status, 200);
    c.cookie = old;
    assert.equal((await c.req("/api/mixing/catalog")).status, 401);
  });

  await check("login rate limit (per IP)", async () => {
    const c = client("rl");
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await c.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "RL", password: "wrong-wrong-wrong" }, headers: { "x-real-ip": "203.0.113.77" } })).status;
    }
    assert.equal(last, 429);
    const other = await c.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "RL", password: BAND_PW }, headers: { "x-real-ip": "203.0.113.78" } });
    assert.equal(other.status, 200);
  });

  await check("login rate limit holds for parallel guesses", async () => {
    const c = client("rlp");
    const statuses = await Promise.all(
      Array.from({ length: 40 }, () =>
        c.req("/api/mixing/session", { method: "POST", body: { role: "band", name: "RL", password: "wrong-wrong-wrong" }, headers: { "x-real-ip": "203.0.113.90" } }).then((r) => r.status),
      ),
    );
    const checked = statuses.filter((s) => s === 401).length;
    assert.ok(checked <= 10, `password checked ${checked} times`);
    assert.equal(statuses.filter((s) => s !== 401 && s !== 429).length, 0, statuses.join(","));
  });

  // Persist session cookies for phase 2.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.MIXING_E2E_STATE ?? ".mixing-data/e2e-state.json", JSON.stringify({ admin: admin.cookie, band: band.cookie, v01: v01.entry.id, v02: v02.entry.id, v02file: v02.entry.main.id }));
} else {
  const { readFileSync } = await import("node:fs");
  const state = JSON.parse(readFileSync(process.env.MIXING_E2E_STATE ?? ".mixing-data/e2e-state.json", "utf8"));
  admin.cookie = state.admin;
  band.cookie = state.band;
  await check("after restart: sessions, shares and feedback persisted", async () => {
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id), [state.v02]);
    assert.equal((await band.req(`/api/mixing/audio/${state.v02file}`, { headers: { range: "bytes=0-99" } })).status, 206);
    const notes = await json(await admin.req("/api/mixing/admin/notes"));
    assert.equal(notes.notes.find((n) => n.status === "akzeptiert")?.text, "=Gesang bei 0:12 zu leise");
  });
  await check("after restart: revoke-all hides everything again", async () => {
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { revokeAll: true } })).status, 200);
    assert.deepEqual((await json(await band.req("/api/mixing/catalog"))).songs, []);
    assert.equal((await band.req(`/api/mixing/audio/${state.v02file}`, { headers: { range: "bytes=0-99" } })).status, 404);
  });
  await check("band password change ends band sessions", async () => {
    const res = await admin.req("/api/mixing/admin/access", { method: "POST", body: { action: "band-password", password: "local-Band-Fixture-NEW-24", current: ADMIN_PW } });
    assert.equal(res.status, 200);
    assert.equal((await band.req("/api/mixing/catalog")).status, 401);
    const wrongCurrent = await admin.req("/api/mixing/admin/access", { method: "POST", body: { action: "band-password", password: "local-Band-Fixture-NEW-25", current: "nope" } });
    assert.equal(wrongCurrent.status, 403);
  });
}

console.log(results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

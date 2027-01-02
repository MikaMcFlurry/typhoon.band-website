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
  await login(band, "band", BAND_PW, "Band Test");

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
    assert.equal(fb.notes[0].by, "Band Test");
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

  // The placeholder source serves the ids in this file as replaced in the
  // folder after the import (same name and size, new Last-Modified).
  const REPLACED = process.env.MIXING_E2E_REPLACED ?? "";
  const { writeFileSync: writeReplaced } = await import("node:fs");
  const replace = (ids) => writeReplaced(REPLACED, JSON.stringify(ids));

  await check("a file replaced in the folder after the import is refused until read in again", async () => {
    assert.ok(REPLACED, "MIXING_E2E_REPLACED not set (the server needs MIXING_PLACEHOLDER_REPLACED)");
    // V01 was shared and listened to before, so its files are bound.
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v01.entry.id, shared: true, rev: v01.entry.rev } })).status, 200);
    const get = (c) => c.req(`/api/mixing/audio/${v01.entry.compare.id}`, { headers: { range: "bytes=0-1023" } });
    const before = await get(band);
    assert.equal(before.status, 206);
    const tag = before.headers.get("x-mix-file");
    assert.match(tag ?? "", /^[0-9a-f]{16}$/, "file tag header");
    await before.arrayBuffer();
    replace(["ph-s1-v01-c"]);
    try {
      assert.equal((await get(band)).status, 409, "band");
      assert.equal((await get(admin)).status, 409, "admin");
      assert.equal((await band.req(`/api/mixing/audio/${v01.entry.compare.id}`, { headers: { range: "bytes=4096-" } })).status, 409, "also later ranges");
      // Sharing again binds nothing new: the replaced file blocks the share.
      const again = await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v01.entry.id, shared: true, rev: v01.entry.rev } });
      assert.equal(again.status, 409, "share refused while a file is replaced");
      assert.match((await again.json()).error ?? "", /ersetzt/);
    } finally {
      replace([]);
    }
    const after = await get(band);
    assert.equal(after.status, 206, "the original file plays again");
    assert.equal(after.headers.get("x-mix-file"), tag);
    await after.arrayBuffer();
    // V02: listened to by the admin, replaced, then shared -> refused.
    const v02get = await admin.req(`/api/mixing/audio/${v02.entry.main.id}`, { headers: { range: "bytes=0-1023" } });
    assert.equal(v02get.status, 206);
    await v02get.arrayBuffer();
    replace(["ph-s1-v02-m"]);
    try {
      assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v02.entry.id, shared: true, rev: v02.entry.rev } })).status, 409);
      assert.ok(!entries(await json(await band.req("/api/mixing/catalog"))).some((x) => x.entry.id === v02.entry.id), "V02 stays hidden");
    } finally {
      replace([]);
    }
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v01.entry.id, shared: false } })).status, 200);
  });

  // A share stored before source bindings existed (no `bound` mark) is no
  // approval: nothing the admin does without sharing again (listening binds
  // the file as it is now) may reach the band under it.
  await check("a share from before source bindings is not valid until shared again", async () => {
    const STORE = process.env.MIXING_E2E_STORE ?? "";
    assert.ok(STORE, "MIXING_E2E_STORE not set");
    const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    // A version nobody fetched yet (no binding for its files).
    const legacy = entries(await adminCatalog()).find((x) => x.song.code === "02" && x.entry.main && !x.entry.shared);
    assert.ok(legacy, "unfetched version in song 02");
    mkdirSync(join(STORE, "share"), { recursive: true });
    const doc = join(STORE, "share", `${legacy.entry.id}.json`);
    writeFileSync(doc, JSON.stringify({ at: Date.now(), sig: legacy.entry.rev }));
    const listed = async () => entries(await json(await band.req("/api/mixing/catalog"))).some((x) => x.entry.id === legacy.entry.id);
    try {
      assert.equal(await listed(), false, "band: not listed");
      const get = (c) => c.req(`/api/mixing/audio/${legacy.entry.main.id}`, { headers: { range: "bytes=0-1023" } });
      assert.equal((await get(band)).status, 404, "band: hidden");
      const ae = entries(await adminCatalog()).find((x) => x.entry.id === legacy.entry.id).entry;
      assert.equal(ae.shared, false, "admin: not shared");
      assert.equal(ae.changed, true, "admin: shown as changed since the approval");
      const a = await get(admin);
      assert.equal(a.status, 206, "admin listens (this binds the file)");
      await a.arrayBuffer();
      assert.equal((await get(band)).status, 404, "band: still hidden after the admin listened");
      assert.equal(await listed(), false);
      // Sharing again makes it a valid approval.
      assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: legacy.entry.id, shared: true, rev: legacy.entry.rev } })).status, 200);
      assert.equal(await listed(), true, "band: listed after sharing again");
      const b = await get(band);
      assert.equal(b.status, 206, "band: plays after sharing again");
      await b.arrayBuffer();
    } finally {
      await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: legacy.entry.id, shared: false } });
      rmSync(doc, { force: true });
    }
  });

  await check("leave V02 shared for the restart check", async () => {
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: v02.entry.id, shared: true, rev: v02.entry.rev } })).status, 200);
  });

  // Multitrack: the synthetic stems of the placeholder candidate T3-B
  // (served only when the server runs with MIXING_STEM_FIXTURES).
  let t3bId = "";
  let stemId = "";
  await check("stems: band gets them only through their own share, bound to the version share", async () => {
    const t3b = entries(await adminCatalog()).find((x) => x.song.code === "01" && x.entry.code === "T3-B");
    assert.ok(t3b?.entry.stems, "candidate with stems imported (server needs MIXING_STEM_FIXTURES)");
    const st = t3b.entry.stems;
    t3bId = t3b.entry.id;
    stemId = st.tracks[0].id;
    assert.equal(st.tracks.length, 4);
    assert.equal(st.shared, false);
    assert.match(st.rev ?? "", /^[0-9a-f]{32}$/);
    assert.ok(st.master?.id, "stereo master named");
    const share = (body) => admin.req("/api/mixing/admin/share", { method: "POST", body });
    const stem = (c, id = stemId) => c.req(`/api/mixing/audio/${id}`, { headers: { range: "bytes=0-1023" } });
    const bandEntry = async () => entries(await json(await band.req("/api/mixing/catalog"))).find((x) => x.entry.id === t3bId)?.entry;

    assert.equal((await stem(admin)).status, 206, "admin reviews hidden stems");
    assert.equal((await stem(band)).status, 404);
    assert.equal((await stem(anon)).status, 401);
    assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: st.rev })).status, 409, "version not shared yet");
    assert.equal((await share({ entryId: t3bId, shared: true, stems: true, rev: t3b.entry.rev })).status, 400, "one change per request");
    assert.equal((await share({ entryId: t3bId, shared: true, rev: t3b.entry.rev })).status, 200);
    assert.equal((await bandEntry()).stems, null, "version shared, stems not yet");
    assert.equal((await stem(band)).status, 404, "stem audio still hidden");
    assert.equal((await stem(band, st.master.id)).status, 206, "the version's own master is shared");
    assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: "0".repeat(32) })).status, 409, "stale fingerprint");
    assert.equal((await band.req("/api/mixing/admin/share", { method: "POST", body: { entryId: t3bId, stems: true, stemsRev: st.rev } })).status, 403);

    const ok = await share({ entryId: t3bId, stems: true, stemsRev: st.rev });
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).stems[t3bId] > 0);
    const be = await bandEntry();
    assert.deepEqual(be.stems.tracks.map((t) => t.id), st.tracks.map((t) => t.id));
    assert.equal(be.stems.shared, undefined, "band gets no share flags");
    assert.equal(be.stems.rev, undefined);
    for (const t of st.tracks) {
      const a = await band.req(`/api/mixing/audio/${t.id}`, { headers: { range: "bytes=0-65535" } });
      assert.equal(a.status, 206);
      assert.match(a.headers.get("content-type") ?? "", /audio\/mpeg/);
      assert.match(a.headers.get("cache-control") ?? "", /no-store/);
      // Every track answer names the release it is given under: the catalog's gen.
      assert.equal(a.headers.get("x-mix-gen"), be.stems.gen, "band: release of the track answer");
      assert.equal((await a.arrayBuffer()).byteLength, 65536);
    }
    const genOf = async (c, id = stemId) => {
      const r = await stem(c, id);
      await r.arrayBuffer();
      return r.headers.get("x-mix-gen");
    };
    assert.equal(await genOf(admin), st.gen, "admin: release of the track answer");
    assert.notEqual(be.stems.gen, st.gen, "the band's release includes its shares");
    assert.equal(await genOf(band, st.master.id), null, "no release on a version file");
    // A file of the version names the version's release instead: the catalog's gen.
    const entryGenOf = async (c, id) => {
      const r = await stem(c, id);
      await r.arrayBuffer();
      return r.headers.get("x-mix-entry-gen");
    };
    assert.equal(await entryGenOf(band, st.master.id), be.gen, "band: release of a version file");
    assert.equal(await entryGenOf(admin, st.master.id), t3b.entry.gen, "admin: release of a version file");
    assert.notEqual(be.gen, t3b.entry.gen, "the band's version release includes its share");
    assert.equal(await entryGenOf(band, stemId), null, "no version release on a track answer");
    const note = await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: t3bId, kind: "note", text: "Mix-Vorschlag aus dem Spuren-Mixer: Bass +2 dB", cat: "Balance & Raum", mode: "stems" } });
    assert.equal(note.status, 201, "a mixer suggestion is a normal note");
    const stemsNoteId = (await note.json()).id;
    const bandSees = async () => (await json(await band.req(`/api/mixing/feedback?song=${songId}`))).notes.some((n) => n.id === stemsNoteId);
    const adminSees = async () => (await json(await admin.req(`/api/mixing/feedback?song=${songId}`))).notes.some((n) => n.id === stemsNoteId);
    assert.equal(await bandSees(), true, "band sees its note on the shared stems");

    // A stem replaced in the folder: refused for everyone, also for a new stems share.
    replace(["ph-sp-1"]);
    try {
      assert.equal((await stem(band)).status, 409, "band: replaced stem");
      assert.equal((await stem(admin)).status, 409, "admin: replaced stem");
      assert.equal((await stem(band, st.tracks[1].id)).status, 206, "the other stems are unchanged");
      assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: st.rev })).status, 409, "no new stems share over a replaced stem");
    } finally {
      replace([]);
    }
    assert.equal((await stem(band)).status, 206, "back as imported");

    // Hidden and shared again in between: same files, but a new release, so
    // an open player with the old one stops at its next check.
    const before = await genOf(band);
    assert.equal((await share({ entryId: t3bId, stems: false })).status, 200);
    assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: st.rev })).status, 200);
    const after = await genOf(band);
    assert.ok(after && after !== before, "re-share: new release in the track answer");
    assert.equal(after, (await bandEntry()).stems.gen, "and the same as in the catalog");
    assert.equal(await genOf(admin), st.gen, "the admin's release does not change by sharing");

    // Hiding the stems: audio gone at once, the version stays.
    assert.equal((await share({ entryId: t3bId, stems: false })).status, 200);
    assert.equal((await stem(band)).status, 404);
    assert.equal((await stem(band, st.master.id)).status, 206);
    // Notes on the stems go with them; the admin keeps seeing them.
    assert.equal(await bandSees(), false, "stems note hidden with the stems");
    assert.equal(await adminSees(), true, "admin still sees it");
    const late = await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: t3bId, kind: "note", text: "Spuren-Notiz ohne Freigabe", mode: "stems" } });
    assert.equal(late.status, 404, "no stems note while the stems are hidden");
    const plain = await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: t3bId, kind: "note", text: "Notiz zur Version", pos: 3 } });
    assert.equal(plain.status, 201, "notes on the version still work");
    // Hiding the version hides its stems; sharing it again does not bring them back.
    assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: st.rev })).status, 200);
    assert.equal((await stem(band)).status, 206);
    assert.equal(await bandSees(), true, "same stems shared again: the note is back");
    assert.equal((await share({ entryId: t3bId, shared: false })).status, 200);
    assert.equal((await stem(band)).status, 404);
    assert.equal((await share({ entryId: t3bId, shared: true, rev: t3b.entry.rev })).status, 200);
    assert.equal((await stem(band)).status, 404, "stems need a new share");
    assert.equal((await bandEntry()).stems, null);
    // Leave version and stems shared for the restart check.
    assert.equal((await share({ entryId: t3bId, stems: true, stemsRev: st.rev })).status, 200);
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
    // Shared before: V02 and the stems candidate (left shared for the restart check).
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id).sort(), [v02.entry.id, t3bId].sort(), "band: still only V02 and T3-B");
    assert.equal((await band.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-99" } })).status, 404);
    assert.equal((await band.req(`/api/mixing/info/${prodEntry.id}`)).status, 404);
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: prodEntry.id, kind: "rating", value: 5 } })).status, 404);
  });

  await check("production: sharing one variant shows exactly it; revoking hides it again", async () => {
    assert.ok(prodEntry, "production entry");
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: prodEntry.id, shared: true, rev: prodEntry.rev } })).status, 200);
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id).sort(), [v02.entry.id, t3bId, prodEntry.id].sort());
    const t = bc.songs[0].takes.find((x) => x.kind === "production");
    assert.deepEqual(t.entries.map((e) => e.code), ["V1 Originalorgel"]);
    const a = await band.req(`/api/mixing/audio/${prodEntry.main.id}`, { headers: { range: "bytes=0-99" } });
    assert.equal(a.status, 206);
    await a.arrayBuffer();
    assert.equal((await band.req("/api/mixing/feedback", { method: "POST", body: { entryId: prodEntry.id, kind: "rating", value: 5 } })).status, 201);
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { entryId: prodEntry.id, shared: false } })).status, 200);
    assert.deepEqual(entries(await json(await band.req("/api/mixing/catalog"))).map((x) => x.entry.id).sort(), [v02.entry.id, t3bId].sort());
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
  writeFileSync(process.env.MIXING_E2E_STATE ?? ".mixing-data/e2e-state.json", JSON.stringify({ admin: admin.cookie, band: band.cookie, v01: v01.entry.id, v02: v02.entry.id, v02file: v02.entry.main.id, t3b: t3bId, stem: stemId }));
} else {
  const { readFileSync } = await import("node:fs");
  const state = JSON.parse(readFileSync(process.env.MIXING_E2E_STATE ?? ".mixing-data/e2e-state.json", "utf8"));
  admin.cookie = state.admin;
  band.cookie = state.band;
  await check("after restart: sessions, shares and feedback persisted", async () => {
    const bc = await json(await band.req("/api/mixing/catalog"));
    assert.deepEqual(entries(bc).map((x) => x.entry.id), [state.v02, state.t3b]);
    assert.equal((await band.req(`/api/mixing/audio/${state.v02file}`, { headers: { range: "bytes=0-99" } })).status, 206);
    assert.ok(entries(bc).find((x) => x.entry.id === state.t3b).entry.stems, "stems share persisted");
    assert.equal((await band.req(`/api/mixing/audio/${state.stem}`, { headers: { range: "bytes=0-99" } })).status, 206);
    const notes = await json(await admin.req("/api/mixing/admin/notes"));
    assert.equal(notes.notes.find((n) => n.status === "akzeptiert")?.text, "=Gesang bei 0:12 zu leise");
  });
  await check("after restart: revoke-all hides everything again", async () => {
    assert.equal((await admin.req("/api/mixing/admin/share", { method: "POST", body: { revokeAll: true } })).status, 200);
    assert.deepEqual((await json(await band.req("/api/mixing/catalog"))).songs, []);
    assert.equal((await band.req(`/api/mixing/audio/${state.v02file}`, { headers: { range: "bytes=0-99" } })).status, 404);
    assert.equal((await band.req(`/api/mixing/audio/${state.stem}`, { headers: { range: "bytes=0-99" } })).status, 404);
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

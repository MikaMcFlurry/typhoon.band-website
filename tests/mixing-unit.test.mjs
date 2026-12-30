// Unit tests for the private mix review (/mixing). Run: node --test tests/
// Uses only the placeholder source and in-memory / temp-dir stores.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importCatalog, sanitizeInfo, parseIndex } from "../src/lib/mixing/importer.ts";
import { PlaceholderSource, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore, FileStore, putJSON, getJSON } from "../src/lib/mixing/store.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import { allEntries, findFile, isShared, setShared, sharedMap, revokeAll } from "../src/lib/mixing/catalog.ts";
import { parseRange, capRange, mutationProblem, readBody } from "../src/lib/mixing/http.ts";
import {
  initAccess,
  checkPassword,
  createSession,
  readSession,
  endAllSessions,
  changePassword,
  cleanName,
  loginBlocked,
  recordFailure,
} from "../src/lib/mixing/access.ts";
import { isOpaqueId, passwordProblem, hashPassword, verifyPassword } from "../src/lib/mixing/crypto.ts";
import {
  addNote,
  addRating,
  addStatus,
  cleanNoteInput,
  loadSongEvents,
  viewNotes,
  viewRatings,
  acceptedRows,
  toCsv,
  toMarkdown,
} from "../src/lib/mixing/feedback.ts";

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const ADMIN_PW = "admin-pass-Abcdefgh-123456";
const BAND_PW = "band-pass-Xyz-98765";

class Recording extends PlaceholderSource {
  listed = [];
  read = [];
  async listFolder(id) {
    this.listed.push(id);
    return super.listFolder(id);
  }
  async fetchText(id, max) {
    this.read.push(id);
    return super.fetchText(id, max);
  }
}

async function catalog() {
  const src = new Recording();
  const { catalog } = await importCatalog(src, PLACEHOLDER_ROOT, ID_KEY, null, Date.UTC(2026, 11, 30));
  return { src, catalog };
}

function session(role, name = role === "admin" ? "Mika" : "Jonas") {
  return { role, name, nameKey: "k-" + name.toLowerCase(), created: 0, expires: Date.now() + 1e6, hash: "h" };
}

test("import reads only Mixing & Mastering, skips raw data and WAVs", async () => {
  const { src, catalog: cat } = await catalog();
  assert.ok(!src.listed.includes("ph-raw"), "raw-data folder must never be listed");
  const json = JSON.stringify(cat);
  for (const forbidden of ["ph-raw-mp3", "ph-raw-wav", "ph-s1-v01-w", ".wav\"", "ph-doc"]) {
    assert.ok(!json.includes(forbidden), "catalog must not contain " + forbidden);
  }
  assert.deepEqual(cat.songs.map((s) => s.code), ["01", "02", "03"]);
  assert.equal(cat.complete, true);
  assert.ok(cat.indexStand, "Hörindex stand parsed");
});

test("versions, candidate, comparison, takes and current markers", async () => {
  const { catalog: cat } = await catalog();
  const s1 = cat.songs[0];
  const e1 = s1.takes.flatMap((t) => t.entries);
  const byCode = Object.fromEntries(e1.map((e) => [e.code, e]));
  assert.ok(byCode.V00 && byCode.V01 && byCode.V02, "V00–V02 present");
  assert.equal(e1.filter((e) => e.kind === "candidate").length, 1);
  assert.equal(e1.filter((e) => e.kind === "comparison").length, 1);
  assert.equal(byCode.V02.current, true);
  assert.equal(byCode.V01.current, false);

  const v01 = byCode.V01;
  const main = v01.files.find((f) => f.id === v01.main);
  const compare = v01.files.find((f) => f.id === v01.compare);
  assert.equal(main.role, "master");
  assert.equal(compare.role, "compare");
  assert.ok(v01.files.some((f) => f.role === "excerpt"), "short solo file is an excerpt");
  assert.equal(v01.info.length, 1);
  assert.ok(v01.qc);

  const s2 = cat.songs[1];
  assert.deepEqual(s2.takes.map((t) => t.code).sort(), ["A", "A/B", "B"]);
  const takeA = s2.takes.find((t) => t.code === "A");
  assert.equal(takeA.entries[0].current, true);

  for (const { entry } of allEntries(cat)) {
    assert.ok(isOpaqueId(entry.id));
    for (const f of entry.files) assert.ok(isOpaqueId(f.id));
  }
});

test("band view lists nothing until shared, then only the shared entry; no source data leaks", async () => {
  const { catalog: cat } = await catalog();
  const band = session("band");
  assert.deepEqual(catalogView(cat, band, new Map(), {}, true).songs, []);

  const target = allEntries(cat).find((x) => x.entry.code === "V01" && x.song.code === "01");
  const view = catalogView(cat, band, new Map([[target.entry.id, 1]]), {}, true);
  assert.equal(view.songs.length, 1);
  assert.equal(view.songs[0].takes.length, 1);
  assert.deepEqual(view.songs[0].takes[0].entries.map((e) => e.id), [target.entry.id]);
  const json = JSON.stringify(view);
  assert.ok(!/"src"|ph-|\.mp3|\.txt|warnings|"shared"/.test(json), "band view must not carry source ids, file names, warnings or share flags");

  const admin = catalogView(cat, session("admin"), new Map([[target.entry.id, 1]]), {}, true);
  assert.equal(admin.songs.length, 3);
  const adminEntry = admin.songs[0].takes.flatMap((t) => t.entries).find((e) => e.id === target.entry.id);
  assert.equal(adminEntry.shared, true);
  assert.ok(!/"src"|ph-/.test(JSON.stringify(admin)), "admin view carries no source ids either");
});

test("share, unshare and revoke-all persist in the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mix-store-"));
  try {
    const store = new FileStore(dir);
    const id = "A".repeat(22);
    assert.equal(await isShared(store, id), false);
    await setShared(store, id, true);
    assert.equal(await isShared(new FileStore(dir), id), true, "visible to a fresh instance");
    await setShared(store, id, false);
    assert.equal(await isShared(new FileStore(dir), id), false, "revocation visible to a fresh instance");
    await setShared(store, id, true);
    await setShared(store, "B".repeat(22), true);
    assert.equal((await sharedMap(store)).size, 2);
    await revokeAll(store);
    assert.equal((await sharedMap(new FileStore(dir))).size, 0);
    assert.equal(await isShared(store, "../../etc"), false, "non-opaque ids never match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileStore create-once and key checks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mix-store-"));
  try {
    const store = new FileStore(dir);
    assert.equal(await putJSON(store, "config/x.json", { a: 1 }, { ifAbsent: true }), true);
    assert.equal(await putJSON(store, "config/x.json", { a: 2 }, { ifAbsent: true }), false);
    assert.deepEqual(await getJSON(store, "config/x.json"), { a: 1 });
    await assert.rejects(() => store.get("../outside.json"));
    await assert.rejects(() => store.get("/abs.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findFile resolves only opaque ids of the catalog", async () => {
  const { catalog: cat } = await catalog();
  const any = allEntries(cat)[0].entry.files[0];
  assert.equal(findFile(cat, any.id).file.src, any.src);
  assert.equal(findFile(cat, any.src), null, "raw source ids are not accepted");
  assert.equal(findFile(cat, "x".repeat(22)), null);
});

test("placeholder audio honours byte ranges", async () => {
  const src = new PlaceholderSource();
  const chunk = await src.fetchAudio("ph-s1-v01-m", { start: 100, end: 199 });
  assert.equal(chunk.status, 206);
  assert.equal(chunk.body.byteLength, 100);
  assert.equal(chunk.start, 100);
  assert.equal(chunk.end, 199);
  await assert.rejects(() => src.fetchAudio("ph-raw-wav", null), "WAV stems are never served");
});

test("Range parsing and capping", () => {
  assert.equal(parseRange(null, 1000), null);
  assert.deepEqual(parseRange("bytes=0-", 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange("bytes=0-1", 1000), { start: 0, end: 1 });
  assert.deepEqual(parseRange("bytes=500-2000", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=10-20, 30-40", 1000), { start: 10, end: 20 });
  assert.equal(parseRange("bytes=1000-", 1000), "invalid");
  assert.equal(parseRange("bytes=5-1", 1000), "invalid");
  assert.equal(parseRange("items=0-1", 1000), null);
  assert.deepEqual(capRange({ start: 10, end: 999 }, 100), { start: 10, end: 109 });
});

test("CSRF guard for mutations", () => {
  const req = (headers) => new Request("https://www.typhoon.band/api/mixing/feedback", { method: "POST", headers });
  const good = { host: "www.typhoon.band", origin: "https://www.typhoon.band", "sec-fetch-site": "same-origin", "x-mix": "1", "content-type": "application/json" };
  assert.equal(mutationProblem(req(good)), null);
  assert.equal(mutationProblem(req({ ...good, "sec-fetch-site": "cross-site" })), "cross-site");
  assert.equal(mutationProblem(req({ ...good, origin: "https://evil.example" })), "origin");
  const { origin, ...noOrigin } = good;
  assert.ok(origin);
  assert.equal(mutationProblem(req(noOrigin)), "origin");
  const { "x-mix": _x, ...noHeader } = good;
  assert.ok(_x);
  assert.equal(mutationProblem(req(noHeader)), "header");
  assert.equal(mutationProblem(req({ ...good, "content-type": "text/plain" })), "type");
});

test("body size cap", async () => {
  const big = new Request("http://x/", { method: "POST", body: JSON.stringify({ t: "a".repeat(9000) }) });
  assert.equal(await readBody(big, 8192), null);
  const ok = new Request("http://x/", { method: "POST", body: JSON.stringify({ t: "a" }) });
  assert.deepEqual(await readBody(ok, 8192), { t: "a" });
  assert.equal(await readBody(new Request("http://x/", { method: "POST", body: "[1]" })), null);
});

test("passwords, one-time setup and roles", async () => {
  assert.ok(passwordProblem("short", "band"));
  assert.ok(passwordProblem("aaaaaaaaaaaaaaaaaaaaaaaa", "admin"), "needs variety");
  assert.equal(passwordProblem(BAND_PW, "band"), null);
  const h = await hashPassword(ADMIN_PW);
  assert.ok(!h.includes(ADMIN_PW));
  assert.equal(await verifyPassword(ADMIN_PW, h), true);
  assert.equal(await verifyPassword(ADMIN_PW + "x", h), false);
  assert.equal(await verifyPassword(ADMIN_PW, null), false);

  const store = new MemoryStore();
  assert.match(await initAccess(store, { adminPassword: ADMIN_PW, bandPassword: ADMIN_PW, root: "r" }), /verschieden/);
  assert.equal(await initAccess(store, { adminPassword: ADMIN_PW, bandPassword: BAND_PW, root: "r" }), "ok");
  assert.equal(await initAccess(store, { adminPassword: "other-Admin-pass-123456", bandPassword: "other-band-pass-99", root: "x" }), "exists");
  assert.equal(await checkPassword(store, "admin", ADMIN_PW), true);
  assert.equal(await checkPassword(store, "band", ADMIN_PW), false, "admin password is not the band password");
  assert.equal(await checkPassword(store, "admin", BAND_PW), false, "band password never grants admin");
  assert.equal(await checkPassword(store, "band", BAND_PW), true);
});

test("sessions: role bound to the server record, band sessions can be ended", async () => {
  const store = new MemoryStore();
  await initAccess(store, { adminPassword: ADMIN_PW, bandPassword: BAND_PW, root: "r" });
  const b = await createSession(store, "band", "Jonas");
  const a = await createSession(store, "admin", "Mika");
  assert.equal((await readSession(store, b.cookie)).role, "band");
  assert.equal((await readSession(store, a.cookie)).role, "admin");
  // Swapping the role prefix of a band cookie does not raise it.
  assert.equal(await readSession(store, "a." + b.cookie.slice(2)), null);
  assert.equal(await readSession(store, "a." + "x".repeat(43)), null);
  assert.equal(await readSession(store, "garbage"), null);
  await endAllSessions(store, "band");
  assert.equal(await readSession(store, b.cookie), null);
  assert.ok(await readSession(store, a.cookie), "admin stays signed in");
  const b2 = await createSession(store, "band", "Lea");
  assert.equal(await changePassword(store, "band", "new-Band-pass-24680"), null);
  assert.equal(await readSession(store, b2.cookie), null, "new band password ends band sessions");
  assert.equal(await checkPassword(store, "band", BAND_PW), false);
  assert.match(await changePassword(store, "band", ADMIN_PW), /verschieden/);
});

test("names and login rate limit", async () => {
  assert.equal(cleanName("  Jonas  "), "Jonas");
  assert.equal(cleanName("Ö"), null);
  assert.equal(cleanName("<script>"), null);
  assert.equal(cleanName("x".repeat(41)), null);
  const store = new MemoryStore();
  const now = Date.now();
  for (let i = 0; i < 9; i++) await recordFailure(store, "1.2.3.4", now + i);
  assert.equal(await loginBlocked(store, "1.2.3.4", now + 20), 0);
  await recordFailure(store, "1.2.3.4", now + 30);
  assert.ok((await loginBlocked(store, "1.2.3.4", now + 40)) > 0);
  assert.equal(await loginBlocked(store, "5.6.7.8", now + 40), 0);
});

test("feedback visibility, statuses and accepted-only export", async () => {
  const { catalog: cat } = await catalog();
  const store = new MemoryStore();
  const song = cat.songs[0];
  const entries = song.takes.flatMap((t) => t.entries);
  const shown = entries.find((e) => e.code === "V02");
  const hidden = entries.find((e) => e.code === "V01");
  const band = session("band");
  const admin = session("admin");

  assert.equal(typeof cleanNoteInput({ text: "x" }), "string");
  assert.equal(typeof cleanNoteInput({ text: "ok note", cat: "Unbekannt" }), "string");
  const input = cleanNoteInput({ text: "=Gesang zu leise", pos: 42.34, cat: "Gesang", mode: "matched" });
  assert.equal(input.pos, 42.3);

  const n1 = await addNote(store, band, song.id, shown.id, input);
  const n2 = await addNote(store, admin, song.id, hidden.id, cleanNoteInput({ text: "Snare heller" }));
  await addRating(store, band, song.id, shown.id, 4);
  await addRating(store, band, song.id, shown.id, 5);
  await addStatus(store, admin, n1, "akzeptiert");
  await addStatus(store, admin, n2, "abgelehnt");

  const events = await loadSongEvents(new MemoryStore(), song.id);
  assert.equal(events.length, 0);
  const all = await loadSongEvents(store, song.id);
  const visible = (id) => id === shown.id;
  const bandNotes = viewNotes(all, band, visible);
  assert.deepEqual(bandNotes.map((n) => n.id), [n1.id], "band sees notes of shared versions only");
  assert.equal(bandNotes[0].status, undefined, "band never sees review status");
  assert.equal(bandNotes[0].mine, true);
  const adminNotes = viewNotes(all, admin, () => true);
  assert.equal(adminNotes.find((n) => n.id === n1.id).status, "akzeptiert");
  const r = viewRatings(all, band, visible)[shown.id];
  assert.equal(r.count, 1, "latest rating per person counts");
  assert.equal(r.mine, 5);
  assert.equal(r.all, undefined);

  const rows = acceptedRows(cat, {}, new Map([[song.id, all]]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "=Gesang zu leise", "wording unchanged");
  assert.equal(rows[0].time, "0:42");
  assert.match(rows[0].version, /^V02/);
  const csv = toCsv(rows);
  assert.ok(csv.includes(`"'=Gesang zu leise"`), "CSV formula injection neutralised");
  assert.ok(!toMarkdown(rows, "jetzt").includes("Snare heller"), "rejected notes are not exported");
});

test("info sanitising removes links, paths and id-like tokens", () => {
  const out = sanitizeInfo("Quelle https://example.invalid/file/d/1ExampleOnlyAbcdefGhij/view\nPfad C:\\Users\\x\\mix.wav und /home/u/a.wav\nID 1TestOnlyQwertzAsdfg-Yxcvb9876Lkjh\nKompressor 4:1");
  assert.ok(!/https?:|example\.invalid|C:\\|\/home\//.test(out), out);
  assert.ok(!out.includes("1TestOnlyQwertz"), out);
  assert.ok(out.includes("Kompressor 4:1"));
});

test("Hörindex parsing marks the listed version per song and take", () => {
  const { current, stand } = parseIndex("Stand 30.12.2026, 09:17 MEZ.\n| 01 | 01 | x | x | V22 | x |\n| 04 – Take B | 05 | x | x | V20 | x |\n");
  assert.ok(stand);
  assert.ok([...current].some((k) => k.includes("01") && k.includes("V22")));
  assert.ok([...current].some((k) => k.includes("04") && k.includes("B") && k.includes("V20")));
});

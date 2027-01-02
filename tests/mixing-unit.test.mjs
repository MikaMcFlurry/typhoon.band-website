// Unit tests for the private mix review (/mixing). Run: node --test tests/
// Uses the placeholder source, made-up Drive listing pages and in-memory /
// temp-dir stores; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { importCatalog, sanitizeInfo, parseIndex, idLike } from "../src/lib/mixing/importer.ts";
import { decodeListing, unescapeJsString } from "../src/lib/mixing/drive.ts";
import { PlaceholderSource, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore, FileStore, putJSON, getJSON } from "../src/lib/mixing/store.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import { allEntries, catalogFor, entryInfo, entrySig, findFile, forgetCatalogCache, isShared, liveShares, loadCatalog, setShared, shareDocs, revokeAll } from "../src/lib/mixing/catalog.ts";
import { parseRange, capRange, mutationProblem, readBody } from "../src/lib/mixing/http.ts";
import {
  initAccess,
  checkPassword,
  createSession,
  readSession,
  endAllSessions,
  changePassword,
  cleanName,
  startAttempt,
  writeAllowed,
  feedbackWriteAllowed,
  ipPrefix,
  readAccess,
  sessionRoom,
  housekeeping,
  listSessions,
  BAND_SESSION_CAP,
} from "../src/lib/mixing/access.ts";
import { isOpaqueId, passwordProblem, hashPassword, verifyPassword, sha256 } from "../src/lib/mixing/crypto.ts";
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

function session(role, name = role === "admin" ? "Mika" : "Bandtest") {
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

// The Drive folder page embeds its listing as a single-quoted JavaScript
// string holding JSON: the JSON escapes "&", "<", ">", "=" as \u0026 and
// so on, and the JS string doubles every backslash and writes quotes and
// brackets as \xNN.
function drivePage(folderId, items) {
  const rows = items.map(([id, name, mime, size = 0]) => {
    const row = [id, [folderId], name, mime];
    row[10] = Date.UTC(2026, 0, 2);
    row[13] = size;
    return row;
  });
  const json = JSON.stringify([rows, null]).replace(/[&<>=]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const literal = json
    .replaceAll("\\", "\\\\")
    .replace(/["'[\]]/g, (c) => "\\x" + c.charCodeAt(0).toString(16));
  return `<script>window['_DRIVE_ivd'] = '${literal}';if (window['_DRIVE_ivdc']) {}</script>`;
}

test("Drive listings decode names with &, quotes and backslashes", async () => {
  const FOLDER = "application/vnd.google-apps.folder";
  const names = ["Mixing & Mastering", 'Probe "laut" <1>', "Kurt's Mix = gut", "Pfad\\Teil", "Grün – Ölfass"];
  const page = drivePage("rootFolder01", names.map((n, i) => [`exampleItem${i}xyz`, n, FOLDER]));
  const listing = decodeListing(page, "rootFolder01");
  assert.deepEqual(listing.items.map((i) => i.name), names);
  assert.equal(listing.complete, true);
  assert.equal(unescapeJsString("a\\x26b\\\\u0026c\\'d"), "a&b\\u0026c'd");
  // Line continuations (LF, CRLF, U+2028/2029) vanish; broken escapes are refused.
  assert.equal(unescapeJsString("a\\\nb\\\r\nc\\\u2028d\\\u2029e"), "abcde");
  for (const bad of ["a\\xZZ", "a\\x4", "a\\u12", "a\\u12G4", "a\\1"]) {
    assert.throws(() => unescapeJsString(bad), /Drive listing unreadable/, bad);
  }
  assert.throws(() => decodeListing("window['_DRIVE_ivd'] = '\\x5b\\xZZ';", "rootFolder01"), /Drive listing unreadable/);

  // The importer finds the "Mixing & Mastering" folder through such a page,
  // reads known listening subfolders and never lists raw-data folders.
  const pages = {
    rootFolder01: [["mmFolder0001", "Mixing & Mastering", FOLDER], ["rawFolder001", "Rohdaten – Probe", FOLDER]],
    mmFolder0001: [["songFolder01", "01 – Probe & Test", FOLDER]],
    songFolder01: [["verFolder001", "V01 – Erste \"Fassung\"", FOLDER]],
    verFolder001: [
      ["mp3File00001", "Probe-V01-Master.mp3", "audio/mpeg", 1000],
      ["cmpFolder001", "Vergleich", FOLDER],
      ["rawSubFold01", "Rohdaten/Archiv/GEHEIM_TAKE.wav", FOLDER],
    ],
    cmpFolder001: [["mp3File00002", "Probe-V01-Vergleich.mp3", "audio/mpeg", 1000]],
    rawSubFold01: [["mp3File00003", "Rohspur.mp3", "audio/mpeg", 1000]],
  };
  const listed = [];
  const sourceFor = (tree) => ({
    kind: "drive",
    listFolder: async (id) => {
      listed.push(id);
      return decodeListing(drivePage(id, tree[id] ?? []), id);
    },
    fetchText: async (id) => {
      listed.push("read:" + id);
      return "";
    },
    fetchAudio: async () => {
      throw Error("no audio in this test");
    },
  });
  const { catalog: cat } = await importCatalog(sourceFor(pages), "rootFolder01", ID_KEY, null, Date.UTC(2026, 11, 30));
  assert.ok(!listed.includes("rawFolder001"), "raw-data folder must never be listed");
  assert.ok(!listed.includes("rawSubFold01"), "raw-data subfolder must never be listed");
  assert.ok(listed.includes("cmpFolder001"), "comparison subfolder is read");
  assert.equal(cat.songs.length, 1);
  assert.equal(cat.songs[0].label, "Probe & Test");
  const [entry] = allEntries(cat).map((x) => x.entry);
  assert.equal(entry.label, 'Erste "Fassung"');
  assert.deepEqual(entry.files.map((f) => f.name).sort(), ["Probe-V01-Master.mp3", "Probe-V01-Vergleich.mp3"]);
  assert.ok(entry.main && entry.compare);
  assert.ok(cat.warnings.includes("Song 01 · V01: 1 unbekannter Unterordner übersprungen."));
  // A skipped folder's name reaches no client: not the sync answer (it sends
  // catalog.warnings) and not the admin catalog view.
  const adminView = JSON.stringify(catalogView(cat, session("admin"), new Map(), {}, false));
  for (const out of [JSON.stringify(cat.warnings), adminView]) {
    assert.ok(!/Rohdaten|GEHEIM/.test(out), "skipped folder name leaked");
  }
  assert.equal(cat.complete, true);

  // More listening subfolders than the cap: the import says it is incomplete.
  listed.length = 0;
  const many = {
    rootFolder01: [["mmFolder0001", "Mixing & Mastering", FOLDER]],
    mmFolder0001: [["songFolder01", "01 – Probe", FOLDER]],
    songFolder01: [["verFolder001", "T3-Z Probe – mehrere Songs", FOLDER]],
    verFolder001: Array.from({ length: 13 }, (_, i) => [`songSub${String(i).padStart(4, "0")}`, String(i + 1).padStart(2, "0"), FOLDER]),
  };
  const { catalog: capped } = await importCatalog(sourceFor(many), "rootFolder01", ID_KEY, null);
  assert.equal(listed.filter((id) => id.startsWith("songSub")).length, 12);
  assert.equal(capped.complete, false);
  assert.ok(capped.warnings.includes("Song 01 · T3-Z: nur 12 von 13 Unterordnern gelesen."));

  // Without "Mixing & Mastering" nothing is imported: numbered folders, loose
  // files and an index next to the raw data are never taken instead.
  listed.length = 0;
  const noMm = {
    rootFolder02: [
      ["rawSong0001", "01 – Rohaufnahme", FOLDER],
      ["rawMp300001", "Probe-Spur.mp3", "audio/mpeg", 1000],
      ["rootIndex01", "Typhoon-Hörindex-2026-01-02.md", "text/markdown", 100],
    ],
    rawSong0001: [["rawVersion1", "V01 – Roh", FOLDER]],
  };
  await assert.rejects(importCatalog(sourceFor(noMm), "rootFolder02", ID_KEY, null), /Mixing & Mastering/);
  assert.deepEqual(listed, ["rootFolder02"]);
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
  const { catalog: cat } = await catalog();
  const [a, b] = allEntries(cat).map((x) => x.entry);
  const dir = mkdtempSync(join(tmpdir(), "mix-store-"));
  try {
    const store = new FileStore(dir);
    assert.equal(await isShared(store, a), false);
    await setShared(store, a.id, { sig: entrySig(a) });
    assert.equal(await isShared(new FileStore(dir), a), true, "visible to a fresh instance");
    await setShared(store, a.id, null);
    assert.equal(await isShared(new FileStore(dir), a), false, "revocation visible to a fresh instance");
    await setShared(store, a.id, { sig: entrySig(a) });
    await setShared(store, b.id, { sig: entrySig(b) });
    assert.equal(liveShares(cat, await shareDocs(store)).live.size, 2);
    await revokeAll(store);
    assert.equal((await shareDocs(new FileStore(dir))).size, 0);
    assert.equal(await isShared(store, { ...a, id: "../../etc" }), false, "non-opaque ids never match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a share approves only the reviewed contents; a new file hides the version again", async () => {
  // Same source, but one more MP3 appears in the already shared V01 folder.
  class Grown extends PlaceholderSource {
    async listFolder(id) {
      const res = await super.listFolder(id);
      if (id !== "ph-s1-v01") return res;
      const master = res.items.find((i) => i.id === "ph-s1-v01-m");
      const extra = { ...master, id: "ph-s1-v01-new", name: "Typhoon-01-V01-Neuer-Bounce.mp3", modified: master.modified + 3600_000 };
      return { ...res, items: [...res.items, extra] };
    }
  }
  const store = new MemoryStore();
  const { catalog: before } = await catalog();
  const pick = (cat) => allEntries(cat).find((x) => x.song.code === "01" && x.entry.code === "V01").entry;
  const v01 = pick(before);
  await setShared(store, v01.id, { sig: entrySig(v01) });
  assert.ok(liveShares(before, await shareDocs(store)).live.has(v01.id));

  const { catalog: after } = await importCatalog(new Grown(), PLACEHOLDER_ROOT, ID_KEY, before, Date.UTC(2026, 11, 30, 13));
  const v01b = pick(after);
  assert.equal(v01b.id, v01.id, "same version entry");
  assert.equal(v01b.files.length, v01.files.length + 1, "new file imported for the admin");
  assert.equal(await isShared(store, v01b), false, "changed contents are not approved");
  const { live, changed } = liveShares(after, await shareDocs(store));
  assert.equal(live.size, 0);
  assert.ok(changed.has(v01.id));
  assert.deepEqual(catalogView(after, session("band"), live, {}, true).songs, [], "band sees nothing of it");
  const ae = catalogView(after, session("admin"), live, {}, true, changed).songs[0].takes.flatMap((t) => t.entries).find((e) => e.id === v01.id);
  assert.equal(ae.shared, false);
  assert.equal(ae.changed, true);
  assert.equal(ae.rev, entrySig(v01b));
  assert.notEqual(ae.rev, entrySig(v01));

  await setShared(store, v01.id, { sig: ae.rev });
  assert.equal(await isShared(store, v01b), true, "re-approved by the admin");
});

test("info texts carry no source file names", async () => {
  const { catalog: cat } = await catalog();
  const v01 = allEntries(cat).find((x) => x.song.code === "01" && x.entry.code === "V01").entry;
  const info = await entryInfo(new MemoryStore(), new PlaceholderSource(), v01);
  assert.ok(info.text.includes("PLATZHALTER"), info.text);
  assert.doesNotMatch(info.text, /V01-Info|\.txt|\.json|\.mp3/i);
  assert.ok(Object.keys(info.lufs).length > 0, "loudness mapped to opaque file ids");
  for (const id of Object.keys(info.lufs)) assert.ok(isOpaqueId(id));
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

test("FileStore create-once publishes whole documents: a key that is listed reads complete, one writer wins, no temp files stay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mix-store-"));
  try {
    const store = new FileStore(dir);
    // Large enough that a file created before its bytes are written would be seen half-written.
    const docs = Array.from({ length: 8 }, (_, i) => JSON.stringify({ n: i, fill: String(i).repeat(1 << 20) }));
    const seen = [];
    let writing = true;
    const reader = (async () => {
      while (writing) {
        if ((await store.list("hf/open/s")).some((e) => e.name === "000001.json")) {
          const got = await store.get("hf/open/s/000001.json");
          seen.push(got === null ? "" : new TextDecoder().decode(got));
        }
        await new Promise((r) => setImmediate(r));
      }
    })();
    const wins = await Promise.all(docs.map((d) => store.put("hf/open/s/000001.json", d, { ifAbsent: true })));
    writing = false;
    await reader;
    assert.equal(wins.filter(Boolean).length, 1, "exactly one writer creates it");
    const stored = new TextDecoder().decode(await store.get("hf/open/s/000001.json"));
    assert.equal(stored, docs[wins.indexOf(true)], "the winner's document, complete");
    assert.ok(seen.every((t) => t === stored), `a listed key always reads whole (${seen.filter((t) => t !== stored).length} partial reads)`);
    assert.deepEqual(readdirSync(join(dir, "hf", "open", "s")), ["000001.json"], "no temp files left");
    assert.deepEqual((await store.list("hf/open/s")).map((e) => e.name), ["000001.json"]);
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
  assert.ok(await checkPassword(store, "admin", ADMIN_PW));
  assert.equal(await checkPassword(store, "band", ADMIN_PW), null, "admin password is not the band password");
  assert.equal(await checkPassword(store, "admin", BAND_PW), null, "band password never grants admin");
  assert.ok(await checkPassword(store, "band", BAND_PW));
});

test("sessions: role bound to the server record, band sessions can be ended", async () => {
  const store = new MemoryStore();
  await initAccess(store, { adminPassword: ADMIN_PW, bandPassword: BAND_PW, root: "r" });
  const acc = await readAccess(store);
  const b = await createSession(store, "band", "Bandtest", acc);
  const a = await createSession(store, "admin", "Mika", acc);
  assert.equal((await readSession(store, b.cookie)).role, "band");
  assert.equal((await readSession(store, a.cookie)).role, "admin");
  // Swapping the role prefix of a band cookie does not raise it.
  assert.equal(await readSession(store, "a." + b.cookie.slice(2)), null);
  assert.equal(await readSession(store, "a." + "x".repeat(43)), null);
  assert.equal(await readSession(store, "garbage"), null);
  await endAllSessions(store, "band");
  assert.equal(await readSession(store, b.cookie), null);
  assert.ok(await readSession(store, a.cookie), "admin stays signed in");
  const b2 = await createSession(store, "band", "Lea", acc);
  assert.equal(await changePassword(store, "band", "new-Band-pass-24680"), null);
  assert.equal(await readSession(store, b2.cookie), null, "new band password ends band sessions");
  assert.equal(await checkPassword(store, "band", BAND_PW), null);
  assert.match(await changePassword(store, "band", ADMIN_PW), /verschieden/);
  // A login that checked the old password but stores its session after the
  // change (a race with the purge) is invalid from the start.
  const late = await createSession(store, "band", "Late", acc);
  assert.equal(await readSession(store, late.cookie), null, "session of the old password is rejected");
  const fresh = await createSession(store, "band", "Neu", await checkPassword(store, "band", "new-Band-pass-24680"));
  assert.ok(await readSession(store, fresh.cookie), "new password works");
  assert.ok(await readSession(store, a.cookie), "admin unaffected by a band password change");
  assert.equal(await changePassword(store, "admin", "new-Admin-pass-Abc-97531"), null);
  assert.equal(await readSession(store, a.cookie), null, "new admin password ends admin sessions");
});

test("band sessions are capped; stale ones are pruned first", async () => {
  const store = new MemoryStore();
  await initAccess(store, { adminPassword: ADMIN_PW, bandPassword: BAND_PW, root: "r" });
  const acc = await readAccess(store);
  for (let i = 0; i < BAND_SESSION_CAP; i++) await createSession(store, "band", "Bandtest", acc);
  assert.equal(await sessionRoom(store, "band"), false, "cap reached");
  assert.equal(await sessionRoom(store, "admin"), true, "admin login is never blocked by band sessions");
  assert.equal((await listSessions(store, "band")).length, BAND_SESSION_CAP);
  await changePassword(store, "band", "new-Band-pass-24680");
  // Logins that raced with the change: stored, but for the old password.
  for (let i = 0; i < BAND_SESSION_CAP; i++) await createSession(store, "band", "Lea", acc);
  assert.equal((await listSessions(store, "band")).length, 0, "outdated sessions are not listed");
  assert.equal(await sessionRoom(store, "band"), true, "outdated sessions are pruned to make room");
  assert.equal((await store.list("sess/b")).length, 0);
  await createSession(store, "band", "Lea", acc);
  await housekeeping(store);
  assert.equal((await store.list("sess/b")).length, 0, "housekeeping prunes them too");
});

test("housekeeping removes old markers within its time budget", async () => {
  const store = new MemoryStore();
  const now = Date.now();
  const old = Math.floor(now / (15 * 60_000)) - 6;
  for (let i = 0; i < 30; i++) await putJSON(store, `rl/${old}/k${i}/1-x.json`, {});
  for (let i = 0; i < 30; i++) await putJSON(store, `rl/${old}/fail/${i}-x.json`, {});
  await putJSON(store, `rl/${old + 6}/fail/${now}-x.json`, {});
  await housekeeping(store, now, -1);
  assert.equal((await store.list(`rl/${old}`)).length, 31, "an exhausted budget leaves the rest for the next run");
  await housekeeping(store, now);
  assert.equal((await store.list(`rl/${old}`)).length, 0, "old window removed");
  assert.equal((await store.list(`rl/${old + 6}/fail`)).length, 1, "current window kept");
});

test("names and login rate limit", async () => {
  assert.equal(cleanName("  Bandtest  "), "Bandtest");
  assert.equal(cleanName("Ö"), null);
  assert.equal(cleanName("<script>"), null);
  assert.equal(cleanName("x".repeat(41)), null);
  const store = new MemoryStore();
  const now = Date.now();
  for (let i = 0; i < 9; i++) {
    const a = await startAttempt(store, "1.2.3.4", now + i);
    assert.equal(a.wait, 0);
    await a.fail();
  }
  const ok = await startAttempt(store, "1.2.3.4", now + 20);
  assert.equal(ok.wait, 0, "10th attempt still allowed");
  await ok.release();
  const tenth = await startAttempt(store, "1.2.3.4", now + 30);
  await tenth.fail();
  assert.ok((await startAttempt(store, "1.2.3.4", now + 40)).wait > 0, "blocked after 10 failures");
  assert.equal((await startAttempt(store, "5.6.7.8", now + 40)).wait, 0, "per address");
  assert.ok((await startAttempt(store, "1.2.3.4", now + 15 * 60_000 + 50)).wait === 0, "window passes");
});

test("login attempts count before the check, also in parallel", async () => {
  const store = new MemoryStore();
  const now = Date.now();
  // 60 parallel guesses from one IPv6 /64, each with its own address.
  const attempts = await Promise.all(
    Array.from({ length: 60 }, (_, i) => startAttempt(store, `2001:db8:1:2::${(i + 1).toString(16)}`, now + i)),
  );
  const admitted = attempts.filter((a) => a.wait === 0);
  assert.ok(admitted.length <= 10, `admitted ${admitted.length}`);
  await Promise.all(admitted.map((a) => a.fail()));
  // Sequential failures from changing addresses of one /64 share one limit.
  for (let i = 0; i < 10; i++) {
    const a = await startAttempt(store, `2001:db8:7:7::${i + 1}`, now + 200 + i);
    if (a.wait === 0) await a.fail();
  }
  assert.ok((await startAttempt(store, "2001:db8:7:7:ffff::1", now + 300)).wait > 0, "same /64 stays blocked");
  assert.equal((await startAttempt(store, "2001:db8:7:8::1", now + 300)).wait, 0, "other /64 is free");
});

test("listing only the newest entries keeps name order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mix-newest-"));
  try {
    for (const store of [new MemoryStore(), new FileStore(dir)]) {
      const names = [1798000000005, 1798000000001, 1798000000300, 1798000000020].map((t) => `${t}-x.json`);
      for (const n of names) await putJSON(store, `rl/1/fail/${n}`, {});
      const newest = (await store.list("rl/1/fail", { newest: 2 })).map((e) => e.name);
      assert.deepEqual(newest, ["1798000000020-x.json", "1798000000300-x.json"], store.kind);
      assert.equal((await store.list("rl/1/fail")).length, 4, `${store.kind}: without the option every entry`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Remembers the longest listing of a global failure folder.
class ListCountingStore extends MemoryStore {
  longestFail = 0;
  async list(prefix, opts) {
    const out = await super.list(prefix, opts);
    if (prefix.endsWith("/fail")) this.longestFail = Math.max(this.longestFail, out.length);
    return out;
  }
}

test("global failure cap bounds distributed guessing", async () => {
  const store = new ListCountingStore();
  const now = Date.now();
  for (let i = 0; i < 200; i++) {
    const a = await startAttempt(store, `10.0.${Math.floor(i / 250)}.${i % 250}`, now + i);
    assert.equal(a.wait, 0);
    await a.fail();
  }
  // A flood cannot lock everyone out: a fresh address still gets one try …
  const fresh = await startAttempt(store, "192.0.2.7", now + 300);
  assert.equal(fresh.wait, 0, "fresh address may try once while the cap holds");
  await fresh.release();
  const second = await startAttempt(store, "192.0.2.7", now + 301);
  assert.equal(second.wait, 0, "a successful try does not count");
  await second.fail();
  // … but an address with a failed try waits until the cap passes.
  assert.ok((await startAttempt(store, "192.0.2.7", now + 302)).wait >= 60, "failed address blocked while the cap holds");
  assert.ok((await startAttempt(store, "10.0.0.5", now + 303)).wait >= 60, "flooding address blocked");
  // A signed-in admin changing a password only meets the per-address limit.
  const admin = await startAttempt(store, "192.0.2.7", now + 304, { global: false });
  assert.equal(admin.wait, 0, "password change is not stopped by the global cap");
  await admin.release();
  // The flood goes on ten minutes later from 300 new addresses: each gets its
  // one try, and every failure is recorded …
  const later = now + 10 * 60_000;
  for (let i = 0; i < 300; i++) {
    const a = await startAttempt(store, `172.16.${Math.floor(i / 250)}.${i % 250}`, later + i);
    assert.equal(a.wait, 0, "each fresh address still gets its one try");
    await a.fail();
  }
  // … but a login reads only the newest 200 of them.
  assert.ok(store.longestFail <= 200, `a login reads at most 200 failures, read ${store.longestFail}`);
  let recorded = 0;
  for (const d of await store.list("rl")) if (d.dir) recorded += (await store.list(`rl/${d.name}/fail`)).filter((e) => !e.dir).length;
  assert.equal(recorded, 501, "every failure is recorded");
  // When the first 200 have left the window, the 300 later ones keep the cap:
  // a fresh address gets one try and is blocked after a failure.
  const after = now + 15 * 60_000 + 1000;
  const fresh2 = await startAttempt(store, "198.51.100.9", after);
  assert.equal(fresh2.wait, 0, "fresh address may try once");
  await fresh2.fail();
  assert.ok((await startAttempt(store, "198.51.100.9", after + 1)).wait >= 60, "cap still holds while the flood goes on");
  assert.ok((await startAttempt(store, "172.16.0.1", after + 2)).wait >= 60, "flooding address stays blocked");
});

test("IPv6 addresses are limited per /64", () => {
  assert.equal(ipPrefix("1.2.3.4"), "1.2.3.4");
  assert.equal(ipPrefix("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(ipPrefix("2001:DB8:0:0:1::5"), "2001:db8:0:0::/64");
  assert.equal(ipPrefix("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipPrefix("[2001:db8:aa:bb:cc:dd:ee:ff]"), "2001:db8:aa:bb::/64");
  assert.equal(ipPrefix("fe80::1%eth0"), "fe80:0:0:0::/64");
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

  // Mika's own notes and ratings stay admin-only, also on shared versions.
  const own = await addNote(store, admin, song.id, shown.id, cleanNoteInput({ text: "Nur für mich" }));
  await addRating(store, admin, song.id, shown.id, 1);
  const all2 = await loadSongEvents(store, song.id);
  assert.ok(!viewNotes(all2, band, visible).some((n) => n.id === own.id || n.id === n2.id), "band never sees admin notes");
  assert.equal(viewRatings(all2, band, visible)[shown.id].avg, 5, "admin rating not in the band average");
  assert.equal(viewRatings(all2, admin, () => true)[shown.id].count, 2);
  assert.ok(viewNotes(all2, admin, () => true).some((n) => n.id === own.id));

  const rows = acceptedRows(cat, {}, new Map([[song.id, all]]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "=Gesang zu leise", "wording unchanged");
  assert.equal(rows[0].time, "0:42");
  assert.match(rows[0].version, /^V02/);
  const csv = toCsv(rows);
  assert.ok(csv.includes(`"'=Gesang zu leise"`), "CSV formula injection neutralised");
  assert.ok(!toMarkdown(rows, "jetzt").includes("Snare heller"), "rejected notes are not exported");

  const md = toMarkdown([{ ...rows[0], text: "a \\| b | c ![x](http://e.invalid) <img src=x>" }], "jetzt");
  const line = md.trim().split("\n").pop();
  // Count cell borders like a GFM table parser: a backslash escapes the next character.
  let borders = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") borders++;
  }
  assert.equal(borders, 9, "8 cells: " + line);
  assert.ok(!line.includes("<img") && line.includes("!\\[x\\](http"), "no HTML, image markup escaped: " + line);
});

test("feedback order is deterministic within one millisecond", async () => {
  const { catalog: cat } = await catalog();
  const song = cat.songs[0];
  const e = song.takes.flatMap((t) => t.entries).find((x) => x.code === "V02");
  const store = new MemoryStore();
  const band = session("band");
  const admin = session("admin");
  const realNow = Date.now;
  const fixed = realNow() + 1e7;
  Date.now = () => fixed;
  try {
    for (const v of [1, 2, 3, 4, 5, 3]) await addRating(store, band, song.id, e.id, v);
    const notes = [];
    for (let i = 0; i < 32; i++) notes.push(await addNote(store, band, song.id, e.id, cleanNoteInput({ text: "Notiz " + i })));
    for (const n of notes) {
      await addStatus(store, admin, n, "akzeptiert");
      await addStatus(store, admin, n, "erledigt");
    }
    await addStatus(store, admin, notes[7], "akzeptiert");
    const events = await loadSongEvents(store, song.id);
    assert.deepEqual(events.map((x) => x.seq), events.map((_, i) => i + 1), "one gap-free order");
    assert.equal(viewRatings(events, band, () => true)[e.id].mine, 3, "latest rating wins");
    const rows = acceptedRows(cat, {}, new Map([[song.id, events]]));
    assert.deepEqual(rows.map((r) => r.text), ["Notiz 7"], "only the note accepted last is exported");
  } finally {
    Date.now = realNow;
  }
});

// A store whose calls take a random moment, so parallel requests interleave
// like on several server instances. `landed` lists the feedback files in the
// order in which they were actually created.
const pause = () => new Promise((r) => setTimeout(r, Math.random() * 2));
class SlowStore extends MemoryStore {
  landed = [];
  async list(prefix, opts) {
    await pause();
    return super.list(prefix, opts);
  }
  async get(key) {
    await pause();
    return super.get(key);
  }
  async put(key, data, opts) {
    await pause();
    // MemoryStore.put stores synchronously, so this records the real order.
    const done = super.put(key, data, opts);
    if (key.startsWith("fb/")) this.landed.push({ data, done });
    return done;
  }
  async del(keys) {
    await pause();
    return super.del(keys);
  }
  async created() {
    const out = [];
    for (const l of this.landed) if (await l.done) out.push(JSON.parse(l.data));
    return out;
  }
}

test("two server instances share one feedback order; the later write wins", async () => {
  const other = await import("../src/lib/mixing/feedback.ts?instance=two");
  const { catalog: cat } = await catalog();
  const song = cat.songs[0];
  const e = song.takes.flatMap((t) => t.entries).find((x) => x.code === "V02");
  const store = new SlowStore();
  const band = session("band");
  const admin = session("admin");
  const realNow = Date.now;
  const fixed = realNow() + 2e7;
  Date.now = () => fixed;
  try {
    const add = (i) => (i % 2 ? other.addNote : addNote)(store, band, song.id, e.id, cleanNoteInput({ text: "Notiz " + i }));
    const notes = await Promise.all(Array.from({ length: 24 }, (_, i) => add(i)));
    const [seqA, seqB] = [notes.slice(0, 16), notes.slice(16)];
    // One after the other per note (on different instances), all notes in parallel.
    await Promise.all(
      seqA.map(async (n) => {
        await addStatus(store, admin, n, "akzeptiert");
        await other.addStatus(store, admin, n, "erledigt");
      }),
    );
    // Fully parallel per note: the status stored last must be the one that counts.
    await Promise.all(seqB.map((n) => Promise.all([addStatus(store, admin, n, "akzeptiert"), other.addStatus(store, admin, n, "abgelehnt")])));

    const events = await loadSongEvents(store, song.id);
    const viaOther = await other.loadSongEvents(store, song.id);
    assert.equal(events.length, 24 + 32 + 16);
    assert.deepEqual(events.map((x) => x.seq), events.map((_, i) => i + 1), "unique, gap-free order");
    assert.deepEqual(viaOther.map((x) => x.id), events.map((x) => x.id), "both instances read the same order");

    const lastStored = new Map();
    for (const ev of await store.created()) if (ev.t === "status") lastStored.set(ev.noteId, ev.status);
    const shown = new Map(viewNotes(events, admin, () => true).map((n) => [n.id, n.status]));
    for (const n of seqA) assert.equal(shown.get(n.id), "erledigt", "write order akzeptiert → erledigt");
    for (const n of seqB) assert.equal(shown.get(n.id), lastStored.get(n.id), "the status stored last wins");
    const exported = acceptedRows(cat, {}, new Map([[song.id, events]])).map((r) => r.text).sort();
    const expected = seqB.filter((n) => lastStored.get(n.id) === "akzeptiert").map((n) => n.text).sort();
    assert.deepEqual(exported, expected, "export follows the stored order");
  } finally {
    Date.now = realNow;
  }
});

test("the event cache never mixes up two stores with the same file names", async () => {
  const { catalog: cat } = await catalog();
  const song = cat.songs[0];
  const e = song.takes.flatMap((t) => t.entries)[0];
  const [one, two] = [new MemoryStore(), new MemoryStore()];
  const a = await addNote(one, session("band"), song.id, e.id, cleanNoteInput({ text: "aus Speicher eins" }));
  const b = await addNote(two, session("band"), song.id, e.id, cleanNoteInput({ text: "aus Speicher zwei" }));
  assert.equal(a.seq, b.seq, "same file name in both stores");
  assert.deepEqual((await loadSongEvents(one, song.id)).map((x) => x.text), ["aus Speicher eins"]);
  assert.deepEqual((await loadSongEvents(two, song.id)).map((x) => x.text), ["aus Speicher zwei"]);
});

test("reading a long feedback log returns every event, also past the cache size", async () => {
  const { catalog: cat } = await catalog();
  const song = cat.songs[0];
  const e = song.takes.flatMap((t) => t.entries)[0];
  const store = new MemoryStore();
  const total = 50001;
  for (let i = 1; i <= total; i++) {
    const ev = { id: "n" + i, songId: song.id, entryId: e.id, seq: i, at: i, by: "Bandtest", byRole: "band", byKey: "k-bandtest", t: "note", text: "x" + i, pos: null, cat: null, mode: null };
    await putJSON(store, `fb/${song.id}/${String(i).padStart(10, "0")}.json`, ev);
  }
  const events = await loadSongEvents(store, song.id);
  assert.equal(events.length, total);
  assert.equal(events[total - 1].seq, total);
  assert.equal((await loadSongEvents(store, song.id)).length, total, "second read from the cache is complete too");
});

test("parallel feedback writes never pass the limit", async () => {
  const store = new SlowStore();
  const now = Date.now();
  const calm = await Promise.all(Array.from({ length: 20 }, (_, i) => writeAllowed(store, "sess-calm", now + (i % 5))));
  assert.equal(calm.filter(Boolean).length, 20, "parallel writes under the limit all pass");
  // Across a window change: requests on both sides still see each other.
  const edge = (Math.floor(now / 60_000) + 3) * 60_000;
  const across = await Promise.all(Array.from({ length: 45 }, (_, i) => writeAllowed(store, "sess-edge", edge - 22 + i)));
  const okAcross = across.filter(Boolean).length;
  assert.ok(okAcross <= 30, `at most 30 of 45 writes around a window change, got ${okAcross}`);
  const results = await Promise.all(Array.from({ length: 45 }, (_, i) => writeAllowed(store, "sess-race", now + (i % 5))));
  const ok = results.filter(Boolean).length;
  assert.ok(ok <= 30, `at most 30 of 45 parallel writes allowed, got ${ok}`);
  // Refused writes leave no marker behind.
  const key = sha256("w:sess-race").slice(0, 32);
  const markers = (await store.list(`wl/${Math.floor(now / 60_000)}/${key}`)).length + (await store.list(`wl/${Math.floor(now / 60_000) + 1}/${key}`)).length;
  assert.equal(markers, ok);
});

test("feedback writes are also limited per client address", async () => {
  const store = new MemoryStore();
  const now = Date.now();
  let ok = 0;
  for (let i = 0; i < 100; i++) if (await feedbackWriteAllowed(store, "sess-" + i, "2001:db8:9:9::" + (i + 1), now + i)) ok++;
  assert.equal(ok, 90, "one address (/64) gets 90 writes a minute across sessions");
});

test("feedback write limit per session, shared through the store", async () => {
  const store = new MemoryStore();
  const now = Date.now();
  for (let i = 0; i < 30; i++) assert.equal(await writeAllowed(store, "sess-a", now + i), true);
  assert.equal(await writeAllowed(store, "sess-a", now + 40), false);
  assert.equal(await writeAllowed(store, "sess-b", now + 40), true, "per session");
  assert.equal(await writeAllowed(store, "sess-a", now + 61_000), true, "window passes");
  // Markers written by other instances count too.
  const key = sha256("w:sess-c").slice(0, 32);
  const w = Math.floor(now / 60_000);
  for (let i = 0; i < 30; i++) await putJSON(store, `wl/${w}/${key}/${now - i}-m${i}abc.json`, {});
  assert.equal(await writeAllowed(store, "sess-c", now + 1), false);
});

test("info sanitising removes links, paths and id-like tokens", () => {
  const out = sanitizeInfo("Quelle https://example.invalid/file/d/1ExampleOnlyAbcdefGhij/view\nPfad C:\\Users\\x\\mix.wav und /home/u/a.wav\nID 1TestOnlyQwertzAsdfg-Yxcvb9876Lkjh\nKompressor 4:1");
  assert.ok(!/https?:|example\.invalid|C:\\|\/home\//.test(out), out);
  assert.ok(!out.includes("1TestOnlyQwertz"), out);
  assert.ok(out.includes("Kompressor 4:1"));
  // Random Drive-style ids are removed, file names and plain words stay.
  // Deterministic pseudo-random ids (no flaky runs), shaped like Drive ids.
  for (let i = 0; i < 5000; i++) {
    const id = "1" + createHash("sha256").update("drive-id-" + i).digest("base64url").slice(0, 32);
    assert.ok(idLike(id), id);
    assert.equal(sanitizeInfo("ID " + id + " Ende"), "ID [ID] Ende", id);
  }
  for (const keep of ["Typhoon-09-V37-Platzhalter-Mix-Master", "Typhoon-02-Take-B-V01-Songcut-Vergleich", "TYPHOON-PLATZHALTER-V01-LANG", "Hoerkopie-TruePeak-Limiter"]) {
    assert.equal(sanitizeInfo(keep), keep);
  }
});

test("Hörindex parsing marks the listed version per song and take", () => {
  const { current, stand } = parseIndex("Stand 01.01.2030, 08:00 MEZ.\n| 09 | 01 | x | x | V37 | x |\n| 08 – Take B | 05 | x | x | V31 | x |\n");
  assert.ok(stand);
  assert.ok([...current].some((k) => k.includes("09") && k.includes("V37")));
  assert.ok([...current].some((k) => k.includes("08") && k.includes("B") && k.includes("V31")));
});

test("the admin always reads the stored catalog; a band session may get the cached copy", async () => {
  forgetCatalogCache();
  try {
    const store = new MemoryStore();
    await putJSON(store, "catalog.json", { songs: [], importedAt: 1 });
    assert.equal((await loadCatalog(store)).importedAt, 1);
    // A sync on another server instance stores a newer catalog.
    await putJSON(store, "catalog.json", { songs: [], importedAt: 2 });
    assert.equal((await catalogFor(store, "band")).importedAt, 1, "band: cached copy");
    assert.equal((await catalogFor(store, "admin")).importedAt, 2, "admin: the stored state right after the sync");
    assert.equal((await catalogFor(store, "band")).importedAt, 2, "the fresh read renews the cache");
  } finally {
    forgetCatalogCache();
  }
});

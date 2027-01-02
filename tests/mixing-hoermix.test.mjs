// Unit tests for the Hörmix upload and import of /mixing (hoermix.ts,
// audio-store.ts). Run: node --test tests/. Placeholder source, made-up
// hashes and a temporary directory only.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importCatalog } from "../src/lib/mixing/importer.ts";
import { importProduction } from "../src/lib/mixing/production.ts";
import { PlaceholderSource, PLACEHOLDER_PRODUCTION, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore, putJSON } from "../src/lib/mixing/store.ts";
import { allEntries, entrySig, findFile, liveShares, setShared, shareDocs, syncCatalog } from "../src/lib/mixing/catalog.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import {
  HM_MANIFEST_KEY,
  HM_MAX_BYTES,
  importHoermix,
  isHoermixSrc,
  okKey,
  parseManifest,
  parseOkName,
  readHoermix,
  titleKey,
  verifiedFrom,
} from "../src/lib/mixing/hoermix.ts";
import { DirAudioStore, HoermixSource } from "../src/lib/mixing/audio-store.ts";

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const OPTS = { folder: PLACEHOLDER_PRODUCTION, archiveDate: "29.12" };
const AT = Date.UTC(2027, 0, 2, 10);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const session = (role) => ({ role, name: role === "admin" ? "Mika" : "Jonas", nameKey: "k", created: 0, expires: Date.now() + 1e6, hash: "h" });

async function build() {
  const src = new PlaceholderSource();
  const { catalog, gaps } = await importCatalog(src, PLACEHOLDER_ROOT, ID_KEY, null, Date.UTC(2026, 11, 31));
  await importProduction(src, OPTS, ID_KEY, null, catalog, gaps);
  return catalog;
}

const variant = (key, label, name, size = 5_000_000) => ({ key, label, sha256: sha(name), size, name });
const set = (o) => ({ join: null, take: null, note: null, newest: true, version: "Live-2", ...o });
/** The sets of the real export, shortened to a few. */
function sample() {
  return {
    sets: [
      set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08b", variants: [variant("orgel", "mit Orgel", "Testlied-08b.mp3"), variant("ohne-orgel", "ohne Orgel", "Testlied-08b-Ohne-Orgel.mp3")] }),
      set({ day: "30.12", code: "03", title: "Zweites Testlied", song: "zweites", variants: [variant("orgel", "mit Orgel", "03-Live-2.mp3")] }),
      set({ day: "29.12", code: "02", title: "Zwei Takes", song: "zwei-takes", take: "Take A", note: "ohne Bass aufgenommen", variants: [variant("orgel", "mit Orgel", "02A-Live-2.mp3")] }),
      set({ day: "30.12", code: "36", title: "Işıklı Yol", song: "isikli-yol", take: "Take 1", variants: [variant("orgel", "mit Orgel", "36-Live-2.mp3"), variant("ohne-orgel", "ohne Orgel", "36-Live-2-Ohne-Orgel.mp3")] }),
      set({ day: "30.12", code: "38", title: "Işıklı Yol", song: "isikli-yol", take: "Take 2", variants: [variant("orgel", "mit Orgel", "38-Live-2.mp3"), variant("ohne-orgel", "ohne Orgel", "38-Live-2-Ohne-Orgel.mp3")] }),
    ],
  };
}
const manifestOf = (raw = sample()) => {
  const p = parseManifest(raw, AT);
  assert.ok("manifest" in p, JSON.stringify(p));
  return p.manifest;
};
/** Every file of a manifest as verified, except the names listed. */
function verifiedAll(manifest, except = []) {
  const v = new Map();
  for (const s of manifest.sets) for (const x of s.variants) if (!except.includes(x.name)) v.set(x.sha256, { size: x.size, at: AT });
  return v;
}
const hmEntries = (cat) => allEntries(cat).filter((x) => x.take.kind === "hoermix");

test("manifest: valid sets are normalized, everything else is refused with its place", () => {
  const m = manifestOf({ sets: [set({ day: "29.12.", code: "03m", title: "  Örnek Şarkı ", song: "ornek-sarki", variants: [variant("orgel", "mit Orgel", "03M-Live-2.mp3")] })] });
  assert.equal(m.v, 1);
  assert.equal(m.at, AT);
  assert.equal(m.sets[0].day, "29.12");
  assert.equal(m.sets[0].code, "03M");
  assert.equal(m.sets[0].title, "Örnek Şarkı");
  assert.equal(m.sets[0].take, null);
  const ok = sample();
  const bad = (mut) => {
    const raw = structuredClone(ok);
    mut(raw);
    const p = parseManifest(raw, AT);
    assert.ok("error" in p, "should fail");
    return p.error;
  };
  assert.match(bad((r) => (r.sets[0].day = "32.13")), /Satz 1: Tag/);
  assert.match(bad((r) => (r.sets[1].code = "3 M")), /Satz 2: Nummer/);
  assert.match(bad((r) => (r.sets[0].title = "<b>x</b>")), /Titel/);
  assert.match(bad((r) => (r.sets[0].song = "Örnek")), /Song-Schlüssel/);
  assert.match(bad((r) => (r.sets[0].join = "x")), /join/);
  assert.match(bad((r) => (r.sets[0].version = "../x")), /Version/);
  assert.match(bad((r) => delete r.sets[0].newest), /newest/);
  assert.match(bad((r) => (r.sets[0].variants = [])), /1–4 Varianten/);
  assert.match(bad((r) => (r.sets[0].variants[1].key = "orgel")), /Schlüssel/);
  assert.match(bad((r) => (r.sets[1].variants[0].sha256 = r.sets[0].variants[0].sha256)), /sha256/);
  assert.match(bad((r) => (r.sets[0].variants[0].sha256 = "ABC")), /sha256/);
  assert.match(bad((r) => (r.sets[0].variants[0].size = HM_MAX_BYTES + 1)), /Größe/);
  assert.match(bad((r) => (r.sets[0].variants[0].name = "Testlied-08b.wav")), /Dateiname/);
  assert.match(bad((r) => (r.sets[0].variants[0].name = "../../x.mp3")), /Dateiname/);
  assert.match(bad((r) => r.sets.push(structuredClone({ ...r.sets[0], variants: [variant("orgel", "mit Orgel", "other.mp3")] }))), /doppelt/);
  assert.match(bad((r) => (r.sets = Array.from({ length: 81 }, () => r.sets[0]))), /höchstens/);
  assert.ok("error" in parseManifest(null));
  assert.ok("error" in parseManifest({ sets: "x" }));
});

test("verified files: only well-formed check records count, the newest check wins", () => {
  const a = sha("a");
  const b = sha("b");
  assert.equal(okKey(a, 10, 5), `hoermix/ok/${a}-10-5.json`);
  assert.deepEqual(parseOkName(`${a}-10-5.json`), { sha: a, size: 10, at: 5 });
  assert.equal(parseOkName(`${a}-0-5.json`), null);
  assert.equal(parseOkName(`${a}-${HM_MAX_BYTES + 1}-5.json`), null);
  assert.equal(parseOkName(`${a.toUpperCase()}-10-5.json`), null);
  assert.equal(parseOkName(`${a}-10-5.json.tmp`), null);
  const v = verifiedFrom([`${a}-10-5.json`, `${a}-12-9.json`, `${b}-7-1.json`, "junk.json"]);
  assert.deepEqual(v.get(a), { size: 12, at: 9 });
  assert.deepEqual(v.get(b), { size: 7, at: 1 });
  assert.equal(v.size, 2);
  assert.ok(isHoermixSrc(`hm:${a}`));
  assert.ok(!isHoermixSrc("hm:../x"));
  assert.equal(titleKey("Işıklı Yol"), titleKey("isikli yol"));
  assert.equal(titleKey("Örnek Şarkı"), "orneksarki");
});

test("import: sets join the production group, the main song, or a song of their own", async () => {
  const cat = await build();
  const before = structuredClone(cat);
  const m = manifestOf();
  const places = importHoermix(m, verifiedAll(m), ID_KEY, cat);
  const how = Object.fromEntries(places.map((p) => [`${p.day}|${p.code}|${p.take ?? ""}`, p.how]));
  assert.deepEqual(how, { "29.12|01|": "production", "29.12|02|Take A": "main", "30.12|03|": "production", "30.12|36|Take 1": "own", "30.12|38|Take 2": "own" });
  assert.ok(places.every((p) => p.ready === p.of));

  // 01: the Hörmix group comes first in the song with the production V1.
  const s01 = cat.songs.find((s) => s.takes.some((t) => t.kind === "production" && t.src.includes(":p:29.12:01:")));
  assert.equal(s01.takes[0].kind, "hoermix");
  assert.equal(s01.takes[0].entries.length, 2);
  assert.deepEqual(s01.takes[0].entries.map((e) => e.code), ["08b mit Orgel", "08b ohne Orgel"]);
  assert.match(s01.takes[0].entries[0].label, /Hörmix 08b · Aufnahme 29\.12\. · mit Orgel · nicht gemastert/);
  assert.ok(s01.takes[0].entries.every((e) => e.newest === true && e.current === false && e.kind === "hoermix"));
  assert.equal(s01.takes[0].entries[0].files[0].role, "hoerkopie");
  assert.equal(s01.takes[0].entries[0].files[0].src, `hm:${sha("Testlied-08b.mp3")}`);
  // 02 Take A: main song "02 – Zwei Takes", with the note in every label.
  const s02 = cat.songs.find((s) => s.code === "02" && !s.src.startsWith("hm:"));
  assert.equal(s02.takes[0].kind, "hoermix");
  assert.equal(s02.takes[0].code, "Take A");
  assert.match(s02.takes[0].entries[0].label, /Take A · mit Orgel · nicht gemastert · ohne Bass aufgenommen/);
  // 36 and 38 share one song of their own, appended after the others.
  const own = cat.songs.filter((s) => s.src.startsWith("hm:song:"));
  assert.equal(own.length, 1);
  assert.equal(own[0].code, "36/38");
  assert.equal(own[0].label, "Işıklı Yol · Aufnahme 30.12.");
  assert.deepEqual(own[0].takes.map((t) => t.code), ["Take 1", "Take 2"]);
  assert.equal(cat.songs.at(-1), own[0]);

  // Nothing else changed: the earlier versions are all still there, as they were.
  const rest = (c) => c.songs.filter((s) => !s.src.startsWith("hm:")).map((s) => ({ ...s, takes: s.takes.filter((t) => t.kind !== "hoermix") }));
  assert.deepEqual(rest(cat), before.songs);
});

test("import: unverified files are left out with a warning; a second import replaces the first", async () => {
  const cat = await build();
  const m = manifestOf();
  importHoermix(m, verifiedAll(m, ["Testlied-08b-Ohne-Orgel.mp3", "36-Live-2.mp3", "36-Live-2-Ohne-Orgel.mp3"]), ID_KEY, cat);
  const codes = hmEntries(cat).map((x) => `${x.song.code}:${x.take.code}:${x.entry.code}`);
  assert.ok(codes.includes("01::08b mit Orgel"));
  assert.ok(!codes.some((c) => c.includes("08b ohne Orgel")));
  assert.ok(!codes.some((c) => c.startsWith("36/38:Take 1")) && !codes.some((c) => c.startsWith("36:")), codes.join(","));
  assert.ok(cat.warnings.some((w) => /29\.12\. · 01 · 08b: 1 Datei noch nicht geprüft/.test(w)));
  assert.ok(cat.warnings.some((w) => /36 · Take 1 · Live-2: 2 Dateien/.test(w)));
  // A verified file of another size does not count either.
  const wrong = verifiedAll(m);
  wrong.set(sha("Testlied-08b.mp3"), { size: 1, at: AT });
  const cat2 = await build();
  importHoermix(m, wrong, ID_KEY, cat2);
  assert.ok(!hmEntries(cat2).some((x) => x.entry.code === "08b mit Orgel"));

  // Importing again (the catalog kept from last time) gives the same result, once.
  const once = await build();
  importHoermix(m, verifiedAll(m), ID_KEY, once);
  const twice = structuredClone(once);
  twice.warnings = [];
  importHoermix(m, verifiedAll(m), ID_KEY, twice);
  assert.deepEqual(twice.songs, once.songs);
  // Without a manifest, all Hörmix groups and songs are gone again.
  importHoermix(null, new Map(), ID_KEY, twice);
  assert.equal(hmEntries(twice).length, 0);
  assert.ok(!twice.songs.some((s) => s.src.startsWith("hm:")));
  assert.deepEqual(twice.songs, (await build()).songs);
});

test("import: ids depend on the recording and version, not on the file", async () => {
  const m1 = manifestOf();
  const raw = sample();
  raw.sets[0].variants[0] = variant("orgel", "mit Orgel", "Testlied-08b-neu.mp3", 5_000_001);
  const m2 = manifestOf(raw);
  const a = await build();
  const b = await build();
  importHoermix(m1, verifiedAll(m1), ID_KEY, a);
  importHoermix(m2, verifiedAll(m2), ID_KEY, b);
  const ea = hmEntries(a).find((x) => x.entry.code === "08b mit Orgel").entry;
  const eb = hmEntries(b).find((x) => x.entry.code === "08b mit Orgel").entry;
  assert.equal(ea.id, eb.id, "notes stay with the version");
  assert.notEqual(ea.main, eb.main, "a new file is a new file");
  assert.notEqual(entrySig(ea), entrySig(eb), "so an earlier share no longer fits");
  // Another version of the same recording is another entry; newest first.
  const raw3 = sample();
  raw3.sets.push(set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08", newest: false, variants: [variant("orgel", "mit Orgel", "Testlied-08.mp3")] }));
  const m3 = manifestOf(raw3);
  const c = await build();
  importHoermix(m3, verifiedAll(m3), ID_KEY, c);
  const s01 = c.songs.find((s) => s.takes.some((t) => t.kind === "production" && t.src.includes(":p:29.12:01:")));
  const hm = s01.takes.filter((t) => t.kind === "hoermix");
  assert.equal(hm.length, 2);
  assert.match(hm[0].label, /^08b/);
  assert.match(hm[1].label, /^08 ·/);
  assert.notEqual(hm[0].entries[0].id, hm[1].entries[0].id);
  // join sends a set to another number's production group.
  const raw4 = sample();
  raw4.sets[2] = set({ day: "29.12", code: "09", join: "01", title: "Anders", song: "anders", version: "Live-3", variants: [variant("orgel", "mit Orgel", "09-Live-3.mp3")] });
  const m4 = manifestOf(raw4);
  const d = await build();
  const places = importHoermix(m4, verifiedAll(m4), ID_KEY, d);
  assert.equal(places.find((p) => p.code === "09").how, "production");
});

test("import: a placed group stays in its song when a production group turns up later", async () => {
  const m = manifestOf();
  const first = await build();
  importHoermix(m, verifiedAll(m), ID_KEY, first);
  const home02 = hmEntries(first).find((x) => x.take.code === "Take A").song.id;
  const home36 = hmEntries(first).find((x) => x.take.code === "Take 1").song.id;
  // Next import: production groups for 29.12 / 02 and 30.12 / 36 have appeared.
  const fake = (code, day) => ({ id: `PRODSONG${code}AAAAAAAAAAAAA`.slice(0, 22), src: `pf:p:${day}:${code}:x`, code, label: `Neu ${code}`, takes: [{ id: `PRODTAKE${code}AAAAAAAAAAAAA`.slice(0, 22), src: `pf:p:${day}:${code}:x`, kind: "production", code: "", label: `Aufnahme ${day}.`, entries: [] }] });
  const next = await build();
  next.songs.push(fake("02", "29.12"), fake("36", "30.12"));
  const places = importHoermix(m, verifiedAll(m), ID_KEY, next, first);
  assert.equal(places.find((p) => p.code === "02").how, "kept");
  assert.equal(places.find((p) => p.code === "36").how, "own");
  assert.equal(hmEntries(next).find((x) => x.take.code === "Take A").song.id, home02);
  assert.equal(hmEntries(next).find((x) => x.take.code === "Take 1").song.id, home36);
  // Without the earlier catalog they would go to the new groups.
  const fresh = await build();
  fresh.songs.push(fake("02", "29.12"), fake("36", "30.12"));
  const p2 = importHoermix(m, verifiedAll(m), ID_KEY, fresh);
  assert.equal(p2.find((p) => p.code === "02").how, "production");
  assert.equal(p2.find((p) => p.code === "36").how, "production");
  // "join" moves a group on purpose.
  const raw = sample();
  raw.sets[2].join = "01";
  const m2 = manifestOf(raw);
  const moved = await build();
  importHoermix(m2, verifiedAll(m2), ID_KEY, moved, first);
  assert.notEqual(hmEntries(moved).find((x) => x.take.code === "Take A").song.id, home02);
});

test("view: Hörmixe are hidden from the band until shared; earlier versions marked as such", async () => {
  const cat = await build();
  const m = manifestOf();
  importHoermix(m, verifiedAll(m), ID_KEY, cat);
  const s01 = cat.songs.find((s) => s.takes.some((t) => t.kind === "production" && t.src.includes(":p:29.12:01:")));
  const hm = s01.takes[0].entries[0];
  const prod = s01.takes.find((t) => t.kind === "production").entries[0];

  const admin = catalogView(cat, session("admin"), new Map(), {}, true);
  const a01 = admin.songs.find((s) => s.id === s01.id);
  assert.equal(a01.takes[0].kind, "hoermix");
  const av = a01.takes[0].entries[0];
  assert.equal(av.newest, true);
  assert.equal(av.superseded, undefined);
  assert.equal(av.mix, "Hörmix (MP3) · nicht gemastert");
  assert.equal(av.main.sha256, sha("Testlied-08b.mp3"), "admin download can check the file");
  assert.equal(av.shared, false);
  const ap = a01.takes.find((t) => t.kind === "production").entries[0];
  assert.equal(ap.superseded, true);
  assert.equal(ap.current, false);

  // Band: the production V1 is shared, the Hörmix is not.
  const shared = new Map([[prod.id, 1]]);
  const band = catalogView(cat, session("band"), shared, {}, true);
  const b01 = band.songs.find((s) => s.id === s01.id);
  assert.deepEqual(b01.takes.map((t) => t.kind), ["production"]);
  assert.equal(b01.takes[0].entries[0].superseded, undefined, "no hint of a hidden version");
  assert.ok(!band.songs.some((s) => s.takes.some((t) => t.kind === "hoermix")));
  assert.ok(!JSON.stringify(band).includes(sha("Testlied-08b.mp3")), "no file hash for the band");
  // Shared: the band sees it, without the hash, and the earlier version as earlier.
  shared.set(hm.id, 2);
  const band2 = catalogView(cat, session("band"), shared, {}, true);
  const b2 = band2.songs.find((s) => s.id === s01.id);
  assert.deepEqual(b2.takes.map((t) => t.kind), ["hoermix", "production"]);
  assert.equal(b2.takes[0].entries.length, 1, "only the shared variant");
  assert.equal(b2.takes[0].entries[0].newest, true);
  assert.equal(b2.takes[0].entries[0].main.sha256, undefined);
  assert.equal(b2.takes[1].entries[0].superseded, true);
  // Own song: not listed for the band at all.
  const own = cat.songs.find((s) => s.src.startsWith("hm:song:"));
  assert.ok(!band2.songs.some((s) => s.id === own.id));
});

test("sync: stored manifest and checks are imported; a broken manifest imports nothing and says so", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const m = manifestOf();
  const r0 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(hmEntries(r0.catalog).length, 0);
  await putJSON(store, HM_MANIFEST_KEY, m);
  const only = m.sets[0].variants[0];
  await putJSON(store, okKey(only.sha256, only.size, AT), { sha256: only.sha256, size: only.size, at: AT });
  const r1 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.deepEqual(hmEntries(r1.catalog).map((x) => x.entry.code), ["08b mit Orgel"]);
  assert.ok(r1.catalog.warnings.some((w) => /noch nicht geprüft/.test(w)));
  const loc = hmEntries(r1.catalog)[0];
  const f = findFile(r1.catalog, loc.entry.main);
  assert.equal(f.file.src, `hm:${only.sha256}`);
  assert.equal(f.file.modified, AT);
  // Sharing survives a new sync with the same file.
  await setShared(store, loc.entry.id, { sig: entrySig(loc.entry) });
  const r2 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.ok(liveShares(r2.catalog, await shareDocs(store)).live.has(loc.entry.id));
  // A re-check of the same file (new time) is a new fingerprint: share void.
  await putJSON(store, okKey(only.sha256, only.size, AT + 1000), { sha256: only.sha256, size: only.size, at: AT + 1000 });
  const r3 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.ok(!liveShares(r3.catalog, await shareDocs(store)).live.has(loc.entry.id));
  // Broken manifest: no Hörmix, a clear warning, the rest unchanged.
  await putJSON(store, HM_MANIFEST_KEY, { ...m, sets: [{ ...m.sets[0], code: "<x>" }] });
  const hm = await readHoermix(store);
  assert.equal(hm.manifest, null);
  assert.match(hm.problem, /ungültig/);
  const r4 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(hmEntries(r4.catalog).length, 0);
  assert.equal(r4.catalog.warnings[0], "Hörmix-Liste ungültig – keine Hörmixe eingelesen.");
  assert.equal(allEntries(r4.catalog).length, allEntries(r0.catalog).length);
});

test("sync: a store that cannot list the checks stops the sync and keeps the catalog", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const r0 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const list = store.list.bind(store);
  store.list = async (prefix, o) => {
    if (prefix.startsWith("hoermix")) throw Error("Storage list failed");
    return list(prefix, o);
  };
  await assert.rejects(syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS));
  store.list = list;
  const r1 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.deepEqual(r1.catalog.songs, r0.catalog.songs);
});

test("source: hm: ids are read from the audio store only, all else from the folder", async () => {
  const calls = [];
  const base = {
    kind: "drive",
    listFolder: async (id) => (calls.push(["list", id]), { items: [], complete: true }),
    fetchText: async (id) => (calls.push(["text", id]), ""),
    fetchAudio: async (id) => (calls.push(["audio", id]), { status: 200, body: new Uint8Array(1), start: 0, end: 0, total: 1, type: "audio/mpeg", modified: 1 }),
  };
  const audio = { kind: "dir", read: async (s, r) => (calls.push(["hm", s, r]), { status: 206, body: new Uint8Array(2), start: 0, end: 1, total: 9, type: "audio/mpeg", modified: 2 }) };
  const src = new HoermixSource(base, audio);
  assert.equal(src.kind, "drive");
  const a = sha("x");
  assert.equal((await src.fetchAudio(`hm:${a}`, { start: 0, end: 1 })).total, 9);
  assert.equal((await src.fetchAudio("drive-id", null)).total, 1);
  await assert.rejects(src.fetchAudio("hm:../../etc", null));
  await assert.rejects(src.fetchText(`hm:${a}`, 10));
  await assert.rejects(src.listFolder(`hm:${a}`));
  await assert.rejects(new HoermixSource(base, null).fetchAudio(`hm:${a}`, null));
  await src.listFolder("f");
  assert.deepEqual(calls, [["hm", a, { start: 0, end: 1 }], ["audio", "drive-id"], ["list", "f"]]);
});

test("local audio store: one-use ticket, exact size, never over an existing file", async () => {
  const root = await mkdtemp(join(tmpdir(), "hm-"));
  try {
    const store = new DirAudioStore(root);
    const data = randomBytes(300_000);
    const h = sha(data);
    const stream = (buf) => new Blob([buf]).stream();
    const t1 = await store.uploadTarget(h, data.length);
    assert.equal(t1.kind, "local");
    assert.equal(t1.path, `/api/mixing/hoermix-upload/${h}`);
    assert.equal(await store.acceptUpload(h, "wrong-token", stream(data)), "denied");
    assert.equal(await store.acceptUpload(h, t1.token, stream(data.subarray(1))), "size", "one byte short");
    assert.equal(await store.stat(h), null);
    assert.equal(await store.acceptUpload(h, t1.token, stream(data)), "denied", "ticket used up");
    const t2 = await store.uploadTarget(h, data.length);
    assert.equal(await store.acceptUpload(h, t2.token, stream(Buffer.concat([data, Buffer.from("x")]))), "size", "one byte too many");
    const t3 = await store.uploadTarget(h, data.length);
    assert.equal(await store.acceptUpload(h, t3.token, stream(data)), "ok");
    assert.deepEqual(await store.stat(h), { size: data.length });
    assert.deepEqual(await store.digest(h), { sha256: h, size: data.length });
    const t4 = await store.uploadTarget(h, data.length);
    assert.equal(await store.acceptUpload(h, t4.token, stream(randomBytes(data.length))), "exists");
    assert.deepEqual(await store.digest(h), { sha256: h, size: data.length }, "unchanged");
    const part = await store.read(h, { start: 200_000, end: 299_999 });
    assert.equal(part.status, 206);
    assert.equal(part.total, data.length);
    assert.ok(Buffer.from(part.body).equals(data.subarray(200_000, 300_000)));
    assert.equal(part.modified % 1000, 0);
    await assert.rejects(store.read(h, { start: 400_000, end: 400_001 }));
    assert.deepEqual((await store.usage()).buckets[0], { name: "local", public: false, files: 1, bytes: data.length, complete: true });
    assert.deepEqual((await readdir(join(root, "h"))).filter((n) => n.endsWith(".tmp")), []);
    await store.remove(h);
    assert.equal(await store.stat(h), null);
    assert.equal(await store.digest(h), null);
    await assert.rejects(store.uploadTarget("../x", 1));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

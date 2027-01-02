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
import { getJSON, MemoryStore, putJSON } from "../src/lib/mixing/store.ts";
import { allEntries, entrySig, findFile, liveShares, setShared, shareDocs, syncCatalog } from "../src/lib/mixing/catalog.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import {
  HM_LOCK_PREFIX,
  HM_MANIFEST_KEY,
  HM_MAX_BYTES,
  importHoermix,
  isHoermixSrc,
  LIST_INVALID,
  lockGen,
  lockKey,
  okKey,
  parseManifest,
  parseOkName,
  parseTicketId,
  readHoermix,
  readManifest,
  readVerified,
  ticketKey,
  titleKey,
  verifiedFrom,
} from "../src/lib/mixing/hoermix.ts";
import { assertPrivate, DirAudioStore, HoermixSource, rangeMatches, stagePath } from "../src/lib/mixing/audio-store.ts";
import { CHECK_MS, hoermixAdmin, LOCK_MS, OLD_LOCK_MS, STALE_MS, TICKET_MS } from "../src/lib/mixing/hoermix-admin.ts";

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

/**
 * Stand-in for the private Supabase bucket: refuses everything but its state
 * while public or missing, and its signed upload URL behaves as Supabase's:
 * one path, no overwrite, and still good for a new object at that path after
 * the last one was moved or deleted (until it expires).
 */
class FakeAudio {
  kind = "supabase";
  bucket = "private";
  files = new Map();
  staged = new Map();
  tokens = new Map();
  now = () => AT;
  async privacy() {
    return this.bucket;
  }
  async ensure() {
    if (this.bucket === "public") throw Error("Audio bucket is public");
    const created = this.bucket === "missing";
    this.bucket = "private";
    return created ? "created" : "exists";
  }
  async stat(h) {
    await assertPrivate(this);
    const f = this.files.get(h);
    return f ? { size: f.length } : null;
  }
  async read() {
    throw Error("not used");
  }
  async digest(h) {
    await assertPrivate(this);
    const f = this.files.get(h);
    return f ? { sha256: sha(f), size: f.length } : null;
  }
  async uploadTarget(tid) {
    await assertPrivate(this);
    const token = randomBytes(8).toString("hex");
    this.tokens.set(token, tid);
    return { kind: "supabase", url: "https://example.invalid", anonKey: "anon", bucket: "audio", path: stagePath(tid), token };
  }
  /** What the admin's tool does with the signed upload URL. */
  upload(token, data) {
    const tid = this.tokens.get(token);
    if (!tid) return "denied";
    if (this.staged.has(tid)) return "exists";
    this.staged.set(tid, { data: Buffer.from(data), at: this.now() });
    return "ok";
  }
  /** Runs while a staged object is being hashed (what else may happen meanwhile). */
  onDigest = null;
  async digestStaged(tid) {
    await assertPrivate(this);
    if (this.onDigest) await this.onDigest();
    const s = this.staged.get(tid);
    return s ? { sha256: sha(s.data), size: s.data.length } : null;
  }
  async adopt(tid, h) {
    await assertPrivate(this);
    if (!this.files.has(h)) {
      const s = this.staged.get(tid);
      if (!s) throw Error("Storage move failed");
      this.files.set(h, s.data);
    }
    this.staged.delete(tid);
  }
  async dropStaged(tids) {
    for (const t of tids) this.staged.delete(t);
  }
  async listStaged() {
    return [...this.staged].map(([tid, s]) => ({ tid, at: s.at }));
  }
  async remove(h) {
    this.files.delete(h);
  }
  async usage() {
    return { buckets: [] };
  }
}

/** Every file of the given sets stored and checked by the server (only the sizes matter here). */
async function checkedAll(a, sets) {
  for (const s of sets)
    for (const v of s.variants) {
      a.audio.files.set(v.sha256, { length: v.size });
      await putJSON(a.store, okKey(v.sha256, v.size, AT), { sha256: v.sha256, size: v.size, at: AT });
    }
}

/** The admin's Hörmix actions on a stand-in store and bucket, with a clock. */
function adminOf(audio = new FakeAudio(), store = new MemoryStore()) {
  let clock = AT;
  audio.now = () => clock;
  const deps = { store, audio, loadCatalog: async () => null, idKey: async () => ID_KEY, now: () => clock };
  return {
    store,
    audio,
    call: (body) => hoermixAdmin(body, deps),
    now: () => clock,
    tick: (ms) => {
      clock += ms;
    },
  };
}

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
  assert.equal(places.find((p) => p.code === "36").how, "kept", "its own song stays too");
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
  assert.equal(av.mix, "MP3 · nicht gemastert");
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

test("import: a group keeps its song when the song key changes or its song is missing for a while", async () => {
  const m = manifestOf();
  const first = await build();
  importHoermix(m, verifiedAll(m), ID_KEY, first);
  const home02 = hmEntries(first).find((x) => x.take.code === "Take A").song.id;
  const home36 = hmEntries(first).find((x) => x.take.code === "Take 1").song.id;
  // Next import: the song of 02 is missing (its folder is away), and 36/38 got another song key.
  const next = await build();
  next.songs = next.songs.filter((s) => s.id !== home02);
  const raw = sample();
  raw.sets[3].song = "isikli-yol-neu";
  raw.sets[4].song = "isikli-yol-neu";
  const m2 = manifestOf(raw);
  const places = importHoermix(m2, verifiedAll(m2), ID_KEY, next, first);
  assert.deepEqual(places.filter((p) => ["02", "36", "38"].includes(p.code)).map((p) => p.how), ["kept", "kept", "kept"]);
  const a = hmEntries(next).find((x) => x.take.code === "Take A");
  assert.equal(a.song.id, home02, "notes stay under the same song");
  assert.equal(a.song.code, "02");
  assert.equal(a.song.src, `hm:keep:${home02}`);
  const t1 = hmEntries(next).find((x) => x.take.code === "Take 1");
  const t2 = hmEntries(next).find((x) => x.take.code === "Take 2");
  assert.equal(t1.song.id, home36);
  assert.equal(t2.song, t1.song, "one song, as before");
  assert.equal(next.songs.filter((s) => s.id === home36).length, 1);
  assert.equal(new Set(next.songs.map((s) => s.id)).size, next.songs.length, "no id twice");
  // The song is back: the group goes into it again, the stand-in is gone.
  const back = await build();
  importHoermix(m2, verifiedAll(m2), ID_KEY, back, next);
  const a2 = hmEntries(back).find((x) => x.take.code === "Take A");
  assert.equal(a2.song.id, home02);
  assert.ok(!a2.song.src.startsWith("hm:"));
  assert.ok(!back.songs.some((s) => s.src.startsWith("hm:keep:")));
  assert.equal(hmEntries(back).find((x) => x.take.code === "Take 1").song.id, home36);
});

test("sync: stored manifest and checks are imported; a broken list stops the sync and keeps the catalog", async () => {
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
  // Broken list (a field or the JSON itself): the sync stops before saving,
  // the last catalog stays with its Hörmixe and where they were.
  const saved = await store.get("catalog.json");
  for (const broken of [JSON.stringify({ ...m, sets: [{ ...m.sets[0], code: "<x>" }] }), '{"v":1,"sets":[', "null"]) {
    await store.put(HM_MANIFEST_KEY, broken);
    await assert.rejects(readHoermix(store), new RegExp(LIST_INVALID));
    await assert.rejects(syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS), new RegExp(LIST_INVALID));
    assert.deepEqual(await store.get("catalog.json"), saved, "catalog unchanged");
  }
  // A store that cannot read the list stops it too.
  await putJSON(store, HM_MANIFEST_KEY, m);
  const get = store.get.bind(store);
  store.get = async (key) => {
    if (key === HM_MANIFEST_KEY) throw Error("Storage read failed");
    return get(key);
  };
  await assert.rejects(syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS), /Storage read failed/);
  store.get = get;
  assert.deepEqual(await store.get("catalog.json"), saved);
  const r4 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.deepEqual(hmEntries(r4.catalog).map((x) => x.entry.code), ["08b mit Orgel"]);
  assert.equal(allEntries(r4.catalog).length, allEntries(r0.catalog).length + 1);
});

test("sync: a public or missing audio bucket stops a sync with Hörmixe; without any, the rest syncs", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const audio = new FakeAudio();
  const r0 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS, audio);
  const saved = await store.get("catalog.json");
  await putJSON(store, HM_MANIFEST_KEY, manifestOf());
  audio.bucket = "public";
  await assert.rejects(syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS, audio), /Audio bucket is public/);
  audio.bucket = "missing";
  await assert.rejects(syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS, audio), /Audio bucket missing/);
  assert.deepEqual(await store.get("catalog.json"), saved);
  await store.del([HM_MANIFEST_KEY]);
  audio.bucket = "public";
  const r1 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS, audio);
  assert.deepEqual(r1.catalog.songs, r0.catalog.songs);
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

test("local audio store: one-use token for one staging path, exact size, moved to its place only by the server", async () => {
  const root = await mkdtemp(join(tmpdir(), "hm-"));
  try {
    const store = new DirAudioStore(root);
    const data = randomBytes(300_000);
    const h = sha(data);
    const tid = randomBytes(16).toString("hex");
    const stream = (buf) => new Blob([buf]).stream();
    const t1 = await store.uploadTarget(tid, data.length);
    assert.equal(t1.kind, "local");
    assert.equal(t1.path, `/api/mixing/hoermix-upload/${tid}`);
    assert.equal(await store.acceptUpload(tid, "wrong-token", stream(data)), "denied");
    assert.equal(await store.acceptUpload(randomBytes(16).toString("hex"), t1.token, stream(data)), "denied", "another path");
    assert.equal(await store.acceptUpload(tid, t1.token, stream(data.subarray(1))), "size", "one byte short");
    assert.equal(await store.digestStaged(tid), null);
    assert.equal(await store.acceptUpload(tid, t1.token, stream(data)), "denied", "token used up");
    // One ticket per upload id; a file id is no upload id.
    const tidB = randomBytes(16).toString("hex");
    const tB = await store.uploadTarget(tidB, data.length);
    await assert.rejects(store.uploadTarget(tidB, data.length));
    assert.equal(await store.acceptUpload(tidB, tB.token, stream(Buffer.concat([data, Buffer.from("x")]))), "size", "one byte too many");
    // The upload lands in staging only.
    const t3 = await store.uploadTarget(tid, data.length);
    assert.equal(await store.acceptUpload(tid, t3.token, stream(data)), "ok");
    assert.equal(await store.stat(h), null, "not in its place before the server's check");
    assert.deepEqual(await store.digestStaged(tid), { sha256: h, size: data.length });
    const t4 = await store.uploadTarget(tid, data.length);
    assert.equal(await store.acceptUpload(tid, t4.token, stream(randomBytes(data.length))), "exists", "no overwrite of a staged upload");
    assert.deepEqual(await store.digestStaged(tid), { sha256: h, size: data.length });
    assert.deepEqual((await store.listStaged()).map((x) => x.tid), [tid]);
    await store.adopt(tid, h);
    assert.deepEqual(await store.stat(h), { size: data.length });
    assert.deepEqual(await store.digest(h), { sha256: h, size: data.length });
    assert.equal(await store.digestStaged(tid), null, "staging object gone");
    // A second upload of the same file: the one in its place stays.
    const tid2 = randomBytes(16).toString("hex");
    const t5 = await store.uploadTarget(tid2, data.length);
    assert.equal(await store.acceptUpload(tid2, t5.token, stream(data)), "ok");
    await store.adopt(tid2, h);
    assert.deepEqual(await store.digest(h), { sha256: h, size: data.length });
    assert.deepEqual(await store.listStaged(), []);
    const part = await store.read(h, { start: 200_000, end: 299_999 });
    assert.equal(part.status, 206);
    assert.equal(part.total, data.length);
    assert.ok(Buffer.from(part.body).equals(data.subarray(200_000, 300_000)));
    assert.equal(part.modified % 1000, 0);
    await assert.rejects(store.read(h, { start: 400_000, end: 400_001 }));
    assert.deepEqual((await store.usage()).buckets[0], { name: "local", public: false, files: 1, bytes: data.length, complete: true });
    assert.deepEqual((await readdir(join(root, "u"))).filter((n) => n.endsWith(".tmp")), []);
    await store.remove(h);
    assert.equal(await store.stat(h), null);
    assert.equal(await store.digest(h), null);
    await assert.rejects(store.uploadTarget("../x", 1));
    await assert.rejects(store.uploadTarget(h, 1));
    await assert.rejects(store.adopt("../x", h));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("range check: a 206 answer must be exactly the part asked for", () => {
  assert.ok(rangeMatches({ start: 0, end: 99 }, { start: 0, end: 99, total: 1000 }));
  assert.ok(rangeMatches({ start: 900, end: 2000 }, { start: 900, end: 999, total: 1000 }), "cut at the end of the file");
  assert.ok(!rangeMatches({ start: 100, end: 199 }, { start: 0, end: 99, total: 1000 }), "another part");
  assert.ok(!rangeMatches({ start: 0, end: 99 }, { start: 0, end: 50, total: 1000 }), "short");
  assert.ok(!rangeMatches({ start: 0, end: 99 }, { start: 0, end: 199, total: 1000 }), "long");
  assert.ok(!rangeMatches({ start: 0, end: 99 }, { start: 0, end: 99, total: 0 }));
});

test("admin: a ticket is checked once; uploads go to a staging object, never to the file's place", async () => {
  const a = adminOf();
  const data = randomBytes(5000);
  const h = sha(data);
  const t = await a.call({ action: "ticket", sha256: h, size: data.length });
  assert.equal(t.status, 200);
  assert.equal(t.body.state, "upload");
  const { tid, exp } = parseTicketId(t.body.ticket);
  assert.equal(exp, AT + TICKET_MS);
  assert.equal(t.body.target.path, `u/${tid}.mp3`);
  assert.ok(!t.body.ticket.includes(h) && !t.body.target.path.includes(h));
  assert.equal(a.audio.upload(t.body.target.token, data), "ok");
  assert.equal(a.audio.upload(t.body.target.token, data), "exists", "no overwrite of a staged upload");
  const v = await a.call({ action: "verify", sha256: h, size: data.length, ticket: t.body.ticket });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.ok(a.audio.files.get(h).equals(data));
  assert.equal(a.audio.staged.size, 0);
  assert.equal(await a.store.get(ticketKey(t.body.ticket)), null, "ticket used up");
  assert.deepEqual([...(await readVerified(a.store)).keys()], [h]);
  // The signed URL still writes its path (as Supabase's does until it expires):
  // that object is never checked, never moved, and swept later.
  assert.equal(a.audio.upload(t.body.target.token, randomBytes(5000)), "ok");
  const again = await a.call({ action: "verify", sha256: h, size: data.length, ticket: t.body.ticket });
  assert.equal(again.status, 422);
  assert.equal(again.body.reason, "ticket");
  assert.ok(a.audio.files.get(h).equals(data), "the checked file is untouched");
  assert.equal((await a.call({ action: "ticket", sha256: h, size: data.length })).body.state, "verified");
  a.tick(STALE_MS + 1);
  const other = await a.call({ action: "ticket", sha256: sha("other"), size: 10 });
  assert.equal(other.body.state, "upload");
  assert.ok(!a.audio.staged.has(tid), "swept: no live ticket for it");
  assert.ok(a.audio.files.get(h).equals(data));
});

test("admin: wrong bytes, wrong size, another file's ticket, an expired or altered ticket are all refused", async () => {
  const a = adminOf();
  const data = randomBytes(5000);
  const h = sha(data);
  const ticket = async () => (await a.call({ action: "ticket", sha256: h, size: data.length })).body;
  const verify = (t, of = h, size = data.length) => a.call({ action: "verify", sha256: of, size, ticket: t });
  const reason = async (p) => {
    const r = await p;
    assert.equal(r.status, 422, JSON.stringify(r.body));
    return r.body.reason;
  };
  // Same size, other bytes.
  let t = await ticket();
  const swapped = Buffer.from(data);
  swapped[10] ^= 1;
  a.audio.upload(t.target.token, swapped);
  assert.equal(await reason(verify(t.ticket)), "hash");
  assert.equal(a.audio.staged.size, 0, "dropped");
  assert.equal(await reason(verify(t.ticket)), "ticket", "checked once");
  // Short.
  t = await ticket();
  a.audio.upload(t.target.token, data.subarray(1));
  assert.equal(await reason(verify(t.ticket)), "size");
  // Nothing uploaded.
  t = await ticket();
  assert.equal(await reason(verify(t.ticket)), "missing");
  // The right bytes under a ticket for another file (or size) do not count, and use it up.
  t = await ticket();
  a.audio.upload(t.target.token, data);
  assert.equal(await reason(verify(t.ticket, sha("x"))), "ticket");
  assert.equal(await reason(verify(t.ticket)), "ticket");
  t = await ticket();
  a.audio.upload(t.target.token, data);
  assert.equal(await reason(verify(t.ticket, h, data.length + 1)), "ticket");
  // Expired.
  t = await ticket();
  a.audio.upload(t.target.token, data);
  a.tick(TICKET_MS + 1);
  assert.equal(await reason(verify(t.ticket)), "ticket");
  // Another expiry written into the id: another record, none there.
  t = await ticket();
  a.audio.upload(t.target.token, data);
  const { tid, exp } = parseTicketId(t.ticket);
  assert.equal(await reason(verify(`${tid}-${exp + 1}`)), "ticket");
  assert.equal((await a.call({ action: "verify", sha256: h, size: data.length, ticket: "../x" })).status, 400);
  assert.equal(a.audio.files.size, 0, "nothing reached a file's place");
  assert.equal((await readVerified(a.store)).size, 0);
  // The real ticket is still good.
  assert.equal((await verify(t.ticket)).status, 200);
  assert.ok(a.audio.files.get(h).equals(data));
});

test("admin: a check without a ticket leaves no stale check behind", async () => {
  const a = adminOf();
  const data = randomBytes(4000);
  const h = sha(data);
  const verify = (size = data.length) => a.call({ action: "verify", sha256: h, size });
  // In its place (an earlier upload whose check did not finish): checked and recorded.
  a.audio.files.set(h, data);
  assert.equal((await verify()).status, 200);
  assert.ok((await readVerified(a.store)).has(h));
  // Then replaced by other bytes: the check and the object go.
  a.audio.files.set(h, randomBytes(4000));
  const r = await verify();
  assert.equal(r.body.reason, "hash");
  assert.equal((await readVerified(a.store)).size, 0);
  assert.equal(a.audio.files.size, 0);
  // Gone from the bucket: the check goes too.
  a.audio.files.set(h, data);
  assert.equal((await verify()).status, 200);
  a.audio.files.delete(h);
  assert.equal((await verify()).body.reason, "missing");
  assert.equal((await readVerified(a.store)).size, 0);
  // Only the announced size is wrong: the file stays, nothing is recorded.
  a.audio.files.set(h, data);
  assert.equal((await verify(data.length + 1)).body.reason, "size");
  assert.ok(a.audio.files.has(h));
  assert.equal((await readVerified(a.store)).size, 0);
  // A ticket for a file in its place without a check: "uploaded", the stale check is gone.
  await putJSON(a.store, okKey(h, 1, AT), { sha256: h, size: 1, at: AT });
  assert.equal((await a.call({ action: "ticket", sha256: h, size: data.length })).body.state, "uploaded");
  assert.equal((await readVerified(a.store)).size, 0);
});

test("admin: a public or missing bucket stops every upload, check, listing and publish; status says so", async () => {
  const a = adminOf();
  const h = sha("x");
  const m = sample();
  a.audio.bucket = "public";
  for (const body of [
    { action: "ticket", sha256: h, size: 10 },
    { action: "verify", sha256: h, size: 10 },
    { action: "verify", sha256: h, size: 10, ticket: `${"a".repeat(32)}-${AT + 1}` },
    { action: "verified" },
    { action: "plan", manifest: m },
    { action: "manifest", manifest: m },
    { action: "prepare" },
  ])
    await assert.rejects(a.call(body), /Audio bucket is public/, body.action);
  const s = await a.call({ action: "status" });
  assert.equal(s.status, 200);
  assert.equal(s.body.bucket, "public");
  assert.equal(await a.store.get(HM_MANIFEST_KEY), null);
  a.audio.bucket = "missing";
  await assert.rejects(a.call({ action: "verified" }), /Audio bucket missing/);
  assert.equal((await a.call({ action: "status" })).body.bucket, "missing");
  // "prepare" and a ticket set up a missing bucket, as a private one.
  assert.equal((await a.call({ action: "prepare" })).body.bucket, "created");
  assert.equal(a.audio.bucket, "private");
  const t = await a.call({ action: "ticket", sha256: h, size: 10 });
  assert.equal(t.body.state, "upload");
  // Made public between upload and check: the check refuses, nothing moves.
  a.audio.upload(t.body.target.token, Buffer.from("0123456789"));
  a.audio.bucket = "public";
  await assert.rejects(a.call({ action: "verify", sha256: h, size: 10, ticket: t.body.ticket }), /public/);
  assert.equal(a.audio.files.size, 0);
  // Deleting a file works whatever the state.
  assert.equal((await a.call({ action: "remove", sha256: h })).status, 200);
});

test("admin: publishing changes only the sets given; a broken stored list takes a full replace", async () => {
  const a = adminOf();
  const m = sample();
  const changed = structuredClone(m.sets[0]);
  changed.variants = [variant("orgel", "mit Orgel", "Testlied-08b-neu.mp3")];
  await checkedAll(a, [...m.sets, changed]);
  const saved = async () => (await readManifest(a.store)).sets.map((s) => `${s.code}|${s.take ?? ""}`);
  const r1 = await a.call({ action: "manifest", manifest: { sets: [m.sets[0], m.sets[1]] } });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.saved, true);
  assert.equal(r1.body.sets, 2);
  assert.ok(!JSON.stringify(r1.body.placements).includes("Testlied"), "placements carry no title");
  const r2 = await a.call({ action: "manifest", manifest: { sets: [m.sets[2]] } });
  assert.equal(r2.body.sets, 3);
  assert.deepEqual((await saved()).sort(), ["01|", "02|Take A", "03|"]);
  // A new upload of a stored set replaces it, once.
  assert.equal((await a.call({ action: "manifest", manifest: { sets: [changed] } })).body.sets, 3);
  const s01 = (await readManifest(a.store)).sets.find((s) => s.code === "01");
  assert.deepEqual(s01.variants.map((v) => v.sha256), [sha("Testlied-08b-neu.mp3")]);
  // plan: the merged result, nothing saved.
  const p = await a.call({ action: "plan", manifest: { sets: [m.sets[3]] } });
  assert.equal(p.body.saved, false);
  assert.equal(p.body.sets, 4);
  assert.equal((await saved()).length, 3);
  // A merge that would repeat a file of another stored set is refused.
  const dup = structuredClone(m.sets[3]);
  dup.variants = [{ ...dup.variants[0], sha256: sha("02A-Live-2.mp3") }];
  assert.equal((await a.call({ action: "manifest", manifest: { sets: [dup] } })).status, 400);
  assert.equal((await saved()).length, 3);
  // replace: exactly the sets given.
  const r4 = await a.call({ action: "manifest", manifest: { sets: [m.sets[3]] }, mode: "replace" });
  assert.equal(r4.body.sets, 1);
  assert.deepEqual(await saved(), ["36|Take 1"]);
  // A broken stored list: no merge into it, status says so, a replace repairs it.
  await a.store.put(HM_MANIFEST_KEY, '{"sets": [');
  const r5 = await a.call({ action: "manifest", manifest: { sets: [m.sets[0]] } });
  assert.equal(r5.status, 409);
  assert.match(r5.body.error, /--replace/);
  const st = await a.call({ action: "status" });
  assert.equal(st.body.manifest, null);
  assert.match(st.body.problem, /ungültig/);
  const r6 = await a.call({ action: "manifest", manifest: { sets: [m.sets[0]] }, mode: "replace" });
  assert.equal(r6.status, 200);
  assert.deepEqual(await saved(), ["01|"]);
  assert.equal((await a.call({ action: "status" })).body.problem, null);
  assert.deepEqual(await heldLocks(a.store), [], "the list lock is released");
});

test("admin: of checks of one ticket at the same time exactly one runs; nothing else touches its staging object meanwhile", async () => {
  const a = adminOf();
  const data = randomBytes(6000);
  const h = sha(data);
  const t = (await a.call({ action: "ticket", sha256: h, size: data.length })).body;
  a.audio.upload(t.target.token, data);
  const verify = () => a.call({ action: "verify", sha256: h, size: data.length, ticket: t.ticket });
  // While the one check hashes: time passes, another ticket sweeps, and the
  // same upload URL tries to write the path again.
  let during = null;
  a.audio.onDigest = async () => {
    a.audio.onDigest = null;
    a.tick(STALE_MS + 1);
    await a.call({ action: "ticket", sha256: sha("y"), size: 10 });
    during = { staged: a.audio.staged.has(parseTicketId(t.ticket).tid), rewrite: a.audio.upload(t.target.token, randomBytes(6000)) };
  };
  const results = await Promise.all([verify(), verify(), verify()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 422, 422], JSON.stringify(results.map((r) => r.body)));
  assert.ok(results.filter((r) => r.status === 422).every((r) => r.body.reason === "ticket"));
  assert.deepEqual(during, { staged: true, rewrite: "exists" }, "the staging object stays and cannot be overwritten during the check");
  assert.ok(a.audio.files.get(h).equals(data), "exactly the checked bytes");
  assert.equal(a.audio.staged.size, 0);
  assert.equal((await verify()).body.reason, "ticket", "and never again");
});

test("admin: a check starts only with enough of its ticket left", async () => {
  const a = adminOf();
  const data = randomBytes(3000);
  const h = sha(data);
  const t = (await a.call({ action: "ticket", sha256: h, size: data.length })).body;
  a.audio.upload(t.target.token, data);
  a.tick(TICKET_MS - CHECK_MS + 1);
  const r = await a.call({ action: "verify", sha256: h, size: data.length, ticket: t.ticket });
  assert.equal(r.body.reason, "ticket");
  assert.equal(a.audio.files.size, 0);
});

test("admin: publish saves only files the server has checked and that are in their place", async () => {
  const a = adminOf();
  const m = sample();
  const one = { sets: [m.sets[1]] };
  const v = m.sets[1].variants[0];
  // Not checked at all.
  let r = await a.call({ action: "manifest", manifest: one });
  assert.equal(r.status, 409);
  assert.equal(r.body.unchecked, 1);
  assert.match(r.body.error, /nicht geprüft/);
  assert.equal(await a.store.get(HM_MANIFEST_KEY), null);
  // Checked, but the object is gone (or of another size).
  await putJSON(a.store, okKey(v.sha256, v.size, AT), { sha256: v.sha256, size: v.size, at: AT });
  assert.equal((await a.call({ action: "manifest", manifest: one })).status, 409);
  a.audio.files.set(v.sha256, { length: v.size - 1 });
  assert.equal((await a.call({ action: "manifest", manifest: one })).status, 409);
  assert.equal(await a.store.get(HM_MANIFEST_KEY), null);
  // plan still shows where the set would go (nothing saved).
  const p = await a.call({ action: "plan", manifest: one });
  assert.equal(p.status, 200);
  assert.equal(p.body.saved, false);
  assert.equal(p.body.placements.length, 1);
  assert.equal(await a.store.get(HM_MANIFEST_KEY), null);
  // Both: saved.
  a.audio.files.set(v.sha256, { length: v.size });
  r = await a.call({ action: "manifest", manifest: one });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await readManifest(a.store)).sets.length, 1);
});

/** The lock generations in the store, lowest first. */
async function lockGens(store) {
  return (await store.list(HM_LOCK_PREFIX)).map((e) => lockGen(e.name)).sort((x, y) => x - y);
}

/** Lock generations not marked done (held, or left by a request that died). */
async function heldLocks(store) {
  const out = [];
  for (const n of await lockGens(store)) if (!(await getJSON(store, lockKey(n)))?.done) out.push(n);
  return out;
}

test("admin: one publish at a time; a lock left by a dead request blocks for LOCK_MS only", async () => {
  const a = adminOf();
  const m = sample();
  await checkedAll(a, m.sets);
  // Held by another publish right now.
  await putJSON(a.store, lockKey(0), { owner: "other", at: AT });
  const busy = await a.call({ action: "manifest", manifest: { sets: [m.sets[0]] } });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /läuft gerade/);
  assert.equal(await a.store.get(HM_MANIFEST_KEY), null);
  // Left behind: after LOCK_MS the next generation is taken, and released.
  a.tick(LOCK_MS + 1);
  assert.equal((await a.call({ action: "manifest", manifest: { sets: [m.sets[0]] } })).status, 200);
  assert.deepEqual(await lockGens(a.store), [0, 1]);
  assert.equal((await getJSON(a.store, lockKey(0))).owner, "other", "the dead lock is left as it is");
  assert.deepEqual(await heldLocks(a.store), [0]);
  // Several at the same time: each either lands in the list or is told to try again; none is lost.
  const results = await Promise.all([1, 2, 3].map((i) => a.call({ action: "manifest", manifest: { sets: [m.sets[i]] } })));
  const list = (await readManifest(a.store)).sets.map((s) => `${s.code}|${s.take ?? ""}`);
  for (const [n, r] of results.entries()) {
    const s = m.sets[n + 1];
    if (r.status === 200) assert.ok(list.includes(`${s.code}|${s.take ?? ""}`), `set ${n + 1} lost`);
    else assert.match(r.body.error, /läuft gerade/);
  }
  assert.ok(results.some((r) => r.status === 200));
  assert.ok(list.includes("01|"), "the earlier set stays");
  assert.deepEqual(await heldLocks(a.store), [0]);
});

/**
 * A store whose next read or create of a key can run something first, whose
 * next listing of the locks can be an old one, and whose lock releases can fail.
 */
class LockStore extends MemoryStore {
  beforeGet = new Map();
  beforePut = new Map();
  lockList = null;
  failRelease = false;
  async hook(map, key) {
    const fn = map.get(key);
    if (fn) {
      map.delete(key);
      await fn();
    }
  }
  async get(key) {
    await this.hook(this.beforeGet, key);
    return super.get(key);
  }
  async put(key, data, opts) {
    await this.hook(this.beforePut, key);
    if (this.failRelease && !opts?.ifAbsent && key.startsWith(HM_LOCK_PREFIX + "/")) throw Error("store unavailable");
    return super.put(key, data, opts);
  }
  async list(prefix, opts) {
    if (prefix === HM_LOCK_PREFIX && this.lockList) {
      const old = this.lockList;
      this.lockList = null;
      return old.map((n) => ({ name: `${n}.json`, dir: false }));
    }
    return super.list(prefix, opts);
  }
}

test("admin: a request that saw an old state of the lock never holds it beside another", async () => {
  const store = new LockStore();
  const a = adminOf(new FakeAudio(), store);
  const m = sample();
  await checkedAll(a, m.sets);
  const publish = (i) => a.call({ action: "manifest", manifest: { sets: [m.sets[i]] } });
  await putJSON(store, lockKey(0), { owner: "dead", at: AT });
  a.tick(LOCK_MS + 1);
  const live = { owner: "live", at: a.now() };
  await putJSON(store, lockKey(1), live);
  // It still lists only the dead generation: the next one is taken, so 409.
  store.lockList = [0];
  const late = await publish(0);
  assert.equal(late.status, 409);
  assert.match(late.body.error, /läuft gerade/);
  assert.deepEqual(await getJSON(store, lockKey(1)), live, "the live lock is untouched");
  assert.equal(await store.get(HM_MANIFEST_KEY), null);
  // It read the dead generation; before it creates the next, that one is
  // taken, used and released, and another request holds the one after: 409.
  await putJSON(store, lockKey(1), { ...live, done: true });
  a.tick(OLD_LOCK_MS);
  store.beforePut.set(lockKey(2), async () => {
    assert.equal((await publish(1)).status, 200);
    await putJSON(store, lockKey(3), { owner: "live2", at: a.now() });
  });
  store.lockList = [1];
  assert.equal((await publish(0)).status, 409);
  assert.deepEqual(await heldLocks(store), [3], "only the other holder");
  assert.deepEqual((await readManifest(store)).sets.map((s) => s.code), ["03"]);
});

test("admin: a lock generation deleted between listing and reading is looked up again; an unreadable one is free", async () => {
  const store = new LockStore();
  const a = adminOf(new FakeAudio(), store);
  const m = sample();
  await checkedAll(a, m.sets);
  const publish = (i) => a.call({ action: "manifest", manifest: { sets: [m.sets[i]] } });
  await putJSON(store, lockKey(4), { owner: "old", at: AT, done: true });
  // A newer holder deletes it (old) right before it is read, and still holds its own.
  store.beforeGet.set(lockKey(4), async () => {
    await putJSON(store, lockKey(5), { owner: "newer", at: a.now() });
    await store.del([lockKey(4)]);
  });
  assert.equal((await publish(0)).status, 409);
  assert.deepEqual(await heldLocks(store), [5]);
  // Released: the next one is taken.
  await putJSON(store, lockKey(5), { owner: "newer", at: a.now(), done: true });
  assert.equal((await publish(0)).status, 200);
  assert.deepEqual(await lockGens(store), [5, 6]);
  // Not readable (never written by this code): counts as free, not as a lock forever.
  await store.put(lockKey(7), "{");
  assert.equal((await publish(1)).status, 200);
  assert.deepEqual(await lockGens(store), [5, 6, 7, 8]);
  assert.deepEqual(await heldLocks(store), [7]);
});

test("admin: lock generations below the holder's own go an hour on", async () => {
  const store = new LockStore();
  const a = adminOf(new FakeAudio(), store);
  const m = sample();
  await checkedAll(a, m.sets);
  const publish = (i) => a.call({ action: "manifest", manifest: { sets: [m.sets[i]] } });
  await store.put(lockKey(0), "not json");
  await putJSON(store, lockKey(1), { owner: "x", at: AT, done: true });
  assert.equal((await publish(0)).status, 200);
  assert.deepEqual(await lockGens(store), [0, 1, 2], "nothing old yet");
  a.tick(OLD_LOCK_MS + 1);
  await putJSON(store, lockKey(3), { owner: "y", at: a.now(), done: true });
  assert.equal((await publish(1)).status, 200);
  // 0 (unreadable, created before 1), 1 and 2 are over an hour old; 3 is not.
  assert.deepEqual(await lockGens(store), [3, 4]);
  assert.deepEqual(await heldLocks(store), []);
});

test("admin: requests that die holding the lock block the next for LOCK_MS each, however often", async () => {
  const store = new LockStore();
  const a = adminOf(new FakeAudio(), store);
  const m = sample();
  await checkedAll(a, m.sets);
  const publish = () => a.call({ action: "manifest", manifest: { sets: [m.sets[0]] } });
  // A release that never comes (the request died after its work).
  store.failRelease = true;
  for (let i = 0; i < 12; i++) {
    assert.equal((await publish()).status, 200, `round ${i}`);
    assert.equal((await publish()).status, 409, `round ${i}: still held`);
    a.tick(LOCK_MS + 1);
  }
  store.failRelease = false;
  assert.equal((await publish()).status, 200);
  assert.equal((await lockGens(store)).length, 13);
  assert.equal((await heldLocks(store)).length, 12);
  a.tick(OLD_LOCK_MS + 1);
  assert.equal((await publish()).status, 200);
  assert.deepEqual(await lockGens(store), [13], "the dead ones go an hour on");
  assert.deepEqual(await heldLocks(store), []);
});

test("admin: no check or file is deleted while a publish runs", async () => {
  const store = new LockStore();
  const a = adminOf(new FakeAudio(), store);
  const m = sample();
  await checkedAll(a, m.sets);
  const v = m.sets[0].variants[0];
  const remove = () => a.call({ action: "remove", sha256: v.sha256 });
  // After the publish has checked its files, while it reads and writes the list.
  let during = null;
  store.beforeGet.set(HM_MANIFEST_KEY, async () => {
    during = await remove();
  });
  const r = await a.call({ action: "manifest", manifest: { sets: [m.sets[0]] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(during?.status, 409);
  assert.match(during.body.error, /läuft gerade/);
  assert.ok(a.audio.files.has(v.sha256), "the file stays");
  assert.equal((await readVerified(store)).get(v.sha256)?.size, v.size, "and its check");
  // A void check is not deleted meanwhile either (the ticket waits: 409).
  const gen = (await lockGens(store)).at(-1) + 1;
  await putJSON(store, lockKey(gen), { owner: "live", at: AT });
  a.audio.files.delete(v.sha256);
  const t = await a.call({ action: "ticket", sha256: v.sha256, size: v.size });
  assert.equal(t.status, 409);
  assert.equal((await readVerified(store)).get(v.sha256)?.size, v.size);
  assert.equal((await a.call({ action: "verify", sha256: v.sha256, size: v.size })).status, 409);
  assert.equal((await remove()).status, 409);
  // Once the publish is done: removed.
  await putJSON(store, lockKey(gen), { owner: "live", at: AT, done: true });
  assert.equal((await remove()).status, 200);
  assert.equal((await readVerified(store)).get(v.sha256), undefined);
});

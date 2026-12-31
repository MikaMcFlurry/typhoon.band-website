// Unit tests for the multitrack ("Spuren") part of the private mix review.
// Run: node --test tests/
// Uses the synthetic MP3 fixtures of tests/fixtures/mixing-stems (made by
// make.sh there: generated tones, no real audio) through the placeholder
// source. This file sets MIXING_STEM_FIXTURES itself; node --test runs every
// test file in its own process, so the other unit tests stay without stems.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { FRAME_SAMPLES, Mp3Scanner, scanMp3 } from "../src/lib/mixing/mp3.ts";
import { LoudnessMeter } from "../src/lib/mixing/loudness.ts";
import { importCatalog, parseStemManifest } from "../src/lib/mixing/importer.ts";
import { PlaceholderSource, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore, putJSON, getJSON } from "../src/lib/mixing/store.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import { viewNotes } from "../src/lib/mixing/feedback.ts";
import { planSwitch, valueAt } from "../src/app/mixing/_ui/stems/switch.ts";
import {
  allEntries,
  bindSourceFiles,
  checkSourceFile,
  entrySig,
  fileTag,
  forgetBindings,
  findFile,
  hideStems,
  isShared,
  isStemsShared,
  liveShares,
  revokeAll,
  setShared,
  shareDocs,
  shareStems,
  stemsShareTimes,
  stemsSig,
} from "../src/lib/mixing/catalog.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/mixing-stems/", import.meta.url));
process.env.MIXING_STEM_FIXTURES = FIXTURES;

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const RATE = 48000;
const SECONDS = 16;
const STEMS = ["gesang", "blaeser", "bass", "drums"];

const bytes = (name) => new Uint8Array(readFileSync(join(FIXTURES, name + ".mp3")));

function session(role, name = role === "admin" ? "Mika" : "Bandtest") {
  return { role, name, nameKey: "k-" + name.toLowerCase(), created: 0, expires: Date.now() + 1e6, hash: "h" };
}

async function importWith(source = new PlaceholderSource(), prev = null, now = Date.UTC(2026, 11, 30)) {
  const { catalog } = await importCatalog(source, PLACEHOLDER_ROOT, ID_KEY, prev, now);
  return catalog;
}
const pick = (cat, code) => allEntries(cat).find((x) => x.song.code === "01" && x.entry.code === code).entry;

// ── MP3 scanner ───────────────────────────────────────────────────────────

test("stem fixtures: same sample rate, frame count, encoder delay and length", () => {
  const scans = Object.fromEntries([...STEMS, "master"].map((n) => [n, scanMp3(bytes(n))]));
  for (const [name, s] of Object.entries(scans)) {
    assert.equal(s.error, null, name);
    assert.ok(s.done, name);
    assert.equal(s.sampleRate, RATE, name);
    assert.equal(s.channels, name === "bass" ? 1 : 2, name);
    assert.ok(s.info, `${name}: LAME/Xing info frame found`);
    assert.ok(s.info.delay > 0, `${name}: encoder delay known`);
    const samples = s.frames * FRAME_SAMPLES - s.info.delay - s.info.padding;
    assert.equal(samples, RATE * SECONDS, `${name}: exact length after delay and padding`);
    if (s.info.frames != null) assert.equal(s.frames, s.info.frames, `${name}: frame count matches the info frame`);
    assert.equal(s.end, s.byteAt(s.frames));
    for (let i = 1; i < s.frames; i++) assert.ok(s.offsets[i] > s.offsets[i - 1]);
  }
  const ref = scans.gesang;
  for (const name of [...STEMS, "master"]) {
    assert.equal(scans[name].frames, ref.frames, `${name}: same frame count`);
    assert.equal(scans[name].info.delay, ref.info.delay, `${name}: same encoder delay`);
  }
});

test("MP3 scanner: reading in pieces gives the same frames as one pass", () => {
  for (const name of ["bass", "master"]) {
    const buf = bytes(name);
    const whole = scanMp3(buf);
    for (const step of [997, 7000, 65536]) {
      const s = new Mp3Scanner();
      for (let a = 0; a < buf.length; a += step) s.scan(buf, a, false);
      s.scan(buf, buf.length, true);
      assert.equal(s.error, null, `${name}/${step}`);
      assert.deepEqual(s.offsets, whole.offsets, `${name}/${step}`);
      assert.equal(s.end, whole.end);
      assert.deepEqual(s.info, whole.info);
    }
  }
});

test("MP3 scanner rejects data that is no MPEG-1 Layer III", () => {
  const wav = new Uint8Array(4096);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  assert.ok(scanMp3(wav).error);
  assert.ok(scanMp3(new Uint8Array(4)).error, "too short");
  // A broken frame in the middle stops the scan with an error.
  const buf = bytes("drums").slice();
  const s0 = scanMp3(buf);
  buf.fill(0x11, s0.offsets[300], s0.offsets[300] + 4);
  assert.match(scanMp3(buf).error ?? "", /Ungültiger Frame/);
});

// ── Spuren.json ───────────────────────────────────────────────────────────

const manifest = (over = {}) =>
  JSON.stringify({
    format: "typhoon-spuren-1",
    song: "07",
    take: "B",
    fassung: "T3-Q",
    summe: "premaster",
    abtastrate: 44100,
    dauer: 201.2345,
    master: "Erfunden-07-Master.mp3",
    spuren: [
      { datei: "geheim-a.mp3", name: "Lead Vocal", gruppe: "Gesang" },
      { datei: "geheim-b.mp3", name: "Bass DI", gruppe: "Bass" },
    ],
    ...over,
  });

test("Spuren.json: a valid manifest", () => {
  const m = parseStemManifest("\uFEFF" + manifest());
  assert.equal(typeof m, "object");
  assert.deepEqual(m, {
    song: "07",
    take: "B",
    fassung: "T3-Q",
    sum: "premaster",
    sampleRate: 44100,
    duration: 201.235,
    master: "Erfunden-07-Master.mp3",
    tracks: [
      { file: "geheim-a.mp3", name: "Lead Vocal", group: "Gesang" },
      { file: "geheim-b.mp3", name: "Bass DI", group: "Bass" },
    ],
  });
  const plain = parseStemManifest(manifest({ take: undefined, master: null, summe: "master", fassung: "V12" }));
  assert.equal(plain.take, "");
  assert.equal(plain.master, null);
  assert.equal(plain.sum, "master");
  // A dot followed by a space or only digits is no file extension.
  const dots = parseStemManifest(
    manifest({
      spuren: [
        { datei: "geheim-a.mp3", name: "Stimme 2. Vers", gruppe: "Gesang" },
        { datei: "geheim-b.mp3", name: "Bläser 1.2", gruppe: "Bläser" },
        { datei: "geheim-c.mp3", name: "Tp. Sax", gruppe: "Bläser" },
      ],
    }),
  );
  assert.equal(typeof dots, "object", String(dots));
});

test("Spuren.json: clear reasons, never a file name", () => {
  const tracks = (n) => Array.from({ length: n }, (_, i) => ({ datei: `geheim-${i}.mp3`, name: `Spur ${i}`, gruppe: "Keys" }));
  const cases = [
    ["{nope", /kein gültiges JSON/],
    ["[1,2]", /falsches Format/],
    [manifest({ format: "typhoon-spuren-2" }), /unbekanntes Format/],
    [manifest({ song: "" }), /Song fehlt/],
    [manifest({ take: "AB" }), /Take ungültig/],
    [manifest({ fassung: "final" }), /Fassung fehlt/],
    [manifest({ summe: "mix" }), /Summe/],
    [manifest({ abtastrate: 22050 }), /Abtastrate/],
    [manifest({ dauer: 0 }), /Dauer/],
    [manifest({ dauer: "3:20" }), /Dauer/],
    [manifest({ master: "../geheim-master.mp3" }), /Master ungültig/],
    [manifest({ master: "geheim-master.wav" }), /Master ungültig/],
    [manifest({ spuren: [] }), /1 bis 24 Spuren/],
    [manifest({ spuren: tracks(25) }), /1 bis 24 Spuren/],
    [manifest({ spuren: [{ datei: "sub/geheim.mp3", name: "A", gruppe: "Bass" }] }), /Spur-Datei ungültig/],
    [manifest({ spuren: [{ datei: "geheim.wav", name: "A", gruppe: "Bass" }] }), /Spur-Datei ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "<b>A</b>", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Bass/DI", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Bass DI.mp3", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Bass Notizen.txt", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    // Any file extension, not only known ones.
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Session.mid", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Mix (alt).aup3", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Session.7z", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Session.project", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Bass.x", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Spur 1xQ7mKp2ZrT9vLw3", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "Spur abcdefghijklmnopqrstuvw", gruppe: "Bass" }] }), /Spur-Name ungültig/],
    [manifest({ spuren: [{ datei: "geheim.mp3", name: "A", gruppe: "Tuba" }] }), /Spur-Gruppe unbekannt/],
    [
      manifest({
        spuren: [
          { datei: "geheim-1.mp3", name: "Bass", gruppe: "Bass" },
          { datei: "geheim-2.mp3", name: "BASS", gruppe: "Bass" },
        ],
      }),
      /ein Spur-Name ist doppelt/,
    ],
    [
      manifest({
        spuren: [
          { datei: "geheim.mp3", name: "A", gruppe: "Bass" },
          { datei: "GEHEIM.mp3", name: "B", gruppe: "Bass" },
        ],
      }),
      /eine Spur ist doppelt/,
    ],
  ];
  for (const [text, reason] of cases) {
    const res = parseStemManifest(text);
    assert.equal(typeof res, "string", text.slice(0, 80));
    assert.match(res, reason);
    assert.doesNotMatch(res, /geheim|\.mp3|\.wav/i, "reasons carry no file names");
  }
  assert.equal(typeof parseStemManifest(manifest({ spuren: tracks(24) })), "object", "24 tracks are fine");
  const names = ["Testspur Bass (mono)", "Bläser 2", "Gesang Lead & Chor", "Keys – Orgel", "Rock'n'Roll Gitarre", "E-Gitarre links, gedoppelt"];
  const ok = parseStemManifest(manifest({ spuren: names.map((name, i) => ({ datei: `geheim-${i}.mp3`, name, gruppe: "Keys" })) }));
  assert.equal(typeof ok, "object", "musical labels are fine");
  assert.deepEqual(ok.tracks.map((t) => t.name), names);
});

// ── Import ────────────────────────────────────────────────────────────────

test("import: a candidate's Spuren folder becomes its stems, read only through the manifest", async () => {
  const cat = await importWith();
  const e = pick(cat, "T3-B");
  assert.equal(e.kind, "candidate");
  const s = e.stems;
  assert.ok(s, "stems imported");
  assert.equal(s.sum, "premaster");
  assert.equal(s.sampleRate, RATE);
  assert.equal(s.duration, SECONDS);
  assert.deepEqual(
    s.tracks.map((t) => [t.label, t.group]),
    [
      ["Testspur Gesang", "Gesang"],
      ["Testspur Bläser", "Bläser"],
      ["Testspur Bass (mono)", "Bass"],
      ["Testspur Drums", "Drums"],
    ],
  );
  assert.deepEqual(
    s.tracks.map((t) => t.size),
    STEMS.map((n) => bytes(n).byteLength),
  );
  assert.ok(!s.tracks.some((t) => /Notizen/.test(t.name)), "files outside the manifest are ignored");
  // The master named in the manifest is the entry's own listening copy.
  const master = e.files.find((f) => f.id === s.master);
  assert.ok(master, "master resolved to a file of the entry");
  assert.equal(master.name, "Typhoon-01-T3-B-Hoerkopie.mp3");
  assert.equal(e.main, master.id);
  // Stem files are not offered as normal listening files.
  const stemSrc = new Set(s.tracks.map((t) => t.src));
  assert.ok(!e.files.some((f) => stemSrc.has(f.src)));
  // A Spuren folder is no "unknown subfolder".
  assert.ok(!cat.warnings.some((w) => /T3-B.*unbekannt|V02.*unbekannt/.test(w)), cat.warnings.join("\n"));
});

test("import: a manifest for another version stays out, with a warning", async () => {
  const cat = await importWith();
  const v02 = pick(cat, "V02");
  assert.ok(!v02.stems);
  assert.ok(cat.warnings.includes("Song 01 · V02: Spuren nicht übernommen (Fassung passt nicht)."), cat.warnings.join("\n"));
  for (const code of ["V00", "V01", "T3-A"]) assert.ok(!pick(cat, code).stems, code);
});

test("import: missing stem file or missing master", async () => {
  class Missing extends PlaceholderSource {
    constructor(drop) {
      super();
      this.drop = drop;
    }
    async listFolder(id) {
      const res = await super.listFolder(id);
      return { ...res, items: res.items.filter((i) => i.id !== this.drop) };
    }
  }
  const noTrack = await importWith(new Missing("ph-sp-3"));
  assert.ok(!pick(noTrack, "T3-B").stems);
  assert.ok(noTrack.warnings.includes("Song 01 · T3-B: Spuren nicht übernommen (eine Spur-Datei fehlt)."), noTrack.warnings.join("\n"));

  const noMaster = await importWith(new Missing("ph-s1-t3b-h"));
  const e = pick(noMaster, "T3-B");
  assert.ok(e.stems, "stems still usable without the master");
  assert.equal(e.stems.master, null);
  assert.ok(noMaster.warnings.some((w) => /T3-B: Master aus Spuren\.json nicht eindeutig gefunden/.test(w)));
});

test("import: anything ambiguous drops the stems instead of guessing", async () => {
  // Adds a copy of an item (new id and name) to one folder listing.
  class Extra extends PlaceholderSource {
    constructor(parent, copyOf, id, name) {
      super();
      Object.assign(this, { parent, copyOf, id, name });
    }
    async listFolder(folderId) {
      const res = await super.listFolder(folderId);
      if (folderId !== this.parent) return res;
      const base = res.items.find((i) => i.id === this.copyOf);
      return { ...res, items: [...res.items, { ...base, id: this.id, name: this.name }] };
    }
  }
  const reason = (cat, text) => cat.warnings.includes(`Song 01 · T3-B: Spuren nicht übernommen (${text}).`);

  const twoFolders = await importWith(new Extra("ph-s1-t3b", "ph-s1-t3b-01", "ph-extra-sp", "Stems"));
  assert.ok(!pick(twoFolders, "T3-B").stems);
  assert.ok(reason(twoFolders, "mehr als ein Spuren-Ordner"), twoFolders.warnings.join("\n"));

  const twoManifests = await importWith(new Extra("ph-s1-t3b-sp", "ph-sp-m", "ph-sp-m2", "spuren.json"));
  assert.ok(!pick(twoManifests, "T3-B").stems);
  assert.ok(reason(twoManifests, "Spuren.json mehrfach vorhanden"), twoManifests.warnings.join("\n"));

  const twoTracks = await importWith(new Extra("ph-s1-t3b-sp", "ph-sp-1", "ph-sp-1b", "01-TESTSPUR-Gesang.mp3"));
  assert.ok(!pick(twoTracks, "T3-B").stems);
  assert.ok(reason(twoTracks, "eine Spur-Datei ist mehrdeutig"), twoTracks.warnings.join("\n"));

  // Two files that could be the master: stems stay, A/B only without it.
  const twoMasters = await importWith(new Extra("ph-s1-t3b-01", "ph-s1-t3b-h", "ph-s1-t3b-h2", "typhoon-01-t3-b-hoerkopie.mp3"));
  const e = pick(twoMasters, "T3-B");
  assert.ok(e.stems, "stems still usable");
  assert.equal(e.stems.master, null);
  assert.ok(twoMasters.warnings.some((w) => /T3-B: Master aus Spuren\.json nicht eindeutig gefunden/.test(w)));

  // The master only in a second subfolder of the same name ("01" twice): not
  // next to the tracks, so not taken (names repeat, folders do not).
  class SameName extends PlaceholderSource {
    async listFolder(folderId) {
      if (folderId === "ph-dup-01") {
        const res = await super.listFolder("ph-s1-t3b-01");
        return { ...res, items: res.items.filter((i) => i.id === "ph-s1-t3b-h") };
      }
      const res = await super.listFolder(folderId);
      if (folderId === "ph-s1-t3b-01") return { ...res, items: res.items.filter((i) => i.id !== "ph-s1-t3b-h") };
      if (folderId !== "ph-s1-t3b") return res;
      const base = res.items.find((i) => i.id === "ph-s1-t3b-01");
      return { ...res, items: [...res.items, { ...base, id: "ph-dup-01", name: "01" }] };
    }
  }
  const sameName = await importWith(new SameName());
  const s = pick(sameName, "T3-B");
  assert.ok(s.stems, "stems still usable");
  assert.equal(s.stems.master, null, "the master of the other folder is not taken");
  assert.ok(sameName.warnings.some((w) => /T3-B: Master aus Spuren\.json nicht eindeutig gefunden/.test(w)));
});

test("findFile tells stems from listening files", async () => {
  const cat = await importWith();
  const e = pick(cat, "T3-B");
  const t = findFile(cat, e.stems.tracks[1].id);
  assert.equal(t.stem, true);
  assert.equal(t.entry.id, e.id);
  assert.equal(t.file.label, "Testspur Bläser");
  const m = findFile(cat, e.stems.master);
  assert.equal(m.stem, false);
  assert.equal(findFile(cat, "ph-sp-1"), null, "source ids never resolve");
});

// ── Shares ────────────────────────────────────────────────────────────────

test("stems are shared only on top of the version's share, and bound to it", async () => {
  const cat = await importWith();
  const e = pick(cat, "T3-B");
  const store = new MemoryStore();
  const live = async () => liveShares(cat, await shareDocs(store));

  assert.equal(await isStemsShared(store, e), false);
  assert.equal(await shareStems(store, e), false, "no stems share without the version share");
  assert.equal((await shareDocs(store)).size, 0, "nothing stored");

  await setShared(store, e.id, { sig: entrySig(e) });
  assert.equal(await isShared(store, e), true);
  assert.equal(await isStemsShared(store, e), false, "sharing the version does not share its stems");
  assert.equal((await live()).stems.size, 0);

  assert.equal(await shareStems(store, e), true);
  assert.equal(await isStemsShared(store, e), true);
  assert.ok((await live()).stems.has(e.id));

  // Hiding only the stems keeps the version shared.
  await hideStems(store, e.id);
  assert.equal(await isShared(store, e), true);
  assert.equal(await isStemsShared(store, e), false);

  // Re-sharing or hiding the version hides the stems again.
  await shareStems(store, e);
  await setShared(store, e.id, { sig: entrySig(e) });
  assert.equal(await isStemsShared(store, e), false, "re-share of the version");
  await shareStems(store, e);
  await setShared(store, e.id, null);
  assert.equal(await isStemsShared(store, e), false, "version hidden");
  await setShared(store, e.id, { sig: entrySig(e) });
  assert.equal(await isStemsShared(store, e), false, "stays hidden after sharing the version again");

  // A stems share from an earlier version share is not valid.
  const doc = await getJSON(store, `share/${e.id}.json`);
  await putJSON(store, `share/${e.id}.stems.json`, { at: doc.at, sig: stemsSig(e), entrySig: doc.sig, entryAt: doc.at - 1 });
  assert.equal(await isStemsShared(store, e), false, "bound to the time of the version share");
  assert.ok((await live()).stemsChanged.has(e.id));
  await putJSON(store, `share/${e.id}.stems.json`, { at: doc.at, sig: "0".repeat(32), entrySig: doc.sig, entryAt: doc.at });
  assert.equal(await isStemsShared(store, e), false, "bound to the stems' contents");

  await shareStems(store, e);
  assert.equal(await isStemsShared(store, e), true);
  assert.deepEqual(await stemsShareTimes(store, e), { entryAt: doc.at, stemsAt: (await getJSON(store, `share/${e.id}.stems.json`)).at });

  // A share from before source bindings (no `bound` mark) is no approval.
  await putJSON(store, `share/${e.id}.json`, { at: doc.at, sig: entrySig(e) });
  assert.equal(await isShared(store, e), false, "unbound share");
  assert.equal(await isStemsShared(store, e), false, "and nothing on top of it");
  assert.equal(await stemsShareTimes(store, e), null);
  assert.ok((await live()).changed.has(e.id), "shown to the admin as changed");
  await setShared(store, e.id, { sig: entrySig(e) });
  assert.equal(await isShared(store, e), true, "valid once shared again");
  await revokeAll(store);
  assert.equal(await isShared(store, e), false);
  assert.equal(await isStemsShared(store, e), false);
  assert.equal((await shareDocs(store)).size, 0);
});

test("a changed stem hides the stems, not the version", async () => {
  class Changed extends PlaceholderSource {
    async listFolder(id) {
      const res = await super.listFolder(id);
      if (id !== "ph-s1-t3b-sp") return res;
      return { ...res, items: res.items.map((i) => (i.id === "ph-sp-2" ? { ...i, modified: i.modified + 3600_000 } : i)) };
    }
  }
  const before = await importWith();
  const e = pick(before, "T3-B");
  const store = new MemoryStore();
  await setShared(store, e.id, { sig: entrySig(e) });
  assert.equal(await shareStems(store, e), true);

  const after = await importWith(new Changed(), before, Date.UTC(2026, 11, 30, 13));
  const e2 = pick(after, "T3-B");
  assert.equal(e2.id, e.id);
  assert.equal(entrySig(e2), entrySig(e), "the version's own files are unchanged");
  assert.notEqual(stemsSig(e2), stemsSig(e));
  assert.equal(await isShared(store, e2), true);
  assert.equal(await isStemsShared(store, e2), false);
  const ls = liveShares(after, await shareDocs(store));
  assert.ok(ls.live.has(e.id));
  assert.ok(!ls.stems.has(e.id));
  assert.ok(ls.stemsChanged.has(e.id));
  // Band: version yes, stems no. Admin: stems marked as changed.
  const shared = new Map([[e.id, 1]]);
  const stems = { live: ls.stems, changed: ls.stemsChanged };
  const band = catalogView(after, session("band"), shared, {}, true, new Set(), stems);
  assert.equal(band.songs[0].takes[0].entries[0].stems, null);
  const admin = catalogView(after, session("admin"), shared, {}, true, new Set(), stems);
  const ae = admin.songs[0].takes.flatMap((t) => t.entries).find((x) => x.id === e.id);
  assert.equal(ae.stems.shared, false);
  assert.equal(ae.stems.changed, true);
  assert.equal(ae.stems.rev, stemsSig(e2));
});

// ── Client view ───────────────────────────────────────────────────────────

test("band view: stems only while shared on their own, without source data", async () => {
  const cat = await importWith();
  const e = pick(cat, "T3-B");
  const shared = new Map([[e.id, 1]]);
  const none = { live: new Map(), changed: new Set() };
  const bandEntry = (view) => view.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)).find((x) => x.id === e.id);

  assert.equal(bandEntry(catalogView(cat, session("band"), shared, {}, true, new Set(), none)).stems, null);
  assert.deepEqual(catalogView(cat, session("band"), new Map(), {}, true, new Set(), { live: new Map([[e.id, 2]]), changed: new Set() }).songs, [], "a stems share alone shows nothing");

  const view = catalogView(cat, session("band"), shared, {}, true, new Set(), { live: new Map([[e.id, 2]]), changed: new Set() });
  const s = bandEntry(view).stems;
  assert.deepEqual(Object.keys(s).sort(), ["duration", "gen", "master", "sampleRate", "sum", "tracks"]);
  // The generation is an opaque short hash, not the admin's fingerprint.
  assert.match(s.gen, /^[0-9a-f]{16}$/);
  assert.notEqual(s.gen, stemsSig(e));
  // A hide and re-share (of the version or of its stems) is a new approval:
  // an open player of a band member must start again. Not so for the admin.
  const genOf = (role, entryAt, stemsAt) => {
    const v = catalogView(cat, session(role), new Map([[e.id, entryAt]]), {}, true, new Set(), { live: new Map([[e.id, stemsAt]]), changed: new Set() });
    return v.songs.flatMap((x) => x.takes.flatMap((t) => t.entries)).find((x) => x.id === e.id).stems.gen;
  };
  assert.equal(genOf("band", 1, 2), s.gen);
  assert.notEqual(genOf("band", 3, 4), s.gen, "re-shared version");
  assert.notEqual(genOf("band", 1, 5), s.gen, "re-shared stems");
  assert.equal(genOf("admin", 1, 2), genOf("admin", 3, 4));
  // The same for the stereo files of the version (ClientEntry.gen).
  const entryGenOf = (role, entryAt) =>
    catalogView(cat, session(role), new Map([[e.id, entryAt]]), {}, true)
      .songs.flatMap((x) => x.takes.flatMap((t) => t.entries))
      .find((x) => x.id === e.id).gen;
  assert.match(entryGenOf("band", 1), /^[0-9a-f]{16}$/);
  assert.equal(entryGenOf("band", 1), bandEntry(view).gen);
  assert.notEqual(entryGenOf("band", 3), entryGenOf("band", 1), "re-shared version: new stereo release");
  assert.equal(entryGenOf("admin", 1), entryGenOf("admin", 3), "admin: not by sharing");
  assert.notEqual(entryGenOf("band", 1), s.gen, "stereo and tracks are different releases");
  assert.deepEqual(s.tracks.map((t) => Object.keys(t).sort().join(",")), Array(4).fill("group,id,label,size"));
  assert.equal(s.master.id, e.stems.master);
  const json = JSON.stringify(view);
  assert.doesNotMatch(json, /"src"|ph-|\.mp3|\.json|Notizen|"shared"|"rev"|"changed"/);

  const admin = catalogView(cat, session("admin"), shared, {}, true, new Set(), none);
  const as = admin.songs[0].takes.flatMap((t) => t.entries).find((x) => x.id === e.id).stems;
  assert.equal(as.shared, false);
  assert.equal(as.sharedAt, null);
  assert.equal(as.rev, stemsSig(e));
  assert.doesNotMatch(JSON.stringify(admin), /"src"|ph-/);
});

// ── Source binding ────────────────────────────────────────────────────────

test("source binding: the first Last-Modified is kept, a replaced file is refused", async () => {
  forgetBindings();
  const store = new MemoryStore();
  const file = { src: "ph-bind-1", size: 1000, modified: Date.UTC(2026, 11, 30, 8) };
  const lm = Date.UTC(2026, 11, 30, 9, 15);
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm }), true, "binds on first fetch");
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm }), true, "same file again");
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm + 1000 }), false, "replaced: other Last-Modified");
  assert.equal(await checkSourceFile(store, file, { total: 1000 }), false, "no Last-Modified: fail closed");
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: NaN }), false, "broken Last-Modified");
  assert.equal(await checkSourceFile(store, file, { total: 999, modified: lm }), false, "other size");
  // Kept in the store: a fresh instance (cache gone) decides the same.
  forgetBindings();
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm + 1000 }), false, "stored binding wins");
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm }), true);
  // After a new import (other listed time) it is a new file with its own binding.
  const reimported = { ...file, modified: file.modified + 60_000 };
  assert.equal(await checkSourceFile(store, reimported, { total: 1000, modified: lm + 1000 }), true);
  assert.equal(await checkSourceFile(store, file, { total: 1000, modified: lm + 1000 }), false, "the old file stays refused");
  // A store that fails makes the check fail, not pass.
  forgetBindings();
  const broken = { kind: "memory", get: async () => Promise.reject(Error("down")), put: async () => Promise.reject(Error("down")), del: async () => undefined, list: async () => [] };
  await assert.rejects(checkSourceFile(broken, file, { total: 1000, modified: lm }));
  // Two first fetches at once: the one that lost the race is checked against
  // the winner's binding, not bound a second time.
  forgetBindings();
  const race = new MemoryStore();
  const other = { src: "ph-bind-2", size: 10, modified: 1 };
  const results = await Promise.all([
    checkSourceFile(race, other, { total: 10, modified: 5000 }),
    checkSourceFile(race, other, { total: 10, modified: 6000 }),
  ]);
  assert.deepEqual(results.sort(), [false, true], "exactly one binds");
});

test("source binding: a band fetch never binds (share older than the bindings)", async () => {
  forgetBindings();
  const store = new MemoryStore();
  const file = { src: "ph-bind-legacy", size: 500, modified: Date.UTC(2026, 11, 29, 20) };
  const original = Date.UTC(2026, 11, 29, 21);
  const replaced = original + 3_600_000;
  // No binding yet (shared before bindings existed), the file was replaced
  // since: the band's fetch must not make the new contents the bound ones.
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: replaced }, { bind: false }), false, "band: refused, nothing bound");
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: original }, { bind: false }), false, "band: also the original, until bound");
  assert.equal((await store.list("bind")).length, 0, "no binding written");
  // The admin's listening (or a share) binds what the admin hears.
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: original }), true, "admin binds");
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: original }, { bind: false }), true, "band: bound file plays");
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: replaced }, { bind: false }), false, "band: replaced file refused");
  forgetBindings();
  assert.equal(await checkSourceFile(store, file, { total: 500, modified: original }, { bind: false }), true, "binding read from the store");
});

test("source binding at share time: every stem is checked, a replaced one blocks", async () => {
  forgetBindings();
  const dir = mkdtempSync(join(tmpdir(), "mix-bind-"));
  const list = join(dir, "replaced.json");
  const before = process.env.MIXING_PLACEHOLDER_REPLACED;
  process.env.MIXING_PLACEHOLDER_REPLACED = list;
  try {
    const cat = await importWith();
    const e = pick(cat, "T3-B");
    const store = new MemoryStore();
    const source = new PlaceholderSource();
    writeFileSync(list, "[]");
    assert.equal(await bindSourceFiles(store, source, e.stems.tracks), true, "bound as they are now");
    assert.equal(await bindSourceFiles(store, source, e.stems.tracks), true, "unchanged");
    writeFileSync(list, JSON.stringify(["ph-sp-2"]));
    assert.equal(await bindSourceFiles(store, source, e.stems.tracks), false, "one stem replaced in the folder");
    const chunk = await source.fetchAudio("ph-sp-2", { start: 0, end: 0 });
    assert.equal(await checkSourceFile(store, e.stems.tracks[1], chunk), false, "and refused on every fetch");
    writeFileSync(list, "[]");
    assert.equal(await bindSourceFiles(store, source, e.stems.tracks), true, "back as before");
    await assert.rejects(bindSourceFiles(store, source, [{ src: "ph-gone", size: 1 }]), "an unreachable file throws");
  } finally {
    if (before === undefined) delete process.env.MIXING_PLACEHOLDER_REPLACED;
    else process.env.MIXING_PLACEHOLDER_REPLACED = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file tag: equal for one imported state, different after a new import", () => {
  const f = { id: "f-1", size: 10, modified: 5 };
  assert.equal(fileTag(f), fileTag({ ...f }));
  assert.notEqual(fileTag(f), fileTag({ ...f, modified: 6 }));
  assert.notEqual(fileTag(f), fileTag({ ...f, size: 11 }));
  assert.match(fileTag(f), /^[0-9a-f]{16}$/);
});

// ── Notes on the tracks ───────────────────────────────────────────────────

test("stems notes: the band sees them only while those stems are shared", () => {
  const note = (id, by, byRole, mode, stemsRev) => ({
    id, songId: "s", entryId: "e1", seq: 1, at: 1, by, byRole, byKey: "k-" + by.toLowerCase(), t: "note", text: id, pos: 3, cat: null, mode, stemsRev,
  });
  const events = [
    note("n-plain", "Bandtest", "band", null),
    note("n-stems-r1", "Bandtest", "band", "stems", "rev-1"),
    note("n-stems-old", "Bandtest", "band", "stems", "rev-0"),
    note("n-stems-none", "Bandtest", "band", "stems", undefined),
  ];
  const ids = (list) => list.map((n) => n.id);
  const visible = () => true;
  const sharedRev = (rev) => (entryId, r) => entryId === "e1" && !!r && r === rev;
  assert.deepEqual(ids(viewNotes(events, session("band"), visible)), ["n-plain"], "stems hidden: no stems notes");
  assert.deepEqual(ids(viewNotes(events, session("band"), visible, sharedRev("rev-1"))), ["n-plain", "n-stems-r1"]);
  assert.deepEqual(ids(viewNotes(events, session("band"), visible, sharedRev("rev-2"))), ["n-plain"], "other stems now");
  assert.deepEqual(ids(viewNotes(events, session("admin"), visible, () => true)), events.map((e) => e.id), "admin sees all");
});

// ── A/B switch ────────────────────────────────────────────────────────────

test("A/B switch: never both groups audible, also with quick reversals", () => {
  // Small deterministic random generator.
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const fade of [0.025, 0.01, 0]) {
    for (let run = 0; run < 200; run++) {
      // The engine replaces what is scheduled from the switch time on.
      const plans = [];
      let cur = { stems: [{ t: 0, v: 1 }], master: [{ t: 0, v: 0 }] };
      let target = "stems";
      let now = 0;
      const n = 1 + Math.floor(rnd() * 12);
      for (let i = 0; i < n; i++) {
        now += rnd() < 0.6 ? rnd() * fade * 1.5 + 0.0005 : rnd() * 0.2;
        target = target === "stems" ? "master" : "stems";
        cur = planSwitch(now, fade, cur, target);
        plans.push({ at: now, groups: cur });
      }
      const at = (t) => {
        let p = null;
        for (const x of plans) if (x.at <= t) p = x;
        return p ? p.groups : { stems: [{ t: 0, v: 1 }], master: [{ t: 0, v: 0 }] };
      };
      const end = now + 2 * fade + 0.01;
      for (let t = 0; t <= end; t += 0.0002) {
        const g = at(t);
        const s = valueAt(g.stems, t);
        const m = valueAt(g.master, t);
        assert.ok(Math.min(s, m) <= 1e-9, `fade ${fade}, run ${run}: both audible at ${t.toFixed(4)} (${s}, ${m})`);
        assert.ok(s >= 0 && s <= 1 && m >= 0 && m <= 1);
      }
      // In the end only the last target plays, at full level.
      const g = at(end);
      const other = target === "stems" ? "master" : "stems";
      assert.equal(valueAt(g[target], end), 1, `run ${run}: target at 1`);
      assert.equal(valueAt(g[other], end), 0, `run ${run}: other at 0`);
    }
  }
  // Switching to where it already is changes nothing.
  const steady = planSwitch(1, 0.025, { stems: [{ t: 0, v: 1 }], master: [{ t: 0, v: 0 }] }, "stems");
  assert.equal(valueAt(steady.stems, 1.5), 1);
  assert.equal(valueAt(steady.master, 1.5), 0);
});

// ── Loudness ──────────────────────────────────────────────────────────────

function sine(rate, seconds, freq, amp = 1) {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}
function measure(rate, channels, block = 4096) {
  const m = new LoudnessMeter(rate, channels.length);
  const n = channels[0].length;
  for (let i = 0; i < n; i += block) m.push(channels.map((c) => c.subarray(i, Math.min(n, i + block))), Math.min(block, n - i));
  return m.integrated();
}

test("loudness: BS.1770 reference tone and gating", () => {
  for (const rate of [44100, 48000]) {
    const tone = sine(rate, 5, 997);
    const silent = new Float32Array(tone.length);
    // 0 dBFS 997 Hz in one channel of a stereo signal: −3.01 LUFS.
    assert.ok(Math.abs(measure(rate, [tone, silent]) - -3.01) < 0.05, `stereo ${rate}`);
    assert.ok(Math.abs(measure(rate, [tone]) - -3.01) < 0.05, `mono ${rate}`);
    // −20 dB lower tone, read in odd block sizes.
    assert.ok(Math.abs(measure(rate, [sine(rate, 5, 997, 0.1)], 1000) - -23.01) < 0.05, `−20 dB ${rate}`);
  }
  assert.equal(measure(48000, [new Float32Array(48000 * 3)]), -Infinity, "silence");
  assert.equal(measure(48000, [sine(48000, 0.3, 997)]), -Infinity, "under 400 ms");
  // A long quiet part is gated away: the loud part decides.
  const loud = sine(48000, 4, 997, 0.1);
  const quiet = sine(48000, 8, 997, 0.001);
  const both = new Float32Array(loud.length + quiet.length);
  both.set(loud);
  both.set(quiet, loud.length);
  // 37 blocks of 400 ms lie in the loud part, 3 straddle the change (75, 50,
  // 25 % loud) and still pass the relative gate; the 77 quiet ones do not.
  const gated = -23.01 + 10 * Math.log10((37 + 0.75 + 0.5 + 0.25) / 40);
  const got = measure(48000, [both]);
  assert.ok(Math.abs(got - gated) < 0.05, `gated ${got} vs ${gated}`);
  assert.throws(() => new LoudnessMeter(48000, 3));
});

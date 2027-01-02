// Unit tests for the song order ("Liedordnung", order.ts) and how the view,
// the feedback export and the stored catalog behave with it. Placeholder
// source and made-up hashes only. Run: node --test tests/.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { importCatalog } from "../src/lib/mixing/importer.ts";
import { importProduction } from "../src/lib/mixing/production.ts";
import { PlaceholderSource, PLACEHOLDER_PRODUCTION, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore } from "../src/lib/mixing/store.ts";
import { allEntries } from "../src/lib/mixing/catalog.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import { importHoermix, parseManifest } from "../src/lib/mixing/hoermix.ts";
import { acceptedRows, addNote, addStatus, cleanNoteInput, loadSongEvents } from "../src/lib/mixing/feedback.ts";
import { arrange, loadOrder, ORDER_KEY, orderedSongId, orderReport, parseOrder, saveOrder, takeSources } from "../src/lib/mixing/order.ts";
import { ownParts, recTake } from "../src/lib/mixing/recname.ts";
import { orderErrorShown, recLabelShown } from "../tools/mixing-hoermix/hoermix.mjs";
import { markAt } from "../src/lib/mixing/marks.ts";

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const AT = Date.UTC(2027, 0, 2, 10);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const session = (role) => ({ role, name: role === "admin" ? "Mika" : "Jonas", nameKey: "k", created: 0, expires: Date.now() + 1e6, hash: "h" });
const variant = (key, label, name) => ({ key, label, sha256: sha(name), size: 5_000_000, name });
const set = (o) => ({ join: null, take: null, note: null, newest: true, version: "Live-2", ...o });

/** Placeholder catalog with its production groups and a few Hörmixe. */
async function build() {
  const src = new PlaceholderSource();
  const { catalog, gaps } = await importCatalog(src, PLACEHOLDER_ROOT, ID_KEY, null, Date.UTC(2026, 11, 31));
  await importProduction(src, { folder: PLACEHOLDER_PRODUCTION, archiveDate: "29.12" }, ID_KEY, null, catalog, gaps);
  const p = parseManifest(
    {
      sets: [
        set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08b", variants: [variant("orgel", "mit Orgel", "a.mp3"), variant("ohne", "ohne Orgel", "b.mp3")] }),
        set({ day: "30.12", code: "03", title: "Zweites Testlied", song: "zweites", variants: [variant("orgel", "mit Orgel", "c.mp3")] }),
        set({ day: "29.12", code: "02", title: "Zwei Takes", song: "zwei-takes", take: "Take A", variants: [variant("orgel", "mit Orgel", "d.mp3")] }),
        set({ day: "30.12", code: "36", title: "Işıklı Yol", song: "isikli-yol", take: "Take 1", variants: [variant("orgel", "mit Orgel", "e.mp3")] }),
        set({ day: "30.12", code: "38", title: "Işıklı Yol", song: "isikli-yol", take: "Take 2", variants: [variant("orgel", "mit Orgel", "f.mp3")] }),
      ],
    },
    AT,
  );
  assert.ok("manifest" in p, JSON.stringify(p));
  const verified = new Map(p.manifest.sets.flatMap((s) => s.variants.map((v) => [v.sha256, { size: v.size, at: AT }])));
  importHoermix(p.manifest, verified, ID_KEY, catalog);
  return catalog;
}

/** An order for the placeholder catalog (numbers and titles made up). */
const ORDER = {
  songs: [
    {
      nr: "02",
      title: "Zweites Lied",
      recordings: [
        { day: "30.12", part: null, sources: ["prod:30.12:03", "HM:30.12:03"] },
        { day: "29.12.", part: null, sources: ["main:03"] },
      ],
    },
    { nr: "01", title: "Örnek Şarkı", recordings: [{ day: "29.12", part: null, sources: ["main:01", "prod:29.12:01", "hm:29.12:01"] }] },
    {
      nr: "03",
      title: "Zwei Takes",
      recordings: [
        { day: "29.12", part: "Take A", sources: ["main:02/a", "hm:29.12:02"] },
        { day: "29.12", part: "Take B", sources: ["main:02/B"] },
      ],
    },
    { nr: "04", title: "Kommt noch", recordings: [{ day: "31.12", part: null, sources: ["hm:31.12:40"] }] },
  ],
};
const order = () => {
  const p = parseOrder(structuredClone(ORDER), AT);
  assert.ok("order" in p, JSON.stringify(p));
  return p.order;
};
const entryIds = (view) => view.songs.flatMap((s) => s.takes.flatMap((t) => t.entries.map((e) => e.id))).sort();
/** The stored song a take of the stored catalog belongs to. */
const homeOf = (cat, takeId) => cat.songs.find((s) => s.takes.some((t) => t.id === takeId)).id;

test("order: checked field by field", () => {
  const p = parseOrder(structuredClone(ORDER), AT);
  assert.ok("order" in p);
  assert.equal(p.order.v, 1);
  assert.equal(p.order.at, AT);
  assert.deepEqual(p.order.songs[0].recordings[0].sources, ["prod:30.12:03", "hm:30.12:03"], "prefix lower, number upper");
  assert.equal(p.order.songs[0].recordings[1].day, "29.12", "trailing dot dropped");
  assert.deepEqual(p.order.songs[2].recordings[0].sources, ["main:02/A", "hm:29.12:02"]);
  assert.equal(p.order.songs[1].title, "Örnek Şarkı");

  const bad = (mut) => {
    const raw = structuredClone(ORDER);
    mut(raw);
    const r = parseOrder(raw, AT);
    assert.ok("error" in r, JSON.stringify(raw));
    return r.error;
  };
  assert.equal(parseOrder(null).error, "songs fehlt");
  assert.equal(parseOrder({ songs: [] }).error, "1–30 Lieder");
  assert.match(bad((r) => (r.songs[1].nr = "02")), /Nummer ungültig oder doppelt/);
  assert.match(bad((r) => (r.songs[1].nr = "1")), /Nummer/);
  assert.match(bad((r) => (r.songs[1].title = "<b>x</b>")), /Titel ungültig/);
  assert.match(bad((r) => (r.songs[1].title = "x".repeat(61))), /Titel ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings = [])), /1–12 Aufnahmen/);
  assert.match(bad((r) => (r.songs[1].recordings[0].day = "32.12")), /Tag ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].part = "https://x.y/?a=b")), /Teil ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = [])), /1–12 Quellen/);
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = ["drive:abc"])), /Quelle ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = ["main:../x"])), /Quelle ungültig/);
  assert.match(bad((r) => r.songs[1].recordings[0].sources.push("hm:30.12:03")), /Quelle hm:30\.12:03 doppelt/, "one place per source");
  assert.match(bad((r) => r.songs[1].recordings[0].sources.push("main:01")), /doppelt/);
  // Real days only, and a production group or Hörmix under its own day.
  assert.match(bad((r) => (r.songs[1].recordings[0].day = "31.02")), /Tag ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].day = "31.04")), /Tag ungültig/);
  assert.ok("order" in parseOrder({ songs: [{ nr: "01", title: "X", recordings: [{ day: "29.02", sources: ["main:01"] }] }] }), "29.02 is a day");
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = ["prod:29.12:01", "hm:30.12:01"])), /Tag passt nicht zu hm:30\.12:01/);
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = ["hm:99.99:01"])), /Quelle ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].sources = ["prod:31.02:01"])), /Quelle ungültig/);
  assert.match(bad((r) => (r.songs[1].recordings[0].day = null)), /Tag fehlt für prod:29\.12:01/);
  assert.ok("order" in parseOrder({ songs: [{ nr: "01", title: "X", recordings: [{ day: null, sources: ["main:01"] }] }] }), "main folder sources need no day");
  // Two recordings of a song that could not be told apart, and misspelt fields, are refused.
  assert.match(bad((r) => (r.songs[2].recordings[1].part = "take a")), /Lied 3, Aufnahme 2: Tag und Teil doppelt/);
  assert.match(
    bad((r) => {
      r.songs[2].recordings[0].part = "";
      r.songs[2].recordings[1].part = null;
    }),
    /Tag und Teil doppelt/,
  );
  assert.ok("order" in parseOrder({ songs: [{ nr: "01", title: "X", recordings: [{ day: "29.12", sources: ["main:01"] }, { day: "30.12", sources: ["main:02"] }] }] }), "two days");
  assert.match(bad((r) => (r.songs[1].prat = "Take A")), /^Lied 2: ungültig$/);
  assert.match(bad((r) => (r.songs[1].recordings[0].prat = "Take A")), /^Lied 2, Aufnahme 1: ungültig$/);
});

test("order tool: prints fixed part words and the server's fixed refusals only", () => {
  assert.equal(recLabelShown("29.12."), "29.12.");
  assert.equal(recLabelShown("ohne Datum"), "ohne Datum");
  for (const ok of ["29.12. · Take A", "29.12. · Teil B (Schluss)", "29.12. · Take A und B im Vergleich", "29.12. · Schnitt aus Teil A + B", "30.12. · Take 1", "ohne Datum · Schluss", "Take 2"])
    assert.equal(recLabelShown(ok), ok);
  assert.equal(recLabelShown("ohne Datum · Geheimtitel"), "ohne Datum · (part)");
  assert.equal(recLabelShown("29.12. · Take Five"), "29.12. · (part)");
  assert.equal(recLabelShown("29.12. · Teil Geheimtitel"), "29.12. · (part)");
  // Short capitals can be a title too: only one letter or a number of up to two digits.
  for (const title of ["LET IT BE", "SOS", "Teil AB", "Take 100", "Teil (ABC)", "S O S", "Y M C A", "A", "Take A B C", "Schluss Schluss", "Take A und B und C im Vergleich", "(Take A)"])
    assert.equal(recLabelShown(`29.12. · ${title}`), "29.12. · (part)", title);
  for (const ok of ["Teil 2", "Anfang", "Teil A (Ende)", "Take 1 und 2 im Vergleich"]) assert.equal(recLabelShown(`30.12. · ${ok}`), `30.12. · ${ok}`, ok);
  assert.equal(recLabelShown("Geheimtitel"), "(part)");
  assert.equal(recLabelShown(""), null);
  assert.equal(recLabelShown(7), null);

  // Every refusal of parseOrder passes as it is; any other text is not shown.
  const refusals = [];
  const mutations = [
    (r) => (r.songs[1].nr = "02"),
    (r) => (r.songs[1].title = "<b>"),
    (r) => (r.songs[1].recordings = []),
    (r) => (r.songs[1].recordings[0].day = "31.02"),
    (r) => (r.songs[1].recordings[0].part = "https://x.y/?a=b"),
    (r) => (r.songs[1].recordings[0].sources = []),
    (r) => (r.songs[1].recordings[0].sources = ["drive:x"]),
    (r) => r.songs[1].recordings[0].sources.push("hm:30.12:03"),
    (r) => (r.songs[1].recordings[0].sources = ["hm:30.12:01"]),
    (r) => (r.songs[1].recordings[0].day = null),
    (r) => (r.songs[1] = 5),
    (r) => (r.songs[2].recordings[1].part = "Take A"),
    (r) => (r.songs[1].recordings[0].prat = "x"),
  ];
  for (const m of mutations) {
    const raw = structuredClone(ORDER);
    m(raw);
    const r = parseOrder(raw);
    assert.ok("error" in r, m.toString());
    refusals.push(`Liedordnung: ${r.error}`);
  }
  refusals.push(`Liedordnung: ${parseOrder(null).error}`, `Liedordnung: ${parseOrder({ songs: [] }).error}`, "Liedordnung: Aktion ungültig", "Ungültige Anfrage.");
  for (const e of refusals) assert.equal(orderErrorShown(e), e, e);
  assert.equal(orderErrorShown("Liedordnung: Geheimtitel ungültig"), "(text not shown)");
  assert.equal(orderErrorShown("Lied 1: Titel Geheimtitel"), "(text not shown)");
  assert.equal(orderErrorShown(undefined), "");
});

test("order report without an order: every stored take counts as not in a song", async () => {
  const cat = await build();
  const r = orderReport(cat, null);
  assert.deepEqual(r.songs, []);
  assert.equal(r.unassigned.length, cat.songs.length);
  assert.equal(
    r.unassigned.reduce((n, s) => n + s.takes.length, 0),
    cat.songs.reduce((n, s) => n + s.takes.length, 0),
  );
  assert.deepEqual(r.unused, []);
});

test("order: stored, loaded, cleared; a broken stored order counts as none", async () => {
  const store = new MemoryStore();
  assert.equal(await loadOrder(store), null);
  await saveOrder(store, order());
  assert.deepEqual(await loadOrder(store), order());
  await store.put(ORDER_KEY, Buffer.from(JSON.stringify({ songs: [{ nr: "x" }] })));
  assert.equal(await loadOrder(store), null);
  await saveOrder(store, null);
  assert.equal(await store.get(ORDER_KEY), null);
});

test("order: sources of the stored takes", async () => {
  const cat = await build();
  const keys = cat.songs.flatMap((s) => s.takes.map((t) => takeSources(s, t).join(" ")));
  for (const k of ["hm:29.12:01", "prod:29.12:01", "main:01", "main:02/A main:02", "main:02/B main:02", "main:02/A/B main:02", "main:03", "prod:30.12:03", "hm:30.12:03", "hm:29.12:02", "hm:30.12:36", "hm:30.12:38"])
    assert.ok(keys.includes(k), `${k} in ${keys.join(", ")}`);
});

test("order: without one the stored songs are shown as they are", async () => {
  const cat = await build();
  const plain = arrange(cat, null);
  assert.deepEqual(
    plain.map((s) => s.id),
    cat.songs.map((s) => s.id),
  );
  assert.ok(plain.every((s) => !s.ordered && !s.unassigned && s.takes.every((t) => t.rec === null)));
  const view = catalogView(cat, session("admin"), new Map(), { [cat.songs[0].id]: "Eigener Titel" }, true);
  assert.equal(view.songs[0].title, "Eigener Titel");
  assert.ok(view.songs.every((s) => s.ordered === undefined && s.unassigned === undefined));
  assert.ok(view.songs.every((s) => s.takes.every((t) => t.songId === s.id && t.rec === undefined)));
});

test("order: songs by number, recordings by day, earlier versions first, the rest after", async () => {
  const cat = await build();
  const before = structuredClone(cat);
  const o = order();
  const songs = arrange(cat, o);
  assert.deepEqual(cat, before, "the stored catalog is not touched");
  assert.deepEqual(
    songs.map((s) => [s.code, s.ordered, s.unassigned]),
    [
      ["01", true, false],
      ["02", true, false],
      ["03", true, false],
      ["02", false, true],
      ["36/38", false, true],
    ],
    "no song 04 without a take; the takes no source names stay in their stored songs",
  );
  const [s01, s02, s03, rest02] = songs;
  assert.equal(s01.id, orderedSongId("01"));
  assert.match(s01.id, /^[A-Za-z0-9]{22}$/);
  assert.equal(s01.title, "Örnek Şarkı");
  assert.deepEqual(
    s01.takes.map((t) => [t.take.kind ?? "main", t.rec.label]),
    [
      ["main", "29.12."],
      ["production", "29.12."],
      ["hoermix", "29.12."],
    ],
  );
  assert.deepEqual(
    s02.takes.map((t) => [t.take.kind ?? "main", t.rec.label]),
    [
      ["main", "29.12."],
      ["production", "30.12."],
      ["hoermix", "30.12."],
    ],
    "29.12 before 30.12, though listed second",
  );
  assert.deepEqual(
    s03.takes.map((t) => [t.take.kind ?? "main", t.take.code, t.rec.label]),
    [
      ["main", "A", "29.12. · Take A"],
      ["hoermix", "Take A", "29.12. · Take A"],
      ["main", "B", "29.12. · Take B"],
    ],
  );
  assert.deepEqual(
    rest02.takes.map((t) => t.take.code),
    ["A/B"],
  );
  // Every take names the stored song it is kept under.
  for (const s of songs) for (const t of s.takes) assert.equal(t.songId, homeOf(cat, t.take.id));
  assert.equal(new Set(s02.takes.map((t) => t.songId)).size, 2, "song 02 gathers two stored songs");

  const report = orderReport(cat, o);
  assert.deepEqual(
    report.songs.map((s) => [s.nr, s.recordings.map((r) => r.label)]),
    [
      ["01", ["29.12."]],
      ["02", ["29.12.", "30.12."]],
      ["03", ["29.12. · Take A", "29.12. · Take B"]],
    ],
  );
  assert.deepEqual(
    report.unassigned.map((s) => s.code),
    ["02", "36/38"],
  );
  assert.deepEqual(report.unused, ["hm:31.12:40"]);
});

test("view with an order: same versions, titles from the order, newest per recording", async () => {
  const cat = await build();
  const o = order();
  const plain = catalogView(cat, session("admin"), new Map(), {}, true);
  const titles = Object.fromEntries(cat.songs.map((s) => [s.id, "Alter Titel"]));
  const view = catalogView(cat, session("admin"), new Map(), titles, true, new Set(), undefined, o);
  assert.deepEqual(entryIds(view), entryIds(plain), "every version once, none lost");
  assert.deepEqual(
    view.songs.map((s) => [s.code, s.title, !!s.ordered, !!s.unassigned]),
    [
      ["01", "Örnek Şarkı", true, false],
      ["02", "Zweites Lied", true, false],
      ["03", "Zwei Takes", true, false],
      ["02", "Alter Titel", false, true],
      ["36/38", "Alter Titel", false, true],
    ],
  );
  const [v01, v02] = view.songs;
  assert.ok(v01.takes.every((t) => t.rec.key === "01|0" && t.rec.label === "29.12."));
  // 01 / 29.12: the Hörmix 08b is the newest, the production mix and the earlier versions are earlier ones.
  const hm = v01.takes.find((t) => t.kind === "hoermix");
  assert.ok(hm.entries.every((e) => e.newest && !e.superseded));
  // Comparisons and loose files are never "earlier" ones.
  const versionsOf = (t) => t.entries.filter((e) => e.kind !== "comparison" && e.kind !== "loose");
  const prod01 = versionsOf(v01.takes.find((t) => t.kind === "production"));
  assert.ok(prod01.length > 0 && prod01.every((e) => e.superseded && !e.current));
  const main01 = versionsOf(v01.takes.find((t) => !t.kind));
  assert.ok(main01.length > 0 && main01.every((e) => e.superseded));
  // 02: the Hörmix of 30.12 does not make the recording of 29.12 an earlier one.
  const main02 = v02.takes.find((t) => !t.kind);
  assert.equal(main02.rec.label, "29.12.");
  assert.ok(main02.entries.every((e) => !e.superseded));
  const prod02 = versionsOf(v02.takes.find((t) => t.kind === "production"));
  assert.ok(prod02.length > 0 && prod02.every((e) => e.superseded));
  // Unassigned takes keep their stored song.
  for (const s of view.songs.filter((x) => x.unassigned)) assert.ok(s.takes.every((t) => t.songId === s.id && !t.rec));
});

test("view with an order: the band sees only shared versions, under the song's title", async () => {
  const cat = await build();
  const o = order();
  const all = allEntries(cat);
  const prod01 = all.find((x) => x.take.kind === "production" && x.take.src.includes(":p:29.12:01:")).entry;
  const hm01 = all.find((x) => x.take.kind === "hoermix" && x.take.src.startsWith("hm:29.12:01:")).entry;
  assert.deepEqual(catalogView(cat, session("band"), new Map(), {}, true, new Set(), undefined, o).songs, []);
  const shared = new Map([[prod01.id, 1]]);
  const band = catalogView(cat, session("band"), shared, {}, true, new Set(), undefined, o);
  assert.deepEqual(
    band.songs.map((s) => [s.code, s.title]),
    [["01", "Örnek Şarkı"]],
  );
  assert.deepEqual(entryIds(band), [prod01.id]);
  assert.equal(band.songs[0].takes[0].entries[0].superseded, undefined, "no hint of a hidden Hörmix");
  assert.ok(!JSON.stringify(band).includes("main:") && !JSON.stringify(band).includes("hm:"), "no source keys for the band");
  shared.set(hm01.id, 2);
  const band2 = catalogView(cat, session("band"), shared, {}, true, new Set(), undefined, o);
  assert.deepEqual(
    band2.songs[0].takes.map((t) => t.kind),
    ["production", "hoermix"],
  );
  assert.equal(band2.songs[0].takes[0].entries[0].superseded, true);
});

test("names under a recording: what a take holds, its take unless the recording says it, never the recording twice", () => {
  const e = (kind = "version") => ({ kind });
  const prod = { kind: "production", code: "01", label: "Aufnahme 29.12.", entries: [e("production")] };
  const hm = { kind: "hoermix", code: "Take A", label: "08b · Aufnahme 29.12. · Take A", entries: [e("hoermix")] };
  const a = { code: "A", label: "Take A", entries: [e()] };
  const b = { code: "B", label: "Take B", entries: [e()] };
  const ab = { code: "A/B", label: "", entries: [e("comparison")] };
  const loose = { code: "", label: "", entries: [e("loose")] };
  assert.deepEqual(ownParts("08b · Aufnahme 29.12. · Take A", "29.12. · Take A"), ["08b"]);
  assert.deepEqual(recTake(prod, "29.12.", [prod, a]), { kind: "Produktionsmix", sub: null });
  assert.deepEqual(recTake(hm, "29.12. · Take A", [a, hm]), { kind: "Hörmix", sub: "08b" });
  assert.deepEqual(recTake(a, "29.12. · Take A", [a, hm]), { kind: "Bisherige Versionen", sub: null }, "the recording says the take");
  assert.deepEqual(recTake(a, "29.12.", [a, b]), { kind: "Mix-Versionen", sub: "Take A" }, "two takes, nothing later");
  assert.deepEqual(recTake(b, "29.12.", [a, b, prod]), { kind: "Bisherige Versionen", sub: "Take B" });
  assert.deepEqual(recTake(a, "29.12.", [a]), { kind: "Mix-Versionen", sub: "Take A" }, "alone in its recording, still its take");
  assert.deepEqual(recTake(b, "29.12. · Teil B", [b]), { kind: "Mix-Versionen", sub: "Take B" });
  assert.deepEqual(recTake({ code: "", label: "", entries: [e()] }, "29.12.", []), { kind: "Mix-Versionen", sub: null }, "a song of one take");
  assert.deepEqual(recTake(ab, "29.12.", [a, ab]), { kind: "A/B-Vergleich", sub: null });
  assert.deepEqual(recTake(loose, "29.12.", [a, loose]), { kind: "Lose Dateien", sub: null });
});

test("export with an order: accepted notes under the song and recording, kept per stored song", async () => {
  const cat = await build();
  const o = order();
  const store = new MemoryStore();
  const hm = allEntries(cat).find((x) => x.take.kind === "hoermix" && x.take.src.startsWith("hm:30.12:03:"));
  const main = allEntries(cat).find((x) => !x.take.kind && x.song.code === "03");
  const n1 = await addNote(store, session("band"), hm.song.id, hm.entry.id, cleanNoteInput({ text: "Bass lauter", pos: 12 }));
  const n2 = await addNote(store, session("band"), main.song.id, main.entry.id, cleanNoteInput({ text: "Gesang vorne" }));
  await addStatus(store, session("admin"), n1, "akzeptiert");
  await addStatus(store, session("admin"), n2, "akzeptiert");
  assert.notEqual(hm.song.id, main.song.id, "two stored songs, one song of the order");
  const events = new Map([
    [hm.song.id, await loadSongEvents(store, hm.song.id)],
    [main.song.id, await loadSongEvents(store, main.song.id)],
  ]);
  const rows = acceptedRows(cat, {}, events, o);
  // The recording once, then what the take holds (as the panel names it).
  assert.deepEqual(
    rows.map((r) => [r.song, r.take, r.text]),
    [
      ["02 – Zweites Lied", "Aufnahme 29.12. · Mix-Versionen", "Gesang vorne"],
      ["02 – Zweites Lied", "Aufnahme 30.12. · Hörmix · Live-2", "Bass lauter"],
    ],
  );
  // Without the order: as before.
  const plain = acceptedRows(cat, {}, events);
  assert.equal(plain.length, 2);
  assert.ok(plain.every((r) => !r.take.startsWith("Aufnahme 29.12. ·") && !r.song.includes("Zweites Lied")));
});

// A new version to compare (not the current one) and a listening comparison:
// level-matched passages that play several versions one after another.
const CMP_SETS = () => [
  set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "09", newest: false, candidate: true, note: "neuer Raum", variants: [variant("raum", "mit Raum", "g.mp3")] }),
  set({
    day: "29.12",
    code: "01",
    title: "Testlied",
    song: "testlied",
    version: "Vergleich-09",
    newest: false,
    kind: "vergleich",
    note: "Reihenfolge: A, B, C",
    variants: [
      { ...variant("strophe", "ab 0:16 Strophe", "h.mp3"), marks: [{ at: 0, label: "V1" }, { at: 13.33, label: "08b" }, { at: 26.6, label: "09" }] },
      { ...variant("refrain", "ab 1:48 Refrain", "i.mp3"), marks: [{ at: 0, label: "V1" }, { at: 14.8, label: "08b" }] },
    ],
  }),
];

test("comparison and new version to compare: checked strictly; a plain list reads as before", () => {
  const raw = { sets: [set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08b", variants: [variant("orgel", "mit Orgel", "a.mp3")] }), ...CMP_SETS()] };
  const p = parseManifest(structuredClone(raw), AT);
  assert.ok("manifest" in p, JSON.stringify(p));
  const [plain, cand, vgl] = p.manifest.sets;
  assert.ok(!("kind" in plain) && !("candidate" in plain), "a plain set stays as it was");
  assert.equal(cand.candidate, true);
  assert.ok(!("kind" in cand));
  assert.equal(vgl.kind, "vergleich");
  assert.deepEqual(vgl.variants[0].marks, [{ at: 0, label: "V1" }, { at: 13.3, label: "08b" }, { at: 26.6, label: "09" }], "to 0.1 s");
  assert.ok(!("marks" in cand.variants[0]));
  const bad = (mut) => {
    const r = structuredClone(raw);
    mut(r);
    const q = parseManifest(r, AT);
    assert.ok("error" in q, "should fail");
    return q.error;
  };
  assert.match(bad((r) => (r.sets[2].kind = "mix")), /Satz 3: Art ungültig/);
  assert.match(bad((r) => (r.sets[1].candidate = "ja")), /Satz 2: candidate ungültig/);
  assert.match(bad((r) => (r.sets[1].newest = true)), /neu zum Vergleich und neueste zugleich/);
  assert.match(bad((r) => (r.sets[2].newest = true)), /ein Hörvergleich ist keine Fassung/);
  assert.match(bad((r) => (r.sets[2].candidate = true)), /ein Hörvergleich ist keine Fassung/);
  assert.match(bad((r) => (r.sets[1].variants[0].marks = [{ at: 0, label: "A" }, { at: 1, label: "B" }])), /Sprungmarken nur im Hörvergleich/);
  const wrong = [
    [{ at: 0, label: "A" }],
    [{ at: 0, label: "A" }, { at: 0, label: "B" }],
    [{ at: 5, label: "A" }, { at: 2, label: "B" }],
    [{ at: 0.2, label: "A" }, { at: 2, label: "B" }],
    [{ at: -1, label: "A" }, { at: 2, label: "B" }],
    [{ at: 0, label: "A" }, { at: 3601, label: "B" }],
    [{ at: 0, label: "A" }, { at: "2", label: "B" }],
    [{ at: 0, label: "A" }, { at: Number.NaN, label: "B" }],
    [{ at: 0, label: "<b>" }, { at: 2, label: "B" }],
    [{ at: 0, label: "A" }, { at: 2, label: "x".repeat(25) }],
    [{ at: 0, label: "A" }, null],
    Array.from({ length: 9 }, (_, i) => ({ at: i, label: `T${i}` })),
    "0:13",
  ];
  for (const marks of wrong) assert.match(bad((r) => (r.sets[2].variants[0].marks = marks)), /Satz 3, Variante 1: Sprungmarken ungültig/, JSON.stringify(marks));
  // Every passage of a comparison has its marks.
  assert.match(bad((r) => delete r.sets[2].variants[1].marks), /Satz 3, Variante 2: Sprungmarken fehlen/);
  assert.match(bad((r) => (r.sets[2].variants[0].marks = null)), /Satz 3, Variante 1: Sprungmarken fehlen/);
});

test("comparison and new version to compare: after the newest, never earlier ones, notes say which version played", async () => {
  const cat = await build();
  const p = parseManifest(
    {
      sets: [
        set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08b", variants: [variant("orgel", "mit Orgel", "a.mp3"), variant("ohne", "ohne Orgel", "b.mp3")] }),
        ...CMP_SETS(),
      ],
    },
    AT,
  );
  assert.ok("manifest" in p, JSON.stringify(p));
  const verified = new Map(p.manifest.sets.flatMap((s) => s.variants.map((v) => [v.sha256, { size: v.size, at: AT }])));
  importHoermix(p.manifest, verified, ID_KEY, cat);
  const stored = cat.songs.find((s) => s.takes.some((t) => t.kind === "production" && t.src.includes(":p:29.12:01:")));
  const hm = stored.takes.filter((t) => t.kind === "hoermix");
  assert.deepEqual(
    hm.map((t) => t.label),
    ["08b · Aufnahme 29.12.", "09 · Aufnahme 29.12.", "Hörvergleich · Aufnahme 29.12."],
  );
  const [cur, neu, cmp] = hm;
  assert.ok(cur.entries.every((e) => e.newest === true && !e.candidate));
  assert.ok(neu.entries.every((e) => e.kind === "hoermix" && e.candidate === true && e.newest === false));
  assert.equal(neu.entries[0].label, "Hörmix 09 · Aufnahme 29.12. · mit Raum · neu zum Vergleich · nicht gemastert · neuer Raum");
  assert.deepEqual(
    cmp.entries.map((e) => [e.kind, e.code]),
    [
      ["comparison", "ab 0:16 Strophe"],
      ["comparison", "ab 1:48 Refrain"],
    ],
  );
  assert.equal(cmp.entries[0].label, "Hörvergleich · Aufnahme 29.12. · ab 0:16 Strophe · gleich laut · nicht gemastert · Reihenfolge: A, B, C");
  assert.equal(cmp.entries[0].files[0].role, "compare");
  assert.equal(cmp.entries[0].files[0].label, "ab 0:16 Strophe · Hörvergleich");
  assert.deepEqual(cmp.entries[1].marks, [{ at: 0, label: "V1" }, { at: 14.8, label: "08b" }]);
  // Notes and shares stay with the recording and version: the ids do not depend on the flags.
  const again = await build();
  const plainSets = parseManifest({ sets: [set({ day: "29.12", code: "01", title: "Testlied", song: "testlied", version: "08b", variants: [variant("orgel", "mit Orgel", "a.mp3"), variant("ohne", "ohne Orgel", "b.mp3")] })] }, AT);
  importHoermix(plainSets.manifest, verified, ID_KEY, again);
  const againHm = allEntries(again).filter((x) => x.take.kind === "hoermix").map((x) => x.entry.id);
  assert.deepEqual(againHm, cur.entries.map((e) => e.id), "the current Hörmix keeps its ids");

  // Admin view: the current one, then the new one, then the comparison; none of them earlier.
  const admin = catalogView(cat, session("admin"), new Map(), {}, true);
  const a01 = admin.songs.find((s) => s.id === stored.id);
  const ah = a01.takes.filter((t) => t.kind === "hoermix");
  assert.equal(ah[0].entries[0].newest, true);
  assert.equal(ah[1].entries[0].candidate, true);
  assert.equal(ah[1].entries[0].newest, undefined);
  assert.ok(ah.every((t) => t.entries.every((e) => e.superseded === undefined)), "a new version or a comparison is never an earlier one");
  assert.equal(ah[2].entries[0].mix, "MP3 · gleich laut · nicht gemastert");
  assert.deepEqual(ah[2].entries[0].marks, [{ at: 0, label: "V1" }, { at: 13.3, label: "08b" }, { at: 26.6, label: "09" }]);
  assert.equal(ah[2].entries[0].main.sha256, sha("h.mp3"), "the admin can download it");
  assert.ok(a01.takes.find((t) => t.kind === "production").entries.some((e) => e.superseded === true), "the production mix is still an earlier one");

  // Band: nothing of it until shared; shared, the comparison keeps its marks, without the hash.
  assert.ok(!JSON.stringify(catalogView(cat, session("band"), new Map(), {}, true)).includes("Hörvergleich"));
  const bandView = catalogView(cat, session("band"), new Map([[cmp.entries[0].id, 1]]), {}, true);
  const bEntry = bandView.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)).find((e) => e.id === cmp.entries[0].id);
  assert.deepEqual(bEntry.marks, [{ at: 0, label: "V1" }, { at: 13.3, label: "08b" }, { at: 26.6, label: "09" }]);
  assert.equal(bEntry.main.sha256, undefined);

  // Song order: earlier versions, production mix, then the current Hörmix, the new one and the comparison.
  const o = order();
  const s01 = arrange(cat, o).find((s) => s.code === "01" && s.ordered);
  assert.deepEqual(
    s01.takes.map((t) => (t.take.kind === "hoermix" ? t.take.label.split(" · ")[0] : (t.take.kind ?? "main"))),
    ["main", "production", "08b", "09", "Hörvergleich"],
  );

  // Notes on a comparison: the export says which version was playing.
  assert.equal(markAt(cmp.entries[0].marks, 0), cmp.entries[0].marks[0]);
  assert.equal(markAt(cmp.entries[0].marks, 13.27)?.label, "08b", "a moment before counts (rounding of the player)");
  assert.equal(markAt(cmp.entries[0].marks, 13.2)?.label, "V1");
  assert.equal(markAt(cmp.entries[0].marks, 99)?.label, "09");
  assert.equal(markAt(cmp.entries[0].marks, null), null);
  assert.equal(markAt(undefined, 5), null);
  assert.equal(markAt([{ at: 4, label: "A" }, { at: 8, label: "B" }], 1), null, "before the first mark: none");
  for (const t of [-0.01, -0.04, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(markAt([{ at: 0, label: "A" }], t), null, `no version at ${t}`);
  // A note names the same version before and after saving (its place is stored to 0.1 s).
  const ab = [{ at: 0, label: "A" }, { at: 2.2, label: "B" }];
  assert.equal(markAt(ab, 2.15)?.label, "B");
  for (const t of [2.15, 2.149, 2.1499999, 2.25, 13.25, 13.249, 0.04, 2.2])
    assert.equal(markAt(ab, t)?.label, markAt(ab, cleanNoteInput({ text: "ab", pos: t }).pos)?.label, String(t));
  const store = new MemoryStore();
  const n1 = await addNote(store, session("admin"), stored.id, cmp.entries[0].id, cleanNoteInput({ text: "Raum zu groß", pos: 29.4 }));
  const n2 = await addNote(store, session("admin"), stored.id, neu.entries[0].id, cleanNoteInput({ text: "Posaune besser", pos: 91 }));
  await addStatus(store, session("admin"), n1, "akzeptiert");
  await addStatus(store, session("admin"), n2, "akzeptiert");
  const events = new Map([[stored.id, await loadSongEvents(store, stored.id)]]);
  const rows = acceptedRows(cat, {}, events, o);
  assert.deepEqual(
    rows.map((r) => [r.time, r.text]).sort(),
    [
      ["0:29 · 09", "Raum zu groß"],
      ["1:31", "Posaune besser"],
    ],
  );
  // Without a song order as well: a comparison is named as one, not as a Hörmix.
  const plainRow = acceptedRows(cat, {}, events).find((r) => r.text === "Raum zu groß");
  assert.equal(plainRow.take, "Hörvergleich · Aufnahme 29.12.");
  assert.equal(plainRow.time, "0:29 · 09");
});

test("names under a recording: a Hörvergleich is named as such, not as a Hörmix", () => {
  const cmp = { kind: "hoermix", code: "", label: "Hörvergleich · Aufnahme 29.12.", entries: [{ kind: "comparison" }, { kind: "comparison" }] };
  const cmpTake = { kind: "hoermix", code: "Take 2", label: "Hörvergleich · Aufnahme 29.12. · Take 2", entries: [{ kind: "comparison" }] };
  const hm = { kind: "hoermix", code: "", label: "09 · Aufnahme 29.12.", entries: [{ kind: "hoermix" }] };
  assert.deepEqual(recTake(cmp, "29.12.", [hm, cmp]), { kind: "Hörvergleich", sub: null });
  assert.deepEqual(recTake(cmpTake, "29.12.", [cmpTake]), { kind: "Hörvergleich", sub: "Take 2" });
  assert.deepEqual(recTake(cmpTake, "29.12. · Take 2", [cmpTake]), { kind: "Hörvergleich", sub: null });
  assert.deepEqual(recTake(hm, "29.12.", [hm, cmp]), { kind: "Hörmix", sub: "09" });
});

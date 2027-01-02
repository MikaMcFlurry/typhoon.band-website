// Unit tests for the production mixes ("Produktionsmix V1") of /mixing.
// Run: node --test tests/. Placeholder source and made-up listings only.
import test from "node:test";
import assert from "node:assert/strict";

import { importCatalog } from "../src/lib/mixing/importer.ts";
import { folderIdFrom, importProduction, normalizeDay, PRODUCTION_KEY, readProductionConfig } from "../src/lib/mixing/production.ts";
import { PlaceholderSource, PLACEHOLDER_PRODUCTION, PLACEHOLDER_ROOT } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore, putJSON } from "../src/lib/mixing/store.ts";
import { allEntries, entrySig, findEntry, liveShares, setShared, shareDocs, syncCatalog } from "../src/lib/mixing/catalog.ts";
import { addNote, addRating, cleanNoteInput, loadSongEvents } from "../src/lib/mixing/feedback.ts";
import { catalogView } from "../src/lib/mixing/view.ts";

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const OPTS = { folder: PLACEHOLDER_PRODUCTION, archiveDate: "29.12" };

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

async function build(opts = OPTS, src = new Recording(), prev = null) {
  const { catalog, gaps } = await importCatalog(src, PLACEHOLDER_ROOT, ID_KEY, prev, Date.UTC(2026, 11, 31));
  await importProduction(src, opts, ID_KEY, prev, catalog, gaps);
  return { src, catalog };
}

const session = (role) => ({ role, name: role === "admin" ? "Mika" : "Jonas", nameKey: "k", created: 0, expires: Date.now() + 1e6, hash: "h" });
const earlier = (cat) => allEntries(cat).filter((x) => x.take.kind !== "production").map((x) => [x.song.id, x.take.id, x.entry.id, entrySig(x.entry)]);
const prodIds = (cat, day) =>
  allEntries(cat)
    .filter((x) => x.take.kind === "production" && x.take.label === `Aufnahme ${day}.`)
    .map((x) => x.entry.id)
    .sort();

const DIR = "dir";
/** A made-up Drive source: folder id → [id, name, size or DIR]; `partial` lists ids that come back incomplete. */
function treeSource(tree, partial = new Set(), listed = []) {
  return {
    kind: "drive",
    async listFolder(id) {
      listed.push(id);
      if (!tree[id]) throw Error("Drive listing failed (404)");
      const items = tree[id].map(([iid, name, size]) => ({
        id: iid,
        name,
        mime: size === DIR ? "application/vnd.google-apps.folder" : /\.mp3$/.test(name) ? "audio/mpeg" : /\.wav$/.test(name) ? "audio/wav" : "text/plain",
        size: size === DIR ? 0 : size,
        modified: Date.UTC(2026, 11, 31),
        folder: size === DIR,
      }));
      return { items, complete: !partial.has(id) };
    },
    async fetchText() {
      throw Error("not read during import");
    },
    async fetchAudio() {
      throw Error("no audio");
    },
  };
}
const emptyCatalog = () => ({ v: 1, importedAt: 0, complete: true, warnings: [], indexName: null, indexStand: null, songs: [] });

/**
 * The placeholder source, with some listings cut short (their last item, or
 * the items in `drop`), some folders unreadable or set folders renamed.
 */
class Shaped extends PlaceholderSource {
  constructor({ partial = [], rename = {}, drop = [], unreadable = [] } = {}) {
    super();
    this.partial = new Set(partial);
    this.rename = rename;
    this.drop = new Set(drop);
    this.unreadable = new Set(unreadable);
  }
  async listFolder(id) {
    if (this.unreadable.has(id)) throw Error("Drive listing failed (500)");
    const res = await super.listFolder(id);
    const items = res.items.map((i) => (this.rename[i.id] ? { ...i, name: this.rename[i.id] } : i));
    if (items.some((i) => this.drop.has(i.id))) return { items: items.filter((i) => !this.drop.has(i.id)), complete: false };
    return { items: this.partial.has(id) ? items.slice(0, -1) : items, complete: !this.partial.has(id) };
  }
}

/** The main folder listed without song 01 ("partial"), or song 01's folder unreadable. */
class MainCut extends PlaceholderSource {
  constructor(how = "partial") {
    super();
    this.how = how;
  }
  async listFolder(id) {
    if (id === "ph-s1" && this.how === "unreadable") throw Error("Drive listing failed (500)");
    const res = await super.listFolder(id);
    return id === "ph-mm" && this.how === "partial" ? { items: res.items.filter((i) => i.id !== "ph-s1"), complete: false } : res;
  }
}

test("production: finished variants join song 01 as their own group in front; earlier versions unchanged", async () => {
  const { catalog: plain } = await build(null);
  const { src, catalog } = await build();
  assert.deepEqual(earlier(catalog), earlier(plain), "earlier versions keep ids and contents");

  const s1 = catalog.songs.find((s) => s.code === "01");
  const [group, ...rest] = s1.takes;
  assert.deepEqual(rest, plain.songs.find((s) => s.code === "01").takes);
  assert.equal(group.kind, "production");
  assert.equal(group.label, "Aufnahme 29.12.");
  assert.deepEqual(
    group.entries.map((e) => [e.kind, e.code]),
    [
      ["production", "V1 Originalorgel"],
      ["production", "V1 ohne Orgel"],
      ["production", "V1 neue Orgel"],
      ["comparison", "Hörvergleich"],
    ],
  );
  const [withOrgan, without, other, cmp] = group.entries;
  assert.equal(withOrgan.label, "Produktionsmix V1 · Aufnahme 29.12. · Originalorgel");
  assert.equal(withOrgan.num, 1);
  assert.equal(withOrgan.current, false);
  assert.deepEqual(
    withOrgan.files.map((f) => [f.name, f.role, f.label]),
    [
      ["Hörmix – Originalorgel – Testlied V1.mp3", "hoerkopie", "V1 Originalorgel · Hörmix"],
      ["01-6-V1-gleich-laut.mp3", "compare", "V1 Originalorgel · gleich laut"],
    ],
  );
  assert.equal(withOrgan.main, withOrgan.files[0].id);
  assert.equal(withOrgan.compare, withOrgan.files[1].id);
  assert.deepEqual(withOrgan.info.map((i) => i.name), ["V1-Info.txt", "V1-Aenderungsbericht.txt"]);
  assert.deepEqual(without.files.map((f) => f.name), ["Hörmix – Ohne Orgel – Testlied V1.mp3", "01-7-V1-ohne-Orgel-gleich-laut.mp3"]);
  assert.deepEqual(other.files.map((f) => f.name), ["Hörmix – Neue Orgel – Testlied V1.mp3", "01-8-V1-neue-Orgel-gleich-laut.mp3"]);
  assert.deepEqual(
    cmp.files.map((f) => [f.label, f.role]),
    [
      ["T3 A gleich laut", "compare"],
      ["T3 A gegen V1 im Wechsel", "other"],
    ],
  );
  assert.equal(new Set(group.entries.map((e) => e.id)).size, 4, "one entry (share, rating, notes) per variant");

  // Read only what is needed: never single tracks, other folders or files.
  for (const id of ["ph-p1-st", "ph-p-notes"]) assert.ok(!src.listed.includes(id), id + " must not be listed");
  assert.ok(!src.read.some((id) => id.startsWith("ph-p")), "nothing of the production is read during the import");
  const json = JSON.stringify(catalog);
  for (const s of [".wav", "Premaster", "Spur-01", "Arbeitsplan", "Testlied V2", "Unfertig"]) assert.ok(!json.includes(s), s);

  // Another recording day: a song of its own, named verbatim after its folder.
  assert.equal(catalog.songs.length, 4);
  const own = catalog.songs[3];
  assert.equal(own.code, "03");
  assert.equal(own.label, "Zweites Testlied (Platzhalter) · Aufnahme 30.12.");
  assert.deepEqual(own.takes.map((t) => [t.kind, t.label]), [["production", "Aufnahme 30.12."]]);
  assert.deepEqual(own.takes[0].entries.map((e) => [e.code, e.compare, e.files[0].label]), [["V1", null, "V1 · Hörkopie"]], "the earlier naming scheme");

  // Unfinished versions stay out; notes carry counts only.
  assert.equal(catalog.complete, true);
  for (const w of [
    "Produktion 29.12. · 01: 1 unvollständige Fassung übersprungen.",
    "Produktion 29.12. · 02: 1 unvollständige Fassung übersprungen.",
    "Produktion: 1 Ordner ohne „TT.MM – Nr Titel“ übersprungen.",
  ]) {
    assert.ok(catalog.warnings.includes(w), w);
  }
});

test("production: without a recording day every set is its own song; a placed group stays with its song", async () => {
  const { catalog: joined } = await build();
  const { catalog: apart } = await build({ folder: PLACEHOLDER_PRODUCTION, archiveDate: null });
  assert.deepEqual(apart.songs.map((s) => s.code), ["01", "02", "03", "01", "03"]);
  assert.equal(apart.songs[3].label, "Testlied (Platzhalter) · Aufnahme 29.12.");
  assert.ok(!apart.songs.slice(0, 3).some((s) => s.takes.some((t) => t.kind === "production")));

  // Entry ids belong to the placement: the same set in another song is a new,
  // unshared entry, never the old one moved.
  assert.equal(prodIds(apart, "29.12").length, 4);
  assert.ok(prodIds(apart, "29.12").every((id) => !prodIds(joined, "29.12").includes(id)));
  assert.deepEqual(prodIds(apart, "30.12"), prodIds(joined, "30.12"), "a song of its own either way");

  // Setting the recording day later moves nothing that is already placed.
  const { catalog: later } = await build(OPTS, new Recording(), apart);
  assert.deepEqual(later.songs, apart.songs);
  // …and clearing it moves nothing either.
  const { catalog: cleared } = await build({ folder: PLACEHOLDER_PRODUCTION, archiveDate: null }, new Recording(), joined);
  assert.deepEqual(cleared.songs, joined.songs);

  // A set renamed to another day or number is a new identity: new entries.
  const { catalog: renamed } = await build(OPTS, new Shaped({ rename: { "ph-p1": "28.12 – 01 Testlied (Platzhalter)" } }), joined);
  assert.ok(!renamed.songs.find((s) => s.code === "01").takes.some((t) => t.kind === "production"), "28.12 is not the main folder's day");
  assert.equal(prodIds(renamed, "28.12").length, 4);
  assert.ok(prodIds(renamed, "28.12").every((id) => !prodIds(joined, "29.12").includes(id)));
  // A renamed title alone keeps everything.
  const { catalog: retitled } = await build(OPTS, new Shaped({ rename: { "ph-p1": "29.12 – 01 Neuer Titel (Platzhalter)" } }), joined);
  assert.deepEqual(retitled.songs, joined.songs);
});

test("production: unreadable folders keep the last state; re-import neither duplicates nor loses", async () => {
  const { catalog: first } = await build();

  class Broken extends PlaceholderSource {
    async listFolder(id) {
      if (id === PLACEHOLDER_PRODUCTION) throw Error("Drive listing failed (500)");
      return super.listFolder(id);
    }
  }
  const { catalog: kept } = await build(OPTS, new Broken(), first);
  assert.deepEqual(kept.songs, first.songs);
  assert.equal(kept.complete, false);
  assert.ok(kept.warnings.includes("Produktionsordner nicht lesbar (letzter Stand bleibt)."));

  class SetBroken extends PlaceholderSource {
    async listFolder(id) {
      if (id === "ph-p1") throw Error("Drive listing failed (500)");
      return super.listFolder(id);
    }
  }
  const { catalog: setKept } = await build(OPTS, new SetBroken(), first);
  assert.deepEqual(setKept.songs, first.songs);
  assert.ok(setKept.warnings.includes("Produktion 29.12. · 01: nicht lesbar (letzter Stand bleibt)."));

  // A listing that comes back incomplete counts as unreadable: last state, nothing new.
  const { catalog: topCut } = await build(OPTS, new Shaped({ partial: [PLACEHOLDER_PRODUCTION] }), first);
  assert.deepEqual(topCut.songs, first.songs);
  assert.equal(topCut.complete, false);
  assert.ok(topCut.warnings.includes("Produktionsordner nur teilweise gelistet (letzter Stand bleibt)."), topCut.warnings.join(" | "));
  for (const id of ["ph-p1", "ph-p1-v"]) {
    const { catalog: cut } = await build(OPTS, new Shaped({ partial: [id] }), first);
    assert.deepEqual(cut.songs, first.songs, id);
    assert.equal(cut.complete, false, id);
    assert.ok(cut.warnings.includes("Produktion 29.12. · 01: nur teilweise gelistet (letzter Stand bleibt)."), id);
  }
  const { catalog: freshCut } = await build(OPTS, new Shaped({ partial: ["ph-p1"] }));
  assert.ok(!freshCut.songs.find((s) => s.code === "01").takes.some((t) => t.kind === "production"), "nothing from a cut-short set");
  assert.ok(freshCut.warnings.includes("Produktion 29.12. · 01: nur teilweise gelistet."));
  const { catalog: freshTop } = await build(OPTS, new Shaped({ partial: [PLACEHOLDER_PRODUCTION] }));
  assert.ok(!freshTop.songs.some((s) => s.takes.some((t) => t.kind === "production")), "nothing from a cut-short folder");
  assert.ok(freshTop.warnings.includes("Produktionsordner nur teilweise gelistet."));

  const { catalog: again } = await build(OPTS, new Recording(), first);
  assert.deepEqual(again.songs, first.songs, "no duplicate group");

  const { catalog: off } = await build(null, new Recording(), first);
  assert.equal(off.songs.length, 3);
  assert.ok(!off.songs.some((s) => s.takes.some((t) => t.kind === "production")), "switched off: group gone");
  assert.deepEqual(earlier(off), earlier(first));
});

test("production: completeness gate (listening copy + master of the same version and variant + info, unique, plain variant names)", async () => {
  const DIR = "dir";
  const tree = {
    prodTop000001: [["setFolder001", "29.12 – 05 Gate", DIR], ["looseFile001", "Notiz.txt", 10]],
    setFolder001: [
      ["a1", "S-V1-Hoerkopie.mp3", 1000],
      ["a2", "S-V1-Master.wav", 0],
      ["b1", "S-V2-Hoerkopie.mp3", 1000],
      ["b2", "S-V2-Master.wav", 5000],
      ["c1", "S-V3-Hoerkopie.mp3", 1000],
      ["c2", "S-V3-Master.wav", 5000],
      ["c3", "V3-Info.txt", 20],
      ["d1", "S-V3-aB3dE5fG7hJ9kLm2-Hoerkopie.mp3", 1000],
      ["d2", "S-V3-aB3dE5fG7hJ9kLm2-Master.wav", 5000],
      ["e1", "A-V4-Hoerkopie.mp3", 1000],
      ["e2", "B-V4-Hörkopie.mp3", 1000],
      ["e3", "A-V4-Master.wav", 5000],
      ["e4", "B-V4-Master.wav", 5000],
      ["e5", "V4-Info.txt", 20],
      ["f1", "S-V1-Hoerkopie.mp3.part", 1000],
      // The other naming scheme, in the same set.
      ["h1", "Hörmix – Ohne Orgel – Gate V3.mp3", 1000],
      ["h2", "Master – Ohne Orgel – Gate V3.wav", 5000],
      ["h3", "Premaster – Ohne Orgel – Gate V3.wav", 5000],
      ["i1", "Hörmix – Neue Orgel – Gate V3.mp3", 1000],
      ["i2", "Premaster – Neue Orgel – Gate V3.wav", 5000],
      ["j1", "Hörmix – Mit Orgel – Gate V3.wav", 5000],
      ["k1", "Hörmix – Gate V5.mp3", 0],
      ["k2", "Master – Gate V5.wav", 5000],
      ["k3", "V5-Info.txt", 20],
      ["g1", "Vergleich", DIR],
      ["g2", "Vergleich", DIR],
    ],
  };
  const listed = [];
  const source = {
    kind: "drive",
    async listFolder(id) {
      listed.push(id);
      if (!tree[id]) throw Error("Drive listing failed (404)");
      const items = tree[id].map(([iid, name, size]) => ({
        id: iid,
        name,
        mime: size === DIR ? "application/vnd.google-apps.folder" : /\.mp3$/.test(name) ? "audio/mpeg" : /\.wav$/.test(name) ? "audio/wav" : "text/plain",
        size: size === DIR ? 0 : size,
        modified: Date.UTC(2026, 11, 31),
        folder: size === DIR,
      }));
      return { items, complete: true };
    },
    async fetchText() {
      throw Error("not read during import");
    },
    async fetchAudio() {
      throw Error("no audio");
    },
  };
  const cat = { v: 1, importedAt: 0, complete: true, warnings: [], indexName: null, indexStand: null, songs: [] };
  await importProduction(source, { folder: "prodTop000001", archiveDate: "29.12" }, ID_KEY, null, cat);
  assert.equal(cat.songs.length, 1);
  assert.equal(cat.songs[0].label, "Gate · Aufnahme 29.12.");
  // V3 plain + "Ohne Orgel" (named scheme) are complete; the plain one is
  // "mit Orgel" because its pair without organ exists. Incomplete: V1 (empty
  // master), V2 (no info), the id-like variant, both V4 (not unique) and V5
  // (empty listening copy). A WAV named like a listening copy is not one.
  // "Neue Orgel" (listening copy + premaster + info, no master) is a mix
  // without master: it waits for its receipt and is not imported without one.
  assert.deepEqual(cat.songs[0].takes[0].entries.map((e) => [e.code, e.files[0].label]), [
    ["V3 mit Orgel", "V3 mit Orgel · Hörkopie"],
    ["V3 ohne Orgel", "V3 ohne Orgel · Hörmix"],
  ]);
  assert.ok(cat.warnings.includes("Produktion 29.12. · 05: 6 unvollständige Fassungen übersprungen."), cat.warnings.join(" | "));
  assert.ok(cat.warnings.includes("Produktion 29.12. · 05: 1 Mix-Fassung ohne Master nicht übernommen (wartet auf Nachweis)."), cat.warnings.join(" | "));
  assert.ok(cat.warnings.includes("Produktion 29.12. · 05: Vergleich nicht übernommen (mehr als ein Ordner)."));
  assert.ok(!listed.includes("g1") && !listed.includes("g2"));
});

test("production: duplicate or empty info files, empty masters; comparisons never carry a skipped version", async () => {
  const tree = {
    prodTop000002: [["setFolder002", "29.12 – 06 Doppelt", DIR]],
    setFolder002: [
      // V1: a valid info text plus an empty one of the same name.
      ["a1", "Hörmix – Doppelt V1.mp3", 1000],
      ["a2", "Master – Doppelt V1.wav", 5000],
      ["a3", "V1-Info.txt", 20],
      ["a4", "V1-Info.txt", 0],
      // V2: everything there, but the master is empty.
      ["b1", "Hörmix – Doppelt V2.mp3", 1000],
      ["b2", "Master – Doppelt V2.wav", 0],
      ["b3", "V2-Info.txt", 20],
      // V3: complete; its change report exists once, but empty.
      ["c1", "Hörmix – Doppelt V3.mp3", 1000],
      ["c2", "Master – Doppelt V3.wav", 5000],
      ["c3", "V3-Info.txt", 20],
      ["c4", "V3-Aenderungsbericht.txt", 0],
      // V4: complete; an oversized info text.
      ["d1", "Hörmix – Doppelt V4.mp3", 1000],
      ["d2", "Master – Doppelt V4.wav", 5000],
      ["d3", "V4-Info.txt", 70 * 1024],
      // V5: complete.
      ["e1", "Hörmix – Doppelt V5.mp3", 1000],
      ["e2", "Master – Doppelt V5.wav", 5000],
      ["e3", "V5-Info.txt", 20],
      ["g1", "Vergleich", DIR],
    ],
    g1: [
      ["v1", "06-1-V1-gleich-laut.mp3", 1000],
      ["v2", "06-2-V5-gleich-laut.mp3", 1000],
      ["v3", "06-3-V5-gleich-laut.mp3", 1000],
      ["v4", "06-4-V2-gegen-V9-im-Wechsel.mp3", 1000],
      ["v5", "06-5-V9-gleich-laut.mp3", 1000],
      ["v6", "06-6-alt-gegen-neu.mp3", 1000],
    ],
  };
  const cat = emptyCatalog();
  await importProduction(treeSource(tree), { folder: "prodTop000002", archiveDate: "29.12" }, ID_KEY, null, cat);
  const entries = cat.songs[0].takes[0].entries;
  // Only V5 is complete. Its two level-matched copies are not unique, so it
  // gets none, and neither of them goes into the comparison.
  assert.deepEqual(entries.map((e) => [e.code, e.compare]), [["V5", null], ["Hörvergleich", null]]);
  // V9 is no version of this set (an earlier mix); a file naming the skipped V2 is held back.
  assert.deepEqual(entries[1].files.map((f) => f.name), ["06-5-V9-gleich-laut.mp3", "06-6-alt-gegen-neu.mp3"]);
  assert.ok(cat.warnings.includes("Produktion 29.12. · 06: 4 unvollständige Fassungen übersprungen."), cat.warnings.join(" | "));
  assert.ok(cat.warnings.includes("Produktion 29.12. · 06: 4 Vergleichsdateien ohne vollständige Fassung zurückgehalten."), cat.warnings.join(" | "));
  assert.ok(!JSON.stringify(cat).includes("06-1-V1"), "the copy of the skipped V1 is nowhere");
});

test("production: feedback and shares stay with their versions across re-imports; a renamed set needs a new share", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const r1 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const loc = allEntries(r1.catalog).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(loc.song.code, "01");
  const note = cleanNoteInput({ text: "Platzhalter-Notiz zum Test", pos: 3 });
  await addNote(store, session("admin"), loc.song.id, loc.entry.id, note);
  await addRating(store, session("admin"), loc.song.id, loc.entry.id, 4);
  await setShared(store, loc.entry.id, { sig: entrySig(loc.entry) });
  const events = await loadSongEvents(store, loc.song.id);
  assert.equal(events.filter((e) => e.entryId === loc.entry.id).length, 2);

  // Re-import, then a changed recording day setting: same song, same entry, share holds.
  for (const opts of [OPTS, { folder: PLACEHOLDER_PRODUCTION, archiveDate: null }]) {
    const r = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, opts);
    const again = findEntry(r.catalog, loc.entry.id);
    assert.equal(again?.song.id, loc.song.id, String(opts.archiveDate));
    assert.equal(r.added, 0);
    assert.ok(liveShares(r.catalog, await shareDocs(store)).live.has(loc.entry.id));
    const view = catalogView(r.catalog, session("admin"), new Map(), {}, true);
    assert.ok(view.songs.find((s) => s.id === loc.song.id).takes[0].entries.some((e) => e.id === loc.entry.id));
  }
  assert.deepEqual(await loadSongEvents(store, loc.song.id), events, "feedback untouched");

  // The set renamed to another day: new hidden entries, the old share no longer applies.
  const r3 = await syncCatalog(store, new Shaped({ rename: { "ph-p1": "28.12 – 01 Testlied (Platzhalter)" } }), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(findEntry(r3.catalog, loc.entry.id), null);
  const moved = allEntries(r3.catalog).find((x) => x.entry.code === "V1 ohne Orgel" && x.take.label === "Aufnahme 28.12.");
  assert.ok(moved && moved.entry.id !== loc.entry.id && moved.song.id !== loc.song.id);
  const { live } = liveShares(r3.catalog, await shareDocs(store));
  assert.ok(!live.has(moved.entry.id), "the band needs a new share");
  assert.deepEqual(allIds(catalogView(r3.catalog, session("band"), live, {}, true)), []);
  assert.deepEqual(await loadSongEvents(store, loc.song.id), events, "earlier feedback stays stored");
});

test("production: a main folder listed in part keeps a placed group with its shares and notes; an unplaced set waits", async () => {
  const store = new MemoryStore();
  const r1 = await syncCatalog(store, new PlaceholderSource(), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const loc = allEntries(r1.catalog).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(loc.song.code, "01");
  const ids = prodIds(r1.catalog, "29.12");
  await addNote(store, session("admin"), loc.song.id, loc.entry.id, cleanNoteInput({ text: "Platzhalter-Notiz zum Test", pos: 2 }));
  await addRating(store, session("admin"), loc.song.id, loc.entry.id, 5);
  await setShared(store, loc.entry.id, { sig: entrySig(loc.entry) });
  const events = await loadSongEvents(store, loc.song.id);
  assert.equal(events.filter((e) => e.entryId === loc.entry.id).length, 2);

  // Song 01 missing from a listing cut short: its group stays under the same
  // song id, so entries, share and notes stay attached.
  const r2 = await syncCatalog(store, new MainCut(), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(r2.catalog.complete, false);
  const during = findEntry(r2.catalog, loc.entry.id);
  assert.equal(during?.song.id, loc.song.id);
  assert.deepEqual(prodIds(r2.catalog, "29.12"), ids);
  assert.ok(during.song.takes.every((t) => t.kind === "production"), "only the production group stands in for the song");
  assert.ok(liveShares(r2.catalog, await shareDocs(store)).live.has(loc.entry.id));

  // Listed in full again: everything back where it was.
  const r3 = await syncCatalog(store, new PlaceholderSource(), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.deepEqual(r3.catalog.songs, r1.catalog.songs);
  assert.equal(r3.catalog.complete, r1.catalog.complete);
  assert.ok(liveShares(r3.catalog, await shareDocs(store)).live.has(loc.entry.id));
  const view = catalogView(r3.catalog, session("admin"), new Map(), {}, true);
  assert.ok(view.songs.find((s) => s.id === loc.song.id).takes[0].entries.some((e) => e.id === loc.entry.id));
  assert.deepEqual(await loadSongEvents(store, loc.song.id), events, "feedback untouched");

  // An unreadable song folder with an earlier state keeps that state, group included.
  const { catalog: kept } = await build(OPTS, new MainCut("unreadable"), r1.catalog);
  assert.deepEqual(kept.songs, r1.catalog.songs);

  // Never placed and its song not listed: the set waits instead of becoming a
  // song of its own, then joins song 01 once the listing is complete.
  for (const how of ["partial", "unreadable"]) {
    const { catalog: fresh } = await build(OPTS, new MainCut(how));
    assert.deepEqual(prodIds(fresh, "29.12"), [], how);
    assert.ok(!fresh.songs.some((s) => s.label.endsWith("Aufnahme 29.12.")), how);
    assert.ok(fresh.warnings.includes("Produktion 29.12. · 01: wartet auf die vollständige Songliste."), fresh.warnings.join(" | "));
    assert.deepEqual(prodIds(fresh, "30.12"), prodIds(r1.catalog, "30.12"), "another day is a song of its own either way");
    const { catalog: after } = await build(OPTS, new Recording(), fresh);
    assert.deepEqual(prodIds(after, "29.12"), ids, how);
    assert.equal(findEntry(after, loc.entry.id)?.song.id, loc.song.id, how);
  }
});

test("production: a set renamed to another number keeps nothing of its old group, even while its new song or its folder cannot be read", async () => {
  const store = new MemoryStore();
  const r1 = await syncCatalog(store, new PlaceholderSource(), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const loc = allEntries(r1.catalog).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(loc.song.code, "01");
  await addRating(store, session("admin"), loc.song.id, loc.entry.id, 4);
  await setShared(store, loc.entry.id, { sig: entrySig(loc.entry) });
  const events = await loadSongEvents(store, loc.song.id);
  const rename = { "ph-p1": "29.12 – 02 Testlied (Platzhalter)" };

  // Renamed to 02 while song 02 is missing from a main listing cut short: the
  // set waits; its old entries and their share are gone.
  const r2 = await syncCatalog(store, new Shaped({ rename, drop: ["ph-s2"] }), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(r2.catalog.complete, false);
  assert.equal(findEntry(r2.catalog, loc.entry.id), null);
  assert.deepEqual(prodIds(r2.catalog, "29.12"), []);
  assert.ok(r2.catalog.warnings.includes("Produktion 29.12. · 02: wartet auf die vollständige Songliste."), r2.catalog.warnings.join(" | "));
  const during = liveShares(r2.catalog, await shareDocs(store)).live;
  assert.ok(!during.has(loc.entry.id));
  assert.deepEqual(allIds(catalogView(r2.catalog, session("band"), during, {}, true)), []);

  // Renamed and its folder unreadable, from the state before the rename.
  const { catalog: unread } = await build(OPTS, new Shaped({ rename, unreadable: ["ph-p1"] }), r1.catalog);
  assert.equal(findEntry(unread, loc.entry.id), null);
  assert.deepEqual(prodIds(unread, "29.12"), []);
  assert.ok(unread.warnings.includes("Produktion 29.12. · 02: nicht lesbar."), unread.warnings.join(" | "));
  assert.ok(!liveShares(unread, await shareDocs(store)).live.has(loc.entry.id));

  // Listed in full: the set joins song 02 with new, hidden entries.
  const r3 = await syncCatalog(store, new Shaped({ rename }), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const moved = allEntries(r3.catalog).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(moved.song.code, "02");
  assert.notEqual(moved.entry.id, loc.entry.id);
  assert.ok(!liveShares(r3.catalog, await shareDocs(store)).live.has(moved.entry.id), "the band needs a new share");
  assert.deepEqual(await loadSongEvents(store, loc.song.id), events, "earlier feedback stays stored");
});

test("production: a production folder listed in part drops the old group of a set it already shows renamed", async () => {
  const store = new MemoryStore();
  const r1 = await syncCatalog(store, new PlaceholderSource(), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  const loc = allEntries(r1.catalog).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(loc.song.code, "01");
  await setShared(store, loc.entry.id, { sig: entrySig(loc.entry) });
  const other = prodIds(r1.catalog, "30.12");
  assert.ok(other.length);

  // A part that does not show set 01 keeps its group and share.
  const { catalog: hidden } = await build(OPTS, new Shaped({ drop: ["ph-p1"] }), r1.catalog);
  assert.equal(hidden.complete, false);
  assert.deepEqual(prodIds(hidden, "29.12"), prodIds(r1.catalog, "29.12"));
  assert.deepEqual(prodIds(hidden, "30.12"), other);
  assert.ok(liveShares(hidden, await shareDocs(store)).live.has(loc.entry.id));

  // The part lists set 01 as 02: its old group and share are gone; the set of
  // the 30.12, listed unchanged, keeps its state.
  const rename = { "ph-p1": "29.12 – 02 Testlied (Platzhalter)" };
  const r2 = await syncCatalog(store, new Shaped({ partial: [PLACEHOLDER_PRODUCTION], rename }), PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(r2.catalog.complete, false);
  assert.equal(findEntry(r2.catalog, loc.entry.id), null);
  assert.deepEqual(prodIds(r2.catalog, "29.12"), []);
  assert.deepEqual(prodIds(r2.catalog, "30.12"), other);
  assert.ok(r2.catalog.warnings.includes("Produktionsordner nur teilweise gelistet (letzter Stand bleibt für 1 von 2 Sätzen)."), r2.catalog.warnings.join(" | "));
  const live = liveShares(r2.catalog, await shareDocs(store)).live;
  assert.ok(!live.has(loc.entry.id));
  assert.deepEqual(allIds(catalogView(r2.catalog, session("band"), live, {}, true)), []);

  // A part that lists set 01 under a name that is no set any more drops it too.
  const { catalog: gone } = await build(OPTS, new Shaped({ partial: [PLACEHOLDER_PRODUCTION], rename: { "ph-p1": "Alt – Testlied" } }), r1.catalog);
  assert.deepEqual(prodIds(gone, "29.12"), []);
  assert.deepEqual(prodIds(gone, "30.12"), other);

  // Was set 01 the only group so far, the warning promises no last state.
  const { catalog: only } = await build(OPTS, new Shaped({ unreadable: ["ph-p2"] }));
  assert.ok(prodIds(only, "29.12").length);
  assert.deepEqual(prodIds(only, "30.12"), []);
  const { catalog: none } = await build(OPTS, new Shaped({ partial: [PLACEHOLDER_PRODUCTION], rename }), only);
  assert.deepEqual(prodIds(none, "29.12"), []);
  assert.deepEqual(prodIds(none, "30.12"), []);
  assert.ok(none.warnings.includes("Produktionsordner nur teilweise gelistet."), none.warnings.join(" | "));
});

test("production: a song of the main folder renumbered while it cannot be read holds up sets of its new number only", async () => {
  // Main import only: song 01 is known, no production yet.
  const { catalog: r0 } = await build(null);
  assert.ok(r0.songs.some((s) => s.src === "ph-s1" && s.code === "01"));
  const main = { "ph-s1": "07 – Testblock (Platzhalter, kein echtes Audio)" };
  const renumbered = { ...main, "ph-p1": "29.12 – 07 Testlied (Platzhalter)" };

  // Song 01 is 07 now and cannot be read; the main import keeps its state
  // under 01. A set 07 imported for the first time waits.
  const { catalog: waiting } = await build(OPTS, new Shaped({ rename: renumbered, unreadable: ["ph-s1"] }), r0);
  const kept = waiting.songs.find((s) => s.src === "ph-s1");
  assert.equal(kept?.code, "01", "the main import keeps its last state");
  assert.ok(waiting.warnings.includes("Produktion 29.12. · 07: wartet auf die vollständige Songliste."), waiting.warnings.join(" | "));
  assert.deepEqual(prodIds(waiting, "29.12"), []);
  assert.ok(!waiting.songs.some((s) => s.label.startsWith("Testlied")));

  // Nor does set 01 join the song kept under 01: that folder is 07 now.
  const { catalog: other } = await build(OPTS, new Shaped({ rename: main, unreadable: ["ph-s1"] }), r0);
  const set01 = allEntries(other).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.notEqual(set01.song.id, kept.id);
  assert.equal(set01.song.label, "Testlied (Platzhalter) · Aufnahme 29.12.");

  // Readable again: set 07 joins song 07.
  const { catalog: after } = await build(OPTS, new Shaped({ rename: renumbered }), waiting);
  const joined = allEntries(after).find((x) => x.entry.code === "V1 ohne Orgel");
  assert.equal(joined.song.id, kept.id);
  assert.equal(joined.song.code, "07");
});

test("production: an unreadable song of the main folder holds up only sets of its own number", async () => {
  // Song 03 cannot be read and has no earlier state.
  const unreadable = ["ph-s3"];
  const { catalog } = await build(OPTS, new Shaped({ unreadable, rename: { "ph-p2": "29.12 – 07 Zweites Testlied (Platzhalter)" } }));
  assert.ok(!catalog.songs.some((s) => s.code === "03"));
  // A finished set of a number without a song in the main folder is a song of
  // its own right away, and set 01 joins song 01 as usual.
  const own = catalog.songs.find((s) => s.label === "Zweites Testlied (Platzhalter) · Aufnahme 29.12.");
  assert.ok(own && own.code === "07" && own.takes.every((t) => t.kind === "production"), JSON.stringify(catalog.songs.map((s) => s.label)));
  assert.equal(allEntries(catalog).find((x) => x.entry.code === "V1 ohne Orgel")?.song.code, "01");
  assert.ok(!catalog.warnings.some((w) => w.includes("wartet")), catalog.warnings.join(" | "));

  // A set with the unreadable song's number waits.
  const { catalog: waiting } = await build(OPTS, new Shaped({ unreadable, rename: { "ph-p2": "29.12 – 03 Zweites Testlied (Platzhalter)" } }));
  assert.ok(!waiting.songs.some((s) => s.label.startsWith("Zweites Testlied")));
  assert.ok(waiting.warnings.includes("Produktion 29.12. · 03: wartet auf die vollständige Songliste."), waiting.warnings.join(" | "));
});

test("production: comparisons hold back a version while one of its variants has only a master or premaster", async () => {
  const tree = {
    prodTop000004: [["setFolder008", "29.12 – 08 Teilweise", DIR], ["setFolder009", "29.12 – 09 Vorstufe", DIR]],
    setFolder008: [
      ["a1", "Hörmix – Originalorgel – Teilweise V1.mp3", 1000],
      ["a2", "Master – Originalorgel – Teilweise V1.wav", 5000],
      ["a3", "V1-Info.txt", 20],
      // The variant without organ: only its master so far.
      ["b2", "Master – Ohne Orgel – Teilweise V1.wav", 5000],
      ["g1", "Vergleich", DIR],
    ],
    g1: [
      ["v1", "08-1-V1-gleich-laut.mp3", 1000],
      ["v2", "08-2-V1-ohne-Orgel-gegen-V9-im-Wechsel.mp3", 1000],
      ["v3", "08-3-V1-ohne-Orgel-gleich-laut.mp3", 1000],
      ["v4", "08-4-V9-gleich-laut.mp3", 1000],
    ],
    setFolder009: [
      ["c1", "S-V1-Hoerkopie.mp3", 1000],
      ["c2", "S-V1-Master.wav", 5000],
      ["c3", "V1-Info.txt", 20],
      // A new organ sound under way: only its premaster.
      ["c4", "S-V1-neue-Orgel-Premaster.wav", 5000],
      ["g2", "Vergleich", DIR],
    ],
    g2: [
      ["w1", "09-1-V1-neue-Orgel-gegen-V1-im-Wechsel.mp3", 1000],
      ["w2", "09-2-alt-gegen-neu.mp3", 1000],
    ],
  };
  const cat = emptyCatalog();
  await importProduction(treeSource(tree), { folder: "prodTop000004", archiveDate: "29.12" }, ID_KEY, null, cat);
  assert.deepEqual(
    cat.songs.map((s) => s.takes[0].entries.map((e) => [e.code, e.files.map((f) => f.name)])),
    [
      [
        ["V1 Originalorgel", ["Hörmix – Originalorgel – Teilweise V1.mp3", "08-1-V1-gleich-laut.mp3"]],
        ["Hörvergleich", ["08-4-V9-gleich-laut.mp3"]],
      ],
      [
        ["V1", ["S-V1-Hoerkopie.mp3"]],
        ["Hörvergleich", ["09-2-alt-gegen-neu.mp3"]],
      ],
    ],
  );
  assert.ok(cat.warnings.includes("Produktion 29.12. · 08: 2 Vergleichsdateien ohne vollständige Fassung zurückgehalten."), cat.warnings.join(" | "));
  assert.ok(cat.warnings.includes("Produktion 29.12. · 09: 1 Vergleichsdatei ohne vollständige Fassung zurückgehalten."), cat.warnings.join(" | "));
  const json = JSON.stringify(cat);
  for (const s of ["08-2-", "08-3-", "09-1-"]) assert.ok(!json.includes(s), s);
});

test("production: comparisons tell a version without a variant name from its named variants", async () => {
  const set = [
    ["a1", "Hörmix – Vorab V1.mp3", 1000],
    ["a2", "Master – Vorab V1.wav", 5000],
    ["a3", "V1-Info.txt", 20],
    // A named variant of the usual organ: only its master so far.
    ["b2", "Master – Originalorgel – Vorab V1.wav", 5000],
    ["g1", "Vergleich", DIR],
  ];
  const tree = {
    prodTop000005: [["setFolder010", "29.12 – 10 Vorab", DIR]],
    setFolder010: set,
    g1: [
      ["v1", "10-1-V1-gleich-laut.mp3", 1000],
      ["v2", "10-2-V1-Originalorgel-gegen-V9-im-Wechsel.mp3", 1000],
      ["v3", "10-3-V9-gleich-laut.mp3", 1000],
    ],
  };
  const shape = (cat) => cat.songs.map((s) => s.takes[0].entries.map((e) => [e.code, e.files.map((f) => f.name)]));
  const cat = emptyCatalog();
  await importProduction(treeSource(tree), { folder: "prodTop000005", archiveDate: "29.12" }, ID_KEY, null, cat);
  assert.deepEqual(shape(cat), [
    [
      ["V1", ["Hörmix – Vorab V1.mp3", "10-1-V1-gleich-laut.mp3"]],
      ["Hörvergleich", ["10-3-V9-gleich-laut.mp3"]],
    ],
  ]);
  assert.ok(cat.warnings.includes("Produktion 29.12. · 10: 1 Vergleichsdatei ohne vollständige Fassung zurückgehalten."), cat.warnings.join(" | "));
  assert.ok(!JSON.stringify(cat).includes("10-2-"));

  // Its listening copy arrives: a variant of its own, and the comparison is in.
  tree.setFolder010 = [...set, ["b1", "Hörmix – Originalorgel – Vorab V1.mp3", 1000]];
  const done = emptyCatalog();
  await importProduction(treeSource(tree), { folder: "prodTop000005", archiveDate: "29.12" }, ID_KEY, null, done);
  assert.deepEqual(shape(done), [
    [
      ["V1", ["Hörmix – Vorab V1.mp3", "10-1-V1-gleich-laut.mp3"]],
      ["V1 Originalorgel", ["Hörmix – Originalorgel – Vorab V1.mp3"]],
      ["Hörvergleich", ["10-2-V1-Originalorgel-gegen-V9-im-Wechsel.mp3", "10-3-V9-gleich-laut.mp3"]],
    ],
  ]);
});

test("production: comparisons never carry a version that so far has only a master, info, report or premaster", async () => {
  const tree = {
    prodTop000003: [["setFolder003", "29.12 – 07 Halbfertig", DIR]],
    setFolder003: [
      ["a1", "Hörmix – Halbfertig V1.mp3", 1000],
      ["a2", "Master – Halbfertig V1.wav", 5000],
      ["a3", "V1-Info.txt", 20],
      // V2: master and info, no listening copy yet.
      ["b2", "Master – Halbfertig V2.wav", 5000],
      ["b3", "V2-Info.txt", 20],
      // V3: only a change report so far; V4 and V6: only a premaster (both schemes).
      ["c4", "V3-Aenderungsbericht.txt", 20],
      ["d1", "Premaster – Halbfertig V4.wav", 5000],
      ["f1", "S-V6-Premaster.wav", 5000],
      ["g1", "Vergleich", DIR],
    ],
    g1: [
      ["v1", "07-1-V1-gleich-laut.mp3", 1000],
      ["v2", "07-2-V2-gleich-laut.mp3", 1000],
      ["v3", "07-3-V3-ohne-Orgel-gleich-laut.mp3", 1000],
      ["v4", "07-4-V1-gegen-V4-im-Wechsel.mp3", 1000],
      ["v5", "07-5-V8-gleich-laut.mp3", 1000],
      ["v6", "07-6-V6-gleich-laut.mp3", 1000],
    ],
  };
  const cat = emptyCatalog();
  await importProduction(treeSource(tree), { folder: "prodTop000003", archiveDate: "29.12" }, ID_KEY, null, cat);
  assert.deepEqual(
    cat.songs[0].takes[0].entries.map((e) => [e.code, e.files.map((f) => f.name)]),
    [
      ["V1", ["Hörmix – Halbfertig V1.mp3", "07-1-V1-gleich-laut.mp3"]],
      ["Hörvergleich", ["07-5-V8-gleich-laut.mp3"]],
    ],
  );
  assert.ok(cat.warnings.includes("Produktion 29.12. · 07: 4 Vergleichsdateien ohne vollständige Fassung zurückgehalten."), cat.warnings.join(" | "));
  const json = JSON.stringify(cat);
  for (const s of ["07-2-V2", "07-3-V3", "V4-im-Wechsel", "07-6-V6"]) assert.ok(!json.includes(s), s);
});

test("production settings: folder links, ids and recording days are validated", async () => {
  assert.equal(folderIdFrom("https://drive.google.com/drive/folders/abcDEF123456_-x?usp=sharing"), "abcDEF123456_-x");
  assert.equal(folderIdFrom(" https://drive.google.com/drive/u/0/folders/abcDEF123456 "), "abcDEF123456");
  assert.equal(folderIdFrom("abcDEF123456"), "abcDEF123456");
  for (const bad of ["https://evil.example/drive/folders/abcDEF123456", "../etc/passwd", "short", "", 42, null, "a".repeat(101)]) {
    assert.equal(folderIdFrom(bad), null, String(bad));
  }
  assert.equal(normalizeDay("29.12"), "29.12");
  assert.equal(normalizeDay("29.12."), "29.12");
  assert.equal(normalizeDay("1.2"), "01.02");
  for (const bad of ["31.13", "0.12", "29-12", "29.12.2026", 2912, null]) assert.equal(normalizeDay(bad), null, String(bad));

  const store = new MemoryStore();
  assert.equal(await readProductionConfig(store), null);
  await putJSON(store, PRODUCTION_KEY, { v: 1, folder: "../x", archiveDate: "29.12", at: 1 });
  assert.equal(await readProductionConfig(store), null, "an invalid id is ignored");
  await putJSON(store, PRODUCTION_KEY, { v: 1, folder: "abcDEF123456", archiveDate: "29.12.", at: 1 });
  assert.deepEqual(await readProductionConfig(store), { v: 1, folder: "abcDEF123456", archiveDate: "29.12", at: 1 });
});

test("production: hidden from the band until shared, shares of earlier versions stay valid", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const r1 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY);
  const old = allEntries(r1.catalog).find((x) => x.song.code === "01" && x.entry.code === "V01").entry;
  await setShared(store, old.id, { sig: entrySig(old) });

  const r2 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.ok(r2.ok);
  assert.equal(r2.added, 5, "four entries in song 01 and one in the other recording day");
  let { live, changed } = liveShares(r2.catalog, await shareDocs(store));
  assert.deepEqual([...live.keys()], [old.id], "the earlier share still holds");
  assert.equal(changed.size, 0);

  const band = catalogView(r2.catalog, session("band"), live, {}, true);
  assert.deepEqual(allIds(band), [old.id], "band sees only the earlier shared version");
  const admin = catalogView(r2.catalog, session("admin"), live, {}, true);
  const s1 = admin.songs.find((s) => s.code === "01");
  assert.equal(s1.takes[0].kind, "production");
  assert.equal(s1.takes[1].kind, undefined);
  assert.ok(s1.takes[0].entries.every((e) => e.shared === false));
  assert.equal(s1.takes[0].entries[0].mix, "Hörmix (MP3)");
  // The production song of the other recording day (own song, older scheme).
  const own = admin.songs.find((s) => s.code === "03" && s.takes[0].kind === "production");
  assert.equal(own.takes[0].entries[0].mix, "Hörkopie (MP3)");
  assert.ok(!JSON.stringify(admin).includes("ph-p"), "no source ids reach the client");

  const prod = allEntries(r2.catalog).find((x) => x.entry.code === "V1 ohne Orgel").entry;
  await setShared(store, prod.id, { sig: entrySig(prod) });
  ({ live } = liveShares(r2.catalog, await shareDocs(store)));
  const band2 = catalogView(r2.catalog, session("band"), live, {}, true);
  assert.deepEqual(allIds(band2).sort(), [old.id, prod.id].sort());
  const t = band2.songs[0].takes[0];
  assert.deepEqual([t.kind, t.entries.map((e) => e.code)], ["production", ["V1 ohne Orgel"]], "exactly the shared variant");

  const r3 = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, OPTS);
  assert.equal(r3.added, 0, "a repeated import adds nothing");
  assert.equal(liveShares(r3.catalog, await shareDocs(store)).live.size, 2, "both shares still hold");
});

function allIds(view) {
  return view.songs.flatMap((s) => s.takes.flatMap((t) => t.entries.map((e) => e.id)));
}

// Unit tests for change packages and delivery receipts (handoff.ts) and the
// import of mixes without master (production.ts). Placeholder audio and
// made-up names only. Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { allEntries, syncCatalog } from "../src/lib/mixing/catalog.ts";
import { addNote, addStatus, cleanNoteInput } from "../src/lib/mixing/feedback.ts";
import {
  acceptResult,
  authorize,
  canonical,
  cleanManifest,
  decimal,
  listPackages,
  moveTo,
  packageId,
  proofContext,
  readPackage,
  withdraw,
} from "../src/lib/mixing/handoff.ts";
import { PlaceholderSource, PLACEHOLDER_PRODUCTION_PILOT, PLACEHOLDER_ROOT, placeholderWav } from "../src/lib/mixing/placeholder.ts";
import { MemoryStore } from "../src/lib/mixing/store.ts";
import { catalogView } from "../src/lib/mixing/view.ts";
import * as pickup from "../tools/mixing-handoff/abholung.mjs";

const ID_KEY = "test-id-key-0123456789abcdef0123456789";
const PILOT = { folder: PLACEHOLDER_PRODUCTION_PILOT, archiveDate: "29.12" };
const NOW = Date.UTC(2027, 0, 1, 20, 0, 0);
const hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const session = (role) => ({ role, name: role === "admin" ? "Mika" : "Jonas", nameKey: "k", created: 0, expires: Date.now() + 1e6, hash: "h" });
let reqCounter = 0;
const newRequest = () => `test-request-${String(++reqCounter).padStart(8, "0")}`;

/** A fresh private store with the pilot folder imported. */
async function world(src = new PlaceholderSource()) {
  const store = new MemoryStore();
  const sync = async () => {
    const proof = await proofContext(store, src, ID_KEY);
    const r = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, { ...PILOT, proof });
    assert.ok(r.ok, "sync ran");
    return r.catalog;
  };
  const catalog = await sync();
  const files = new Map((await src.listFolder("ph-q1")).items.map((i) => [i.id, i]));
  return { store, src, sync, catalog, files };
}

const prod = (catalog) => allEntries(catalog).filter((x) => x.take.kind === "production" && x.entry.kind === "production");
const byCode = (catalog, code) => prod(catalog).find((x) => x.entry.code === code);

async function acceptedNote(store, loc, text, pos) {
  const note = await addNote(store, session("admin"), loc.song.id, loc.entry.id, cleanNoteInput({ text, pos }));
  await addStatus(store, session("admin"), note, "akzeptiert");
  return note;
}

/** The result manifest the queue writes for V2 of a variant (placeholder files of the pilot). */
function manifest(w, over = {}) {
  const f = (id) => w.files.get(id);
  const variant = over.variante === undefined ? "Originalorgel" : over.variante;
  const [h, x] = variant === "Ohne Orgel" ? ["ph-q1-oh2", "ph-q1-ox2"] : ["ph-q1-h2", "ph-q1-x2"];
  const level = h === "ph-q1-h2" ? 0.45 : 0.4;
  return {
    v: 1,
    pkgId: null,
    entryId: "",
    song: "TEST",
    datum: "29.12",
    variante: variant,
    version: 2,
    typ: "mix",
    dateien: [
      { rolle: "hoermix", name: f(h).name, bytes: f(h).size, sha256: hex(placeholderWav(h, 24, level)) },
      { rolle: "mix", name: f(x).name, bytes: f(x).size, sha256: "a".repeat(64) },
      { rolle: "info", name: "V2-Info.txt", bytes: f("ph-q1-i2").size, sha256: "b".repeat(64) },
    ],
    ausgangsHoermixSha256: null,
    nullpunktSessionS: "0",
    session: null,
    notes: [],
    pruefung: [{ art: "technisch", modell: "Testprüfer", datum: "2027-01-01", ergebnis: "ok" }],
    musikalischAbgenommen: false,
    erstelltAt: "2027-01-01T21:00:00Z",
    ...over,
  };
}

test("canonical JSON: sorted keys, NFC, whole numbers only; decimals as text", () => {
  const doc = { v: 1, song: "TEST", notes: [{ text: "Ä".normalize("NFD") + "rger", pos: "12.5", id: "n1" }], entryId: "test-eintrag", authorizedAt: "2027-01-01T20:00:00Z" };
  const text = canonical(doc);
  assert.equal(text, '{"authorizedAt":"2027-01-01T20:00:00Z","entryId":"test-eintrag","notes":[{"id":"n1","pos":"12.5","text":"Ärger"}],"song":"TEST","v":1}');
  assert.equal(packageId({ ...doc, pkgId: "x" }), hex(Buffer.from(text, "utf8")), "pkgId = SHA-256 of the canonical text without pkgId");
  // Fixed vector, also in docs/mixing-handoff.md, for the mixing side to check against.
  assert.equal(packageId(doc), "355f515da674f9e754d65b2e0f07a970667b0b5ddb5c711fb767737812816677");
  assert.equal(canonical({ b: -0, a: [true, null] }), '{"a":[true,null],"b":0}');
  assert.throws(() => canonical({ pos: 12.5 }), /Zahl/, "a JSON decimal is refused");
  assert.throws(() => canonical({ n: NaN }));
  assert.throws(() => canonical({ "a-b": 1 }), /Schlüssel/);
  assert.throws(() => canonical({ a: undefined }));
  assert.equal(decimal(12.5), "12.5");
  assert.equal(decimal(3), "3");
  assert.equal(decimal(0.1 + 0.2), "0.3");
  assert.equal(decimal(59.999), "59.999");
  assert.equal(decimal(-0.0001), "0");
  assert.equal(decimal(120), "120");
});

test("pilot import: V1 with master as before; mixes without master wait for their receipt", async () => {
  const w = await world();
  const codes = prod(w.catalog).map((x) => x.entry.code);
  assert.deepEqual(codes, ["V1 Originalorgel"]);
  const v1 = byCode(w.catalog, "V1 Originalorgel").entry;
  assert.equal(v1.label, "Produktionsmix V1 · Aufnahme 29.12. · Originalorgel");
  assert.equal("mastered" in v1, false, "the master path is unchanged");
  assert.ok(w.catalog.warnings.some((x) => /3 Mix-Fassungen ohne Master nicht übernommen \(wartet auf Nachweis\)/.test(x)), w.catalog.warnings.join(" | "));
});

test("package: accepted notes only, frozen, same request gives the same package, one open per variant", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Gesang in der Strophe etwas lauter", 12.5);
  const open = await addNote(w.store, session("band"), v1.song.id, v1.entry.id, cleanNoteInput({ text: "Noch offen", pos: 3 }));

  const notAccepted = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [open.id], requestId: newRequest() }, NOW);
  assert.equal(notAccepted.ok, false);
  assert.equal(notAccepted.status, 409);
  assert.equal((await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: "kurz" }, NOW)).status, 400);

  const request = newRequest();
  const first = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: request }, NOW);
  assert.ok(first.ok, first.text);
  assert.equal(first.value.state, "freigegeben");
  const again = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: request }, NOW + 5000);
  assert.ok(again.ok);
  assert.equal(again.value.pkgId, first.value.pkgId, "a retry never makes a second package");
  assert.equal((await listPackages(w.store)).length, 1);

  const other = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  assert.equal(other.status, 409, "only one open package per variant");

  const { pkg, state } = await readPackage(w.store, first.value.pkgId);
  assert.equal(state, "freigegeben");
  assert.equal(pkg.pkgId, packageId(pkg));
  assert.equal(pkg.song, "TEST");
  assert.equal(pkg.nummer, "01");
  assert.equal(pkg.datum, "29.12");
  assert.equal(pkg.variante, "Originalorgel");
  assert.equal(pkg.version, 1);
  assert.equal(pkg.ergebnisTyp, "mix");
  assert.equal(pkg.authorizedAt, new Date(NOW).toISOString());
  assert.deepEqual(pkg.ausgangsHoermix, { name: "Hörmix – Originalorgel – TEST V1.mp3", bytes: w.files.get("ph-q1-h").size, sha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) });
  assert.deepEqual(
    pkg.notes.map((n) => [n.id, n.pos, n.text, n.spur]),
    [[a.id, "12.5", "Gesang in der Strophe etwas lauter", null]],
  );
  assert.doesNotThrow(() => canonical(pkg), "a package holds no JSON decimals");
  assert.match(pkg.hinweis, /keine Befehle/);
});

test("package states: pick-up, withdrawal while waiting and while in work, no delivery after a confirmed withdrawal", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Bass im Refrain leiser", 30);

  // Withdrawn before pick-up: at once.
  const p1 = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  assert.deepEqual((await withdraw(w.store, p1.value.pkgId)).value, { state: "zurueckgezogen", changed: true });
  assert.equal((await moveTo(w.store, p1.value.pkgId, "abgeholt")).status, 409, "a withdrawn package is not picked up");

  // A new authorisation is a new package (authorizedAt is part of the id).
  const p2 = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW + 60_000);
  assert.ok(p2.ok, p2.text);
  assert.notEqual(p2.value.pkgId, p1.value.pkgId);
  assert.deepEqual((await moveTo(w.store, p2.value.pkgId, "abgeholt")).value, { state: "abgeholt", changed: true });
  assert.deepEqual((await moveTo(w.store, p2.value.pkgId, "abgeholt")).value, { state: "abgeholt", changed: false }, "a repeated pick-up changes nothing");
  assert.equal((await moveTo(w.store, p2.value.pkgId, "in-arbeit")).ok, true);
  assert.deepEqual((await withdraw(w.store, p2.value.pkgId)).value, { state: "rueckzug-angefragt", changed: true }, "in work: only a request");
  assert.deepEqual((await withdraw(w.store, p2.value.pkgId)).value, { state: "rueckzug-angefragt", changed: false }, "asking again changes nothing");
  assert.equal((await moveTo(w.store, p2.value.pkgId, "zurueckgezogen")).ok, true, "the queue confirms the withdrawal");
  const late = await acceptResult(w.store, manifest(w, { pkgId: p2.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) }));
  assert.equal(late.status, 409, "no delivery after a confirmed withdrawal");
  assert.equal((await listPackages(w.store)).find((x) => x.pkgId === p2.value.pkgId).withdrawAsked, true);
  const proof = await proofContext(w.store, w.src, ID_KEY);
  assert.equal(proof.receipt(v1.take.src, "Hörmix – Originalorgel – TEST V2.mp3"), null, "no receipt is left behind");
  const synced = await w.sync();
  assert.deepEqual(prod(synced).map((x) => x.entry.code), ["V1 Originalorgel"], "nothing new appears");
});

test("a withdrawal request that comes too late: the published result counts", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Schluss kürzer", 95);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  await moveTo(w.store, p.value.pkgId, "in-arbeit");
  assert.equal((await withdraw(w.store, p.value.pkgId)).value.state, "rueckzug-angefragt");
  const good = manifest(w, { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) });
  const got = await acceptResult(w.store, good);
  assert.ok(got.ok, got.text);
  assert.deepEqual(got.value, { stored: true, state: "geliefert" });
  assert.deepEqual((await acceptResult(w.store, structuredClone(good))).value, { stored: false, state: "geliefert" }, "retry");
  assert.equal((await moveTo(w.store, p.value.pkgId, "zurueckgezogen")).status, 409, "a late confirmation changes nothing");
  const view = (await listPackages(w.store)).find((x) => x.pkgId === p.value.pkgId);
  assert.equal(view.state, "geliefert");
  assert.equal(view.delivered, 2);
  assert.equal(view.withdrawAsked, true, "the portal can say the withdrawal came too late");
  const synced = await w.sync();
  assert.deepEqual(prod(synced).map((x) => x.entry.code), ["V2 Originalorgel", "V1 Originalorgel"]);
});

test("delivery: receipt with matching hash imports the mix without master; retry is idempotent; a different receipt is refused", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Orgel im Intro etwas leiser", 4.25);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const source = hex(placeholderWav("ph-q1-h", 24, 0.5));
  const good = manifest(w, { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: source, notes: [{ id: a.id, ergebnis: "umgesetzt", text: "Orgel −2 dB" }] });

  // Refused before anything is stored.
  assert.equal((await acceptResult(w.store, { ...good, musikalischAbgenommen: true })).status, 400, "only Mika sets the musical acceptance");
  assert.equal((await acceptResult(w.store, { ...good, datum: "30.12" })).status, 422, "wrong recording day");
  assert.equal((await acceptResult(w.store, { ...good, version: 1 })).status, 422, "not newer than the source version");
  assert.equal((await acceptResult(w.store, { ...good, ausgangsHoermixSha256: "c".repeat(64) })).status, 422, "another source mix");
  assert.equal((await acceptResult(w.store, { ...good, dateien: good.dateien.filter((d) => d.rolle !== "info") })).status, 422, "incomplete");
  assert.equal((await acceptResult(w.store, { ...good, dateien: [...good.dateien, { rolle: "master", name: "Master – Originalorgel – TEST V2.wav", bytes: 10, sha256: "d".repeat(64) }] })).status, 422, "a mix has no master file");
  assert.equal((await acceptResult(w.store, { ...good, typ: "master" })).status, 422, "a master needs its master file");
  assert.equal((await acceptResult(w.store, { ...good, variante: "Ohne Orgel" })).status, 422, "wrong variant");
  assert.equal(typeof cleanManifest({ ...good, nullpunktSessionS: "1e5" }), "string");
  assert.equal(cleanManifest({ ...good, nullpunktSessionS: 12.3456 }).nullpunktSessionS, "12.346");

  const stored = await acceptResult(w.store, good);
  assert.ok(stored.ok, stored.text);
  assert.deepEqual(stored.value, { stored: true, state: "geliefert" });
  const retry = await acceptResult(w.store, structuredClone(good));
  assert.deepEqual(retry.value, { stored: false, state: "geliefert" }, "the same receipt again is fine");
  const changed = await acceptResult(w.store, { ...good, notes: [{ id: a.id, ergebnis: "teilweise", text: "anders" }] });
  assert.equal(changed.status, 409, "one package, one delivery");
  assert.equal((await withdraw(w.store, p.value.pkgId)).status, 409, "a delivered package cannot be withdrawn");
  assert.equal((await listPackages(w.store))[0].delivered, 2);

  // Before the next import, no new package for the older version.
  const b = await acceptedNote(w.store, v1, "Noch eine Stelle", 50);
  assert.equal((await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [b.id], requestId: newRequest() }, NOW)).status, 409);

  const catalog = await w.sync();
  assert.deepEqual(prod(catalog).map((x) => x.entry.code), ["V2 Originalorgel", "V1 Originalorgel"], "newest on top, V1 kept");
  const v2 = byCode(catalog, "V2 Originalorgel");
  assert.equal(v2.entry.mastered, false);
  assert.deepEqual(v2.entry.proof, { sha256: good.dateien[0].sha256, pkgId: p.value.pkgId });
  assert.equal(v2.entry.label, "Mix V2 (nicht gemastert) · Aufnahme 29.12. · Originalorgel");
  assert.equal(v2.entry.files[0].label, "V2 Originalorgel · Hörmix (nicht gemastert)");
  assert.equal(v2.take.id, v1.take.id, "same recording group");
  assert.equal(byCode(catalog, "V1 Originalorgel").entry.id, v1.entry.id, "V1 keeps its id");
  assert.ok(catalog.warnings.some((x) => /2 Mix-Fassungen ohne Master nicht übernommen \(wartet auf Nachweis\)/.test(x)), "the other variant and V3 still wait");

  const view = catalogView(catalog, session("admin"), new Map(), {}, true);
  const shown = view.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)).find((e) => e.id === v2.entry.id);
  assert.equal(shown.mix, "Hörmix (MP3) · nicht gemastert");
  assert.doesNotMatch(JSON.stringify(view), /[0-9a-f]{64}|ph-q1|\.wav/, "no hashes, package ids or file names for the client");
  const band = catalogView(catalog, session("band"), new Map(), {}, true);
  assert.deepEqual(band.songs, [], "nothing is shared with the band");

  // The new version can get the next package.
  const c = await acceptedNote(w.store, v2, "Schluss kürzer ausblenden", 200);
  const next = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v2.entry.id, noteIds: [c.id], requestId: newRequest() }, NOW + 1000);
  assert.ok(next.ok, next.text);
  assert.equal((await readPackage(w.store, next.value.pkgId)).pkg.version, 2);
  assert.equal((await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [b.id], requestId: newRequest() }, NOW)).status, 409, "only the newest version");
});

test("delivery without package, and the import refuses receipts that do not name the listed files", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  // No V1 without organ in the pilot: such a receipt has no version to follow.
  assert.equal((await acceptResult(w.store, manifest(w, { entryId: v1.entry.id, variante: "Ohne Orgel" }))).status, 422);

  // Without package: accepted as receipt, still checked against the files at import.
  const wrongSize = manifest(w, { entryId: v1.entry.id });
  wrongSize.dateien[1] = { ...wrongSize.dateien[1], bytes: wrongSize.dateien[1].bytes + 1 };
  const r = await acceptResult(w.store, wrongSize);
  assert.deepEqual(r.value, { stored: true, state: null });
  const c1 = await w.sync();
  assert.deepEqual(prod(c1).map((x) => x.entry.code), ["V1 Originalorgel"]);
  assert.ok(c1.warnings.some((x) => /Nachweis passt nicht/.test(x)), c1.warnings.join(" | "));
  assert.equal((await acceptResult(w.store, manifest(w, { entryId: v1.entry.id }))).status, 409, "a stored receipt never changes");
});

test("import: served bytes that differ from the receipt keep the version out", async () => {
  // The listening copy is served with other bytes of the same size.
  class Replaced extends PlaceholderSource {
    async fetchAudio(id, range) {
      const res = await super.fetchAudio(id, range);
      if (id !== "ph-q1-h2" || !(res.body instanceof Uint8Array)) return res;
      return { ...res, body: res.body.map((b) => b ^ 0xff) };
    }
  }
  const w = await world(new Replaced());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  assert.ok((await acceptResult(w.store, manifest(w, { entryId: v1.entry.id }))).ok);
  const c = await w.sync();
  assert.deepEqual(prod(c).map((x) => x.entry.code), ["V1 Originalorgel"]);
  assert.ok(c.warnings.some((x) => /Prüfsumme passt nicht/.test(x)), c.warnings.join(" | "));
});

test("import without proof context: mixes without master never appear", async () => {
  const store = new MemoryStore();
  const src = new PlaceholderSource();
  const r = await syncCatalog(store, src, PLACEHOLDER_ROOT, ID_KEY, PILOT);
  assert.deepEqual(prod(r.catalog).map((x) => x.entry.code), ["V1 Originalorgel"]);
});

test("parallel authorisations with one request id make exactly one package", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Parallel", 1);
  const request = newRequest();
  const [x, y] = await Promise.all([0, 1].map(() => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: request }, NOW)));
  assert.ok(x.ok && y.ok, `${x.text ?? ""} ${y.text ?? ""}`);
  assert.equal(x.value.pkgId, y.value.pkgId);
  assert.equal((await listPackages(w.store)).length, 1);
  assert.equal((await readPackage(w.store, x.value.pkgId)).state, "freigegeben", "the package stays stored");
});

test("parallel authorisations with two request ids at one moment: one package, the other refused, nothing lost", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Parallel", 1);
  const rs = await Promise.all([newRequest(), newRequest()].map((requestId) => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId }, NOW)));
  const won = rs.filter((r) => r.ok);
  assert.equal(won.length, 1, rs.map((r) => r.text ?? "ok").join(" | "));
  assert.equal(rs.find((r) => !r.ok).status, 409);
  assert.equal((await listPackages(w.store)).length, 1);
  assert.equal((await readPackage(w.store, won[0].value.pkgId)).state, "freigegeben", "the package stays stored");
});

test("pick-up script: same canonical form and package id as the portal; test and live queues stay apart", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Zeilenumbruch\nund \"Zitat\" bleiben Wortlaut", 7.5);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  const { pkg } = await readPackage(w.store, p.value.pkgId);
  assert.equal(pickup.canonical(pkg), canonical(pkg));
  assert.equal(pickup.packageId(pkg), pkg.pkgId);
  assert.equal(pickup.refusal(pkg, "test"), null, "the pilot song goes into the test queue");
  assert.match(pickup.refusal(pkg, "live"), /nie in der echten/);
  assert.match(pickup.refusal({ ...pkg, song: "Anderes Lied", pkgId: pickup.packageId({ ...pkg, song: "Anderes Lied" }) }, "test"), /nur Song/);
  assert.match(pickup.refusal({ ...pkg, version: 9 }, "test"), /passt nicht/, "a changed package is refused");
  assert.match(pickup.refusal({ ...pkg, notes: [{ ...pkg.notes[0], pos: 7.5 }] }, "test"), /nicht kanonisch/);
});

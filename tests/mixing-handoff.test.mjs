// Unit tests for change packages and delivery receipts (handoff.ts) and the
// import of mixes without master (production.ts). Placeholder audio and
// made-up names only. Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { allEntries, checkSourceFile, forgetBindings, syncCatalog } from "../src/lib/mixing/catalog.ts";
import { DirSource, idOf } from "../src/lib/mixing/dirsource.ts";
import { addNote, addStatus, cleanNoteInput } from "../src/lib/mixing/feedback.ts";
import {
  acceptResult,
  authorize,
  canonical,
  cleanManifest,
  decimal,
  handoffOverview,
  hashOf,
  listPackages,
  moveTo,
  packageId,
  pendingImports,
  proofContext,
  readPackage,
  receiptKey,
  withdraw,
} from "../src/lib/mixing/handoff.ts";
import { PlaceholderSource, PLACEHOLDER_PRODUCTION_PILOT, PLACEHOLDER_ROOT, placeholderWav } from "../src/lib/mixing/placeholder.ts";
import { listenParts, saysMixWithoutMaster } from "../src/lib/mixing/production.ts";
import { FileStore, MemoryStore } from "../src/lib/mixing/store.ts";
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
async function world(src = new PlaceholderSource(), store = new MemoryStore()) {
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
  // The rule of the mixing side's own vector (C + combining cedilla, dotless i): composed by NFC, ı stays.
  const theirs = { ...doc, notes: [{ id: "n1", pos: "12.5", text: "C\u0327ay \u0131s\u0131k" }] };
  assert.equal(canonical(theirs), '{"authorizedAt":"2027-01-01T20:00:00Z","entryId":"test-eintrag","notes":[{"id":"n1","pos":"12.5","text":"\u00C7ay \u0131s\u0131k"}],"song":"TEST","v":1}');
  assert.equal(pickup.packageId(theirs), packageId(theirs), "the pick-up script agrees");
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
  assert.deepEqual(got.value, { stored: true, state: "geliefert", changed: true });
  assert.deepEqual((await acceptResult(w.store, structuredClone(good))).value, { stored: false, state: "geliefert", changed: false }, "retry");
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
  assert.deepEqual((await handoffOverview(w.store)).blocked, {}, "V1 can get a package");
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const overview = await handoffOverview(w.store);
  assert.deepEqual(overview.blocked, { [v1.entry.id]: "ein Paket läuft schon" }, "the list says why, as authorize does");
  assert.deepEqual(overview.packages, await listPackages(w.store));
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
  assert.deepEqual(stored.value, { stored: true, state: "geliefert", changed: true });
  const retry = await acceptResult(w.store, structuredClone(good));
  assert.deepEqual(retry.value, { stored: false, state: "geliefert", changed: false }, "the same receipt again is fine");
  assert.equal((await moveTo(w.store, p.value.pkgId, "geliefert", { version: 3 })).status, 409, "delivered is delivered with its one version");
  assert.deepEqual((await moveTo(w.store, p.value.pkgId, "geliefert", { version: 2 })).value, { state: "geliefert", changed: false });
  const changed = await acceptResult(w.store, { ...good, notes: [{ id: a.id, ergebnis: "teilweise", text: "anders" }] });
  assert.equal(changed.status, 409, "one package, one delivery");
  assert.equal((await withdraw(w.store, p.value.pkgId)).status, 409, "a delivered package cannot be withdrawn");
  assert.equal((await listPackages(w.store))[0].delivered, 2);

  // Before the next import, no new package for the older version.
  const b = await acceptedNote(w.store, v1, "Noch eine Stelle", 50);
  assert.equal((await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [b.id], requestId: newRequest() }, NOW)).status, 409);
  assert.deepEqual((await handoffOverview(w.store)).blocked, { [v1.entry.id]: "neue Fassung geliefert, erst „Ordner neu einlesen“" });

  const catalog = await w.sync();
  const after = (await handoffOverview(w.store)).blocked;
  assert.equal(after[v1.entry.id], "nicht die neueste Fassung");
  assert.equal(Object.keys(after).length, 1, "V2 can get the next package: " + JSON.stringify(after));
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
  assert.equal(shown.mastered, false, "the client can say so everywhere");
  const shownV1 = view.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)).find((e) => e.id === v1.entry.id);
  assert.equal("mastered" in shownV1, false, "the mastered set carries no flag");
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
  assert.deepEqual(r.value, { stored: true, state: null, changed: true });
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

test("the same request again gets its package even when its request id was never saved (the call stopped before that), also once picked up", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Nochmal dieselbe Anfrage", 2);
  const request = newRequest();
  const ask = (requestId, now) => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId }, now);
  const first = await ask(request, NOW);
  assert.ok(first.ok, first.text);
  const saved = `hf/req/${hex(Buffer.from("req|" + request, "utf8")).slice(0, 40)}.json`;
  assert.ok(await w.store.get(saved), "the request id is saved");
  await w.store.del([saved]);
  const again = await ask(request, NOW + 5000);
  assert.ok(again.ok, again.text);
  assert.equal(again.value.pkgId, first.value.pkgId);
  await moveTo(w.store, first.value.pkgId, "abgeholt");
  const later = await ask(request, NOW + 9000);
  assert.ok(later.ok, later.text);
  assert.deepEqual([later.value.pkgId, later.value.state], [first.value.pkgId, "abgeholt"]);
  assert.equal((await ask(newRequest(), NOW + 9000)).status, 409, "another request is still refused");
  assert.equal((await listPackages(w.store)).length, 1);
});

test("pending imports: a delivery that counts but is not in the catalog yet is open for a day, then old; imported, it is none", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Bis zum Einlesen", 6);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const none = await proofContext(w.store, w.src, ID_KEY);
  assert.deepEqual(pendingImports(none.delivered, w.catalog, NOW), { open: 0, old: 0 }, "nothing delivered yet");
  const good = manifest(w, { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) });
  assert.ok((await acceptResult(w.store, good, NOW)).ok);
  const { delivered } = await proofContext(w.store, w.src, ID_KEY);
  assert.equal(delivered.length, 1);
  assert.deepEqual(pendingImports(delivered, w.catalog, NOW + 60_000), { open: 1, old: 0 }, "the catalog before the re-read");
  assert.deepEqual(pendingImports(delivered, w.catalog, NOW + 25 * 3600_000), { open: 0, old: 1 }, "after a day");
  assert.deepEqual(pendingImports(delivered, await w.sync(), NOW + 60_000), { open: 0, old: 0 }, "imported");
});

test("pending imports: a storage fault while checking a delivery fails the count instead of dropping the delivery", async () => {
  class Faulty extends MemoryStore {
    failGet = "";
    failList = "";
    async get(key) {
      if (key === this.failGet) {
        this.failGet = "";
        throw Error("Storage read failed");
      }
      return super.get(key);
    }
    async list(prefix, opts) {
      if (prefix === this.failList) {
        this.failList = "";
        throw Error("Storage list failed");
      }
      return super.list(prefix, opts);
    }
  }
  const w = await world(new PlaceholderSource(), new Faulty());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Speicherfehler", 7);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const good = manifest(w, { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) });
  assert.ok((await acceptResult(w.store, good, NOW)).ok);
  // One failed read of the delivery record, then one failed listing of its events.
  for (const fault of [{ failGet: `hf/dlv/${p.value.pkgId}.json` }, { failList: `hf/ev/${p.value.pkgId}` }]) {
    Object.assign(w.store, fault);
    await assert.rejects(proofContext(w.store, w.src, ID_KEY), /^Error: Storage /, JSON.stringify(fault));
    assert.equal(w.store.failGet + w.store.failList, "", "the fault was hit");
  }
  // The store reads again: the delivery counts and stays open until imported.
  const { delivered } = await proofContext(w.store, w.src, ID_KEY);
  assert.equal(delivered.length, 1);
  assert.deepEqual(pendingImports(delivered, w.catalog, NOW + 60_000), { open: 1, old: 0 });
});

test("authorising: a slot generation that is listed but cannot be read is never passed over; a short read fault is retried", async () => {
  class Flaky extends MemoryStore {
    flakyKey = "";
    flaky = 0;
    async get(key) {
      if (key === this.flakyKey && this.flaky > 0) {
        this.flaky--;
        return new TextEncoder().encode("{");
      }
      return super.get(key);
    }
  }
  const w = await world(new PlaceholderSource(), new Flaky());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Unlesbar", 1);
  const slot = hex(Buffer.from(`slot|${v1.take.src}|originalorgel`, "utf8")).slice(0, 40);
  const gen1 = `hf/open/${slot}/000001.json`;
  const ask = () => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  for (const bad of ["{", "", JSON.stringify({ pkgId: "zz", request: "x".repeat(40) }), JSON.stringify({ pkgId: "e".repeat(64) })]) {
    await w.store.put(gen1, bad);
    const r = await ask();
    assert.equal(r.status, 503, `${JSON.stringify(bad)}: ${r.text}`);
    assert.match(r.text, /Belegung dieser Variante ist gerade nicht lesbar/);
    assert.equal(await w.store.get(`hf/open/${slot}/000002.json`), null, "no new generation over it");
    assert.deepEqual(await listPackages(w.store), []);
  }
  // Readable after a few failed reads (a slot left by a call that died long ago): taken over as before.
  await w.store.put(gen1, JSON.stringify({ pkgId: "e".repeat(64), request: "x".repeat(40), at: NOW, wall: Date.now() - 61_000 }));
  w.store.flakyKey = gen1;
  w.store.flaky = 3;
  const r = await ask();
  assert.ok(r.ok, r.text);
  assert.equal(w.store.flaky, 0);
  assert.equal(JSON.parse(new TextDecoder().decode(await w.store.get(`hf/open/${slot}/000002.json`))).pkgId, r.value.pkgId);
});

test("authorising on the local file store: parallel calls of three requests and their retries leave one package; every call of its request gets it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hf-filestore-"));
  try {
    const w = await world(new PlaceholderSource(), new FileStore(dir));
    const v1 = byCode(w.catalog, "V1 Originalorgel");
    const a = await acceptedNote(w.store, v1, "Lokal gleichzeitig", 1);
    const reqs = [newRequest(), newRequest(), newRequest()];
    const calls = [0, 1, 2, 0, 1, 2, 0, 1].map((k, i) => [reqs[k], NOW + i * 1000]);
    const rs = await Promise.all(calls.map(([requestId, now]) => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId }, now)));
    const at = rs.findIndex((r) => r.ok);
    assert.ok(at >= 0, rs.map((r) => r.text ?? "ok").join(" | "));
    const winner = calls[at][0];
    rs.forEach((r, i) => {
      if (calls[i][0] === winner) assert.ok(r.ok && r.value.pkgId === rs[at].value.pkgId, `call ${i} of the winning request: ${r.text ?? r.value.pkgId}`);
      else assert.equal(r.status, 409, `call ${i}: ${r.text ?? "ok"}`);
    });
    assert.deepEqual((await listPackages(w.store)).map((x) => x.pkgId), [rs[at].value.pkgId], "exactly one package");
    const slot = hex(Buffer.from(`slot|${v1.take.src}|originalorgel`, "utf8")).slice(0, 40);
    assert.deepEqual(fs.readdirSync(path.join(dir, "hf", "open", slot)), ["000001.json"], "one generation, no half-written files left");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

// ── One delivery per package ─────────────────────────────────────────────

/** The V3 result of the pilot for a package. */
function manifestV3(w, over) {
  const f = (id) => w.files.get(id);
  return manifest(w, {
    version: 3,
    dateien: [
      { rolle: "hoermix", name: f("ph-q1-h3").name, bytes: f("ph-q1-h3").size, sha256: hex(placeholderWav("ph-q1-h3", 24, 0.42)) },
      { rolle: "mix", name: f("ph-q1-x3").name, bytes: f("ph-q1-x3").size, sha256: "c".repeat(64) },
      { rolle: "info", name: "V3-Info.txt", bytes: f("ph-q1-i3").size, sha256: "d".repeat(64) },
    ],
    ...over,
  });
}

test("one package, one delivery: parallel V2 and V3 results, only one counts and only it is imported", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Parallel geliefert", 2);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const base = { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) };
  const rs = await Promise.all([acceptResult(w.store, manifest(w, base)), acceptResult(w.store, manifestV3(w, base))]);
  const won = rs.filter((r) => r.ok);
  assert.equal(won.length, 1, rs.map((r) => r.text ?? "ok").join(" | "));
  assert.equal(rs.find((r) => !r.ok).status, 409);
  const winner = rs[0].ok ? 2 : 3;
  const view = (await listPackages(w.store))[0];
  assert.deepEqual([view.state, view.delivered], ["geliefert", winner]);
  // Sequentially as well: the other result stays refused.
  assert.equal((await acceptResult(w.store, winner === 2 ? manifestV3(w, base) : manifest(w, base))).status, 409);
  const synced = await w.sync();
  assert.deepEqual(prod(synced).map((x) => x.entry.code), [`V${winner} Originalorgel`, "V1 Originalorgel"], "only the one delivery is imported");
});

test("import: a receipt whose package delivery did not complete is never imported", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Halb geliefert", 3);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  await moveTo(w.store, p.value.pkgId, "abgeholt");
  const raw = manifest(w, { pkgId: p.value.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: hex(placeholderWav("ph-q1-h", 24, 0.5)) });
  const m = cleanManifest(raw);
  const rkey = receiptKey(v1.take.src, m.dateien[0].name);
  // As if a delivery stopped right after storing its receipt.
  await w.store.put(`hf/res/${rkey}.json`, JSON.stringify({ v: 1, manifest: m, group: v1.take.src, at: NOW }));
  assert.deepEqual(prod(await w.sync()).map((x) => x.entry.code), ["V1 Originalorgel"], "no reservation, package not delivered");
  await w.store.put(`hf/dlv/${p.value.pkgId}.json`, JSON.stringify({ v: 1, receipt: rkey, version: 2, digest: hex(Buffer.from(canonical(m), "utf8")), at: NOW }));
  assert.deepEqual(prod(await w.sync()).map((x) => x.entry.code), ["V1 Originalorgel"], "reserved, but the package is not delivered");
  // The same result again completes the delivery: now it counts.
  const done = await acceptResult(w.store, raw);
  assert.deepEqual(done.value, { stored: false, state: "geliefert", changed: true });
  assert.deepEqual(prod(await w.sync()).map((x) => x.entry.code), ["V2 Originalorgel", "V1 Originalorgel"]);
});

// ── Authorising: slot first ──────────────────────────────────────────────

test("authorising: a package is stored only once its slot names it; parallel calls with other moments and request ids leave exactly one", async () => {
  const violations = [];
  class SlotFirst extends MemoryStore {
    async put(key, data, opts) {
      if (key.startsWith("hf/pkg/")) {
        const rec = JSON.parse(String(data));
        const gens = (await this.list(`hf/open/${rec.slot}`)).map((e) => e.name).sort();
        const top = gens.length ? await this.get(`hf/open/${rec.slot}/${gens.at(-1)}`) : null;
        if (!top || JSON.parse(new TextDecoder().decode(top)).pkgId !== rec.pkg.pkgId) violations.push(rec.pkg.pkgId);
      }
      return super.put(key, data, opts);
    }
  }
  const w = await world(new PlaceholderSource(), new SlotFirst());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Gleichzeitig", 1);
  const [r1, r2] = [newRequest(), newRequest()];
  const calls = [
    [r1, NOW],
    [r1, NOW + 1000],
    [r2, NOW + 2000],
    [r2, NOW + 3000],
    [newRequest(), NOW + 4000],
  ];
  const rs = await Promise.all(calls.map(([requestId, now]) => authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId }, now)));
  const won = rs.filter((r) => r.ok);
  assert.ok(won.length >= 1, rs.map((r) => r.text ?? "ok").join(" | "));
  assert.equal(new Set(won.map((r) => r.value.pkgId)).size, 1, "every success names the same package");
  // Every call of the winning request gets the package (never a conflict with itself), every other one a conflict.
  const winner = calls[rs.indexOf(won[0])][0];
  rs.forEach((r, i) => {
    if (calls[i][0] === winner) assert.ok(r.ok, `call ${i} of the winning request: ${r.text}`);
    else assert.equal(r.status, 409, `call ${i}: ${r.text ?? "ok"}`);
  });
  assert.deepEqual((await listPackages(w.store)).map((x) => x.pkgId), [won[0].value.pkgId], "exactly one package, never a refused one");
  assert.deepEqual(violations, [], "no package was stored before its slot named it");
});

test("authorising: a slot whose package was never stored blocks only for a grace time, then a new generation is taken", async () => {
  const w = await world();
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  const a = await acceptedNote(w.store, v1, "Nach Absturz", 1);
  const slot = hex(Buffer.from(`slot|${v1.take.src}|originalorgel`, "utf8")).slice(0, 40);
  const gen1 = `hf/open/${slot}/000001.json`;
  // A call that died after taking the slot: its package was never stored.
  const dead = { pkgId: "e".repeat(64), request: "x".repeat(40), at: NOW, wall: Date.now() };
  await w.store.put(gen1, JSON.stringify(dead));
  const early = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  assert.equal(early.status, 409, "within the grace time the other call may still be storing it");
  await w.store.put(gen1, JSON.stringify({ ...dead, wall: Date.now() - 61_000 }));
  const later = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  assert.ok(later.ok, later.text);
  assert.equal(JSON.parse(new TextDecoder().decode(await w.store.get(`hf/open/${slot}/000002.json`))).pkgId, later.value.pkgId, "a new generation");
  assert.ok(await w.store.get(gen1), "the old generation is never deleted");
  assert.deepEqual((await listPackages(w.store)).map((x) => x.pkgId), [later.value.pkgId]);
});

// ── Hash of exactly the copy that plays ──────────────────────────────────

test("hash: only the bound copy (the one that plays) is hashed; a replaced file, one replaced while reading or one without date is refused", async () => {
  forgetBindings();
  try {
    const store = new MemoryStore();
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => i));
    let lm = 1_700_000_000_000;
    let after = Infinity;
    let calls = 0;
    const src = {
      kind: "placeholder",
      async listFolder() {
        return { items: [], complete: true };
      },
      async fetchText() {
        throw Error("no text");
      },
      async fetchAudio(id, range) {
        const start = range?.start ?? 0;
        const end = Math.min(range?.end ?? 63, 63);
        return { status: 206, body: bytes.slice(start, end + 1), start, end, total: 64, type: "audio/mpeg", modified: ++calls > after ? lm + 1000 : lm };
      },
    };
    const item = { id: "f-bound", name: "Hörmix – X V2.mp3", mime: "audio/mpeg", size: 64, modified: 5, folder: false };
    const ref = { src: item.id, size: item.size, modified: item.modified };
    assert.equal(await hashOf(store, src, ID_KEY, item, Date.now() + 10_000), hex(bytes));
    assert.equal(await checkSourceFile(store, ref, { total: 64, modified: lm }, { bind: false }), true, "hashing bound the copy that plays");
    assert.equal(await hashOf(store, src, ID_KEY, item, Date.now() + 10_000), hex(bytes), "cached for the same binding");
    lm += 60_000; // replaced under the same name and size
    await assert.rejects(hashOf(store, src, ID_KEY, item, Date.now() + 10_000), /geändert/, "not the bound copy, also not from the cache");
    assert.equal(await checkSourceFile(store, ref, { total: 64, modified: lm }, { bind: false }), false, "and it does not play either");

    forgetBindings();
    const other = { ...item, id: "f-during" };
    lm = 1_700_000_000_000;
    calls = 0;
    after = 1; // the probe sees one date, the reading another
    await assert.rejects(hashOf(new MemoryStore(), src, ID_KEY, other, Date.now() + 10_000), /geändert/, "replaced while being read");

    const noDate = { ...src, async fetchAudio(id, range) {
      const r = await src.fetchAudio(id, range);
      delete r.modified;
      return r;
    } };
    after = Infinity;
    await assert.rejects(hashOf(new MemoryStore(), noDate, ID_KEY, { ...item, id: "f-nodate" }, Date.now() + 10_000), /geändert/, "no date: fail closed");
  } finally {
    forgetBindings();
  }
});

// ── Info text, variant names, local folder source ────────────────────────

test("import: a mix whose info text does not say \"Typ: Mix (kein Master)\" stays out", async () => {
  class WrongInfo extends PlaceholderSource {
    async fetchText(id, max) {
      return id === "ph-q1-i2" ? "TYPHOON | PLATZHALTER | V2\nTyp: Master\n" : super.fetchText(id, max);
    }
  }
  const w = await world(new WrongInfo());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  assert.ok((await acceptResult(w.store, manifest(w, { entryId: v1.entry.id }))).ok);
  const c = await w.sync();
  assert.deepEqual(prod(c).map((x) => x.entry.code), ["V1 Originalorgel"]);
  assert.ok(c.warnings.some((x) => /Info-Typ ist nicht Mix ohne Master/.test(x)), c.warnings.join(" | "));

  assert.equal(saysMixWithoutMaster("TYPHOON\nTyp: Mix (kein Master)\n"), true);
  assert.equal(saysMixWithoutMaster("\uFEFFTyp:  Mix (kein Master) \r\nRest"), true);
  assert.equal(saysMixWithoutMaster("Typ: Master"), false);
  assert.equal(saysMixWithoutMaster("Typ: Mix (kein Master)\nTyp: Master"), false, "exactly one type");
  assert.equal(saysMixWithoutMaster("Mix (kein Master)"), false, "no type line");
});

test("variant names: both naming schemes are parsed like the import; a package keeps the variant of a suffix-named copy", async () => {
  assert.deepEqual(listenParts("Hörmix – Ohne Orgel – Titel V2.mp3"), { num: 2, variant: "Ohne Orgel", title: "Titel" });
  assert.deepEqual(listenParts("PH-03-Lied-V1-ohne-Orgel-Hoerkopie.mp3"), { num: 1, variant: "ohne Orgel", title: null });
  assert.deepEqual(listenParts("PH-03-Lied-V1-Hoerkopie.mp3"), { num: 1, variant: "", title: null });
  assert.equal(listenParts("Master – Titel V1.wav"), null);
  assert.equal(listenParts("Mix – Titel V2.wav"), null);

  class SuffixNames extends PlaceholderSource {
    async listFolder(id) {
      const res = await super.listFolder(id);
      if (id !== "ph-q1") return res;
      const rename = { "ph-q1-h": "TEST-V1-Originalorgel-Hoerkopie.mp3", "ph-q1-m": "TEST-V1-Originalorgel-Master.wav" };
      return { ...res, items: res.items.map((i) => (rename[i.id] ? { ...i, name: rename[i.id] } : i)) };
    }
  }
  const w = await world(new SuffixNames());
  const v1 = byCode(w.catalog, "V1 Originalorgel");
  assert.ok(v1, prod(w.catalog).map((x) => x.entry.code).join(" | "));
  const a = await acceptedNote(w.store, v1, "Variante bleibt", 4);
  const p = await authorize(w.store, w.src, ID_KEY, {}, { entryId: v1.entry.id, noteIds: [a.id], requestId: newRequest() }, NOW);
  assert.ok(p.ok, p.text);
  const { pkg } = await readPackage(w.store, p.value.pkgId);
  assert.equal(pkg.variante, "Originalorgel");
  assert.equal(pkg.ausgangsHoermix.name, "TEST-V1-Originalorgel-Hoerkopie.mp3");
  // Its result (named scheme) fits the variant.
  const got = await acceptResult(w.store, manifest(w, { pkgId: pkg.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: pkg.ausgangsHoermix.sha256 }));
  assert.equal(got.status, 409, "not picked up yet");
  await moveTo(w.store, pkg.pkgId, "abgeholt");
  assert.ok((await acceptResult(w.store, manifest(w, { pkgId: pkg.pkgId, entryId: v1.entry.id, ausgangsHoermixSha256: pkg.ausgangsHoermix.sha256 }))).ok);
});

test("local folder source: audio comes with the file's date, so playing binds it and a replaced file is refused", async () => {
  forgetBindings();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirsrc-"));
  try {
    fs.writeFileSync(path.join(dir, "Hörmix – A – TEST V1.mp3"), Buffer.alloc(32, 7));
    const src = new DirSource(dir);
    const [item] = (await src.listFolder(idOf(""))).items;
    const chunk = await src.fetchAudio(item.id, { start: 0, end: 9 });
    assert.equal(chunk.modified, Math.floor(fs.statSync(path.join(dir, item.name)).mtimeMs));
    const store = new MemoryStore();
    const ref = { src: item.id, size: item.size, modified: item.modified };
    assert.equal(await checkSourceFile(store, ref, chunk), true, "the admin's first play binds it");
    assert.equal(await checkSourceFile(store, ref, await src.fetchAudio(item.id, null), { bind: false }), true, "the band plays the same file");
    const later = new Date(Date.now() + 120_000);
    fs.utimesSync(path.join(dir, item.name), later, later);
    assert.equal(await checkSourceFile(store, ref, await src.fetchAudio(item.id, { start: 0, end: 0 }), { bind: false }), false, "replaced: refused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    forgetBindings();
  }
});

// ── Pick-up script: config, CLI, lock, moves ─────────────────────────────

test("pick-up script: the config is checked, the CLI refuses with a fixed text, nothing touches a queue", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abholung-"));
  try {
    let n = 0;
    const cfg = (c) => {
      const f = path.join(dir, `c${++n}.json`);
      fs.writeFileSync(f, JSON.stringify(c));
      return f;
    };
    const testRoot = path.join(dir, "_test");
    const liveRoot = path.join(dir, "queue");
    const ok = { mode: "test", base: "http://localhost:3299", root: testRoot, credsFile: "zugang.txt", credsLine: 2 };
    assert.deepEqual(pickup.loadConfig(cfg(ok)), { ...ok, root: path.resolve(testRoot) });
    assert.equal(pickup.loadConfig(cfg({ ...ok, mode: "live", base: "https://www.typhoon.band/x", root: liveRoot })).base, "https://www.typhoon.band");
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, base: "https://www.typhoon.band" })), /lokales Portal/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, base: "http://192.168.1.5:3000" })), /lokales Portal/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, root: liveRoot })), /nur im Ordner _test/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, mode: "live", root: liveRoot })), /https/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, mode: "live", base: "https://www.typhoon.band" })), /nie im Ordner _test/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, mode: "probe" })), /live oder test/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, credsLine: 0 })), /credsFile/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, base: "kein Link" })), /keine Adresse/);
    assert.throws(() => pickup.loadConfig(cfg({ ...ok, root: undefined })), /base\/root/);
    fs.writeFileSync(path.join(dir, "kaputt.json"), "{");
    assert.throws(() => pickup.loadConfig(path.join(dir, "kaputt.json")), /nicht lesbar/);

    const script = fileURLToPath(new URL("../tools/mixing-handoff/abholung.mjs", import.meta.url));
    const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });
    const none = cli();
    assert.equal(none.status, 2, none.stderr);
    const refused = cli("--config", cfg({ ...ok, base: "https://www.typhoon.band" }));
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stderr.trim(), "FEHLER: Testmodus nur gegen ein lokales Portal", "fixed text, no stack");
    assert.equal(refused.stdout, "");
    assert.equal(fs.existsSync(testRoot), false, "a refused config touches no queue");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pick-up script: one run at a time; the lock lives exactly as long as its process, whatever its age, and is free once it ends, also killed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abholung-lock-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "abholung-lock-"));
  let child = null;
  try {
    const h1 = await pickup.takeLock(dir);
    assert.ok(h1);
    assert.equal(await pickup.takeLock(dir), null, "held by a running run");
    const h0 = await pickup.takeLock(other);
    assert.ok(h0, "another queue folder has its own lock");
    await pickup.dropLock(h0);
    await pickup.dropLock(h1);
    const h2 = await pickup.takeLock(dir);
    assert.ok(h2, "free again once dropped");
    await pickup.dropLock(h2);
    assert.deepEqual(fs.readdirSync(dir), [], "no file in the queue folder");

    // Another process holds it: never taken over while it lives, however
    // long (no age, no process id); killed hard, it is free at once.
    const script = fileURLToPath(new URL("../tools/mixing-handoff/abholung.mjs", import.meta.url));
    const holder = `import(${JSON.stringify(pathToFileURL(script).href)}).then(async (m) => { const h = await m.takeLock(process.argv[1]); if (!h) process.exit(3); h.server.ref(); process.stdout.write("held\\n"); });`;
    child = spawn(process.execPath, ["-e", holder, dir], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("held") && resolve());
      child.once("exit", (code) => reject(Error(`holder ended (${code})`)));
    });
    assert.equal(await pickup.takeLock(dir), null, "held by another living process");
    const ended = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await ended;
    child = null;
    let h3 = null;
    for (let i = 0; i < 20 && !h3; i++) {
      h3 = await pickup.takeLock(dir);
      if (!h3) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(h3, "a run that was killed leaves nothing behind");
    await pickup.dropLock(h3);
  } finally {
    child?.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("pick-up script: moves never overwrite, and a file the queue takes in between stays with the queue", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abholung-move-"));
  const unlink = fs.unlinkSync;
  try {
    const [inbox, withdrawn, claimed] = ["inbox", "withdrawn", "claimed"].map((f) => path.join(dir, f));
    for (const f of [inbox, withdrawn, claimed]) fs.mkdirSync(f);
    fs.writeFileSync(path.join(inbox, "p.json"), "neu");
    fs.writeFileSync(path.join(withdrawn, "p.json"), "alt");
    assert.throws(() => pickup.moveNoClobber(path.join(inbox, "p.json"), path.join(withdrawn, "p.json")), /Ziel existiert schon/);
    assert.equal(fs.readFileSync(path.join(withdrawn, "p.json"), "utf8"), "alt", "never overwritten");
    assert.equal(fs.readFileSync(path.join(inbox, "p.json"), "utf8"), "neu", "the source stays");
    fs.rmSync(path.join(withdrawn, "p.json"));
    assert.equal(pickup.moveNoClobber(path.join(inbox, "p.json"), path.join(withdrawn, "p.json")), true);
    assert.deepEqual([fs.existsSync(path.join(inbox, "p.json")), fs.readFileSync(path.join(withdrawn, "p.json"), "utf8")], [false, "neu"]);
    assert.equal(pickup.moveNoClobber(path.join(inbox, "p.json"), path.join(withdrawn, "q.json")), false, "source gone");

    // The queue claims the file between our link and the removal of its old name.
    fs.writeFileSync(path.join(inbox, "r.json"), "paket");
    fs.unlinkSync = (p) => {
      fs.unlinkSync = unlink;
      fs.renameSync(p, path.join(claimed, "r.json"));
      return unlink(p);
    };
    assert.equal(pickup.moveNoClobber(path.join(inbox, "r.json"), path.join(withdrawn, "r.json")), false);
    assert.equal(fs.existsSync(path.join(withdrawn, "r.json")), false, "our copy goes again");
    assert.equal(fs.readFileSync(path.join(claimed, "r.json"), "utf8"), "paket", "the queue keeps it");
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pick-up script: a move that stopped after its link (the run ended there) is completed by the next one, never doubled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abholung-rest-"));
  const unlink = fs.unlinkSync;
  const [inbox, withdrawn, claimed] = ["inbox", "withdrawn", "claimed"].map((f) => path.join(dir, f));
  const at = (folder, name) => path.join(folder, name);
  const read = (folder, name) => (fs.existsSync(at(folder, name)) ? fs.readFileSync(at(folder, name), "utf8") : null);
  // The queue claims the source between the check and the removal of its old name.
  const queueTakes = (name) => {
    fs.unlinkSync = (p) => {
      fs.unlinkSync = unlink;
      fs.renameSync(p, at(claimed, name));
      return unlink(p);
    };
  };
  try {
    for (const f of [inbox, withdrawn, claimed]) fs.mkdirSync(f);
    // The same file under both names: only the old name goes.
    fs.writeFileSync(at(inbox, "a.json"), "paket-a");
    fs.linkSync(at(inbox, "a.json"), at(withdrawn, "a.json"));
    assert.equal(pickup.moveNoClobber(at(inbox, "a.json"), at(withdrawn, "a.json")), true);
    assert.deepEqual([read(inbox, "a.json"), read(withdrawn, "a.json")], [null, "paket-a"]);
    // Another file with exactly the same bytes: the same.
    fs.writeFileSync(at(inbox, "b.json"), "paket-b");
    fs.writeFileSync(at(withdrawn, "b.json"), "paket-b");
    assert.equal(pickup.moveNoClobber(at(inbox, "b.json"), at(withdrawn, "b.json")), true);
    assert.deepEqual([read(inbox, "b.json"), read(withdrawn, "b.json")], [null, "paket-b"]);
    // The queue takes it while the rest is completed: our link goes, the file is where the queue put it.
    fs.writeFileSync(at(inbox, "c.json"), "paket-c");
    fs.linkSync(at(inbox, "c.json"), at(withdrawn, "c.json"));
    queueTakes("c.json");
    assert.equal(pickup.moveNoClobber(at(inbox, "c.json"), at(withdrawn, "c.json")), false);
    assert.deepEqual([read(inbox, "c.json"), read(withdrawn, "c.json"), read(claimed, "c.json")], [null, null, "paket-c"]);
    // A copy that was there before (not our link) stays, also then.
    fs.writeFileSync(at(inbox, "d.json"), "paket-d");
    fs.writeFileSync(at(withdrawn, "d.json"), "paket-d");
    queueTakes("d.json");
    assert.equal(pickup.moveNoClobber(at(inbox, "d.json"), at(withdrawn, "d.json")), false);
    assert.deepEqual([read(inbox, "d.json"), read(withdrawn, "d.json"), read(claimed, "d.json")], [null, "paket-d", "paket-d"]);
    // Other bytes: refused, both stay.
    fs.writeFileSync(at(inbox, "e.json"), "paket-e");
    fs.writeFileSync(at(withdrawn, "e.json"), "paket-e, anders");
    assert.throws(() => pickup.moveNoClobber(at(inbox, "e.json"), at(withdrawn, "e.json")), /Ziel existiert schon/);
    assert.deepEqual([read(inbox, "e.json"), read(withdrawn, "e.json")], ["paket-e", "paket-e, anders"]);
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

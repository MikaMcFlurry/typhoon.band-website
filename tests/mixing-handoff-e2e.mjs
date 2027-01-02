// End-to-end test of the change-package chain against a running LOCAL server
// (placeholder audio, own FileStore, pilot production folder): Mika accepts
// a note with a time position, authorises a package, the pick-up script
// copies it into a throw-away test queue, the simulated mixing side claims it
// and delivers V2 as a mix without master, the script uploads the receipt and
// re-reads the folders; V2 then plays for the admin and stays hidden from the
// band. Also: retries, a withdrawal that comes too late (V3 is published
// anyway and counts), withdrawal (waiting, while being copied, in work),
// failure, a receipt for the wrong recording day. Never point this at production.
//
//   MIXING_E2E_BASE=http://localhost:3197 MIXING_E2E_TOKEN=<setup token> \
//   MIXING_E2E_QUEUE=<empty dir>/_test node tests/mixing-handoff-e2e.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { PlaceholderSource, placeholderWav } from "../src/lib/mixing/placeholder.ts";
import { canonical, packageId, run } from "../tools/mixing-handoff/abholung.mjs";

const BASE = process.env.MIXING_E2E_BASE ?? "";
const TOKEN = process.env.MIXING_E2E_TOKEN ?? "";
const QUEUE = path.resolve(process.env.MIXING_E2E_QUEUE ?? "");
const ADMIN_PW = "local-Admin-Fixture-2468-abc"; // local fixtures, as in tests/mixing-e2e.mjs
const BAND_PW = "local-Band-Fixture-1357";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw Error("Only for local servers");
if (path.basename(QUEUE) !== "_test" || (fs.existsSync(QUEUE) && fs.readdirSync(QUEUE).length)) throw Error("MIXING_E2E_QUEUE: an empty folder named _test");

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

function client() {
  let cookie = "";
  async function req(p, { method = "GET", body, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    if (method !== "GET") {
      h.origin ??= origin;
      h["x-mix"] ??= "1";
      h["content-type"] ??= "application/json";
      h["sec-fetch-site"] ??= "same-origin";
    }
    const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const [name, value] = pair.split("=");
      if (name === "tymix" || name === "__Host-tymix") cookie = value ? `${name}=${value}` : "";
    }
    return res;
  }
  return { req };
}
const anon = client();
const admin = client();
const band = client();
const body = async (res) => [res.status, await res.json().catch(() => null)];

// ── Queue helpers (the script under test, and the simulated mixing side) ──
const creds = path.join(path.dirname(QUEUE), "zugang.txt");
fs.mkdirSync(QUEUE, { recursive: true });
fs.writeFileSync(creds, `lokal\n${ADMIN_PW}\n`);
const config = { mode: "test", base: origin, root: QUEUE, credsFile: creds, credsLine: 2 };
let lines = [];
async function pickUp() {
  lines = [];
  const rc = await run(config, (l) => lines.push(l));
  return rc;
}
const q = (...p) => path.join(QUEUE, ...p);
const move = (id, from, to) => fs.renameSync(q(from, `${id}.json`), q(to, `${id}.json`));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function handoff(action, extra = {}) {
  return body(await admin.req("/api/mixing/admin/handoff", { method: "POST", body: { action, ...extra } }));
}
async function packages() {
  return (await (await admin.req("/api/mixing/admin/handoff")).json()).packages;
}
const stateOf = async (id) => (await packages()).find((p) => p.pkgId === id)?.state;
async function catalog(c = admin) {
  return (await c.req("/api/mixing/catalog")).json();
}
function prodEntries(cat) {
  const s = cat.songs.find((x) => x.code === "01");
  const t = s?.takes.find((x) => x.kind === "production");
  return t ? t.entries : [];
}
async function acceptedNote(entry, text, pos) {
  const cat = await catalog();
  const song = cat.songs.find((s) => s.takes.some((t) => t.entries.some((e) => e.id === entry.id)));
  const [st, res] = await body(await admin.req("/api/mixing/feedback", { method: "POST", body: { entryId: entry.id, kind: "note", text, pos } }));
  assert.equal(st, 201, JSON.stringify(res));
  const [s2] = await body(await admin.req("/api/mixing/admin/notes", { method: "POST", body: { songId: song.id, noteId: res.id, status: "akzeptiert" } }));
  assert.equal(s2, 200);
  return res.id;
}
let reqN = 0;
const requestId = () => `e2e-request-${Date.now()}-${++reqN}`;

// The pilot files as the server's placeholder source lists them.
const files = new Map((await new PlaceholderSource().listFolder("ph-q1")).items.map((i) => [i.id, i]));
function resultFor(pkgId, entryId, over = {}) {
  const f = (id) => files.get(id);
  return {
    v: 1,
    pkgId,
    entryId,
    song: "TEST",
    datum: "29.12",
    variante: "Originalorgel",
    version: 2,
    typ: "mix",
    dateien: [
      { rolle: "hoermix", name: f("ph-q1-h2").name, bytes: f("ph-q1-h2").size, sha256: sha(placeholderWav("ph-q1-h2", 24, 0.45)) },
      { rolle: "mix", name: f("ph-q1-x2").name, bytes: f("ph-q1-x2").size, sha256: "a".repeat(64) },
      { rolle: "info", name: "V2-Info.txt", bytes: f("ph-q1-i2").size, sha256: "b".repeat(64) },
    ],
    ausgangsHoermixSha256: sha(placeholderWav("ph-q1-h", 24, 0.5)),
    nullpunktSessionS: "0.25",
    session: null,
    notes: [],
    pruefung: [{ art: "technisch", modell: "Testprüfer", datum: "2027-01-01", ergebnis: "ok" }],
    musikalischAbgenommen: false,
    erstelltAt: new Date().toISOString(),
    ...over,
  };
}
/** The V3 set of the pilot (files as listed, hash of the served listening copy). */
const v3Files = () => [
  { rolle: "hoermix", name: files.get("ph-q1-h3").name, bytes: files.get("ph-q1-h3").size, sha256: sha(placeholderWav("ph-q1-h3", 24, 0.42)) },
  { rolle: "mix", name: files.get("ph-q1-x3").name, bytes: files.get("ph-q1-x3").size, sha256: "c".repeat(64) },
  { rolle: "info", name: "V3-Info.txt", bytes: files.get("ph-q1-i3").size, sha256: "d".repeat(64) },
];

// ── Setup ──────────────────────────────────────────────────────────────────
{
  const res = await anon.req("/api/mixing/setup", { method: "POST", body: { adminPassword: ADMIN_PW, bandPassword: BAND_PW }, headers: { authorization: "Bearer " + TOKEN } });
  assert.equal(res.status, 201, await res.text());
  assert.equal((await admin.req("/api/mixing/session", { method: "POST", body: { role: "admin", password: ADMIN_PW } })).status, 200);
  assert.equal((await band.req("/api/mixing/session", { method: "POST", body: { role: "band", password: BAND_PW, name: "Jonas Test" } })).status, 200);
  assert.equal((await admin.req("/api/mixing/admin/production", { method: "POST", body: { folder: "ph-produktion-pilot", archiveDate: "29.12" } })).status, 200);
  assert.equal((await admin.req("/api/mixing/admin/sync", { method: "POST", body: {} })).status, 200);
}
const v1 = prodEntries(await catalog()).find((e) => e.code === "V1 Originalorgel");
assert.ok(v1, "pilot V1");

await check("before any delivery: V1 only, the mixes without master wait for their receipt", async () => {
  const cat = await catalog();
  assert.deepEqual(prodEntries(cat).map((e) => e.code), ["V1 Originalorgel"]);
  assert.equal(v1.mix, "Hörmix (MP3)");
  assert.ok(cat.warnings.some((w) => /3 Mix-Fassungen ohne Master nicht übernommen \(wartet auf Nachweis\)/.test(w)), cat.warnings.join(" | "));
});

await check("handoff API: admin only, CSRF guarded", async () => {
  const P = "/api/mixing/admin/handoff";
  assert.equal((await anon.req(P)).status, 401);
  assert.equal((await band.req(P)).status, 403);
  assert.equal((await band.req(P, { method: "POST", body: { action: "withdraw", pkgId: "0".repeat(64) } })).status, 403);
  assert.equal((await admin.req(P, { method: "POST", body: { action: "withdraw", pkgId: "0".repeat(64) }, headers: { "x-mix": "0" } })).status, 403);
  assert.equal((await admin.req(P, { method: "POST", body: { action: "withdraw", pkgId: "0".repeat(64) }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await handoff("nichts"))[0], 400);
});

let first = null;
let noteA = null;
await check("an accepted note with time position becomes a frozen package; a retry gives the same package", async () => {
  noteA = await acceptedNote(v1, "Gesang in der zweiten Strophe etwas lauter", 12.5);
  const rid = requestId();
  const [s1, r1] = await handoff("authorize", { entryId: v1.id, noteIds: [noteA], requestId: rid });
  assert.equal(s1, 201, JSON.stringify(r1));
  const [s2, r2] = await handoff("authorize", { entryId: v1.id, noteIds: [noteA], requestId: rid });
  assert.equal(s2, 201);
  assert.equal(r2.package.pkgId, r1.package.pkgId, "same request, same package");
  assert.equal((await handoff("authorize", { entryId: v1.id, noteIds: [noteA], requestId: requestId() }))[0], 409, "one open package per variant");
  first = r1.package.pkgId;
  const { pkg } = await (await admin.req(`/api/mixing/admin/handoff?pkg=${first}`)).json();
  assert.equal(packageId(pkg), first);
  assert.deepEqual(pkg.notes.map((n) => [n.id, n.pos, n.text]), [[noteA, "12.5", "Gesang in der zweiten Strophe etwas lauter"]]);
  assert.equal(pkg.ausgangsHoermix.sha256, sha(placeholderWav("ph-q1-h", 24, 0.5)), "hash of exactly the served V1 listening copy");
});

await check("pick-up: the package lands in inbox (canonical, pkgId checked), is acknowledged; a second run changes nothing", async () => {
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.includes(`WECKEN: ${first}`), lines.join(" | "));
  const text = fs.readFileSync(q("inbox", `${first}.json`), "utf8");
  const pkg = JSON.parse(text);
  assert.equal(text, canonical(pkg));
  assert.equal(packageId(pkg), first);
  assert.equal(await stateOf(first), "abgeholt");
  assert.equal(await pickUp(), 0);
  assert.ok(!lines.some((l) => l.startsWith("WECKEN")), "no second wake-up");
  assert.deepEqual(fs.readdirSync(q("inbox")), [`${first}.json`]);
  assert.ok(fs.existsSync(q("eintraege.json")));
  assert.deepEqual(fs.readdirSync(q("_bin", "tmp")), [], "no temporary files left");
});

await check("delivery: claimed → in work; result uploaded → delivered, folders re-read; V2 plays for the admin, hidden from the band, V1 kept", async () => {
  move(first, "inbox", "claimed");
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.equal(await stateOf(first), "in-arbeit");
  fs.writeFileSync(q("results", `${first}.json`), JSON.stringify(resultFor(first, v1.id, { notes: [{ id: noteA, ergebnis: "umgesetzt", text: "Gesang +1,5 dB" }] }), null, 2));
  move(first, "claimed", "done");
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.some((l) => l === `ERGEBNIS ${first}.json: angenommen`), lines.join(" | "));
  assert.ok(lines.some((l) => /^EINGELESEN: 1 neu/.test(l)), lines.join(" | "));
  assert.equal(await stateOf(first), "geliefert");
  assert.equal((await packages()).find((p) => p.pkgId === first).delivered, 2);

  const cat = await catalog();
  const entries = prodEntries(cat);
  assert.deepEqual(entries.map((e) => e.code), ["V2 Originalorgel", "V1 Originalorgel"], "newest on top");
  const [v2, still] = entries;
  assert.equal(still.id, v1.id, "V1 keeps its id");
  assert.equal(v2.mix, "Hörmix (MP3) · nicht gemastert");
  assert.match(v2.label, /^Mix V2 \(nicht gemastert\) · Aufnahme 29\.12\./);
  assert.equal(v2.shared, false);
  assert.doesNotMatch(JSON.stringify(cat), /ph-q1|\.wav|[0-9a-f]{64}/, "no file names, hashes or package ids for the client");
  for (const id of [v2.main.id, v1.main.id]) {
    const a = await admin.req(`/api/mixing/audio/${id}`, { headers: { range: "bytes=0-1023" } });
    assert.equal(a.status, 206);
    assert.equal((await a.arrayBuffer()).byteLength, 1024);
  }
  const whole = await admin.req(`/api/mixing/audio/${v2.main.id}`);
  assert.equal(sha(new Uint8Array(await whole.arrayBuffer())), sha(placeholderWav("ph-q1-h2", 24, 0.45)), "the played bytes are the delivered bytes");
  assert.deepEqual((await catalog(band)).songs, [], "band: nothing new");
  assert.equal((await band.req(`/api/mixing/audio/${v2.main.id}`, { headers: { range: "bytes=0-99" } })).status, 404);
});

await check("retries: the same result again is accepted once, re-read not repeated; a changed result is refused", async () => {
  assert.equal(await pickUp(), 0);
  assert.ok(!lines.some((l) => l.startsWith("ERGEBNIS")), "an answered result is not sent again");
  fs.rmSync(q("_bin", "hochgeladen.json"));
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.includes(`ERGEBNIS ${first}.json: angenommen (war schon da)`), lines.join(" | "));
  assert.ok(!lines.some((l) => l.startsWith("EINGELESEN")));
  const changed = resultFor(first, v1.id, { notes: [{ id: noteA, ergebnis: "teilweise", text: "anders" }] });
  assert.equal((await handoff("result", { manifest: changed }))[0], 409);
  assert.equal((await packages()).length, 1, "no second package");
});

const newest = () => catalog().then((c) => prodEntries(c)[0]);

await check("a withdrawal that comes too late: request only, done/ alone confirms nothing, the published V3 counts", async () => {
  const entry = await newest();
  assert.equal(entry.code, "V2 Originalorgel");
  const note = await acceptedNote(entry, "Einzählen am Anfang weg", 1.5);
  const [, r] = await handoff("authorize", { entryId: entry.id, noteIds: [note], requestId: requestId() });
  const id = r.package.pkgId;
  await pickUp();
  move(id, "inbox", "claimed");
  await pickUp();
  assert.equal(await stateOf(id), "in-arbeit");
  assert.equal((await handoff("withdraw", { pkgId: id }))[1].state, "rueckzug-angefragt");
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.includes(`RÜCKZUG ANGEFRAGT: ${id}`) && fs.existsSync(q("withdrawn", `${id}.request`)), lines.join(" | "));
  // The mixing side had checked for the request just before: it finishes anyway.
  move(id, "claimed", "done");
  await pickUp();
  assert.equal(await stateOf(id), "rueckzug-angefragt", "done/ alone is no confirmation");
  const result = resultFor(id, entry.id, { version: 3, dateien: v3Files(), ausgangsHoermixSha256: sha(placeholderWav("ph-q1-h2", 24, 0.45)), notes: [{ id: note, ergebnis: "umgesetzt", text: "Einzähler entfernt" }] });
  fs.writeFileSync(q("results", `${id}.json`), JSON.stringify(result, null, 2));
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.includes(`ERGEBNIS ${id}.json: angenommen`) && lines.some((l) => /^EINGELESEN: 1 neu/.test(l)), lines.join(" | "));
  const view = (await packages()).find((p) => p.pkgId === id);
  assert.deepEqual([view.state, view.delivered, view.withdrawAsked], ["geliefert", 3, true], "delivered; the portal knows the withdrawal came too late");
  assert.equal(await pickUp(), 0);
  assert.ok(!lines.some((l) => l.includes(id)), "the request file left behind changes nothing: " + lines.join(" | "));
  assert.equal(await stateOf(id), "geliefert");
  const entries = prodEntries(await catalog());
  assert.deepEqual(entries.map((e) => e.code), ["V3 Originalorgel", "V2 Originalorgel", "V1 Originalorgel"], "newest on top, older kept");
  assert.equal(entries[0].mix, "Hörmix (MP3) · nicht gemastert");
  const whole = await admin.req(`/api/mixing/audio/${entries[0].main.id}`);
  assert.equal(sha(new Uint8Array(await whole.arrayBuffer())), sha(placeholderWav("ph-q1-h3", 24, 0.42)), "the played bytes are the delivered V3");
  assert.deepEqual((await catalog(band)).songs, [], "band: nothing new");
  assert.equal((await band.req(`/api/mixing/audio/${entries[0].main.id}`, { headers: { range: "bytes=0-99" } })).status, 404);
});

let freeNote = null;
await check("withdrawal while waiting in inbox: moved to withdrawn, confirmed", async () => {
  const entry = await newest();
  const note = await acceptedNote(entry, "Schluss kürzer ausblenden", 20);
  const [, r] = await handoff("authorize", { entryId: entry.id, noteIds: [note], requestId: requestId() });
  const id = r.package.pkgId;
  assert.equal(await pickUp(), 0);
  assert.ok(fs.existsSync(q("inbox", `${id}.json`)));
  const [ws, w] = await handoff("withdraw", { pkgId: id });
  assert.equal(ws, 200);
  assert.equal(w.state, "rueckzug-angefragt", "picked up already: a request");
  // Something else already lies in withdrawn/ under its name: that package waits, reported, nothing overwritten.
  fs.writeFileSync(q("withdrawn", `${id}.json`), "etwas anderes");
  assert.equal(await pickUp(), 1, lines.join(" | "));
  assert.ok(lines.some((l) => l.startsWith(`PAKET ${id}: nicht bearbeitet (Ziel existiert schon`)), lines.join(" | "));
  assert.equal(fs.readFileSync(q("withdrawn", `${id}.json`), "utf8"), "etwas anderes");
  assert.ok(fs.existsSync(q("inbox", `${id}.json`)));
  assert.equal(await stateOf(id), "rueckzug-angefragt");
  // A run that ended right after linking it into withdrawn/: the next run completes the move.
  fs.rmSync(q("withdrawn", `${id}.json`));
  fs.linkSync(q("inbox", `${id}.json`), q("withdrawn", `${id}.json`));
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(fs.existsSync(q("withdrawn", `${id}.json`)) && !fs.existsSync(q("inbox", `${id}.json`)), lines.join(" | "));
  assert.equal(packageId(JSON.parse(fs.readFileSync(q("withdrawn", `${id}.json`), "utf8"))), id);
  assert.equal(await stateOf(id), "zurueckgezogen");
  freeNote = note;
});

await check("withdrawn while being copied: the pick-up is refused, the package goes from inbox to withdrawn at once", async () => {
  const entry = await newest();
  const [, r] = await handoff("authorize", { entryId: entry.id, noteIds: [freeNote], requestId: requestId() });
  const id = r.package.pkgId;
  // Mika withdraws between the copy into inbox/ and the pick-up report.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST" && String(init.body ?? "").includes('"action":"ack"')) {
      globalThis.fetch = realFetch;
      assert.equal((await handoff("withdraw", { pkgId: id }))[1].state, "zurueckgezogen");
    }
    return realFetch(url, init);
  };
  try {
    assert.equal(await pickUp(), 0, lines.join(" | "));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(lines.includes(`WECKEN: ${id}`), lines.join(" | "));
  assert.ok(fs.existsSync(q("withdrawn", `${id}.json`)) && !fs.existsSync(q("inbox", `${id}.json`)), lines.join(" | "));
  assert.equal(await stateOf(id), "zurueckgezogen");
});

await check("withdrawal while in work: request file, the mixing side moves it, then confirmed", async () => {
  const entry = await newest();
  const note = await acceptedNote(entry, "Hall auf der Snare kürzer", 33.3);
  const [, r] = await handoff("authorize", { entryId: entry.id, noteIds: [note], requestId: requestId() });
  const id = r.package.pkgId;
  await pickUp();
  move(id, "inbox", "claimed");
  await pickUp();
  assert.equal(await stateOf(id), "in-arbeit");
  assert.equal((await handoff("withdraw", { pkgId: id }))[1].state, "rueckzug-angefragt");
  await pickUp();
  assert.ok(fs.existsSync(q("withdrawn", `${id}.request`)), lines.join(" | "));
  assert.ok(fs.existsSync(q("claimed", `${id}.json`)), "the script never takes anything out of claimed");
  assert.equal(await stateOf(id), "rueckzug-angefragt");
  move(id, "claimed", "withdrawn");
  await pickUp();
  assert.equal(await stateOf(id), "zurueckgezogen");
});

await check("failure: failed → reported; the notes can go into a new package", async () => {
  const entry = await newest();
  const note = await acceptedNote(entry, "Bass im Refrain leiser", 41);
  const [, r] = await handoff("authorize", { entryId: entry.id, noteIds: [note], requestId: requestId() });
  const id = r.package.pkgId;
  await pickUp();
  move(id, "inbox", "claimed");
  await pickUp();
  move(id, "claimed", "failed");
  await pickUp();
  assert.equal(await stateOf(id), "fehlgeschlagen");
  const [s, again] = await handoff("authorize", { entryId: entry.id, noteIds: [note], requestId: requestId() });
  assert.equal(s, 201);
  assert.notEqual(again.package.pkgId, id, "a new authorisation is a new package");
  assert.equal((await handoff("withdraw", { pkgId: again.package.pkgId }))[1].state, "zurueckgezogen");
});

await check("a receipt for the wrong recording day is refused and reported once", async () => {
  const wrong = resultFor(null, v1.id, { datum: "30.12", ausgangsHoermixSha256: null });
  fs.writeFileSync(q("results", `ohne-paket-${v1.id}-V2.json`), JSON.stringify(wrong));
  assert.equal(await pickUp(), 1);
  assert.ok(lines.some((l) => /^ERGEBNIS ohne-paket-.*: abgelehnt 422/.test(l)), lines.join(" | "));
  assert.equal(await pickUp(), 0, "reported once");
  assert.deepEqual(prodEntries(await catalog()).map((e) => e.code), ["V3 Originalorgel", "V2 Originalorgel", "V1 Originalorgel"]);
});

await check("a delivery the portal cannot list yet: every run re-reads and says so, until it is listed", async () => {
  const entry = await newest();
  assert.equal(entry.code, "V3 Originalorgel");
  // V4 is accepted, but its files are not in the folder (yet): the import cannot take it.
  const v4 = v3Files().map((d) => ({ ...d, name: d.name.replace("V3", "V4"), sha256: d.rolle === "hoermix" ? "e".repeat(64) : d.sha256 }));
  const result = resultFor(null, entry.id, { version: 4, dateien: v4, ausgangsHoermixSha256: null });
  fs.writeFileSync(q("results", `ohne-paket-${entry.id}-V4.json`), JSON.stringify(result, null, 2));
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(lines.some((l) => /^ERGEBNIS ohne-paket-.*-V4\.json: angenommen$/.test(l)), lines.join(" | "));
  assert.ok(lines.some((l) => /^EINGELESEN: 0 neu/.test(l)), lines.join(" | "));
  assert.ok(lines.includes("EINLESEN OFFEN: 1 gelieferte Fassung(en) noch nicht übernommen, nächster Lauf liest wieder ein"), lines.join(" | "));
  assert.ok(!lines.some((l) => l.startsWith("ACHTUNG")), "not a day old");
  assert.ok(fs.existsSync(q("_bin", "einlesen-offen")), "the flag stays");
  // The next run sends nothing again, but reads again.
  assert.equal(await pickUp(), 0, lines.join(" | "));
  assert.ok(!lines.some((l) => l.startsWith("ERGEBNIS")), lines.join(" | "));
  assert.ok(lines.some((l) => /^EINGELESEN: 0 neu/.test(l)) && lines.some((l) => l.startsWith("EINLESEN OFFEN: 1 ")), lines.join(" | "));
  const [ss, sync] = await body(await admin.req("/api/mixing/admin/sync", { method: "POST", body: {} }));
  assert.equal(ss, 200);
  assert.deepEqual([sync.pending, sync.pendingOld], [1, 0]);
  assert.deepEqual(prodEntries(await catalog()).map((e) => e.code), ["V3 Originalorgel", "V2 Originalorgel", "V1 Originalorgel"], "nothing half imported");
  assert.equal((await band.req("/api/mixing/admin/sync", { method: "POST", body: {} })).status, 403, "the admin only");
});

await check("the delivered package stays a test package: the live queue would refuse it", async () => {
  const { refusal } = await import("../tools/mixing-handoff/abholung.mjs");
  const pkg = JSON.parse(fs.readFileSync(q("done", `${first}.json`), "utf8"));
  assert.equal(refusal(pkg, "test"), null);
  assert.match(refusal(pkg, "live"), /nie in der echten/);
});

for (const r of results) console.log(r);
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);

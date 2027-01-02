#!/usr/bin/env node
// Pick-up service for change packages on the studio PC (docs/mixing-handoff.md).
//
//   node abholung.mjs --config <private config.json>
//
// The private config (never in git) names the portal, the queue folder and
// where the admin password is kept:
//   { "mode": "live" | "test", "base": "https://…", "root": "<queue folder>",
//     "credsFile": "<private text file>", "credsLine": <line with the admin password> }
// mode "test" needs a local portal (http://localhost) and a queue folder named
// "_test"; only packages of the song "TEST" go there, and never into the real
// queue. The password is read here and sent only to the portal's login.
//
// One run: sign in as admin, upload new result manifests (results/*.json),
// copy newly authorised packages into inbox/ (written under another name,
// then renamed), report what the queue did with them, carry out withdrawals,
// re-read the folders when a delivery was accepted, write eintraege.json
// (entry ids for deliveries without package), sign out. Every step can be
// repeated: nothing is sent twice in a way that changes anything.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const FOLDERS = ["inbox", "claimed", "results", "done", "failed", "withdrawn"];
const HEX64 = /^[0-9a-f]{64}$/;
const RESULT_RE = /^(?:[0-9a-f]{64}|ohne-paket-[A-Za-z0-9_-]{22}-V\d{1,3})\.json$/;

/** Canonical JSON, the same rule as src/lib/mixing/handoff.ts (whole numbers only). */
export function canonical(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("Zahl ungültig");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.some((k) => !/^[A-Za-z0-9_]+$/.test(k) || value[k] === undefined)) throw new TypeError("Schlüssel ungültig");
    return "{" + keys.sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  throw new TypeError("Wert ungültig");
}

export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** pkgId = SHA-256 of the canonical JSON without the pkgId field. */
export function packageId(pkg) {
  const rest = { ...pkg };
  delete rest.pkgId;
  return sha256(canonical(rest));
}

/** Why a package must not go into this queue, or null. */
export function refusal(pkg, mode) {
  if (!pkg || typeof pkg !== "object" || pkg.v !== 1 || !HEX64.test(pkg.pkgId ?? "")) return "Paket ungültig";
  let id;
  try {
    id = packageId(pkg);
  } catch {
    return "Paket nicht kanonisch";
  }
  if (id !== pkg.pkgId) return "pkgId passt nicht zum Inhalt";
  if (mode === "test" && pkg.song !== "TEST") return "im Testordner nur Song „TEST“";
  if (mode !== "test" && pkg.song === "TEST") return "Song „TEST“ nie in der echten Warteschlange";
  return null;
}

// ── Queue folders ────────────────────────────────────────────────────────

/** Folder of the queue that holds package <name>, or null (results/ holds manifests, not packages). */
function where(root, name) {
  for (const f of FOLDERS) if (f !== "results" && fs.existsSync(path.join(root, f, name))) return f;
  return null;
}

/** The queue published a result for this package (it counts, even after a withdrawal request). */
const hasResult = (root, name) => fs.existsSync(path.join(root, "results", name));

/** Rename on the same disk; never over an existing file. False when the source is gone. */
function moveNoClobber(from, to) {
  if (fs.existsSync(to)) throw Error(`Ziel existiert schon: ${path.basename(path.dirname(to))}/${path.basename(to)}`);
  try {
    fs.renameSync(from, to);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

/** Write a file complete under another name, then rename it into place (never over an existing file). */
function placeNew(root, folder, name, text) {
  const tmp = path.join(root, "_bin", "tmp", `${name}.${process.pid}.part`);
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try {
    if (!moveNoClobber(tmp, path.join(root, folder, name))) throw Error("Zwischendatei verschwunden");
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ── Portal ───────────────────────────────────────────────────────────────

function portal(base) {
  const origin = new URL(base).origin;
  let cookie = "";
  async function req(p, { method = "GET", body } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (method !== "GET") Object.assign(headers, { origin, "x-mix": "1", "content-type": "application/json", "sec-fetch-site": "same-origin" });
    const res = await fetch(origin + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(120_000) });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      if (name === "tymix" || name === "__Host-tymix") cookie = pair.slice(i + 1) ? pair : "";
    }
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, data };
  }
  return { req, get signedIn() { return !!cookie; } };
}

function readPassword(file, line) {
  let lines;
  try {
    lines = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  } catch {
    throw Error("Passwortdatei nicht lesbar");
  }
  const pw = (lines[line - 1] ?? "").trim();
  if (!pw) throw Error("Kein Passwort in der angegebenen Zeile");
  return pw;
}

function loadConfig(file) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  const base = new URL(c.base);
  if (c.mode === "test") {
    if (!(base.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(base.hostname))) throw Error("Testmodus nur gegen ein lokales Portal");
    if (path.basename(path.resolve(c.root)) !== "_test") throw Error("Testmodus nur im Ordner _test");
  } else if (c.mode === "live") {
    if (base.protocol !== "https:") throw Error("Live nur über https");
    if (path.basename(path.resolve(c.root)) === "_test") throw Error("Live nie im Ordner _test");
  } else throw Error("mode muss live oder test sein");
  if (typeof c.credsFile !== "string" || !Number.isInteger(c.credsLine) || c.credsLine < 1) throw Error("credsFile/credsLine fehlen");
  return { mode: c.mode, base: base.origin, root: path.resolve(c.root), credsFile: c.credsFile, credsLine: c.credsLine };
}

// ── One run ──────────────────────────────────────────────────────────────

export async function run(config, log = console.log) {
  const { root, mode } = config;
  for (const f of [...FOLDERS, "_bin", path.join("_bin", "tmp")]) fs.mkdirSync(path.join(root, f), { recursive: true });

  // One run at a time (a lock older than 15 minutes is left over).
  const lock = path.join(root, "_bin", "abholung.lock");
  try {
    fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}`, { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (Date.now() - fs.statSync(lock).mtimeMs < 15 * 60_000) {
      log("LÄUFT SCHON: anderer Lauf aktiv");
      return 75;
    }
    fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}`);
  }

  const p = portal(config.base);
  let rc = 0;
  try {
    const login = await p.req("/api/mixing/session", { method: "POST", body: { role: "admin", password: readPassword(config.credsFile, config.credsLine) } });
    if (login.status !== 200 || !p.signedIn) throw Error(`Anmeldung abgelehnt (${login.status})`);

    // 1. Results: every manifest once per content; a refusal is reported once.
    const statePath = path.join(root, "_bin", "hochgeladen.json");
    const sent = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
    let delivered = 0;
    for (const name of fs.readdirSync(path.join(root, "results")).filter((n) => RESULT_RE.test(n)).sort()) {
      const text = fs.readFileSync(path.join(root, "results", name), "utf8");
      const hash = sha256(text);
      if (sent[name]?.hash === hash && sent[name].final) continue;
      let manifest;
      try {
        manifest = JSON.parse(text.replace(/^\uFEFF/, ""));
      } catch {
        sent[name] = { hash, final: true, status: 0 };
        log(`ERGEBNIS ${name}: kein gültiges JSON`);
        rc = 1;
        continue;
      }
      const res = await p.req("/api/mixing/admin/handoff", { method: "POST", body: { action: "result", manifest } });
      const final = res.status < 500 && res.status !== 429;
      sent[name] = { hash, final, status: res.status };
      if (res.status === 200) {
        if (res.data?.stored) delivered++;
        log(`ERGEBNIS ${name}: angenommen${res.data?.stored ? "" : " (war schon da)"}`);
      } else {
        log(`ERGEBNIS ${name}: abgelehnt ${res.status} ${res.data?.error ?? ""}`.trim());
        rc = 1;
      }
    }
    fs.writeFileSync(statePath + ".part", JSON.stringify(sent, null, 1));
    fs.renameSync(statePath + ".part", statePath);

    // 2. Packages.
    const list = await p.req("/api/mixing/admin/handoff");
    if (list.status !== 200 || !Array.isArray(list.data?.packages)) throw Error(`Paketliste nicht lesbar (${list.status})`);
    const post = (body) => p.req("/api/mixing/admin/handoff", { method: "POST", body });
    for (const view of list.data.packages) {
      const id = view.pkgId;
      if (!HEX64.test(id)) continue;
      const file = `${id}.json`;
      let at = where(root, file);
      const requested = fs.existsSync(path.join(root, "withdrawn", `${id}.request`));

      if (view.state === "freigegeben") {
        if (!at) {
          const got = await p.req(`/api/mixing/admin/handoff?pkg=${id}`);
          const why = got.status === 200 ? refusal(got.data?.pkg, mode) : `nicht lesbar (${got.status})`;
          if (why) {
            log(`PAKET ${id}: übersprungen, ${why}`);
            continue;
          }
          placeNew(root, "inbox", file, canonical(got.data.pkg));
          at = "inbox";
          log(`WECKEN: ${id}`);
        }
        const ack = await post({ action: "ack", pkgId: id });
        if (ack.status === 200) view.state = "abgeholt";
        else {
          // Withdrawn in the portal while it was being copied: take it back out of inbox/ now.
          const now = ack.status === 409 ? await p.req(`/api/mixing/admin/handoff?pkg=${id}`) : null;
          if (now?.status === 200 && now.data?.state === "zurueckgezogen") view.state = "zurueckgezogen";
          else {
            log(`PAKET ${id}: Abholung nicht bestätigt (${ack.status} ${ack.data?.error ?? ""})`.trim());
            rc = 1;
            continue;
          }
        }
      }

      if (view.state === "rueckzug-angefragt" || view.state === "zurueckgezogen") {
        if (at === "inbox" && moveNoClobber(path.join(root, "inbox", file), path.join(root, "withdrawn", file))) at = "withdrawn";
        else if (at === "inbox") at = where(root, file);
        // Taken over already: only ask (the queue moves it itself, or publishes anyway).
        if ((at === "claimed" || at === "done") && !requested && !hasResult(root, file)) {
          placeNew(root, "withdrawn", `${id}.request`, `${id}\n`);
          log(`RÜCKZUG ANGEFRAGT: ${id}`);
          if (view.state === "zurueckgezogen") log(`ACHTUNG ${id}: war schon übernommen, im Portal aber zurückgezogen; ein Ergebnis dazu wird abgelehnt`);
        }
        if (view.state === "rueckzug-angefragt") {
          // Only the queue decides, after the request is in place: results/<id>.json
          // means the result counts (the withdrawal came too late; step 1 takes it in),
          // withdrawn/<id>.json means confirmed, no result comes. Until then it stays
          // "Rückzug angefragt" (done/ alone says nothing yet).
          at = where(root, file);
          if (hasResult(root, file)) log(`RÜCKZUG ZU SPÄT: ${id} (Ergebnis liegt vor, zählt sobald angenommen)`);
          else if (at === "withdrawn") await report(post, id, "zurueckgezogen", log);
          else if (at === "failed") await report(post, id, "fehlgeschlagen", log);
        }
        continue;
      }

      if (view.state === "abgeholt" || view.state === "in-arbeit") {
        const result = hasResult(root, file);
        if (at === "failed" && !result) await report(post, id, "fehlgeschlagen", log);
        else if (at === "withdrawn" && !result) await report(post, id, "zurueckgezogen", log);
        else if (view.state === "abgeholt" && (at === "claimed" || at === "done")) await report(post, id, "in-arbeit", log);
      }
    }

    // 3. A new delivery: re-read the folders (the admin sees it, the band does not).
    if (delivered) {
      const sync = await p.req("/api/mixing/admin/sync", { method: "POST", body: {} });
      log(sync.status === 200 ? `EINGELESEN: ${sync.data.added} neu, ${sync.data.warnings?.length ?? 0} Hinweise` : `EINLESEN fehlgeschlagen (${sync.status})`);
      if (sync.status !== 200) rc = 1;
    }

    // 4. Entry ids of the production versions (for deliveries without package).
    const cat = await p.req("/api/mixing/catalog");
    if (cat.status === 200 && Array.isArray(cat.data?.songs)) {
      const rows = [];
      for (const s of cat.data.songs)
        for (const t of s.takes ?? [])
          if (t.kind === "production")
            for (const e of t.entries ?? [])
              if (e.kind === "production") rows.push({ entryId: e.id, nummer: s.code, song: s.title || s.folderLabel, aufnahme: t.label, fassung: e.code, typ: e.mix, label: e.label });
      fs.writeFileSync(path.join(root, "_bin", "eintraege.json.part"), JSON.stringify(rows, null, 1));
      fs.renameSync(path.join(root, "_bin", "eintraege.json.part"), path.join(root, "eintraege.json"));
    }
  } finally {
    if (p.signedIn) await p.req("/api/mixing/session", { method: "DELETE", body: {} }).catch(() => undefined);
    fs.rmSync(lock, { force: true });
  }
  return rc;
}

async function report(post, id, state, log) {
  const res = await post({ action: "state", pkgId: id, state });
  log(res.status === 200 ? `STATUS ${id}: ${state}${res.data?.changed ? "" : " (schon so)"}` : `STATUS ${id}: ${state} abgelehnt (${res.status} ${res.data?.error ?? ""})`.trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const i = process.argv.indexOf("--config");
  if (i < 0 || !process.argv[i + 1]) {
    console.error("Aufruf: node abholung.mjs --config <config.json>");
    process.exit(2);
  }
  run(loadConfig(process.argv[i + 1])).then(
    (rc) => process.exit(rc),
    (e) => {
      // Fixed text only: no password, cookie or response body.
      console.error(`FEHLER: ${e instanceof Error ? e.message : "unbekannt"}`);
      process.exit(1);
    },
  );
}

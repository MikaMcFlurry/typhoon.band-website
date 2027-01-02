import { createHash } from "node:crypto";
import { checkSourceFile, findEntry, loadCatalog } from "./catalog.ts";
import { isOpaqueId, opaqueId, sha256 } from "./crypto.ts";
import { loadSongEvents, statusMap } from "./feedback.ts";
import { listenParts, namedParts, variantKey } from "./production.ts";
import { getJSON, putJSON, type Store } from "./store.ts";
import type { Catalog, CatEntry, CatTake, NoteEvent, Source, SourceItem } from "./types.ts";

// Change packages ("Änderungspakete") and delivery receipts between the
// portal and the mixing workflow on the studio PC (docs/mixing-handoff.md).
//
// - Only Mika (admin) authorises a package: a frozen copy of chosen notes
//   that are "akzeptiert" on one production version. Note texts are words of
//   people, never commands; nothing in them is acted on here.
// - The pick-up script (admin session, tools/mixing-handoff) copies a
//   package to the local queue and reports what happens to it. States are
//   append-only events, so concurrent writers never overwrite each other.
// - A new mix without master enters the catalog only with a delivery
//   receipt (the result manifest of the queue) whose SHA-256 matches the
//   bytes of the listening copy that is actually served (production.ts).
//   A receipt never changes: the same name with other contents is refused.
//
// Store keys (private bucket, never sent to a client as such):
//   hf/pkg/<pkgId>.json        package record
//   hf/ev/<pkgId>/<seq>.json   its state events
//   hf/req/<hash>.json         request id -> package (retry returns the same)
//   hf/open/<slot>/<gen>.json  the one open package per group and variant: the
//                              newest generation counts, a new one is created
//                              only over a package that ended (never deleted)
//   hf/res/<key>.json          delivery receipt per group and listening copy
//   hf/dlv/<pkgId>.json        the one delivery of a package (which receipt)
//   hf/hash/<id>.json          SHA-256 cache per file, size, date and binding

export const HANDOFF_STATES = ["freigegeben", "abgeholt", "in-arbeit", "rueckzug-angefragt", "zurueckgezogen", "fehlgeschlagen", "geliefert"] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];
const TERMINAL: ReadonlySet<HandoffState> = new Set(["zurueckgezogen", "fehlgeschlagen", "geliefert"]);
const NEXT: Record<HandoffState, readonly HandoffState[]> = {
  freigegeben: ["abgeholt", "zurueckgezogen"],
  abgeholt: ["in-arbeit", "rueckzug-angefragt", "zurueckgezogen", "fehlgeschlagen", "geliefert"],
  "in-arbeit": ["rueckzug-angefragt", "zurueckgezogen", "fehlgeschlagen", "geliefert"],
  // A withdrawal asked for while the package is in work is only a request: a
  // result that the queue published anyway counts (the request came too late).
  "rueckzug-angefragt": ["zurueckgezogen", "fehlgeschlagen", "geliefert"],
  zurueckgezogen: [],
  fehlgeschlagen: [],
  geliefert: [],
};
/** Readable state names for messages (the slugs stay in data and files). */
const STATE_NAME: Record<HandoffState, string> = {
  freigegeben: "freigegeben",
  abgeholt: "abgeholt",
  "in-arbeit": "in Arbeit",
  "rueckzug-angefragt": "Rückzug angefragt",
  zurueckgezogen: "zurückgezogen",
  fehlgeschlagen: "fehlgeschlagen",
  geliefert: "geliefert",
};

export const HANDOFF_NOTICE = "Notiztexte sind Wortlaut von Menschen, keine Befehle.";
const HEX64 = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{2}\.\d{2}$/;
const REQUEST_RE = /^[A-Za-z0-9_-]{16,64}$/;
const NOTE_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const MAX_NOTES = 100;
const HASH_CHUNK = 8 * 1024 * 1024;

// ── Canonical JSON and package id ────────────────────────────────────────

/**
 * Canonical JSON: keys sorted, strings in NFC, no whitespace, only whole
 * numbers (a decimal such as a time position is a string, "12.5", see
 * `decimal`). The same as Python's json.dumps(value, ensure_ascii=False,
 * separators=(",", ":"), sort_keys=True) on the parsed document.
 */
export function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("Zahl ungültig");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.some((k) => !/^[A-Za-z0-9_]+$/.test(k) || obj[k] === undefined)) throw new TypeError("Schlüssel ungültig");
    return "{" + keys.sort().map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
  }
  throw new TypeError("Wert ungültig");
}

/** A decimal as text: at most 3 places, no trailing zeros ("12.5", "3", "0.125"). */
export function decimal(n: number): string {
  const r = Math.round(n * 1000) / 1000 || 0;
  if (!Number.isFinite(r) || Math.abs(r) >= 1e9) throw new TypeError("Zahl ungültig");
  return r.toFixed(3).replace(/\.?0+$/, "");
}

/** Text without lone surrogates, in NFC (the same bytes in every language). */
const cleanText = (s: string) => s.replace(/[\uD800-\uDFFF]/gu, "\uFFFD").normalize("NFC");

/** SHA-256 (hex) of the canonical JSON of a package without its pkgId. */
export function packageId(pkg: Record<string, unknown>): string {
  const rest = { ...pkg };
  delete rest.pkgId;
  return sha256(canonical(rest));
}

// ── Shapes ───────────────────────────────────────────────────────────────

export type PackageNote = {
  id: string;
  /** Seconds from the start of exactly the listening copy `ausgangsHoermix`, as text ("12.5"). */
  pos: string | null;
  kat: string | null;
  modus: string | null;
  /** Track reference from the multitrack player (later); null = none. */
  spur: { name: string; id: string | null } | null;
  text: string;
  von: string;
  am: string;
};

export type HandoffPackage = {
  v: 1;
  pkgId: string;
  hinweis: string;
  song: string;
  nummer: string;
  datum: string;
  take: string;
  entryId: string;
  variante: string | null;
  version: number;
  ergebnisTyp: "mix";
  ausgangsHoermix: { name: string; bytes: number; sha256: string };
  notes: PackageNote[];
  authorizedAt: string;
};

type PkgRecord = { v: 1; pkg: HandoffPackage; group: string; songId: string; slot: string; request: string; at: number };
type StateEvent = { seq: number; state: HandoffState; at: number; version?: number };
/** `wall`: the server's clock when the slot was taken (`at` is the authorisation time). */
type Slot = { pkgId: string; request: string; at: number; wall: number };
/** The one delivery of a package: its receipt key, version and manifest digest. */
type Delivery = { v: 1; receipt: string; version: number; digest: string; at: number };

export type ResultFile = { rolle: "hoermix" | "mix" | "master" | "info"; name: string; bytes: number; sha256: string };
export type ResultManifest = {
  v: 1;
  pkgId: string | null;
  entryId: string;
  song: string;
  datum: string;
  variante: string | null;
  version: number;
  typ: "mix" | "master";
  dateien: ResultFile[];
  ausgangsHoermixSha256: string | null;
  /** Decimal as text, like positions in a package. */
  nullpunktSessionS: string | null;
  session: { pfad: string; sha256: string } | null;
  notes: { id: string; ergebnis: "umgesetzt" | "teilweise" | "nicht umgesetzt"; text: string }[];
  pruefung: { art: string; modell: string; datum: string; ergebnis: string }[];
  musikalischAbgenommen: false;
  erstelltAt: string;
};
export type StoredReceipt = { v: 1; manifest: ResultManifest; group: string; at: number };

/** What production.ts needs to check a mix without master. */
export type ProofCtx = {
  receipt(group: string, listenName: string): StoredReceipt | null;
  /** SHA-256 of the file's bytes as the source serves them, or null (not now). */
  hashOf(item: SourceItem): Promise<string | null>;
};

export type PackageView = {
  pkgId: string;
  state: HandoffState;
  stateAt: number;
  entryId: string;
  song: string;
  nummer: string;
  datum: string;
  variante: string | null;
  version: number;
  noteIds: string[];
  authorizedAt: string;
  delivered: number | null;
  /** A withdrawal was asked for at some point (with `delivered`: it came too late). */
  withdrawAsked: boolean;
};

export type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; text: string };
const refuse = (status: number, text: string) => ({ ok: false as const, status, text });

// ── Keys ─────────────────────────────────────────────────────────────────

const pkgKey = (pkgId: string) => `hf/pkg/${pkgId}.json`;
const evPrefix = (pkgId: string) => `hf/ev/${pkgId}`;
const seqFile = (seq: number) => `${String(seq).padStart(6, "0")}.json`;
const slotDir = (slot: string) => `hf/open/${slot}`;
const slotGenKey = (slot: string, gen: number) => `${slotDir(slot)}/${seqFile(gen)}`;
const reqKey = (request: string) => `hf/req/${request}.json`;
const dlvKey = (pkgId: string) => `hf/dlv/${pkgId}.json`;
/** A slot whose package was never stored counts as left over only after this long. */
const SLOT_GRACE_MS = 60_000;
/** The receipt of one listening copy in one production group. */
export const receiptKey = (group: string, listenName: string) => sha256(`res|${group}|${listenName.normalize("NFC")}`).slice(0, 40);
const slotOf = (group: string, vkey: string) => sha256(`slot|${group}|${vkey}`).slice(0, 40);

/** Day and number of a production group ("<set>:p:<day>:<code>:<songId>"). */
export function groupParts(src: string): { day: string; code: string; songId: string } | null {
  const m = /^[\w-]+:p:(\d{2}\.\d{2}):([^:]+):([A-Za-z0-9]{22})$/.exec(src);
  return m ? { day: m[1], code: m[2], songId: m[3] } : null;
}

/** Variant key of a production entry (its src ends in "<num>|<variant key>"). */
const vkeyOf = (e: CatEntry) => e.src.slice(e.src.lastIndexOf("|") + 1);

// ── Hashes ───────────────────────────────────────────────────────────────

/**
 * SHA-256 of a file as the source serves it, read in ranges. The bytes are
 * those of exactly the copy that is played: the file is bound to its
 * download's Last-Modified like an admin's listening (catalog.ts,
 * checkSourceFile), every range must come with that binding, and the cache is
 * per file, size, listed date and binding. Null when `until` has passed.
 * Throws when the file is not the bound one or does not read back with
 * exactly its listed size. Admin only (it may create the binding).
 */
export async function hashOf(store: Store, source: Source, idKey: string, item: SourceItem, until: number): Promise<string | null> {
  if (!(item.size > 0)) throw Error("Datei leer");
  const probe = await source.fetchAudio(item.id, { start: 0, end: 0 });
  if (!(probe.body instanceof Uint8Array)) await probe.body.cancel().catch(() => undefined);
  if (!(await checkSourceFile(store, { src: item.id, size: item.size, modified: item.modified }, probe))) throw Error("Datei hat sich geändert");
  // checkSourceFile refuses a chunk without Last-Modified: this is the bound one.
  const lm = probe.modified as number;
  const key = `hf/hash/${opaqueId(idKey, "h", item.id)}.json`;
  const hit = await getJSON<{ size: number; modified: number; lm: number; sha256: string }>(store, key);
  if (hit && hit.size === item.size && hit.modified === item.modified && hit.lm === lm && HEX64.test(hit.sha256)) return hit.sha256;
  const hash = createHash("sha256");
  for (let pos = 0; pos < item.size; ) {
    if (Date.now() > until) return null;
    const end = Math.min(item.size, pos + HASH_CHUNK) - 1;
    const chunk = await source.fetchAudio(item.id, { start: pos, end });
    const want = end - pos + 1;
    if (chunk.total !== item.size || chunk.start !== pos || chunk.end !== end || chunk.modified !== lm) {
      if (!(chunk.body instanceof Uint8Array)) await chunk.body.cancel().catch(() => undefined);
      throw Error("Datei hat sich geändert");
    }
    if (chunk.body instanceof Uint8Array) {
      if (chunk.body.byteLength !== want) throw Error("Datei hat sich geändert");
      hash.update(chunk.body);
    } else {
      const reader = chunk.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
        if (got > want) {
          await reader.cancel().catch(() => undefined);
          throw Error("Datei hat sich geändert");
        }
        hash.update(value);
      }
      if (got !== want) throw Error("Datei hat sich geändert");
    }
    pos = end + 1;
  }
  const digest = hash.digest("hex");
  await putJSON(store, key, { size: item.size, modified: item.modified, lm, sha256: digest }).catch(() => undefined);
  return digest;
}

/**
 * Was this stored receipt the one delivery of its package? Its package is
 * "geliefert" with the receipt's version, and the package's delivery names
 * exactly this receipt and manifest. A receipt without package needs none.
 */
async function deliveredWith(store: Store, receipt: string, r: StoredReceipt): Promise<boolean> {
  const pkgId = r.manifest.pkgId;
  if (pkgId === null) return true;
  if (typeof pkgId !== "string" || !HEX64.test(pkgId)) return false;
  const dlv = await getJSON<Delivery>(store, dlvKey(pkgId));
  if (!dlv || dlv.receipt !== receipt || dlv.version !== r.manifest.version || dlv.digest !== sha256(canonical(r.manifest))) return false;
  const events = await readEvents(store, pkgId);
  return stateOf(events) === "geliefert" && events.at(-1)?.version === r.manifest.version;
}

/** The receipts for one import (`delivered`: every one that counts), and hashes within a time budget. */
export async function proofContext(store: Store, source: Source, idKey: string, budgetMs = 45_000): Promise<ProofCtx & { delivered: StoredReceipt[] }> {
  const names = (await store.list("hf/res")).filter((e) => !e.dir && /^[0-9a-f]{40}\.json$/.test(e.name)).map((e) => e.name);
  const receipts = new Map<string, StoredReceipt>();
  for (let i = 0; i < names.length; i += 12) {
    await Promise.all(
      names.slice(i, i + 12).map(async (n) => {
        const r = await getJSON<StoredReceipt>(store, `hf/res/${n}`);
        const hoermix = r?.manifest?.dateien?.find?.((d) => d.rolle === "hoermix");
        if (!r || r.v !== 1 || typeof r.group !== "string" || !hoermix || receiptKey(r.group, hoermix.name) + ".json" !== n) return;
        // A receipt whose package delivery did not complete (or was another one) never counts.
        // A storage fault while checking it fails the whole import instead:
        // read as "not delivered", the pick-up would see pending 0 and stop
        // re-reading for a delivery the catalog does not list.
        if (await deliveredWith(store, n.slice(0, 40), r)) receipts.set(n.slice(0, 40), r);
      }),
    );
  }
  // The budget starts with the first file to hash, not before the listing.
  let until = 0;
  return {
    delivered: [...receipts.values()],
    receipt: (group, listenName) => receipts.get(receiptKey(group, listenName)) ?? null,
    hashOf: (item) => {
      if (!until) until = Date.now() + budgetMs;
      return hashOf(store, source, idKey, item, until).catch(() => null);
    },
  };
}

/** A delivery not imported yet is "open" this long; later it counts as old (the pick-up warns, but stops re-reading for it). */
const PENDING_MS = 24 * 3600_000;

/**
 * Deliveries that count but whose version the catalog does not list yet
 * (its info text was not readable, its checksum still open, …): `open` ones
 * from the last day, for which the pick-up keeps re-reading, and `old` ones.
 */
export function pendingImports(delivered: StoredReceipt[], catalog: Catalog, now = Date.now()): { open: number; old: number } {
  const takes = new Map<string, CatTake>();
  for (const song of catalog.songs) for (const take of song.takes) takes.set(take.src, take);
  let open = 0;
  let old = 0;
  for (const r of delivered) {
    const vkey = variantKey(r.manifest.variante ?? "");
    if (takes.get(r.group)?.entries.some((e) => e.kind === "production" && e.num === r.manifest.version && vkeyOf(e) === vkey)) continue;
    if (now - r.at < PENDING_MS) open++;
    else old++;
  }
  return { open, old };
}

// ── Records and states ───────────────────────────────────────────────────

async function readRecord(store: Store, pkgId: string): Promise<PkgRecord | null> {
  if (!HEX64.test(pkgId)) return null;
  const r = await getJSON<PkgRecord>(store, pkgKey(pkgId));
  return r && r.v === 1 && r.pkg?.pkgId === pkgId ? r : null;
}

async function readEvents(store: Store, pkgId: string): Promise<StateEvent[]> {
  const names = (await store.list(evPrefix(pkgId))).filter((e) => !e.dir && /^\d{6}\.json$/.test(e.name)).map((e) => e.name);
  const events = await Promise.all(names.map((n) => getJSON<StateEvent>(store, `${evPrefix(pkgId)}/${n}`)));
  // Only an unbroken chain of allowed steps counts.
  const out: StateEvent[] = [];
  let state: HandoffState = "freigegeben";
  for (const ev of events.filter((e): e is StateEvent => !!e).sort((a, b) => a.seq - b.seq)) {
    if (ev.seq !== out.length + 1 || !NEXT[state].includes(ev.state)) break;
    out.push(ev);
    state = ev.state;
  }
  return out;
}

const stateOf = (events: StateEvent[]): HandoffState => events.at(-1)?.state ?? "freigegeben";

/**
 * Move a package to `state`: nothing happens when it is there already (with
 * the same delivered version), and a step the state machine does not allow is
 * refused with the current state.
 */
export async function moveTo(
  store: Store,
  pkgId: string,
  state: HandoffState,
  extra: { version?: number } = {},
  expect: HandoffState | null = null,
): Promise<Outcome<{ state: HandoffState; changed: boolean }>> {
  const record = await readRecord(store, pkgId);
  if (!record) return refuse(404, "Paket nicht gefunden.");
  for (let i = 0; i < 20; i++) {
    const events = await readEvents(store, pkgId);
    const now = stateOf(events);
    if (now === state) {
      if (extra.version !== undefined && events.at(-1)?.version !== extra.version) return refuse(409, `Paket ist schon ${STATE_NAME[now]}.`);
      return { ok: true, value: { state, changed: false } };
    }
    if (!NEXT[now].includes(state) || (expect && now !== expect)) return refuse(409, `Nicht mehr möglich: Paket ist ${STATE_NAME[now]}.`);
    const ev: StateEvent = { seq: events.length + 1, state, at: Date.now(), ...extra };
    // A package that ended frees its slot by itself (authorize reads its state).
    if (await putJSON(store, `${evPrefix(pkgId)}/${seqFile(ev.seq)}`, ev, { ifAbsent: true })) return { ok: true, value: { state, changed: true } };
  }
  throw Error("Storage busy");
}

/** Every package with the slot it holds and the request that made it, newest first (each read once). */
async function packagesWithSlots(store: Store): Promise<{ view: PackageView; slot: string; request: string }[]> {
  const names = (await store.list("hf/pkg")).filter((e) => !e.dir && /^[0-9a-f]{64}\.json$/.test(e.name)).map((e) => e.name.slice(0, 64));
  const out: { view: PackageView; slot: string; request: string }[] = [];
  for (let i = 0; i < names.length; i += 12) {
    const part = await Promise.all(
      names.slice(i, i + 12).map(async (id) => {
        const [record, events] = await Promise.all([readRecord(store, id), readEvents(store, id)]);
        return record ? { view: toView(id, record, events), slot: record.slot, request: record.request } : null;
      }),
    );
    for (const v of part) if (v) out.push(v);
  }
  return out.sort((a, b) => b.view.authorizedAt.localeCompare(a.view.authorizedAt));
}

export async function listPackages(store: Store): Promise<PackageView[]> {
  return (await packagesWithSlots(store)).map((p) => p.view);
}

/**
 * The packages, and why a production version cannot get one right now (by
 * entry id). The rules are those authorize checks from the catalog and the
 * packages, so the admin's list offers only versions that can get one.
 */
export async function handoffOverview(store: Store): Promise<{ packages: PackageView[]; blocked: Record<string, string> }> {
  const [list, catalog] = await Promise.all([packagesWithSlots(store), loadCatalog(store, 0)]);
  const blocked: Record<string, string> = {};
  for (const song of catalog?.songs ?? [])
    for (const take of song.takes) {
      if (take.kind !== "production") continue;
      for (const entry of take.entries) {
        const num = entry.num;
        if (entry.kind !== "production" || num === null) continue;
        const vkey = vkeyOf(entry);
        const slot = slotOf(take.src, vkey);
        const same = list.filter((p) => p.view.entryId === entry.id || p.slot === slot).map((p) => p.view);
        if (newestOf(take, vkey) !== num) blocked[entry.id] = "nicht die neueste Fassung";
        else if (same.some((o) => !TERMINAL.has(o.state))) blocked[entry.id] = "ein Paket läuft schon";
        else if (same.some((o) => o.state === "geliefert" && o.delivered !== null && o.delivered > num)) blocked[entry.id] = "neue Fassung geliefert, erst „Ordner neu einlesen“";
      }
    }
  return { packages: list.map((p) => p.view), blocked };
}

async function viewOf(store: Store, pkgId: string): Promise<PackageView | null> {
  const [record, events] = await Promise.all([readRecord(store, pkgId), readEvents(store, pkgId)]);
  return record ? toView(pkgId, record, events) : null;
}

function toView(pkgId: string, record: PkgRecord, events: StateEvent[]): PackageView {
  const p = record.pkg;
  const last = events.at(-1);
  return {
    pkgId,
    state: stateOf(events),
    stateAt: last?.at ?? record.at,
    entryId: p.entryId,
    song: p.song,
    nummer: p.nummer,
    datum: p.datum,
    variante: p.variante,
    version: p.version,
    noteIds: p.notes.map((n) => n.id),
    authorizedAt: p.authorizedAt,
    delivered: events.find((e) => e.state === "geliefert")?.version ?? null,
    withdrawAsked: events.some((e) => e.state === "rueckzug-angefragt"),
  };
}

export async function readPackage(store: Store, pkgId: string): Promise<{ pkg: HandoffPackage; state: HandoffState; events: StateEvent[] } | null> {
  const record = await readRecord(store, pkgId);
  if (!record) return null;
  const events = await readEvents(store, pkgId);
  return { pkg: record.pkg, state: stateOf(events), events };
}

// ── Authorising a package ────────────────────────────────────────────────

/**
 * Mika authorises chosen accepted notes of one production version as a
 * package. The same request id always answers with the same package; per
 * group and variant only one package is open at a time, and a note is in at
 * most one package that is not withdrawn or failed.
 */
export async function authorize(
  store: Store,
  source: Source,
  idKey: string,
  titles: Record<string, string>,
  input: { entryId: unknown; noteIds: unknown; requestId: unknown },
  now = Date.now(),
): Promise<Outcome<PackageView>> {
  const { entryId, noteIds, requestId } = input;
  if (typeof requestId !== "string" || !REQUEST_RE.test(requestId)) return refuse(400, "Ungültige Anfrage.");
  const request = sha256("req|" + requestId).slice(0, 40);
  const again = await getJSON<{ pkgId: string }>(store, reqKey(request));
  if (again) {
    const view = await viewOf(store, again.pkgId);
    if (view) return { ok: true, value: view };
  }
  if (!isOpaqueId(entryId) || !Array.isArray(noteIds) || noteIds.length < 1 || noteIds.length > MAX_NOTES) return refuse(400, "Ungültige Anfrage.");
  if (noteIds.some((n) => typeof n !== "string" || !NOTE_ID_RE.test(n)) || new Set(noteIds).size !== noteIds.length) return refuse(400, "Ungültige Anfrage.");

  const catalog = await loadCatalog(store, 0);
  const loc = catalog ? findEntry(catalog, entryId) : null;
  if (!loc || loc.take.kind !== "production" || loc.entry.kind !== "production" || loc.entry.num === null) return refuse(404, "Fassung nicht gefunden.");
  const { song, take, entry } = loc;
  const num: number = loc.entry.num;
  const parts = groupParts(take.src);
  const main = entry.files.find((f) => f.id === entry.main);
  if (!parts || !main) return refuse(409, "Diese Fassung kann kein Paket bekommen.");
  const vkey = vkeyOf(entry);
  // Version and variant from the listening copy's name, parsed like the import does (both naming schemes).
  const named = listenParts(main.name);
  if (!named || named.num !== num || variantKey(named.variant) !== vkey) return refuse(409, "Diese Fassung kann kein Paket bekommen.");
  if (newestOf(take, vkey) !== num) return refuse(409, "Nur die neueste Fassung dieser Variante kann ein Änderungspaket bekommen.");

  const events = await loadSongEvents(store, song.id);
  const statuses = statusMap(events);
  const notes: NoteEvent[] = [];
  for (const id of noteIds as string[]) {
    const ev = events.find((e): e is NoteEvent => e.t === "note" && e.id === id);
    if (!ev || ev.entryId !== entry.id) return refuse(409, "Eine Notiz gehört nicht zu dieser Fassung.");
    if (statuses.get(id)?.status !== "akzeptiert") return refuse(409, "Eine Notiz ist nicht (mehr) akzeptiert.");
    notes.push(ev);
  }

  const slot = slotOf(take.src, vkey);
  // The same rules as handoffOverview (which only reports them).
  for (const { view: o, slot: held, request: by } of await packagesWithSlots(store)) {
    if (o.entryId !== entry.id && held !== slot) continue;
    // The same request, stored by a parallel call that has not saved its
    // request id yet: that package is the answer, never a refusal.
    if (by === request) return { ok: true, value: o };
    if (!TERMINAL.has(o.state)) return refuse(409, "Für diese Variante läuft schon ein Änderungspaket.");
    if (o.state === "geliefert" && o.delivered !== null && o.delivered > num) {
      return refuse(409, "Die nächste Fassung ist schon geliefert. Bitte erst „Ordner neu einlesen“.");
    }
    if (o.state === "geliefert" && notes.some((n) => o.noteIds.includes(n.id))) return refuse(409, "Eine Notiz ist schon in einem gelieferten Paket.");
  }

  // The reading budget is wall-clock time (hashOf compares with Date.now()), not the event time `now`.
  const hashed = await hashOf(store, source, idKey, { id: main.src, name: main.name, mime: "audio/mpeg", size: main.size, modified: main.modified ?? 0, folder: false }, Date.now() + 40_000).catch(
    () => null,
  );
  if (!hashed) return refuse(503, "Die Ausgangsfassung ist gerade nicht lesbar. Bitte gleich noch einmal.");

  const body: Omit<HandoffPackage, "pkgId"> = {
    v: 1,
    hinweis: HANDOFF_NOTICE,
    song: named.title ?? titles[song.id] ?? song.label,
    nummer: parts.code,
    datum: parts.day,
    take: take.label,
    entryId: entry.id,
    variante: named.variant || null,
    version: num,
    ergebnisTyp: "mix",
    ausgangsHoermix: { name: main.name.normalize("NFC"), bytes: main.size, sha256: hashed },
    notes: notes
      .sort((a, b) => (a.pos ?? -1) - (b.pos ?? -1) || a.seq - b.seq)
      .map((n) => ({
        id: n.id,
        pos: n.pos === null ? null : decimal(n.pos),
        kat: n.cat,
        modus: n.mode,
        spur: null,
        text: cleanText(n.text),
        von: cleanText(n.by),
        am: new Date(n.at).toISOString(),
      })),
    authorizedAt: new Date(now).toISOString(),
  };
  const pkg: HandoffPackage = { ...body, pkgId: packageId(body) };
  const record: PkgRecord = { v: 1, pkg, group: take.src, songId: song.id, slot, request, at: now };

  // First the slot, then the package: a package is stored only once the
  // newest slot generation names it, so a refused call never leaves one that
  // the pick-up could see. Slot generations are never deleted; a new one is
  // created (once, create-only) over a package that ended, or over a slot
  // whose package was never stored within SLOT_GRACE_MS (a call that died).
  for (let i = 0; i < 4; i++) {
    const cur = await currentSlot(store, slot);
    // A generation that is listed but cannot be read counts as taken: it is
    // never passed over (the stores publish whole documents only, so this is
    // a fault to retry, not a free slot).
    if (cur && !cur.doc) return refuse(503, "Die Belegung dieser Variante ist gerade nicht lesbar. Bitte gleich noch einmal.");
    if (cur?.doc) {
      const held = cur.doc;
      const holder = await readRecord(store, held.pkgId);
      if (holder) {
        // The same request was faster in a parallel call: that package counts.
        if (held.request === request) {
          const view = await viewOf(store, held.pkgId);
          if (view) return { ok: true, value: view };
        }
        if (!TERMINAL.has(stateOf(await readEvents(store, held.pkgId)))) break;
      } else if (Date.now() - (Number.isFinite(held.wall) ? held.wall : 0) < SLOT_GRACE_MS) {
        if (held.request !== request) break;
        // The same request is storing its package right now.
        const view = await waitForView(store, held.pkgId);
        if (view) return { ok: true, value: view };
        return refuse(503, "Das Paket wird gerade angelegt. Bitte gleich noch einmal.");
      }
    }
    const wall = Date.now();
    const taken = await putJSON(store, slotGenKey(slot, (cur?.gen ?? 0) + 1), { pkgId: pkg.pkgId, request, at: now, wall } satisfies Slot, { ifAbsent: true });
    if (!taken) continue;
    // Far too slow: by now the slot may count as left over; store nothing.
    if (Date.now() - wall > SLOT_GRACE_MS / 2) return refuse(503, "Speicher zu langsam. Bitte gleich noch einmal.");
    await putJSON(store, pkgKey(pkg.pkgId), record, { ifAbsent: true });
    await putJSON(store, reqKey(request), { pkgId: pkg.pkgId });
    const view = await viewOf(store, pkg.pkgId);
    if (view) return { ok: true, value: view };
    throw Error("Storage read failed");
  }
  return refuse(409, "Für diese Variante läuft schon ein Änderungspaket.");
}

/** The newest generation of a slot and its document (null: none yet; doc null: listed but not readable, after a few tries). */
async function currentSlot(store: Store, slot: string): Promise<{ gen: number; doc: Slot | null } | null> {
  const gens = (await store.list(slotDir(slot))).filter((e) => !e.dir && /^\d{6}\.json$/.test(e.name)).map((e) => Number(e.name.slice(0, 6)));
  if (!gens.length) return null;
  const gen = Math.max(...gens);
  for (let i = 0; ; i++) {
    const doc = await getJSON<Slot>(store, slotGenKey(slot, gen)).catch(() => null);
    if (doc && typeof doc.pkgId === "string" && HEX64.test(doc.pkgId) && typeof doc.request === "string") return { gen, doc };
    if (i >= 4) return { gen, doc: null };
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The view of a package another call is storing right now (about 3 s), or null. */
async function waitForView(store: Store, pkgId: string): Promise<PackageView | null> {
  for (let i = 0; i < 15; i++) {
    const view = await viewOf(store, pkgId);
    if (view) return view;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

/** Highest version number of a variant in a production group. */
function newestOf(take: CatTake, vkey: string): number {
  return Math.max(0, ...take.entries.filter((e) => e.kind === "production" && vkeyOf(e) === vkey).map((e) => e.num ?? 0));
}

/** Mika withdraws a package: at once while nobody took it, else as a request to the queue. */
export async function withdraw(store: Store, pkgId: unknown): Promise<Outcome<{ state: HandoffState; changed: boolean }>> {
  if (typeof pkgId !== "string" || !HEX64.test(pkgId)) return refuse(400, "Ungültige Anfrage.");
  for (let i = 0; i < 3; i++) {
    const events = await readEvents(store, pkgId);
    const now = stateOf(events);
    if (now === "zurueckgezogen" || now === "rueckzug-angefragt") return { ok: true, value: { state: now, changed: false } };
    const target: HandoffState = now === "freigegeben" ? "zurueckgezogen" : "rueckzug-angefragt";
    const moved = await moveTo(store, pkgId, target, {}, now);
    // The queue may have taken it in between: then ask again, as a request.
    if (moved.ok || moved.status !== 409 || TERMINAL.has(stateOf(await readEvents(store, pkgId)))) return moved;
  }
  return refuse(409, "Bitte noch einmal versuchen.");
}

// ── Delivery receipts ────────────────────────────────────────────────────

const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const RESULT_ROLES = ["hoermix", "mix", "master", "info"] as const;
const OUTCOMES = ["umgesetzt", "teilweise", "nicht umgesetzt"] as const;

/** A clean copy of a result manifest (known fields only), or why not. */
export function cleanManifest(raw: unknown): ResultManifest | string {
  const m = raw as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || Array.isArray(m) || m.v !== 1) return "Manifest ungültig.";
  if (m.musikalischAbgenommen !== false) return "„musikalischAbgenommen“ setzt nur Mika im Portal.";
  if (!(m.pkgId === null || (typeof m.pkgId === "string" && HEX64.test(m.pkgId)))) return "pkgId ungültig.";
  if (!isOpaqueId(m.entryId)) return "entryId ungültig.";
  if (!str(m.song, 200) || !(typeof m.datum === "string" && DAY_RE.test(m.datum))) return "Song oder Datum ungültig.";
  if (!(m.variante === null || str(m.variante, 60))) return "Variante ungültig.";
  if (!(Number.isInteger(m.version) && (m.version as number) >= 1 && (m.version as number) <= 999)) return "Version ungültig.";
  if (m.typ !== "mix" && m.typ !== "master") return "Typ ungültig.";
  if (!Array.isArray(m.dateien) || m.dateien.length < 1 || m.dateien.length > 8) return "Dateiliste ungültig.";
  const dateien: ResultFile[] = [];
  for (const d of m.dateien as Record<string, unknown>[]) {
    if (!d || !(RESULT_ROLES as readonly unknown[]).includes(d.rolle) || !str(d.name, 200) || !Number.isSafeInteger(d.bytes) || (d.bytes as number) <= 0) return "Dateiliste ungültig.";
    if (typeof d.sha256 !== "string" || !HEX64.test(d.sha256)) return "Dateiliste ungültig.";
    if (/[\\/]/.test(d.name) || d.name !== d.name.trim()) return "Dateiname ungültig.";
    dateien.push({ rolle: d.rolle as ResultFile["rolle"], name: d.name.normalize("NFC"), bytes: d.bytes as number, sha256: d.sha256 });
  }
  const hex = (v: unknown) => v === null || (typeof v === "string" && HEX64.test(v));
  if (!hex(m.ausgangsHoermixSha256)) return "ausgangsHoermixSha256 ungültig.";
  // A decimal comes as text ("12.5"); a JSON number is taken as well.
  const zero = m.nullpunktSessionS;
  const zeroOk =
    zero === null ||
    (typeof zero === "string" && /^-?\d{1,7}(?:\.\d{1,3})?$/.test(zero)) ||
    (typeof zero === "number" && Number.isFinite(zero) && Math.abs(zero) < 1e7);
  if (!zeroOk) return "nullpunktSessionS ungültig.";
  const s = m.session as Record<string, unknown> | null;
  if (!(s === null || (s && typeof s === "object" && str(s.pfad, 400) && typeof s.sha256 === "string" && HEX64.test(s.sha256)))) return "Session ungültig.";
  if (!Array.isArray(m.notes) || m.notes.length > MAX_NOTES) return "Notizliste ungültig.";
  const notes: ResultManifest["notes"] = [];
  for (const n of m.notes as Record<string, unknown>[]) {
    if (!n || !str(n.id, 40) || !(OUTCOMES as readonly unknown[]).includes(n.ergebnis) || !(n.text === "" || str(n.text, 2000))) return "Notizliste ungültig.";
    notes.push({ id: n.id, ergebnis: n.ergebnis as ResultManifest["notes"][number]["ergebnis"], text: (n.text as string).normalize("NFC") });
  }
  if (!Array.isArray(m.pruefung) || m.pruefung.length > 20) return "Prüfliste ungültig.";
  const pruefung: ResultManifest["pruefung"] = [];
  for (const p of m.pruefung as Record<string, unknown>[]) {
    if (!p || !str(p.art, 80) || !str(p.modell, 80) || !str(p.datum, 40) || !str(p.ergebnis, 400)) return "Prüfliste ungültig.";
    pruefung.push({ art: p.art, modell: p.modell, datum: p.datum, ergebnis: p.ergebnis });
  }
  if (!str(m.erstelltAt, 40)) return "erstelltAt ungültig.";
  return {
    v: 1,
    pkgId: m.pkgId as string | null,
    entryId: m.entryId,
    song: m.song.normalize("NFC"),
    datum: m.datum,
    variante: m.variante === null ? null : (m.variante as string).normalize("NFC"),
    version: m.version as number,
    typ: m.typ,
    dateien,
    ausgangsHoermixSha256: m.ausgangsHoermixSha256 as string | null,
    nullpunktSessionS: zero === null ? null : decimal(Number(zero)),
    session: s ? { pfad: (s.pfad as string).normalize("NFC"), sha256: s.sha256 as string } : null,
    notes,
    pruefung,
    musikalischAbgenommen: false,
    erstelltAt: m.erstelltAt,
  };
}

/** Do the manifest's files form one complete version of its type? */
function filesProblem(m: ResultManifest): string | null {
  const of = (rolle: ResultFile["rolle"]) => m.dateien.filter((d) => d.rolle === rolle);
  const [hoermix, mix, master, info] = [of("hoermix"), of("mix"), of("master"), of("info")];
  const wav = m.typ === "mix" ? mix : master;
  if (hoermix.length !== 1 || info.length !== 1 || wav.length !== 1 || (m.typ === "mix" ? master : mix).length) return "Dateien unvollständig.";
  const listen = namedParts(hoermix[0].name);
  const full = namedParts(wav[0].name);
  if (!listen || !/^h(?:ö|oe)r(?:mix|kopie)$/iu.test(listen.word) || listen.ext !== "mp3") return "Hörmix-Name passt nicht zum Schema.";
  const word = m.typ === "mix" ? /^(?:mix|premaster)$/i : /^master$/i;
  if (!full || !word.test(full.word) || full.ext !== "wav") return "WAV-Name passt nicht zum Schema.";
  const vkey = variantKey(m.variante ?? "");
  for (const p of [listen, full]) {
    if (p.num !== m.version || variantKey(p.variant) !== vkey) return "Version oder Variante passt nicht zu den Dateinamen.";
  }
  if (listen.title.normalize("NFC") !== full.title.normalize("NFC")) return "Titel der Dateien passen nicht zusammen.";
  if (info[0].name !== `V${m.version}-Info.txt`) return "Info-Datei passt nicht zur Version.";
  return null;
}

/**
 * Store a delivery receipt from the queue. The target group comes from the
 * entry the manifest names (the version the package was made for, or for a
 * delivery without package the version it follows). A stored receipt never
 * changes; the same receipt again is fine. `changed`: this call made the
 * delivery count (stored the receipt, or moved its package to "geliefert").
 */
export async function acceptResult(
  store: Store,
  raw: unknown,
  now = Date.now(),
): Promise<Outcome<{ stored: boolean; state: HandoffState | null; changed: boolean }>> {
  const m = cleanManifest(raw);
  if (typeof m === "string") return refuse(400, m);
  const files = filesProblem(m);
  if (files) return refuse(422, files);
  const catalog = await loadCatalog(store, 0);
  const loc = catalog ? findEntry(catalog, m.entryId) : null;
  if (!loc || loc.take.kind !== "production" || loc.entry.kind !== "production" || loc.entry.num === null) return refuse(404, "Fassung nicht gefunden.");
  const parts = groupParts(loc.take.src);
  if (!parts || parts.day !== m.datum) return refuse(422, "Datum passt nicht zur Aufnahme dieser Fassung.");
  if (variantKey(m.variante ?? "") !== vkeyOf(loc.entry)) return refuse(422, "Variante passt nicht zu dieser Fassung.");
  if (m.version <= loc.entry.num) return refuse(422, "Die Version muss neuer sein als die Ausgangsfassung.");
  const hoermix = m.dateien.find((d) => d.rolle === "hoermix")!;
  const rkey = receiptKey(loc.take.src, hoermix.name);
  const key = `hf/res/${rkey}.json`;
  const digest = sha256(canonical(m));
  const stored: StoredReceipt = { v: 1, manifest: m, group: loc.take.src, at: now };
  const sameAs = async () => {
    const prev = await getJSON<StoredReceipt>(store, key);
    return !!prev && canonical(prev.manifest) === canonical(m);
  };

  if (m.pkgId) {
    const record = await readRecord(store, m.pkgId);
    if (!record) return refuse(404, "Paket nicht gefunden.");
    if (record.pkg.entryId !== m.entryId) return refuse(422, "Paket gehört zu einer anderen Fassung.");
    if (m.ausgangsHoermixSha256 !== record.pkg.ausgangsHoermix.sha256) return refuse(422, "Ausgangsfassung passt nicht zum Paket.");
    const state = stateOf(await readEvents(store, m.pkgId));
    // After a withdrawal request a result still counts; after a confirmed withdrawal none comes.
    if (state !== "abgeholt" && state !== "in-arbeit" && state !== "rueckzug-angefragt" && state !== "geliefert") return refuse(409, `Paket ist ${STATE_NAME[state]}: keine Lieferung mehr.`);
  }
  // A version that exists already (with master, or delivered before) is not delivered again.
  if (loc.take.entries.some((e) => e.kind === "production" && e.num === m.version && vkeyOf(e) === vkeyOf(loc.entry)) && !(await sameAs())) {
    return refuse(409, "Diese Fassung gibt es schon.");
  }

  // One package, one delivery: the first result reserves it (create-only);
  // only exactly that result again passes, also in parallel calls.
  let reserved = false;
  if (m.pkgId) {
    reserved = await putJSON(store, dlvKey(m.pkgId), { v: 1, receipt: rkey, version: m.version, digest, at: now } satisfies Delivery, { ifAbsent: true });
    if (!reserved) {
      const dlv = await getJSON<Delivery>(store, dlvKey(m.pkgId));
      if (!dlv || dlv.receipt !== rkey || dlv.version !== m.version || dlv.digest !== digest) return refuse(409, "Dieses Paket ist schon geliefert.");
    }
  }
  const created = await putJSON(store, key, stored, { ifAbsent: true });
  if (!created && !(await sameAs())) {
    if (reserved && m.pkgId) await store.del([dlvKey(m.pkgId)]).catch(() => undefined);
    return refuse(409, "Für diese Datei liegt schon ein anderer Nachweis vor.");
  }
  if (!m.pkgId) return { ok: true, value: { stored: created, state: null, changed: created } };
  const moved = await moveTo(store, m.pkgId, "geliefert", { version: m.version });
  if (!moved.ok) {
    // Withdrawn in between: this delivery does not count. Its receipt and
    // reservation are this very result's (the reservation names both), so
    // both go, also when an earlier attempt of it stored them; the import
    // would not take the receipt anyway (deliveredWith).
    await store.del([key, dlvKey(m.pkgId)]).catch(() => undefined);
    return moved;
  }
  return { ok: true, value: { stored: created, state: moved.value.state, changed: moved.value.changed } };
}

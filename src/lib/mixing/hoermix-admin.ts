import { randomBytes } from "node:crypto";

import { assertPrivate, type AudioStore } from "./audio-store.ts";
import {
  HM_LOCK_PREFIX,
  HM_MANIFEST_KEY,
  HM_MAX_BYTES,
  HM_OK_PREFIX,
  HM_TICKET_PREFIX,
  HM_USED_PREFIX,
  importHoermix,
  LIST_INVALID,
  lockGen,
  lockKey,
  mergeManifest,
  okKey,
  parseManifest,
  parseOkName,
  parseTicketId,
  readManifest,
  readVerified,
  SHA_RE,
  ticketKey,
  usedKey,
  type HoermixManifest,
} from "./hoermix.ts";
import { getJSON, putJSON, type Store } from "./store.ts";
import type { Catalog } from "./types.ts";

// The admin's Hörmix actions (route: /api/mixing/admin/hoermix), apart from
// the HTTP layer so they can be tested with stand-in stores. See the route for
// the list of actions.
//
// Upload: "ticket" stores a ticket record (file, size, expiry) under a fresh
// upload id and hands out an upload target for that id's staging object
// only. "verify" with the ticket first creates the ticket's check marker
// (create-only: one check per ticket, also for requests at the same time),
// hashes the staged object in full, and moves it to the file's own place
// only when it is the announced file; then the staging object and the record
// are deleted either way. No upload can ever write a file's own place.
// Staging objects without a live ticket are swept on the next ticket.
//
// Publish ("manifest") holds the list lock while it checks the given files
// (checked by the server and in their place), reads, merges and writes the
// list. Everything that deletes a check or a file ("remove", a void check)
// holds the same lock, so nothing a publish relies on goes meanwhile.

export type AdminBody = { action?: unknown; sha256?: unknown; size?: unknown; ticket?: unknown; manifest?: unknown; mode?: unknown; usage?: unknown };
export type AdminResult = { status: number; body: Record<string, unknown> };
export type AdminDeps = {
  store: Store;
  audio: AudioStore;
  /** The saved catalog (as the next "Einlesen" sees it as last time's). */
  loadCatalog: () => Promise<Catalog | null>;
  /** The id key of this installation, or null when it is not set up. */
  idKey: () => Promise<string | null>;
  /** Public values only: the tool checks that the bucket cannot be read with them. */
  probe?: Record<string, string>;
  now?: () => number;
  signal?: AbortSignal;
};

type TicketDoc = { sha256: string; size: number; exp: number };

export const TICKET_MS = 2 * 60 * 60 * 1000;
/** A staging object without a live ticket is left this long (a running check may still read it). */
export const STALE_MS = 10 * 60 * 1000;
/** A check starts only with this much of its ticket left (longer than any request runs). */
export const CHECK_MS = 10 * 60 * 1000;
/** A list lock this old is left from a request that died. */
export const LOCK_MS = 2 * 60 * 1000;
/** A list lock generation this old is deleted by a later holder (no request still acts on it). */
export const OLD_LOCK_MS = 60 * 60 * 1000;

const ok = (body: Record<string, unknown> = {}): AdminResult => ({ status: 200, body: { ok: true, ...body } });
const refuse = (reason: "ticket" | "missing" | "size" | "hash"): AdminResult => ({ status: 422, body: { ok: false, reason } });
const bad = (error: string, status = 400): AdminResult => ({ status, body: { ok: false, error } });

export async function hoermixAdmin(body: AdminBody, d: AdminDeps): Promise<AdminResult> {
  const { store, audio } = d;
  const now = d.now ?? Date.now;
  const sha = typeof body.sha256 === "string" && SHA_RE.test(body.sha256) ? body.sha256 : null;
  const size = typeof body.size === "number" && Number.isSafeInteger(body.size) && body.size > 0 && body.size <= HM_MAX_BYTES ? body.size : null;
  const okNames = async (of: string) =>
    (await store.list(HM_OK_PREFIX)).filter((e) => !e.dir && parseOkName(e.name)?.sha === of).map((e) => `${HM_OK_PREFIX}/${e.name}`);

  // What may run whatever state the bucket is in: reading the state, setting
  // the bucket up (never changes an existing one), deleting a file.
  switch (body.action) {
    case "status": {
      const [verified, bucket] = await Promise.all([readVerified(store), audio.privacy()]);
      let manifest: { at: number; sets: number } | null = null;
      let problem: string | null = null;
      try {
        const m = await readManifest(store);
        manifest = m ? { at: m.at, sets: m.sets.length } : null;
      } catch (error) {
        if (!(error instanceof Error && error.message === LIST_INVALID)) throw error;
        problem = "Hörmix-Liste ungültig – Einlesen bricht ab und der letzte Stand bleibt, bis sie ersetzt ist.";
      }
      return ok({
        store: audio.kind,
        bucket,
        verified: verified.size,
        manifest,
        problem,
        ...(d.probe ? { probe: d.probe } : {}),
        ...(body.usage === true ? { usage: await audio.usage() } : {}),
      });
    }
    case "prepare":
      return ok({ bucket: await audio.ensure() });
    case "remove": {
      if (!sha) return bad("sha256 ungültig.");
      // Under the list lock: never while a publish relies on this file's check.
      return await locked(d, async () => {
        const oks = await okNames(sha);
        if (oks.length) await store.del(oks);
        await audio.remove(sha);
        return ok();
      });
    }
    case "ticket":
      if (!sha || !size) return bad("sha256 oder Größe ungültig.");
      // Sets the bucket up if needed; refuses a public one.
      await audio.ensure();
      break;
    case "verify":
    case "verified":
    case "plan":
    case "manifest":
      await assertPrivate(audio);
      break;
    default:
      return bad("Unbekannte Aktion.");
  }

  switch (body.action) {
    case "verified": {
      const verified = await readVerified(store);
      return ok({ files: [...verified].map(([sha256, v]) => ({ sha256, size: v.size, at: v.at })) });
    }
    case "ticket": {
      const [stored, oks] = await Promise.all([audio.stat(sha!), okNames(sha!)]);
      const verified = oks.some((k) => parseOkName(k.slice(HM_OK_PREFIX.length + 1))?.size === size);
      if (stored && verified && stored.size === size) return ok({ state: "verified" });
      // A check without its object (or of another size) is void. Deleted
      // under the list lock, as every check and file (see "remove").
      if (oks.length) {
        const gone = await locked(d, async () => {
          await store.del(oks);
          return ok();
        });
        if (gone.status !== 200) return gone;
      }
      if (stored) return ok({ state: "uploaded" });
      await sweep(d, now());
      const tid = randomBytes(16).toString("hex");
      const exp = now() + TICKET_MS;
      const id = `${tid}-${exp}`;
      // The record first: a sweep never takes the staging object of a live ticket.
      await putJSON(store, ticketKey(id), { sha256: sha!, size: size!, exp } satisfies TicketDoc, { ifAbsent: true });
      return ok({ state: "upload", ticket: id, target: await audio.uploadTarget(tid, size!) });
    }
    case "verify": {
      if (!sha || !size) return bad("sha256 oder Größe ungültig.");
      if (body.ticket !== undefined) {
        const t = parseTicketId(body.ticket);
        if (!t) return bad("Ticket ungültig.");
        // Exactly one check per ticket: the request that creates this marker
        // (create-only, so of two at the same time only one gets it). It stays
        // until the ticket has expired; a later check of the ticket is refused.
        if (!(await putJSON(store, usedKey(t.id), { at: now() }, { ifAbsent: true }))) return refuse("ticket");
        const key = ticketKey(t.id);
        const doc = await getJSON<TicketDoc>(store, key);
        if (!doc) return refuse("ticket");
        try {
          // Enough time left that the ticket (and with it the upload URL and
          // the sweep's respect for the staging object) outlasts this check.
          if (doc.sha256 !== sha || doc.size !== size || doc.exp !== t.exp || t.exp - now() < CHECK_MS) return refuse("ticket");
          // Nothing else can change the staging object until the finally below:
          // an upload cannot overwrite it, the sweep leaves it while the record
          // lives, and no other check of this ticket runs.
          const got = await audio.digestStaged(t.tid, d.signal);
          if (!got) return refuse("missing");
          if (got.size !== size || got.sha256 !== sha) return refuse(got.size !== size ? "size" : "hash");
          await audio.adopt(t.tid, sha);
          const moved = await audio.stat(sha);
          if (!moved || moved.size !== size) return refuse("missing");
        } finally {
          // The staging object first, then the record: while the record lives,
          // no sweep takes the object away from this check.
          await audio.dropStaged([t.tid]).catch(() => undefined);
          await store.del([key]).catch(() => undefined);
        }
      } else {
        // A file already in its place whose check did not finish ("uploaded").
        const got = await audio.digest(sha, d.signal);
        if (!got || got.sha256 !== sha) {
          // Missing or not this file: neither it nor a check of it may stay
          // (deleted under the list lock, as in "remove").
          const gone = await locked(d, async () => {
            const oks = await okNames(sha);
            if (oks.length) await store.del(oks);
            if (got) await audio.remove(sha);
            return ok();
          });
          return gone.status !== 200 ? gone : refuse(got ? "hash" : "missing");
        }
        if (got.size !== size) return refuse("size");
      }
      const old = await okNames(sha);
      const at = now();
      await putJSON(store, okKey(sha, size, at), { sha256: sha, size, at });
      if (old.length) await store.del(old);
      return ok({ at });
    }
    case "plan":
    case "manifest": {
      const parsed = parseManifest(body.manifest, now());
      if ("error" in parsed) return bad(`Hörmix-Liste: ${parsed.error}.`);
      if (body.action === "plan") return await listAction(d, parsed.manifest, body.mode === "replace", false);
      // One publish at a time (two could read the same list and the second
      // write would drop the first one's sets), and no check or file is
      // deleted meanwhile: everything that deletes one holds the same lock.
      return await locked(d, async () => {
        // Saved only with every given file checked by the server and in its
        // place: an unchecked file would make its set (and a version that was
        // there before) disappear at the next "Einlesen".
        const given = parsed.manifest.sets.flatMap((s) => s.variants);
        const verified = await readVerified(store);
        const stored = await Promise.all(given.map((v) => audio.stat(v.sha256)));
        const unchecked = given.filter((v, i) => verified.get(v.sha256)?.size !== v.size || stored[i]?.size !== v.size).length;
        if (unchecked) return { status: 409, body: { ok: false, error: `${unchecked} Datei(en) nicht geprüft – erst hochladen und prüfen lassen. Nichts gespeichert.`, unchecked } };
        return await listAction(d, parsed.manifest, body.mode === "replace", true);
      });
    }
  }
  return bad("Unbekannte Aktion.");
}

/** Plan or publish (save) the given sets: merged into the stored list, or replacing it. */
async function listAction(d: AdminDeps, given: HoermixManifest, replace: boolean, save: boolean): Promise<AdminResult> {
  const { store } = d;
  const now = d.now ?? Date.now;
  let manifest: HoermixManifest = given;
  if (!replace) {
    // Only the given sets change; every other stored set stays.
    let stored: HoermixManifest | null;
    try {
      stored = await readManifest(store);
    } catch (error) {
      if (!(error instanceof Error && error.message === LIST_INVALID)) throw error;
      return bad("Die gespeicherte Hörmix-Liste ist ungültig. Nur vollständig ersetzen (--replace).", 409);
    }
    if (stored) {
      const merged = mergeManifest(stored, manifest, now());
      if ("error" in merged) return bad(`Hörmix-Liste: ${merged.error}.`);
      manifest = merged.manifest;
    }
  }
  const [verified, prev, idKey] = await Promise.all([readVerified(store), d.loadCatalog(), d.idKey()]);
  if (!idKey) return bad("Nicht eingerichtet.", 503);
  const copy: Catalog = prev
    ? (JSON.parse(JSON.stringify(prev)) as Catalog)
    : { v: 1, importedAt: 0, complete: false, warnings: [], indexName: null, indexStand: null, songs: [] };
  copy.warnings = [];
  // The same ids as the next "Einlesen" (the stored catalog is also last time's).
  const placements = importHoermix(manifest, verified, idKey, copy, prev);
  if (save) await putJSON(store, HM_MANIFEST_KEY, manifest);
  return ok({ saved: save, sets: manifest.sets.length, placements, warnings: copy.warnings, catalog: !!prev });
}

type LockDoc = { owner: string; at: number; done?: boolean };

const BUSY = "Eine andere Veröffentlichung oder Löschung läuft gerade. Gleich noch einmal.";

/** fn while holding the list lock; 409 when another request holds it. */
async function locked(d: AdminDeps, fn: () => Promise<AdminResult>): Promise<AdminResult> {
  const held = await listLock(d);
  if (!held) return bad(BUSY, 409);
  try {
    return await fn();
  } finally {
    await held.release();
  }
}

/** The lock generations in the store, lowest first. */
async function lockGens(store: Store) {
  const gens: number[] = [];
  for (const e of await store.list(HM_LOCK_PREFIX)) {
    const n = e.dir ? null : lockGen(e.name);
    if (n !== null) gens.push(n);
  }
  return gens.sort((x, y) => x - y);
}

function parseLock(raw: Uint8Array): Partial<LockDoc> | null {
  try {
    const v = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    return v && typeof v === "object" ? (v as Partial<LockDoc>) : null;
  } catch {
    return null;
  }
}

/**
 * The list lock, held by a publish and by everything that deletes a check or
 * a file. One generation per holder, "hoermix/lk/<n>.json" (create-only): a
 * request reads the highest generation and creates the next one only when
 * that one is released ("done"), left from a request that died (older than
 * LOCK_MS; the route ends every request after 60 s) or not readable. Of all
 * requests that read the same generation, only the one that creates the next
 * holds the lock. A released generation stays (marked done), so the numbers
 * only grow and none is ever created twice; a later holder deletes
 * generations below its own an hour on, when no request still acts on them.
 * Nothing deletes a lock another request may hold, and a request that died
 * blocks the next for LOCK_MS only, however often it happens.
 */
async function listLock(d: AdminDeps): Promise<{ release: () => Promise<void> } | null> {
  const now = d.now ?? Date.now;
  const owner = randomBytes(12).toString("hex");
  for (let tries = 0; tries < 3; tries++) {
    const gens = await lockGens(d.store);
    const top = gens.length ? gens[gens.length - 1] : -1;
    if (top >= 0) {
      const raw = await d.store.get(lockKey(top));
      // Deleted meanwhile (only an old one is, by the holder of a newer one): look again.
      if (!raw) continue;
      const cur = parseLock(raw);
      if (cur && !cur.done && typeof cur.at === "number" && now() - cur.at <= LOCK_MS) return null;
    }
    const gen = top + 1;
    const doc: LockDoc = { owner, at: now() };
    if (!(await putJSON(d.store, lockKey(gen), doc, { ifAbsent: true }))) return null;
    await dropOldLocks(d.store, gens, doc.at).catch(() => undefined);
    return {
      async release() {
        // Only its own generation, which no one else writes.
        await putJSON(d.store, lockKey(gen), { ...doc, done: true } satisfies LockDoc).catch(() => undefined);
      },
    };
  }
  return null;
}

/**
 * Deletes lock generations (all below the caller's own) created more than
 * OLD_LOCK_MS ago. Generations are created in order (each by a request that
 * read the one before), so below an old one all are old, readable or not.
 */
async function dropOldLocks(store: Store, below: number[], at: number) {
  let upto = -1;
  for (const n of below.slice(0, 50)) {
    const cur = await getJSON<Partial<LockDoc>>(store, lockKey(n));
    if (typeof cur?.at !== "number") continue;
    if (at - cur.at > OLD_LOCK_MS) upto = n;
    else break;
  }
  const old = below.filter((n) => n <= upto);
  if (old.length) await store.del(old.map(lockKey));
}

/** Expired ticket records and check markers, and staging objects without a live ticket. */
async function sweep(d: AdminDeps, at: number) {
  const live = new Set<string>();
  const dead: string[] = [];
  for (const e of await d.store.list(HM_TICKET_PREFIX)) {
    if (e.dir) continue;
    const t = e.name.endsWith(".json") ? parseTicketId(e.name.slice(0, -5)) : null;
    if (t && t.exp >= at) live.add(t.tid);
    else dead.push(`${HM_TICKET_PREFIX}/${e.name}`);
  }
  // A marker goes only once its ticket has expired: until then it keeps a
  // second check of that ticket out.
  for (const e of await d.store.list(HM_USED_PREFIX)) {
    if (e.dir) continue;
    const t = e.name.endsWith(".json") ? parseTicketId(e.name.slice(0, -5)) : null;
    if (!t || t.exp < at) dead.push(`${HM_USED_PREFIX}/${e.name}`);
  }
  if (dead.length) await d.store.del(dead);
  const stale = (await d.audio.listStaged()).filter((s) => !live.has(s.tid) && at - s.at > STALE_MS).map((s) => s.tid);
  if (stale.length) await d.audio.dropStaged(stale);
}

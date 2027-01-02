import { randomBytes } from "node:crypto";

import { assertPrivate, type AudioStore } from "./audio-store.ts";
import {
  HM_MANIFEST_KEY,
  HM_MAX_BYTES,
  HM_OK_PREFIX,
  HM_TICKET_PREFIX,
  importHoermix,
  LIST_INVALID,
  mergeManifest,
  okKey,
  parseManifest,
  parseOkName,
  parseTicketId,
  readManifest,
  readVerified,
  SHA_RE,
  ticketKey,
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
// only. "verify" with the ticket consumes the record first, hashes the staged
// object in full, and moves it to the file's own place only when it is the
// announced file; the staging object is deleted either way. A ticket is
// therefore checked once, and no upload can ever write a file's own place.
// Staging objects without a live ticket are swept on the next ticket.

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
      const oks = await okNames(sha);
      if (oks.length) await store.del(oks);
      await audio.remove(sha);
      return ok();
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
      // A check without its object (or of another size) is void.
      if (oks.length) await store.del(oks);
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
        const key = ticketKey(t.id);
        const doc = await getJSON<TicketDoc>(store, key);
        if (!doc) return refuse("ticket");
        // Used up now, whatever comes next: a staged upload is checked once.
        await store.del([key]);
        try {
          if (doc.sha256 !== sha || doc.size !== size || doc.exp !== t.exp || t.exp < now()) return refuse("ticket");
          const got = await audio.digestStaged(t.tid, d.signal);
          if (!got) return refuse("missing");
          if (got.size !== size || got.sha256 !== sha) return refuse(got.size !== size ? "size" : "hash");
          await audio.adopt(t.tid, sha);
        } finally {
          await audio.dropStaged([t.tid]).catch(() => undefined);
        }
      } else {
        // A file already in its place whose check did not finish ("uploaded").
        const got = await audio.digest(sha, d.signal);
        if (!got || got.sha256 !== sha) {
          // Missing or not this file: neither it nor a check of it may stay.
          const oks = await okNames(sha);
          if (oks.length) await store.del(oks);
          if (got) await audio.remove(sha);
          return refuse(got ? "hash" : "missing");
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
      let manifest: HoermixManifest = parsed.manifest;
      if (body.mode !== "replace") {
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
      if (body.action === "manifest") await putJSON(store, HM_MANIFEST_KEY, manifest);
      return ok({ saved: body.action === "manifest", sets: manifest.sets.length, placements, warnings: copy.warnings, catalog: !!prev });
    }
  }
  return bad("Unbekannte Aktion.");
}

/** Expired ticket records, and staging objects without a live ticket. */
async function sweep(d: AdminDeps, at: number) {
  const live = new Set<string>();
  const dead: string[] = [];
  for (const e of await d.store.list(HM_TICKET_PREFIX)) {
    if (e.dir) continue;
    const t = e.name.endsWith(".json") ? parseTicketId(e.name.slice(0, -5)) : null;
    if (t && t.exp >= at) live.add(t.tid);
    else dead.push(`${HM_TICKET_PREFIX}/${e.name}`);
  }
  if (dead.length) await d.store.del(dead);
  const stale = (await d.audio.listStaged()).filter((s) => !live.has(s.tid) && at - s.at > STALE_MS).map((s) => s.tid);
  if (stale.length) await d.audio.dropStaged(stale);
}

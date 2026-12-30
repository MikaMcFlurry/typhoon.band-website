import { hashPassword, nameKey, passwordProblem, sha256, token, verifyPassword } from "./crypto.ts";
import { delTree, getJSON, putJSON, type Store } from "./store.ts";
import type { AccessConfig, Role, Session, SourceConfig } from "./types.ts";

// Server-side roles and sessions for /mixing.
// - admin: Mika's own password.
// - band: one shared, separate band password plus a self-declared short name
//   (no proof of identity; the name only labels feedback).
// Sessions live server side (store key = sha256 of the cookie token), so a
// logout, a band-password change or "end all band sessions" takes effect on
// the next request. Each session also carries a tag of the password hash it
// was created with: a password change invalidates every older session even if
// a login raced with the change. No role can be raised through any request
// field.

export const ACCESS_KEY = "config/access.json";
export const SOURCE_KEY = "config/source.json";
const SESSION_TTL: Record<Role, number> = { admin: 14 * 864e5, band: 30 * 864e5 };
const ROLE_PREFIX: Record<Role, string> = { admin: "a", band: "b" };
const PREFIX_ROLE: Record<string, Role> = { a: "admin", b: "band" };
/** Active band sessions at most (one shared password, a handful of people). */
export const BAND_SESSION_CAP = 200;

export const COOKIE_SECURE = "__Host-tymix";
export const COOKIE_LOCAL = "tymix";

export async function readAccess(store: Store) {
  return getJSON<AccessConfig>(store, ACCESS_KEY);
}

export async function readSourceConfig(store: Store) {
  return getJSON<SourceConfig>(store, SOURCE_KEY);
}

/** One-time initialisation. Never overwrites an existing configuration. */
export async function initAccess(
  store: Store,
  input: { adminPassword: unknown; bandPassword: unknown; root: string },
): Promise<"ok" | "exists" | string> {
  const adminProblem = passwordProblem(input.adminPassword, "admin");
  if (adminProblem) return "Admin: " + adminProblem;
  const bandProblem = passwordProblem(input.bandPassword, "band");
  if (bandProblem) return "Band: " + bandProblem;
  if (input.adminPassword === input.bandPassword) return "Admin- und Band-Passwort müssen verschieden sein.";
  if (await readAccess(store)) return "exists";
  const now = Date.now();
  const config: AccessConfig = {
    v: 1,
    admin: await hashPassword(input.adminPassword as string),
    band: await hashPassword(input.bandPassword as string),
    idKey: token(32),
    createdAt: now,
    updatedAt: now,
  };
  // Source first: harmless on its own; access.json is the create-once lock.
  // A retry after a failed first attempt replaces an earlier source.
  await putJSON(store, SOURCE_KEY, { v: 1, root: input.root } satisfies SourceConfig);
  const created = await putJSON(store, ACCESS_KEY, config, { ifAbsent: true });
  return created ? "ok" : "exists";
}

export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 40) return null;
  if (!/^[\p{L}\p{M}\p{N} .'’-]+$/u.test(name)) return null;
  return name;
}

function sessionKey(role: Role, hash: string) {
  return `sess/${ROLE_PREFIX[role]}/${hash}.json`;
}

/** Tag of the password hash a session was created with. */
function pwTag(hash: string) {
  return sha256("pv:" + hash).slice(0, 16);
}

/**
 * Creates a session for the password that was just checked. `access` must be
 * the configuration checkPassword returned: if the password changed in the
 * meantime the new session is invalid from the start.
 */
export async function createSession(store: Store, role: Role, name: string, access: AccessConfig): Promise<{ cookie: string; session: Session }> {
  const raw = token(32);
  const hash = sha256(raw);
  const now = Date.now();
  const session: Session = { role, name, nameKey: nameKey(name), created: now, expires: now + SESSION_TTL[role], hash, pv: pwTag(access[role]) };
  await putJSON(store, sessionKey(role, hash), session, { ifAbsent: true });
  return { cookie: `${ROLE_PREFIX[role]}.${raw}`, session };
}

export function parseCookie(value: string | undefined | null): { role: Role; hash: string } | null {
  if (!value) return null;
  const m = /^([ab])\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return null;
  return { role: PREFIX_ROLE[m[1]], hash: sha256(m[2]) };
}

export async function readSession(store: Store, cookieValue: string | undefined | null): Promise<Session | null> {
  const parsed = parseCookie(cookieValue);
  if (!parsed) return null;
  const [session, access] = await Promise.all([getJSON<Session>(store, sessionKey(parsed.role, parsed.hash)), readAccess(store)]);
  if (!session || session.role !== parsed.role || session.hash !== parsed.hash) return null;
  if (!access || session.pv !== pwTag(access[parsed.role])) return null;
  if (!(session.expires > Date.now())) {
    await store.del([sessionKey(parsed.role, parsed.hash)]).catch(() => undefined);
    return null;
  }
  return session;
}

export async function endSession(store: Store, session: Session) {
  await store.del([sessionKey(session.role, session.hash)]);
}

export async function endAllSessions(store: Store, role: Role) {
  return delTree(store, `sess/${ROLE_PREFIX[role]}`, 0);
}

/** Reads many small files with bounded parallelism. */
async function readMany<T>(store: Store, keys: string[], limit = 16): Promise<(T | null)[]> {
  const out: (T | null)[] = new Array(keys.length).fill(null);
  for (let i = 0; i < keys.length; i += limit) {
    const part = await Promise.all(keys.slice(i, i + limit).map((k) => getJSON<T>(store, k).catch(() => null)));
    part.forEach((v, j) => (out[i + j] = v));
  }
  return out;
}

export async function listSessions(store: Store, role: Role) {
  const dir = `sess/${ROLE_PREFIX[role]}`;
  const [entries, access] = await Promise.all([store.list(dir), readAccess(store)]);
  const keys = entries.filter((x) => !x.dir).slice(0, BAND_SESSION_CAP + 50).map((e) => `${dir}/${e.name}`);
  const now = Date.now();
  const tag = access ? pwTag(access[role]) : null;
  const out: { name: string; created: number; expires: number }[] = [];
  for (const s of await readMany<Session>(store, keys)) {
    if (s && s.expires > now && s.pv === tag) out.push({ name: s.name, created: s.created, expires: s.expires });
  }
  return out.sort((a, b) => b.created - a.created);
}

/** The configuration if the password is right for the role, else null. */
export async function checkPassword(store: Store, role: Role, password: unknown): Promise<AccessConfig | null> {
  const access = await readAccess(store);
  const ok = await verifyPassword(typeof password === "string" ? password.slice(0, 200) : "", access?.[role]);
  return ok && access ? access : null;
}

/**
 * Room for one more session? Band sessions are capped, so one holder of the
 * band password cannot fill the store; expired or outdated ones are pruned
 * first. Admin sessions need the admin password and are not capped.
 */
export async function sessionRoom(store: Store, role: Role): Promise<boolean> {
  if (role !== "band") return true;
  const count = async () => (await store.list("sess/b")).filter((e) => !e.dir).length;
  if ((await count()) < BAND_SESSION_CAP) return true;
  await pruneSessions(store, "band");
  return (await count()) < BAND_SESSION_CAP;
}

export async function changePassword(store: Store, role: Role, password: unknown): Promise<string | null> {
  const problem = passwordProblem(password, role);
  if (problem) return problem;
  const access = await readAccess(store);
  if (!access) return "Nicht eingerichtet.";
  const other = role === "admin" ? access.band : access.admin;
  if (await verifyPassword(password as string, other)) return "Admin- und Band-Passwort müssen verschieden sein.";
  const next: AccessConfig = { ...access, [role]: await hashPassword(password as string), updatedAt: Date.now() };
  // The new hash alone invalidates every older session of the role (pwTag);
  // deleting the files afterwards is only cleanup.
  await putJSON(store, ACCESS_KEY, next);
  await endAllSessions(store, role);
  return null;
}

// ── Login rate limit ──────────────────────────────────────────────────────
// Password checks per client address (IPv6: per /64): at most LIMIT within
// WINDOW. Past GLOBAL_LIMIT failures overall each address gets a single try,
// which bounds a distributed attack without locking out real users (existing
// sessions keep working anyway). Every attempt writes
// a create-only marker *before* the password is checked, so parallel requests
// count too; a successful attempt removes its marker again.
const WINDOW = 15 * 60 * 1000;
const LIMIT = 10;
const GLOBAL_LIMIT = 200;
const memory = new Map<string, number[]>();

/** IPv4 as is; IPv6 reduced to its /64 network (one connection gets many addresses). */
export function ipPrefix(ip: string): string {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!raw.includes(":")) return raw;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (mapped) return mapped[1];
  const [head, tail] = raw.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

function ipKey(ip: string) {
  return sha256("ip:" + ipPrefix(ip)).slice(0, 32);
}

function remember(map: Map<string, number[]>, key: string, value: number) {
  if (map.size > 5000) map.clear();
  map.set(key, [...(map.get(key) ?? []), value]);
}

// Markers live in one folder per fixed window. A count covers the sliding
// window up to `now` and everything after it: the next folder too, because a
// parallel request (or another instance's clock) may already be there. Without
// it two requests on both sides of a window change could miss each other.
// `newest` reads only that many of the latest markers (names start with the
// 13-digit time, so name order is time order, and folders follow each other in
// time): enough to tell whether a cap is reached, however large the folder.
async function stamps(store: Store, dirOf: (win: number) => string, now: number, windowMs: number, newest?: number): Promise<number[]> {
  const w = Math.floor(now / windowMs);
  const out: number[] = [];
  for (const win of [w + 1, w, w - 1]) {
    for (const e of await store.list(dirOf(win), newest ? { newest } : undefined)) {
      const t = Number(e.name.split("-")[0]);
      if (!e.dir && Number.isFinite(t) && t > now - windowMs) out.push(t);
    }
    if (newest && out.length >= newest) break;
  }
  return out.sort((a, b) => a - b);
}

export type Attempt = {
  /** Seconds to wait; 0 means the password may be checked now. */
  wait: number;
  /** The check passed (or never happened): the attempt does not count. */
  release(): Promise<void>;
  /** The check failed: the attempt keeps counting. */
  fail(): Promise<void>;
};

const NO_ATTEMPT: Attempt = { wait: 0, release: async () => undefined, fail: async () => undefined };

/**
 * `global: false` skips the global failure cap; only for callers that already
 * hold an admin session (password change), so a flood of failed logins can
 * never stop Mika from changing a password.
 */
export async function startAttempt(store: Store, ip: string, now = Date.now(), opts: { global?: boolean } = {}): Promise<Attempt> {
  const key = ipKey(ip);
  const local = (memory.get(key) ?? []).filter((t) => t > now - WINDOW);
  memory.set(key, local);
  if (local.length >= LIMIT) return { ...NO_ATTEMPT, wait: Math.max(1, Math.ceil((local[local.length - LIMIT] + WINDOW - now) / 1000)) };
  const w = Math.floor(now / WINDOW);
  const marker = `rl/${w}/${key}/${now}-${token(6)}.json`;
  await putJSON(store, marker, {}, { ifAbsent: true });
  const drop = () => store.del([marker]).catch(() => undefined);
  const mine = await stamps(store, (win) => `rl/${win}/${key}`, now, WINDOW);
  if (mine.length > LIMIT) {
    await drop();
    const others = mine.slice(0, -1);
    return { ...NO_ATTEMPT, wait: Math.max(1, Math.ceil((others[others.length - LIMIT] + WINDOW - now) / 1000)) };
  }
  // Over the global cap an address may still try once, if it has no other
  // open or failed attempt in the window. A flood from many addresses then
  // cannot lock out the band or Mika, and each flooding address gets one
  // guess per window instead of LIMIT.
  // Every failure is recorded, so the cap holds as long as a flood goes on;
  // a login reads only the newest GLOBAL_LIMIT of them, so a flood from many
  // addresses does not make every login slower.
  const all = opts.global === false ? [] : await stamps(store, (win) => `rl/${win}/fail`, now, WINDOW, GLOBAL_LIMIT);
  if (all.length >= GLOBAL_LIMIT && mine.length > 1) {
    await drop();
    return { ...NO_ATTEMPT, wait: Math.max(60, Math.ceil((all[all.length - GLOBAL_LIMIT] + WINDOW - now) / 1000)) };
  }
  return {
    wait: 0,
    release: async () => {
      await drop();
    },
    fail: async () => {
      remember(memory, key, now);
      await putJSON(store, `rl/${w}/fail/${now}-${token(6)}.json`, {}, { ifAbsent: true });
    },
  };
}

/** For callers that run before the store exists (first setup). */
export async function startAttemptSafe(store: Store, ip: string): Promise<Attempt> {
  try {
    return await startAttempt(store, ip);
  } catch {
    return NO_ATTEMPT;
  }
}

// ── Feedback write limit ──────────────────────────────────────────────────
// At most `limit` feedback writes per scope (a session, or a client address)
// and minute, counted with create-only marker files so every server instance
// shares the count. Like the login limit, a write first leaves its marker and
// then counts; over the limit it removes its marker again. Parallel requests
// on several instances can then only be refused too often, never let through.
const WRITE_WINDOW = 60 * 1000;
export const WRITE_LIMIT = 30;
const writeMemory = new Map<string, number[]>();

export async function writeAllowed(store: Store, scope: string, now = Date.now(), limit = WRITE_LIMIT): Promise<boolean> {
  const key = sha256("w:" + scope).slice(0, 32);
  const local = (writeMemory.get(key) ?? []).filter((t) => t > now - WRITE_WINDOW);
  writeMemory.set(key, local);
  if (local.length >= limit) return false;
  const marker = `wl/${Math.floor(now / WRITE_WINDOW)}/${key}/${now}-${token(6)}.json`;
  await putJSON(store, marker, {}, { ifAbsent: true });
  const count = (await stamps(store, (win) => `wl/${win}/${key}`, now, WRITE_WINDOW)).length;
  if (count > limit) {
    await store.del([marker]).catch(() => undefined);
    return false;
  }
  remember(writeMemory, key, now);
  return true;
}

/** Feedback writes from this session and this client address. */
export async function feedbackWriteAllowed(store: Store, sessionHash: string, ip: string, now = Date.now()): Promise<boolean> {
  if (!(await writeAllowed(store, "s:" + sessionHash, now))) return false;
  return writeAllowed(store, "i:" + ipPrefix(ip), now, 90);
}

/** Delete expired sessions and sessions of an older password (bounded). */
export async function pruneSessions(store: Store, role: Role, now = Date.now(), max = 2000) {
  const dir = `sess/${ROLE_PREFIX[role]}`;
  const [entries, access] = await Promise.all([store.list(dir), readAccess(store)]);
  const keys = entries.filter((e) => !e.dir).slice(0, max).map((e) => `${dir}/${e.name}`);
  const tag = access ? pwTag(access[role]) : null;
  const sessions = await readMany<Session>(store, keys);
  const stale = keys.filter((_, i) => {
    const s = sessions[i];
    return !s || s.expires < now || s.pv !== tag;
  });
  for (let i = 0; i < stale.length; i += 500) await store.del(stale.slice(i, i + 500));
}

/** Remove old rate-limit markers and stale sessions. Bounded per run. */
// Marker cleanup gets a time budget, so a flood of markers can never push the
// admin sync past its time limit; what is left goes on the next run.
export async function housekeeping(store: Store, now = Date.now(), budgetMs = 20_000) {
  const until = Date.now() + budgetMs;
  const current = Math.floor(now / WINDOW);
  for (const e of await store.list("rl")) {
    if (e.dir && Number(e.name) < current - 4) await delTree(store, `rl/${e.name}`, 1, until);
  }
  const currentWrite = Math.floor(now / WRITE_WINDOW);
  for (const e of await store.list("wl")) {
    if (e.dir && Number(e.name) < currentWrite - 5) await delTree(store, `wl/${e.name}`, 1, until);
  }
  for (const role of ["admin", "band"] as Role[]) await pruneSessions(store, role, now);
}

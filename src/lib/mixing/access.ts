import { hashPassword, nameKey, passwordProblem, sha256, token, verifyPassword } from "./crypto.ts";
import { delTree, getJSON, putJSON, type Store } from "./store.ts";
import type { AccessConfig, Role, Session, SourceConfig } from "./types.ts";

// Server-side roles and sessions for /mixing.
// - admin: Mika's own password.
// - band: one shared, separate band password plus a self-declared short name
//   (no proof of identity; the name only labels feedback).
// Sessions live server side (store key = sha256 of the cookie token), so a
// logout, a band-password change or "end all band sessions" takes effect on
// the next request. No role can be raised through any request field.

export const ACCESS_KEY = "config/access.json";
export const SOURCE_KEY = "config/source.json";
const SESSION_TTL: Record<Role, number> = { admin: 14 * 864e5, band: 30 * 864e5 };
const ROLE_PREFIX: Record<Role, string> = { admin: "a", band: "b" };
const PREFIX_ROLE: Record<string, Role> = { a: "admin", b: "band" };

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
  if (!(await readSourceConfig(store))) await putJSON(store, SOURCE_KEY, { v: 1, root: input.root } satisfies SourceConfig);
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

export async function createSession(store: Store, role: Role, name: string): Promise<{ cookie: string; session: Session }> {
  const raw = token(32);
  const hash = sha256(raw);
  const now = Date.now();
  const session: Session = { role, name, nameKey: nameKey(name), created: now, expires: now + SESSION_TTL[role], hash };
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
  const session = await getJSON<Session>(store, sessionKey(parsed.role, parsed.hash));
  if (!session || session.role !== parsed.role || session.hash !== parsed.hash) return null;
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

export async function listSessions(store: Store, role: Role) {
  const entries = await store.list(`sess/${ROLE_PREFIX[role]}`);
  const out: { name: string; created: number; expires: number }[] = [];
  for (const e of entries.filter((x) => !x.dir).slice(0, 200)) {
    const s = await getJSON<Session>(store, `sess/${ROLE_PREFIX[role]}/${e.name}`);
    if (s && s.expires > Date.now()) out.push({ name: s.name, created: s.created, expires: s.expires });
  }
  return out.sort((a, b) => b.created - a.created);
}

export async function checkPassword(store: Store, role: Role, password: unknown): Promise<boolean> {
  const access = await readAccess(store);
  const ok = await verifyPassword(typeof password === "string" ? password.slice(0, 200) : "", access?.[role]);
  return ok && !!access;
}

export async function changePassword(store: Store, role: Role, password: unknown): Promise<string | null> {
  const problem = passwordProblem(password, role);
  if (problem) return problem;
  const access = await readAccess(store);
  if (!access) return "Nicht eingerichtet.";
  const other = role === "admin" ? access.band : access.admin;
  if (await verifyPassword(password as string, other)) return "Admin- und Band-Passwort müssen verschieden sein.";
  const next: AccessConfig = { ...access, [role]: await hashPassword(password as string), updatedAt: Date.now() };
  await putJSON(store, ACCESS_KEY, next);
  await endAllSessions(store, role);
  return null;
}

// ── Login rate limit ──────────────────────────────────────────────────────
// Failed logins per client IP: at most LIMIT within WINDOW. Each failure is
// a create-only marker file, so concurrent instances share the count.
const WINDOW = 15 * 60 * 1000;
const LIMIT = 10;
const memory = new Map<string, number[]>();

function ipKey(ip: string) {
  return sha256("ip:" + ip).slice(0, 32);
}

export async function loginBlocked(store: Store, ip: string, now = Date.now()): Promise<number> {
  const key = ipKey(ip);
  const local = (memory.get(key) ?? []).filter((t) => t > now - WINDOW);
  memory.set(key, local);
  if (local.length >= LIMIT) return Math.ceil((local[0] + WINDOW - now) / 1000);
  const w = Math.floor(now / WINDOW);
  const stamps: number[] = [];
  for (const win of [w - 1, w]) {
    for (const e of await store.list(`rl/${win}/${key}`)) {
      const t = Number(e.name.split("-")[0]);
      if (Number.isFinite(t) && t > now - WINDOW) stamps.push(t);
    }
  }
  stamps.sort((a, b) => a - b);
  if (stamps.length >= LIMIT) return Math.max(1, Math.ceil((stamps[stamps.length - LIMIT] + WINDOW - now) / 1000));
  return 0;
}

export async function recordFailure(store: Store, ip: string, now = Date.now()) {
  const key = ipKey(ip);
  memory.set(key, [...(memory.get(key) ?? []), now]);
  await putJSON(store, `rl/${Math.floor(now / WINDOW)}/${key}/${now}-${token(6)}.json`, {}, { ifAbsent: true });
}

/** Remove rate-limit markers and expired sessions older than a day. */
export async function housekeeping(store: Store, now = Date.now()) {
  const current = Math.floor(now / WINDOW);
  for (const e of await store.list("rl")) {
    if (e.dir && Number(e.name) < current - 4) await delTree(store, `rl/${e.name}`, 1);
  }
  for (const role of ["admin", "band"] as Role[]) {
    for (const e of await store.list(`sess/${ROLE_PREFIX[role]}`)) {
      const s = await getJSON<Session>(store, `sess/${ROLE_PREFIX[role]}/${e.name}`);
      if (!s || s.expires < now) await store.del([`sess/${ROLE_PREFIX[role]}/${e.name}`]);
    }
  }
}

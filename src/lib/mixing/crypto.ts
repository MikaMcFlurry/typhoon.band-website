import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Password hashing (scrypt), opaque ids and tokens for the mix review area.
// No secret value is ever logged or returned to a client.

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 } as const;
const MAXMEM = 96 * 1024 * 1024;

function scryptAsync(password: string, salt: Buffer, N: number, r: number, p: number, keylen: number) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, keylen, { N, r, p, maxmem: MAXMEM }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

// A dummy hash keeps the timing of unknown/unset roles close to a real check.
const DUMMY = "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = (stored || DUMMY).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const N = Number(n), R = Number(r), P = Number(p);
  if (![N, R, P].every(Number.isSafeInteger) || N > 1 << 17 || R > 16 || P > 4) return false;
  const expected = Buffer.from(keyB64, "base64url");
  if (expected.length < 16 || expected.length > 64) return false;
  let key: Buffer;
  try {
    key = await scryptAsync(password, Buffer.from(saltB64, "base64url"), N, R, P, expected.length);
  } catch {
    return false;
  }
  return timingSafeEqual(key, expected) && Boolean(stored);
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function token(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Opaque, stable id for a source object. Never reversible by a client. */
export function opaqueId(idKey: string, kind: string, src: string): string {
  return createHmac("sha256", Buffer.from(idKey, "base64url"))
    .update(kind + ":" + src)
    .digest("base64url")
    .slice(0, 22)
    .replace(/[-_]/g, (c) => (c === "-" ? "x" : "y"));
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{22}$/.test(value);
}

/** Normalised reviewer key for a self-declared name (no identity proof). */
export function nameKey(name: string): string {
  return sha256("name:" + name.normalize("NFKC").toLocaleLowerCase("de").replace(/\s+/g, " ").trim()).slice(0, 24);
}

/** Minimal strength rule for passwords set through the admin UI or setup. */
export function passwordProblem(password: unknown, role: "admin" | "band"): string | null {
  if (typeof password !== "string") return "Passwort fehlt.";
  const min = role === "admin" ? 20 : 16;
  if (password.length < min) return `Mindestens ${min} Zeichen.`;
  if (password.length > 200) return "Höchstens 200 Zeichen.";
  if (new Set(password).size < 8) return "Zu wenige verschiedene Zeichen.";
  return null;
}

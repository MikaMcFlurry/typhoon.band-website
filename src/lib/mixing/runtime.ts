import "server-only";

import { COOKIE_LOCAL, COOKIE_SECURE, readSession } from "./access.ts";
import { DirAudioStore, HoermixSource, type AudioStore } from "./audio-store.ts";
import { SupabaseAudioStore } from "./audio-supabase.ts";
import { DriveSource } from "./drive.ts";
import { fail, isSecureRequest, mutationProblem } from "./http.ts";
import { PlaceholderSource } from "./placeholder.ts";
import { FileStore, type Store } from "./store.ts";
import { SupabaseStore } from "./store-supabase.ts";
import type { Role, Session, Source } from "./types.ts";

// Where the mix review area runs and what it may touch.
// - Vercel production: private Supabase bucket + the authorised Drive folder.
// - Vercel preview: disabled (previews share production services; no real
//   audio or feedback data outside production).
// - Local (`next dev` / `next start` without Vercel): only with
//   MIXING_STORE_DIR; placeholder audio unless MIXING_SOURCE=drive.
// Uploaded Hörmix files ("hm:<sha256>", see hoermix.ts) come from a private
// audio bucket of their own in production, locally from MIXING_AUDIO_DIR
// (without it, local runs have no Hörmix audio).

export type MixContext = {
  store: Store;
  source: Source;
  audio: AudioStore | null;
  placeholder: boolean;
  production: boolean;
};

export type MixDisabled = { disabled: "preview" | "unconfigured" };

let prodStore: SupabaseStore | null = null;
let prodAudio: SupabaseAudioStore | null = null;
const localStores = new Map<string, FileStore>();
const localAudio = new Map<string, DirAudioStore>();

export function mixContext(): MixContext | MixDisabled {
  if (process.env.VERCEL_ENV === "production") {
    prodStore ??= new SupabaseStore();
    prodAudio ??= new SupabaseAudioStore();
    return { store: prodStore, source: new HoermixSource(new DriveSource(), prodAudio), audio: prodAudio, placeholder: false, production: true };
  }
  if (process.env.VERCEL) return { disabled: "preview" };
  const dir = process.env.MIXING_STORE_DIR;
  if (!dir) return { disabled: "unconfigured" };
  let store = localStores.get(dir);
  if (!store) {
    store = new FileStore(dir);
    localStores.set(dir, store);
  }
  const audioDir = process.env.MIXING_AUDIO_DIR;
  let audio: DirAudioStore | null = null;
  if (audioDir) {
    audio = localAudio.get(audioDir) ?? new DirAudioStore(audioDir);
    localAudio.set(audioDir, audio);
  }
  const base = process.env.MIXING_SOURCE === "drive" ? new DriveSource() : new PlaceholderSource();
  return { store, source: new HoermixSource(base, audio), audio, placeholder: base.kind === "placeholder", production: false };
}

export function cookieValue(header: string | null, secureOnly: boolean): string | undefined {
  if (!header) return undefined;
  const jar = new Map<string, string>();
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!jar.has(k)) jar.set(k, part.slice(i + 1).trim());
  }
  return jar.get(COOKIE_SECURE) ?? (secureOnly ? undefined : jar.get(COOKIE_LOCAL));
}

export function sessionCookie(req: Request, value: string, maxAgeSec: number): string {
  const secure = isSecureRequest(req);
  const name = secure ? COOKIE_SECURE : COOKIE_LOCAL;
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

export function clearCookies(req: Request): string[] {
  const out = [`${COOKIE_SECURE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`];
  if (!isSecureRequest(req)) out.push(`${COOKIE_LOCAL}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return out;
}

export type Guarded = { ctx: MixContext; session: Session };

/**
 * Common gate for every /api/mixing route except setup and login:
 * mode check, CSRF check for mutations, server-side session and role.
 */
export async function guard(req: Request, opts: { role?: Role; mutation?: boolean } = {}): Promise<Guarded | Response> {
  const ctx = mixContext();
  if ("disabled" in ctx) return fail(404, "Nicht verfügbar.");
  if (opts.mutation) {
    const problem = mutationProblem(req);
    if (problem) return fail(403, "Anfrage abgelehnt.");
  }
  let session: Session | null;
  try {
    session = await readSession(ctx.store, cookieValue(req.headers.get("cookie"), !!process.env.VERCEL));
  } catch {
    return fail(503, "Speicher gerade nicht erreichbar.");
  }
  if (!session) return fail(401, "Bitte anmelden.");
  if (opts.role && session.role !== opts.role) return fail(403, "Keine Berechtigung.");
  return { ctx, session };
}

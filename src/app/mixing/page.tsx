import { headers } from "next/headers";
import { readAccess, readSession } from "@/lib/mixing/access";
import { cookieValue, mixContext } from "@/lib/mixing/runtime";
import type { Session } from "@/lib/mixing/types";
import LoginPanel from "./_ui/LoginPanel";
import MixApp from "./_ui/MixApp";
import Notice from "./_ui/Notice";

export const dynamic = "force-dynamic";

// The page itself only decides between login and app. Every piece of data
// (catalog, audio, feedback) comes from the role-checked API routes.
export default async function MixingPage() {
  const ctx = mixContext();
  if ("disabled" in ctx) {
    return (
      <Notice title="Nicht verfügbar">
        {ctx.disabled === "preview"
          ? "Der Mix-Review-Bereich ist nur auf der Live-Seite aktiv."
          : "Lokal nur mit MIXING_STORE_DIR (siehe docs/mixing-review.md)."}
      </Notice>
    );
  }

  let ready = false;
  let session: Session | null = null;
  try {
    ready = !!(await readAccess(ctx.store));
    if (ready) session = await readSession(ctx.store, cookieValue((await headers()).get("cookie"), !!process.env.VERCEL));
  } catch {
    return <Notice title="Gerade nicht erreichbar">Bitte in ein paar Minuten neu laden.</Notice>;
  }
  if (!ready) return <Notice title="Noch nicht eingerichtet">Der Bereich wird gerade vorbereitet.</Notice>;
  if (!session) return <LoginPanel />;
  return <MixApp role={session.role} name={session.role === "admin" ? "Mika" : session.name} placeholder={ctx.placeholder} />;
}

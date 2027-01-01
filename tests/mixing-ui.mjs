// Headless UI check for /mixing against a LOCAL placeholder server
// (run via tests/mixing-local-check.sh). Never point it at production.
// Args: <base> <adminPw> <bandPw> <outDir> <dir containing node_modules/playwright-core> [chromium|webkit]
// Optional env PW_EXE: browser executable to use instead of Playwright's own.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";

const [, , BASE, ADMIN_PW, BAND_PW, OUT, PW_DIR, ENGINE = "chromium"] = process.argv;
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE ?? "")) throw Error("Only for local servers");
mkdirSync(OUT, { recursive: true });
const require = createRequire(path.join(PW_DIR, "x.js"));
const pw = require("playwright-core");
const exe = process.env.PW_EXE || undefined;
const bt = pw[ENGINE];
const browser = await bt.launch({ headless: true, executablePath: exe, args: ENGINE === "chromium" ? ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] : [] });

const results = [];
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    results.push("ok   " + name);
  } catch (e) {
    failures++;
    results.push("FAIL " + name + " — " + String(e?.message ?? e).split("\n")[0]);
  }
}
const assert = (c, m) => {
  if (!c) throw Error(m);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${ENGINE}-${name}.png`), fullPage: false });

async function overflow(page) {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > w + 1 || r.left < -1)) {
        const st = getComputedStyle(el);
        if (st.position === "fixed" || el.closest("[aria-hidden=true]")) continue;
        bad.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
    return { scroll: document.documentElement.scrollWidth, w, bad: bad.slice(0, 5) };
  });
}
async function noOverflow(page, label) {
  const o = await overflow(page);
  assert(o.scroll <= o.w && o.bad.length === 0, `${label}: overflow ${o.scroll}>${o.w} ${o.bad.join(" | ")}`);
}
async function smallTargets(page) {
  return page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll("button, a[href], summary, input[type=range], label.st-chip, label.mx-check")) {
      const r = el.getBoundingClientRect();
      if (!r.width || getComputedStyle(el).visibility === "hidden") continue;
      if (r.height < 43.5 && !el.closest(".mx-legend")) out.push(`${el.tagName.toLowerCase()}:${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out.slice(0, 8);
  });
}

async function login(page, role, pw, name) {
  await page.goto(BASE + "/mixing");
  if (role === "admin") await page.locator("label.st-chip", { hasText: "Admin" }).click();
  else await page.fill("#mx-name", name);
  await page.fill("#mx-pw", pw);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.getByRole("button", { name: "Abmelden" }).waitFor({ timeout: 15000 });
}
const song = (page, code) => page.locator(".mx-song").filter({ has: page.locator(".mx-song-code", { hasText: new RegExp(`^${code}$`) }) });
const audioState = (page) => page.evaluate(() => {
  const a = document.querySelector(".mx-song[data-open] audio");
  return a ? { t: a.currentTime, paused: a.paused, src: a.getAttribute("src") || "", d: a.duration } : null;
});

// ── Login page at 320 px ──────────────────────────────────────────────────
await check("login page 320px: no overflow, no data, noindex meta", async () => {
  const ctx = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const p = await ctx.newPage();
  await p.goto(BASE + "/mixing");
  await p.getByRole("button", { name: "Anmelden" }).waitFor();
  await noOverflow(p, "login 320");
  const robots = await p.locator('meta[name="robots"]').getAttribute("content");
  assert(/noindex/.test(robots ?? ""), "robots meta");
  await shot(p, "login-320");
  await ctx.close();
});

// ── Admin (desktop) ──────────────────────────────────────────────────────
const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const ap = await adminCtx.newPage();
await check("admin login + auto import, nothing shared", async () => {
  await login(ap, "admin", ADMIN_PW);
  await ap.locator(".mx-song").nth(2).waitFor({ timeout: 30000 });
  assert((await ap.locator(".mx-song").count()) === 3, "3 songs");
  await ap.getByText("Die Band sieht gerade nichts.").waitFor();
});
await check("admin shares 01 V01 and V02", async () => {
  await song(ap, "01").locator(".mx-song-head").click();
  const panel = song(ap, "01");
  for (const v of ["V01", "V02"]) {
    await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: v, exact: true }).click();
    await panel.getByRole("button", { name: "Für Band freigeben" }).click();
    await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).waitFor();
  }
  await ap.getByText("Die Band sieht 2 Versionen.").waitFor();
  await noOverflow(ap, "admin desktop");
  await shot(ap, "admin-1280");
});

// ── Band on a phone ──────────────────────────────────────────────────────
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: ENGINE === "chromium", hasTouch: true });
const bp = await phone.newPage();
await check("band phone: sees only the two shared versions", async () => {
  await login(bp, "band", BAND_PW, "Jonas Test");
  await bp.locator(".mx-song").first().waitFor({ timeout: 15000 });
  assert((await bp.locator(".mx-song").count()) === 1, "one song");
  await song(bp, "01").locator(".mx-song-head").click();
  const chips = await song(bp, "01").getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(JSON.stringify(chips) === JSON.stringify(["V01", "V02"]), "chips " + chips.join(","));
  assert((await bp.getByRole("button", { name: "Für Band freigeben" }).count()) === 0, "no admin controls");
  await noOverflow(bp, "band 390");
});
// Independent of the page: can this browser build play a plain 2 s WAV at all?
// Playwright's WebKit for Windows has no media backend (NotSupportedError even
// for a local WAV blob); there the playback steps are reported as "skip" and
// stay covered by Chromium. Chromium must always play.
const engineAudio = await bp.evaluate(async () => {
  const rate = 8000, n = rate * 2, buf = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, s) => [...s].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); buf.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); buf.setUint32(16, 16, true);
  buf.setUint16(20, 1, true); buf.setUint16(22, 1, true); buf.setUint32(24, rate, true); buf.setUint32(28, rate * 2, true);
  buf.setUint16(32, 2, true); buf.setUint16(34, 16, true); str(36, "data"); buf.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) buf.setInt16(44 + i * 2, Math.sin(i / 8) * 8000, true);
  const probe = new Audio(URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
  probe.muted = true;
  const played = await probe.play().then(() => "ok", (err) => String(err?.name ?? err));
  await new Promise((r) => setTimeout(r, 1500));
  const t = probe.currentTime;
  probe.pause();
  return { ok: played === "ok" && t > 0.5, played, t, err: probe.error?.code ?? null };
});
const canSkipAudio = ENGINE === "webkit" && !engineAudio.ok;
if (canSkipAudio) results.push(`skip band phone: play, seek, A/B — this ${ENGINE} build plays no audio at all (${JSON.stringify(engineAudio)}); covered by Chromium`);
let before = 0;
if (!canSkipAudio) await check("band phone: play, seek +10 s, A/B keeps position and play state", async () => {
  const panel = song(bp, "01");
  assert(engineAudio.ok, "browser cannot play audio " + JSON.stringify(engineAudio));
  await panel.getByRole("button", { name: "Abspielen" }).click();
  try {
    await bp.waitForFunction(() => (document.querySelector(".mx-song[data-open] audio")?.currentTime ?? 0) > 1.2, null, { timeout: 15000 });
  } catch (e) {
    const why = await bp.evaluate(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return {
        state: a && { t: a.currentTime, paused: a.paused, ready: a.readyState, net: a.networkState, err: a.error?.code ?? null, src: !!a.getAttribute("src") },
        shown: document.querySelector(".mx-song[data-open] .mx-now")?.textContent ?? null,
      };
    });
    throw Error("no playback " + JSON.stringify(why) + " — " + String(e?.message ?? e).split("\n")[0]);
  }
  await panel.getByRole("button", { name: "5 Sekunden vor" }).click();
  await panel.getByRole("button", { name: "5 Sekunden vor" }).click();
  await sleep(400);
  const s1 = await audioState(bp);
  assert(s1.t > 10 && !s1.paused, "after seek " + JSON.stringify(s1));
  before = s1.t;
  await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V01", exact: true }).click();
  await sleep(1500);
  const s2 = await audioState(bp);
  assert(s2.src !== s1.src, "file switched");
  assert(!s2.paused, "still playing");
  assert(s2.t >= before && s2.t < before + 4, `position kept ${before.toFixed(1)} -> ${s2.t.toFixed(1)}`);
  const ab = panel.getByRole("button", { name: /Zwischen V02 und V01 umschalten/ });
  await ab.click();
  await sleep(1200);
  const s3 = await audioState(bp);
  assert(s3.src.split("#")[0] === s1.src.split("#")[0], "back to V02 file");
  assert(s3.t >= s2.t && s3.t < s2.t + 4 && !s3.paused, `A/B position ${s2.t.toFixed(1)} -> ${s3.t.toFixed(1)}`);
  await panel.getByRole("button", { name: "Original" }).click();
  await sleep(1200);
  const s4 = await audioState(bp);
  assert(s4.src.split("#")[0] !== s3.src.split("#")[0], "original file differs from matched");
  assert(s4.t >= s3.t && s4.t < s3.t + 4, `mode switch position ${s3.t.toFixed(1)} -> ${s4.t.toFixed(1)}`);
  await panel.getByRole("button", { name: "Pause" }).click();
});
await check("band phone: rating + timestamped note with category", async () => {
  const panel = song(bp, "01");
  await panel.getByRole("button", { name: "4 von 5" }).click();
  await panel.getByText("deine: 4").waitFor();
  await panel.locator("textarea").fill("Bläser ab hier etwas zu weit hinten");
  await panel.locator("label.mx-chip-cat", { hasText: "Bläser" }).click();
  // Without playback nothing pins the note by itself; pin it by hand (0:00).
  if (canSkipAudio) await panel.locator("label.mx-check", { hasText: "anheften" }).click();
  await panel.getByRole("button", { name: "Notiz speichern" }).click();
  await panel.getByText("Gespeichert.").waitFor();
  await panel.getByText("Bläser ab hier etwas zu weit hinten").waitFor();
  const stamp = await panel.locator(".mx-timebtn").first().textContent();
  assert(/\d+:\d\d/.test(stamp ?? ""), "timestamp " + stamp);
  await noOverflow(bp, "band 390 with note");
  await bp.evaluate(() => window.scrollTo(0, 0));
  await shot(bp, "band-390");
  const small = await smallTargets(bp);
  if (small.length) results.push("info small targets 390: " + small.join(", "));
});
await check("band phone: hidden version and admin API refused from the browser", async () => {
  const r = await bp.evaluate(async () => {
    const out = {};
    out.notes = (await fetch("/api/mixing/admin/notes")).status;
    out.share = (await fetch("/api/mixing/admin/share", { method: "POST", headers: { "content-type": "application/json", "x-mix": "1" }, body: JSON.stringify({ revokeAll: true }) })).status;
    return out;
  });
  assert(r.notes === 403 && r.share === 403, JSON.stringify(r));
});

for (const [w, h, label] of [[320, 640, "320"], [768, 1024, "ipad-portrait"], [1024, 1366, "ipad-pro"], [1180, 820, "ipad-landscape"]]) {
  await check(`band layout ${label}: no overflow`, async () => {
    await bp.setViewportSize({ width: w, height: h });
    await sleep(300);
    await noOverflow(bp, label);
    if (label !== "1024") await shot(bp, "band-" + label);
  });
}
await bp.setViewportSize({ width: 390, height: 844 });

await check("admin sees the band note, accepts it, export contains it", async () => {
  await ap.reload();
  await ap.getByRole("button", { name: "Notizen & Export" }).click();
  await ap.getByText("Bläser ab hier etwas zu weit hinten").waitFor({ timeout: 10000 });
  const note = ap.locator(".mx-note", { hasText: "Bläser ab hier etwas zu weit hinten" });
  await note.getByRole("button", { name: "Akzeptiert" }).click();
  await ap.waitForTimeout(500);
  const md = await ap.evaluate(async () => (await fetch("/api/mixing/admin/export?format=md")).text());
  assert(md.includes("Bläser ab hier etwas zu weit hinten") && md.includes("Jonas Test"), "export");
  await noOverflow(ap, "admin notes");
  await shot(ap, "admin-notes-1280");
});

await check("revoking V02 stops the band immediately", async () => {
  await ap.getByRole("button", { name: "Mixe" }).click();
  const panel = song(ap, "01");
  if (!(await panel.getAttribute("data-open"))) await panel.locator(".mx-song-head").click();
  await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V02", exact: true }).click();
  await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await panel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
  const st = await audioState(bp);
  const status = await bp.evaluate(async (src) => (await fetch(src.split("#")[0], { headers: { range: "bytes=0-99" } })).status, st.src);
  assert(status === 404, "audio after revoke " + status);
  await bp.reload();
  await song(bp, "01").locator(".mx-song-head").click();
  const chips = await song(bp, "01").getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(JSON.stringify(chips) === JSON.stringify(["V01"]), "chips after revoke " + chips.join(","));
});

await check("admin phone layout 390: no overflow", async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: ENGINE === "chromium", hasTouch: true });
  const p = await c.newPage();
  await login(p, "admin", ADMIN_PW);
  await p.locator(".mx-song").first().waitFor({ timeout: 15000 });
  await song(p, "02").locator(".mx-song-head").click();
  await sleep(300);
  await noOverflow(p, "admin 390");
  await shot(p, "admin-390");
  for (const tab of ["Notizen & Export", "Zugang"]) {
    await p.getByRole("button", { name: tab }).click();
    await sleep(300);
    await noOverflow(p, "admin 390 " + tab);
  }
  await shot(p, "admin-390-zugang");
  await c.close();
});

// ── Production mixes (separate folder, finished sets only) ───────────────
await check("production mix: admin sees the new group first and plays it; earlier versions stay", async () => {
  const r = await ap.evaluate(async () => {
    const h = { "content-type": "application/json", "x-mix": "1" };
    const set = await fetch("/api/mixing/admin/production", { method: "POST", headers: h, body: JSON.stringify({ folder: "ph-produktion", archiveDate: "29.12" }) });
    const sync = await fetch("/api/mixing/admin/sync", { method: "POST", headers: h, body: "{}" });
    return { set: set.status, sync: sync.status, added: sync.ok ? (await sync.json()).added : null };
  });
  assert(r.set === 200 && r.sync === 200 && r.added === 5, JSON.stringify(r));
  await ap.reload();
  const panel = song(ap, "01");
  await panel.waitFor({ timeout: 15000 });
  if (!(await panel.getAttribute("data-open"))) await panel.locator(".mx-song-head").click();
  const takes = panel.getByRole("group", { name: "Take" });
  const prod = takes.getByRole("button", { name: /^Produktionsmix/ });
  assert((await prod.getAttribute("aria-pressed")) === "true", "production take preselected");
  const chips = await panel.getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(JSON.stringify(chips) === JSON.stringify(["V1 Originalorgel", "V1 ohne Orgel", "V1 neue Orgel", "Hörvergleich"]), "chips " + chips.join(","));
  assert((await panel.locator(".mx-entry .mx-badge", { hasText: "Produktionsmix" }).count()) === 1, "production badge");
  assert((await panel.getByRole("button", { name: "Für Band freigeben" }).count()) === 1, "not shared yet");
  if (!canSkipAudio) {
    await panel.getByRole("button", { name: "Abspielen" }).click();
    await ap.waitForFunction(() => (document.querySelector(".mx-song[data-open] audio")?.currentTime ?? 0) > 1.2, null, { timeout: 15000 });
    await panel.getByRole("button", { name: "Pause" }).click();
  }
  await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V1 ohne Orgel", exact: true }).click();
  await sleep(300);
  const now = (await panel.locator(".mx-now").textContent()) ?? "";
  assert(!now.includes("V1 ohne Orgel · V1 ohne Orgel"), "version named once: " + now);
  await noOverflow(ap, "admin production 1280");
  await shot(ap, "admin-produktion-1280");
  await ap.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  await noOverflow(ap, "admin production 390");
  const ab = panel.getByRole("button", { name: /^Zwischen .* umschalten$/ });
  assert((await ab.count()) === 1, "A/B button after switching variants");
  const seen = ((await ab.innerText()) ?? "").replace(/\s+/g, " ").trim();
  assert(seen === "A/B ⇄ V1 Originalorgel", "narrow A/B names only the target: " + seen);
  await shot(ap, "admin-produktion-390");
  await ap.setViewportSize({ width: 320, height: 640 });
  await sleep(300);
  await noOverflow(ap, "admin production 320");
  await ap.setViewportSize({ width: 1280, height: 860 });
  await takes.getByRole("button", { name: /^Bisherige Versionen/ }).click();
  const old = await panel.getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(old.includes("V01") && old.includes("V02"), "earlier versions " + old.join(","));
});
await check("production mix: band sees nothing new without a share", async () => {
  await bp.reload();
  await song(bp, "01").locator(".mx-song-head").click();
  const chips = await song(bp, "01").getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(JSON.stringify(chips) === JSON.stringify(["V01"]), "band chips " + chips.join(","));
  assert((await bp.getByText("Produktionsmix").count()) === 0, "band sees no production mix");
});

await browser.close();
console.log(`[${ENGINE}]\n` + results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

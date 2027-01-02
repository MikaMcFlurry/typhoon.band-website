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
  await login(bp, "band", BAND_PW, "Band Test");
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
  await panel.getByRole("button", { name: "Abspielen", exact: true }).click();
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
  assert(md.includes("Bläser ab hier etwas zu weit hinten") && md.includes("Band Test"), "export");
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

await check("a version withdrawn while the band plays it: stops, never plays on under another name", async () => {
  const panel = song(ap, "01");
  await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V02", exact: true }).click();
  await panel.getByRole("button", { name: "Für Band freigeben" }).click();
  await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).waitFor();
  const bPanel = song(bp, "01");
  await bp.reload();
  await bPanel.locator(".mx-song-head").click();
  await bPanel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V02", exact: true }).click();
  const v02src = (await audioState(bp)).src.split("#")[0];
  assert(v02src, "V02 loaded");
  if (!canSkipAudio) {
    // exact: the band's own note on V02 has a time button "… abspielen".
    await bPanel.getByRole("button", { name: "Abspielen", exact: true }).click();
    await bp.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return !!a && !a.paused && a.currentTime > 0.3;
    }, null, { timeout: 15000 });
  }
  await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await panel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
  // The band's tab learns it at the next catalog check (here: back in view).
  await bp.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await bp.waitForFunction((old) => {
    const a = document.querySelector(".mx-song[data-open] audio");
    return !!a && (a.getAttribute("src") || "").split("#")[0] !== old;
  }, v02src, { timeout: 15000 });
  const st = await audioState(bp);
  assert(st.paused, "stopped, does not play on");
  assert(st.t < 0.5, "the remaining version starts from the beginning, got " + st.t);
  const group = bPanel.getByRole("group", { name: "Versionen" });
  const chips = await group.getByRole("button").allTextContents();
  assert(JSON.stringify(chips) === JSON.stringify(["V01"]), "chips " + chips.join(","));
  assert((await group.getByRole("button", { name: "V01", exact: true }).getAttribute("aria-pressed")) === "true", "V01 shown as the chosen version");
  const status = await bp.evaluate(async (src) => (await fetch(src, { headers: { range: "bytes=0-99" } })).status, v02src);
  assert(status === 404, "V02 audio refused: " + status);
});

// The band plays V02 in stereo, the tab counts as hidden (no catalog reads),
// then Mika changes the share: the player must stop on its own check.
// lateOld: back in view, the first catalog answer is one from before the
// change (a read that was under way), and a second read follows it.
// gone: the change took the version away, so that old answer loads a source
// the server now refuses.
async function hiddenStereoStop(change, text, { lateOld = false, gone = false } = {}) {
  const panel = song(ap, "01");
  await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V02", exact: true }).click();
  const shareBtn = panel.getByRole("button", { name: "Für Band freigeben" });
  if (await shareBtn.count()) await shareBtn.click();
  await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).waitFor();
  const bPanel = song(bp, "01");
  await bp.reload();
  await bPanel.locator(".mx-song-head").click();
  await bPanel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "V02", exact: true }).click();
  await bPanel.getByRole("button", { name: "Abspielen", exact: true }).click();
  await bp.waitForFunction(() => {
    const a = document.querySelector(".mx-song[data-open] audio");
    if (a) a.loop = true;
    return !!a && !a.paused && a.currentTime > 0.3;
  }, null, { timeout: 15000 });
  const oldSrc = (await audioState(bp)).src.split("#")[0];
  const oldCatalog = lateOld ? await bp.evaluate(async () => (await fetch("/api/mixing/catalog", { cache: "no-store" })).text()) : null;
  // The tab counts as hidden: the page reads no catalog any more.
  await bp.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
  let catalogReads = 0;
  const onReq = (r) => {
    if (new URL(r.url()).pathname === "/api/mixing/catalog") catalogReads++;
  };
  bp.on("request", onReq);
  try {
    await change(panel);
    await bp.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return !!a && a.paused && !a.getAttribute("src");
    }, null, { timeout: 20000 });
    assert(catalogReads === 0, "stopped by its own check, not a catalog read: " + catalogReads);
    await bPanel.getByText(text, { exact: false }).first().waitFor({ timeout: 2000 });
  } finally {
    bp.off("request", onReq);
    await bp.evaluate(() => delete document.visibilityState);
  }
  // Back in view the page reads the catalog and loads what is chosen now;
  // the reason for the stop stays until the next start.
  const isCatalog = (u) => u.pathname === "/api/mixing/catalog";
  const reason = bPanel.locator(".mx-now[data-alert]", { hasText: text });
  if (!oldCatalog) {
    const answers = [];
    const onRes = (r) => {
      if (isCatalog(new URL(r.url()))) answers.push(r.status());
    };
    bp.on("response", onRes);
    try {
      await bp.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      for (let i = 0; i < 100 && answers.length < 1; i++) await sleep(100);
      assert(answers[0] === 200, "catalog answer when back in view: " + answers.join(","));
    } finally {
      bp.off("response", onRes);
    }
    await sleep(500);
    assert((await reason.count()) === 1, "stop reason kept after the catalog read");
    await bp.reload();
    return;
  }
  // lateOld: the first read is held until the player has asked again, then
  // answered with the catalog from before the change. The second read (asked
  // for meanwhile, sent only after the first answer) is held until that old
  // answer has loaded the old source again (gone: until that source failed
  // with the server's refusal), then goes through to the server.
  const gate = () => {
    let open;
    const p = new Promise((r) => (open = r));
    return { p, open };
  };
  const first = gate();
  const second = gate();
  let served = 0;
  const answers = [];
  const onRes = (r) => {
    if (!isCatalog(new URL(r.url()))) return;
    answers.push(r.text().then((body) => ({ status: r.status(), body }), () => ({ status: r.status(), body: "" })));
  };
  const held = async (route) => {
    const n = ++served;
    if (n === 1) {
      await first.p;
      return route.fulfill({ status: 200, contentType: "application/json", body: oldCatalog });
    }
    if (n === 2) await second.p;
    return route.continue();
  };
  const v02 = (cat) => cat.songs.find((s) => s.code === "01")?.takes.flatMap((t) => t.entries).find((e) => e.code === "V02") ?? null;
  bp.on("response", onRes);
  await bp.route(isCatalog, held);
  try {
    await bp.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    for (let i = 0; i < 50 && served < 1; i++) await sleep(100);
    assert(served === 1, "one catalog read under way when back in view: " + served);
    // While it is under way the player asks again.
    await bp.evaluate(() => window.dispatchEvent(new Event("mix:stale")));
    await sleep(300);
    assert(served === 1, "the second read waits for the first: " + served);
    first.open();
    for (let i = 0; i < 50 && served < 2; i++) await sleep(100);
    assert(served === 2, "the second read follows the late old answer: " + served);
    // The old answer loaded the old source again (gone: and it failed) ...
    await bp.waitForFunction(({ src, gone }) => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return !!a && (a.getAttribute("src") || "").split("#")[0] === src && (!gone || !!a.error);
    }, { src: oldSrc, gone }, { timeout: 10000 });
    await sleep(300);
    // ... and the reason for the stop is still the one shown.
    assert((await reason.count()) === 1, "stop reason kept after the late old answer" + (gone ? " and the failure of its source" : ""));
    second.open();
    for (let i = 0; i < 100 && answers.length < 2; i++) await sleep(100);
    assert(answers.length >= 2, "catalog answers: " + answers.length);
    const [a1, a2] = await Promise.all(answers.slice(0, 2));
    assert(a1.status === 200 && a2.status === 200, `both catalog answers 200: ${a1.status}, ${a2.status}`);
    const was = v02(JSON.parse(a1.body));
    const now = v02(JSON.parse(a2.body));
    assert(was, "the late old answer still lists V02");
    if (gone) assert(!now, "the new answer lists no V02");
    else assert(now && now.gen !== was.gen, "the new answer names another release of V02");
  } finally {
    first.open();
    second.open();
    bp.off("response", onRes);
    await bp.unroute(isCatalog, held);
  }
  await sleep(500);
  assert((await reason.count()) === 1, "stop reason kept after the late old answer and the new one");
  const st = await audioState(bp);
  assert(st && st.paused, "still stopped");
  if (gone) assert(st.src.split("#")[0] !== oldSrc, "the withdrawn source is not held: " + st.src);
  await bp.reload();
}
const withdraw = async (panel) => {
  await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await panel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
};
if (canSkipAudio) {
  results.push(`skip stereo in a hidden tab (re-share, withdrawal) — this ${ENGINE} build plays no audio; covered by Chromium`);
} else {
  // Hidden and shared again in between: the file id stays the same and the
  // server answers 206, but under another release.
  await check("stereo in a hidden tab: a hide and re-share stops it at its next own check", () =>
    hiddenStereoStop(async (panel) => {
      await withdraw(panel);
      await panel.getByRole("button", { name: "Für Band freigeben" }).click();
      await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).waitFor();
    }, "neu freigegeben"),
  );
  await check("stereo stop after a re-share: a late catalog answer from before it does not clear the reason", () =>
    hiddenStereoStop(async (panel) => {
      await withdraw(panel);
      await panel.getByRole("button", { name: "Für Band freigeben" }).click();
      await panel.getByRole("button", { name: "Freigabe zurücknehmen" }).waitFor();
    }, "neu freigegeben", { lateOld: true }),
  );
  await check("stereo in a hidden tab: a withdrawal stops it without any catalog read", () => hiddenStereoStop(withdraw, "nicht mehr freigegeben"));
  // The late old answer loads the withdrawn source again; the server refuses
  // it (404) before the second read: that error must not replace the reason.
  // (Leaves V02 withdrawn, as the check before it did.)
  await check("stereo stop after a withdrawal: a late old answer and its refused source keep the reason", () =>
    hiddenStereoStop(withdraw, "nicht mehr freigegeben", { lateOld: true, gone: true }),
  );
}

// ── Multitrack player: synthetic stems of the placeholder candidate T3-B ──
// (the server runs with MIXING_STEM_FIXTURES; placeholder mode exposes the
// engine as window.__tymixStems for these checks).
const stemsCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: ENGINE === "chromium", hasTouch: true });
const sp = await stemsCtx.newPage();
const sPanel = song(sp, "01");
let stemsState = "off";
let ids = null;
await check("stems 390: loads only on tap, in small parts; mixer fits with 44 px targets", async () => {
  await login(sp, "admin", ADMIN_PW);
  await sp.locator(".mx-song").first().waitFor({ timeout: 15000 });
  await sPanel.locator(".mx-song-head").click();
  await sPanel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "T3-B", exact: true }).click();
  await sPanel.getByRole("group", { name: "Wiedergabe" }).getByRole("button", { name: "Spuren · 4" }).click();
  await sPanel.getByText("Testspur Gesang · Testspur Bläser · Testspur Bass (mono) · Testspur Drums").waitFor();
  ids = await sp.evaluate(async () => {
    const cat = await (await fetch("/api/mixing/catalog")).json();
    const e = cat.songs.flatMap((s) => s.takes.flatMap((t) => t.entries)).find((x) => x.code === "T3-B");
    return { entry: e.id, tracks: e.stems.tracks.map((t) => t.id), master: e.stems.master?.id ?? null, sr: e.stems.sampleRate, duration: e.stems.duration };
  });
  const stemRequests = () => sp.evaluate((tracks) => performance.getEntriesByType("resource").filter((r) => tracks.some((id) => r.name.includes(id))).length, ids.tracks);
  await sleep(500);
  assert((await stemRequests()) === 0, "no stem download before the tap");
  await noOverflow(sp, "stems 390 before load");
  await sPanel.getByRole("button", { name: /^Spuren laden/ }).click();
  await sp.waitForFunction(
    () => {
      const root = document.querySelector(".mx-song[data-open] .mx-stems");
      return !!root && (/Alle \d+ Spuren geladen/.test(root.textContent ?? "") || !!root.querySelector("[role=alert]"));
    },
    null,
    { timeout: 90000 },
  );
  const alert = sPanel.locator(".mx-stems [role=alert]");
  if (await alert.count()) {
    const msg = ((await alert.textContent()) ?? "").replace("Zurück zu Stereo", "").trim();
    // A browser that cannot decode the tracks (Playwright's WebKit build for
    // Windows has no media backend) must get a clear message and a way back
    // to stereo. Chromium, and any WebKit that plays audio, must work.
    if (!canSkipAudio) throw Error("stems failed: " + msg);
    assert(msg.length > 15, "clear message: " + msg);
    await shot(sp, "stems-error-390");
    await sPanel.getByRole("button", { name: "Zurück zu Stereo" }).click();
    await sPanel.locator('[aria-label="Wiedergabe"] button[aria-pressed="true"]', { hasText: "Stereo" }).waitFor();
    results.push(`info ${ENGINE} stems: "${msg}" → back to stereo`);
    stemsState = "degraded";
    return;
  }
  stemsState = "ready";
  const reqs = await stemRequests();
  assert(reqs >= ids.tracks.length * 3, `range requests in parts (64 KiB in test mode): ${reqs}`);
  const small = await sp.evaluate(() =>
    [...document.querySelectorAll(".mx-song[data-open] .mx-stems button, .mx-song[data-open] .mx-stems input[type=range], .mx-song[data-open] .mx-stems label.mx-check, .mx-song[data-open] [aria-label='Wiedergabe'] button")]
      .map((el) => {
        const r = el.getBoundingClientRect();
        return r.width && r.height < 43.5 ? `${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 28)} ${Math.round(r.width)}x${Math.round(r.height)}` : null;
      })
      .filter(Boolean),
  );
  assert(!small.length, "small targets: " + small.join(", "));
  await noOverflow(sp, "stems 390");
  await sPanel.locator("label.mx-check", { hasText: "Panorama" }).click();
  await sPanel.getByRole("slider", { name: "Panorama Testspur Bass (mono)" }).waitFor();
  await noOverflow(sp, "stems 390 with pan");
  await sPanel.locator(".mx-stems").screenshot({ path: path.join(OUT, `${ENGINE}-stems-390.png`) });
  for (const [w, h] of [[320, 700], [1280, 860], [390, 844]]) {
    await sp.setViewportSize({ width: w, height: h });
    await sleep(300);
    await noOverflow(sp, `stems ${w} with pan`);
    if (w !== 390) await sPanel.locator(".mx-stems").screenshot({ path: path.join(OUT, `${ENGINE}-stems-${w}.png`) });
  }
});

if (stemsState === "ready") await check("stems: mute/solo/fader are a personal view; a suggestion note only on request", async () => {
  const stored = () =>
    sp.evaluate(() => {
      const k = Object.keys(localStorage).find((x) => x.startsWith("tymix-stems:"));
      return k ? JSON.parse(localStorage.getItem(k) ?? "null") : null;
    });
  assert((await stored()) === null, "neutral mix is not stored");
  await sPanel.getByRole("button", { name: "Testspur Bass (mono) solo" }).click();
  await sPanel.getByRole("button", { name: "Testspur Drums stumm" }).click();
  await sPanel.getByRole("slider", { name: "Lautstärke Testspur Gesang" }).focus();
  for (let i = 0; i < 4; i++) await sp.keyboard.press("ArrowRight");
  const mix = await stored();
  const tr = Object.values(mix?.tracks ?? {});
  assert(tr.some((t) => t.solo) && tr.some((t) => t.mute) && tr.some((t) => t.gainDb === 2), "stored view " + JSON.stringify(mix));
  const off = await sPanel.locator(".mx-strip[data-off=yes]").count();
  assert(off === 3, "solo bass + muted drums: 3 strips off, got " + off);
  // Solo on a muted track clears its mute (never both lit and silent).
  const drumsMute = sPanel.getByRole("button", { name: "Testspur Drums stumm" });
  const drumsSolo = sPanel.getByRole("button", { name: "Testspur Drums solo" });
  await drumsSolo.click();
  assert((await drumsMute.getAttribute("aria-pressed")) === "false" && (await drumsSolo.getAttribute("aria-pressed")) === "true", "solo clears mute");
  assert((await sPanel.locator(".mx-strip[data-off=yes]").count()) === 2, "solo bass + drums: 2 strips off");
  await drumsSolo.click();
  assert((await sPanel.locator(".mx-strip[data-off=yes]").count()) === 3, "solo bass only: 3 strips off");
  await sPanel.getByRole("button", { name: "Als Mix-Vorschlag speichern" }).click();
  await sPanel.getByText("Als Notiz gespeichert.").waitFor();
  await sPanel.getByText(/Mix-Vorschlag aus dem Spuren-Mixer/).first().waitFor();
  await sPanel.locator(".mx-stems").getByRole("button", { name: "Zurücksetzen" }).click();
  assert((await stored()) === null, "reset clears the stored view");
  assert((await sPanel.locator(".mx-strip[data-off=yes]").count()) === 0, "all strips on after reset");
});

if (stemsState === "ready") await check("stems: offline render = independent continuous decode; master aligned; only one side audible", async () => {
  await sPanel.getByRole("group", { name: "Spuren oder Stereo-Master" }).getByRole("button", { name: /Master/ }).click();
  await sp.waitForFunction(
    () => {
      const s = window.__tymixStems?.snapshot();
      return !!s && ((s.master.state === "ready" && s.view === "master") || s.master.state === "unusable");
    },
    null,
    { timeout: 60000 },
  );
  const r = await sp.evaluate(async (ids) => {
    const e = window.__tymixStems;
    if (e.snapshot().master.state !== "ready") return { error: "master " + e.snapshot().master.reason };
    const sr = ids.sr;
    const dec = new OfflineAudioContext(1, 1, sr);
    const decode = async (id) => dec.decodeAudioData(await (await fetch(`/api/mixing/audio/${id}`)).arrayBuffer());
    const bufs = await Promise.all(ids.tracks.map(decode));
    const n = Math.min(...bufs.map((b) => b.length));
    const ref = [new Float32Array(n), new Float32Array(n)];
    for (const b of bufs) {
      for (let c = 0; c < 2; c++) {
        const d = b.getChannelData(Math.min(c, b.numberOfChannels - 1));
        for (let i = 0; i < n; i++) ref[c][i] += d[i];
      }
    }
    const mb = await decode(ids.master);
    const mref = [mb.getChannelData(0), mb.getChannelData(Math.min(1, mb.numberOfChannels - 1))];
    const shiftOf = (out, ref, from) => {
      let best = { s: 0, err: Infinity };
      const W = 4096;
      const p = Math.min(out[0].length - W, sr / 2);
      for (let s = -3000; s <= 3000; s++) {
        let err = 0;
        for (let i = p; i < p + W; i++) {
          const j = from + i + s;
          const d = j >= 0 && j < ref[0].length ? Math.abs(out[0][i] - ref[0][j]) : 1;
          if (d > err) {
            err = d;
            if (err >= best.err) break;
          }
        }
        if (err < best.err) best = { s, err };
      }
      return best.s;
    };
    const diff = (out, ref, from, s) => {
      let max = 0;
      let at = -1;
      let peak = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < out[c].length; i++) {
          const j = from + i + s;
          if (j < 0 || j >= ref[c].length) continue;
          const d = Math.abs(out[c][i] - ref[c][j]);
          peak = Math.max(peak, Math.abs(out[c][i]));
          if (d > max) {
            max = d;
            at = from + i;
          }
        }
      }
      return { max, at, peak };
    };
    const total = e.debugInfo().total;
    const out = { total, windows: {} };
    for (const [name, from, len] of [
      ["start", 0, 5 * sr],
      ["middle", 7 * sr + 12345, 3 * sr],
      ["end", total - 2 * sr, 2 * sr],
    ]) {
      const st = await e.debugRender(from, len, "stems");
      const ma = await e.debugRender(from, len, "master");
      const ss = shiftOf(st, ref, from);
      const ms = shiftOf(ma, mref, from);
      // Lag between the rendered stem sum and the rendered master.
      let lag = 0;
      let bestC = -Infinity;
      for (let l = -64; l <= 64; l++) {
        let c = 0;
        for (let i = 2000; i < st[0].length - 2000; i += 3) c += st[0][i] * ma[0][i + l];
        if (c > bestC) {
          bestC = c;
          lag = l;
        }
      }
      out.windows[name] = { stems: { shift: ss, ...diff(st, ref, from, ss) }, master: { shift: ms, ...diff(ma, mref, from, ms) }, lag };
    }
    return out;
  }, ids);
  assert(!r.error, r.error);
  // The timeline keeps the decoder's constant lead and the end padding of
  // the files, the same for every track; only a few ms around the manifest.
  assert(Math.abs(r.total / ids.sr - ids.duration) < 0.1, `timeline ${r.total} samples vs ${ids.duration} s`);
  const w = Object.values(r.windows);
  const shifts = new Set(w.flatMap((x) => [x.stems.shift, x.master.shift]));
  assert(shifts.size === 1, "one global offset for stems and master: " + JSON.stringify(r.windows));
  for (const [name, x] of Object.entries(r.windows)) {
    assert(x.stems.peak > 0.05 && x.master.peak > 0.05, `${name}: rendered audio present`);
    assert(x.stems.max < 1e-3, `${name}: stems differ by ${x.stems.max} at sample ${x.stems.at} (master must stay silent)`);
    assert(x.master.max < 1e-3, `${name}: master differs by ${x.master.max} at sample ${x.master.at} (stems must stay silent)`);
    assert(x.lag === 0, `${name}: master lag ${x.lag}`);
  }
  results.push(`info ${ENGINE} stems render: offset ${[...shifts][0]} samples, max diff ${Math.max(...w.map((x) => Math.max(x.stems.max, x.master.max))).toExponential(1)}`);
  await sPanel.getByRole("group", { name: "Spuren oder Stereo-Master" }).getByRole("button", { name: "Spuren", exact: true }).click();
  await sp.waitForFunction(() => window.__tymixStems.snapshot().view === "stems");
});

if (stemsState === "ready") await check("stems: quick A/B back and forth never sounds both sides at once", async () => {
  // The engine's own switch on two constant signals (stems left, master
  // right), rendered offline with switches in the middle of running fades.
  const r = await sp.evaluate(async () => {
    const e = window.__tymixStems;
    const q = 128 / e.sr; // one render quantum: one switch each at most
    const gaps = [0.006, 0.012, 0.03, 0.006, 0.05, 0.009, 0.02, 0.007, 0.06, 0.006, 0.015, 0.04, 0.011];
    const switches = [];
    let t = 0.05;
    let view = "stems";
    for (const gap of gaps) {
      t += gap;
      view = view === "stems" ? "master" : "stems";
      switches.push({ at: Math.ceil(t / q) * q, view });
    }
    const out = await e.debugSwitchRender(switches, t + 0.2);
    if (!out) return { skip: true };
    const [s, m] = out;
    let worst = 0;
    let at = -1;
    for (let i = 0; i < s.length; i++) {
      const both = Math.min(Math.abs(s[i]), Math.abs(m[i]));
      if (both > worst) [worst, at] = [both, i / e.sr];
    }
    return { worst, at, last: view, end: [s[s.length - 1], m[m.length - 1]], peak: [Math.max(...s), Math.max(...m)] };
  });
  if (r.skip) {
    results.push(`skip ${ENGINE} stems switch render: no OfflineAudioContext.suspend here`);
    return;
  }
  assert(r.worst <= 1e-4, `both sides audible: ${r.worst} at ${r.at} s`);
  assert(r.peak[0] > 0.99 && r.peak[1] > 0.99, "both sides reach full level " + JSON.stringify(r.peak));
  const [s, m] = r.end;
  assert(r.last === "master" ? m > 0.999 && s === 0 : s > 0.999 && m === 0, `ends on ${r.last} only: ${JSON.stringify(r.end)}`);
});

if (stemsState === "ready" && !canSkipAudio) await check("stems: play, seek, A/B and pause/resume on one sample clock", async () => {
  const E = () =>
    sp.evaluate(() => {
      const e = window.__tymixStems;
      const s = e.snapshot();
      return { t: e.time(), playing: s.playing, view: s.view, run: Math.max(0, ...e.debugLog.map((x) => x.run)) };
    });
  await sp.evaluate(() => {
    window.__tymixStems.debugLog.length = 0;
  });
  const playBtn = sPanel.getByRole("button", { name: "Abspielen", exact: true });
  const pauseBtn = sPanel.getByRole("button", { name: "Pause", exact: true });
  await playBtn.click();
  await sp.waitForFunction(() => window.__tymixStems.time() > 1.5, null, { timeout: 20000 });
  await sPanel.getByRole("button", { name: "5 Sekunden vor" }).click();
  await sPanel.getByRole("button", { name: "5 Sekunden vor" }).click();
  await sleep(700);
  const s1 = await E();
  assert(s1.t > 11 && s1.playing, "after seek " + JSON.stringify(s1));
  const ab = sPanel.getByRole("button", { name: /Zwischen Spuren-Summe und Stereo-Master umschalten/ });
  await ab.click();
  await sleep(500);
  const s2 = await E();
  assert(s2.view === "master" && s2.playing && s2.t > s1.t && s2.t < s1.t + 1.5, "A/B to the master while playing " + JSON.stringify(s2));
  // Normally the master already runs along silently; right after a jump it
  // may not have caught up yet, then the engine restarts at the same spot.
  if (s2.run !== s1.run) results.push(`info ${ENGINE} stems A/B: restarted once at ${s2.t.toFixed(2)} s (master had not caught up)`);
  await ab.click();
  await sleep(300);
  await pauseBtn.click();
  const p1 = await E();
  await sleep(600);
  const p2 = await E();
  assert(!p2.playing && p2.t === p1.t, `paused position moved ${p1.t} -> ${p2.t}`);
  await playBtn.click();
  await sleep(800);
  const s3 = await E();
  assert(s3.playing && s3.t > p2.t && s3.t < p2.t + 1.5, `resume ${p2.t} -> ${JSON.stringify(s3)}`);
  await pauseBtn.click();
  const { log, info } = await sp.evaluate(() => ({ log: window.__tymixStems.debugLog.slice(), info: window.__tymixStems.debugInfo() }));
  const SEG = info.seg;
  const sr = ids.sr;
  const runs = new Map();
  for (const x of log) {
    if (!runs.has(x.run)) runs.set(x.run, []);
    runs.get(x.run).push(x);
  }
  const problems = [];
  for (const [run, xs] of runs) {
    const { t0, pos0 } = xs[0];
    const byK = new Map();
    for (const x of xs) {
      if (x.t0 !== t0 || x.pos0 !== pos0) problems.push(`run ${run}: clock changed`);
      const want = t0 + (x.k * SEG + x.offset - pos0) / sr;
      if (Math.abs(want - x.at) > 1e-9) problems.push(`run ${run} seg ${x.k}: start ${x.at} off the clock ${want}`);
      if (!byK.has(x.k)) byK.set(x.k, []);
      byK.get(x.k).push(x);
    }
    const ks = [...byK.keys()].sort((a, b) => a - b);
    ks.forEach((k, i) => {
      const g = byK.get(k);
      const tracks = new Set(g.map((x) => x.track));
      if (ids.tracks.some((id) => !tracks.has(id))) problems.push(`run ${run} seg ${k}: a track is missing`);
      if (g.length !== tracks.size) problems.push(`run ${run} seg ${k}: scheduled twice`);
      if (new Set(g.map((x) => x.at)).size !== 1 || new Set(g.map((x) => x.offset)).size !== 1) problems.push(`run ${run} seg ${k}: tracks start apart`);
      if (i > 0 && k !== ks[i - 1] + 1) problems.push(`run ${run}: gap before seg ${k}`);
      const off = g[0].offset;
      if (i === 0 ? k * SEG + off !== pos0 : off !== 0) problems.push(`run ${run} seg ${k}: offset ${off}`);
    });
  }
  // Play, the jumps (two quick ones may merge while loading) and the resume.
  assert(runs.size >= 3, "runs: " + runs.size);
  assert(!problems.length, problems.slice(0, 6).join("; "));
  const resumed = runs.get(p2.run + 1)?.[0];
  assert(resumed && resumed.pos0 === Math.round(p2.t * sr), `resume starts where pause stopped: ${resumed?.pos0} vs ${p2.t * sr}`);
  assert(log.some((x) => x.track === ids.master), "the master runs along for a seamless A/B");
});

if (stemsState === "ready") await check("stems: a note pins the stems position; its time button jumps back there", async () => {
  await sp.evaluate(() => window.__tymixStems.seek(9.25));
  await sleep(300);
  const ta = sPanel.locator("textarea");
  await ta.focus();
  await ta.fill("Spurentest: Bass hier lauter");
  await sPanel.getByRole("button", { name: "Notiz speichern" }).click();
  await sPanel.getByText("Gespeichert.", { exact: true }).waitFor();
  const jump = sPanel.getByRole("button", { name: "T3-B ab 0:09 abspielen" });
  await jump.first().waitFor();
  await sp.evaluate(() => window.__tymixStems.seek(2));
  await jump.first().click();
  await sleep(600);
  const t = await sp.evaluate(() => window.__tymixStems.time());
  assert(t >= 9.2 && t < 11, "jumped to " + t);
  const pause = sPanel.getByRole("button", { name: "Pause", exact: true });
  if (await pause.count()) await pause.click();
  await noOverflow(sp, "stems 390 with notes");
  await sp.evaluate(() => window.scrollTo(0, 0));
  await shot(sp, "stems-390-page");
});

if (stemsState === "ready") await check("stems: master loading shows progress and can be cancelled; master or track failures stay recoverable", async () => {
  const chips = sPanel.getByRole("group", { name: "Versionen" }).getByRole("button");
  const stemsText = () => sPanel.locator(".mx-stems").textContent();
  const snapOf = () => sp.evaluate(() => window.__tymixStems?.snapshot() ?? null);
  // Another version and back: a fresh engine for T3-B, nothing loaded yet.
  const reopen = async ({ loadAll = true } = {}) => {
    await chips.filter({ hasNotText: "T3-B" }).first().click();
    await chips.filter({ hasText: /^T3-B/ }).first().click();
    await sPanel.getByRole("group", { name: "Wiedergabe" }).getByRole("button", { name: "Spuren · 4" }).click();
    await sPanel.getByRole("button", { name: /^Spuren laden/ }).click();
    if (!loadAll) return;
    await sp.waitForFunction(() => /Alle 4 Spuren geladen/.test(document.querySelector(".mx-song[data-open] .mx-stems")?.textContent ?? ""), null, { timeout: 90000 });
  };
  const isMaster = (u) => u.pathname === `/api/mixing/audio/${ids.master}`;
  const isStem = (u) => u.pathname === `/api/mixing/audio/${ids.tracks[1]}`;

  // (a) The dock A/B shows the master's progress; a second tap stays with the tracks.
  await reopen();
  const slow = async (route) => {
    await sleep(1500);
    await route.continue();
  };
  await sp.route(isMaster, slow);
  const dockAb = sPanel.locator(".mx-transport .mx-ab");
  await dockAb.click();
  await dockAb.filter({ hasText: /Master \d+ %/ }).waitFor({ timeout: 5000 });
  await sPanel.locator(".mx-now", { hasText: "Stereo-Master lädt" }).waitFor();
  await dockAb.click();
  await dockAb.filter({ hasText: "Spuren ⇄ Master" }).waitFor({ timeout: 5000 });
  const a = await snapOf();
  assert(a.view === "stems" && !a.wantMaster, "cancelled: " + JSON.stringify({ view: a.view, wantMaster: a.wantMaster }));
  // It may finish loading in the background; let it, then lift the delay.
  await sp.waitForFunction(() => ["ready", "unusable"].includes(window.__tymixStems.snapshot().master.state), null, { timeout: 90000 });
  await sp.unroute(isMaster, slow);
  assert((await snapOf()).view === "stems", "still on the tracks after the master arrived");

  // (b) A replaced master only switches A/B off; the tracks stay playable.
  await reopen();
  const replaced = (route) => route.fulfill({ status: 409, contentType: "application/json", body: '{"error":"x"}' });
  await sp.route(isMaster, replaced);
  await sPanel.getByRole("group", { name: "Spuren oder Stereo-Master" }).getByRole("button", { name: /Master/ }).click();
  await sp.waitForFunction(() => window.__tymixStems.snapshot().master.state === "unusable", null, { timeout: 30000 });
  await sp.unroute(isMaster, replaced);
  await sleep(500);
  const b = await snapOf();
  assert(b.phase !== "error" && b.view === "stems", "master failure kept the tracks: " + JSON.stringify({ phase: b.phase, view: b.view, error: b.error }));
  assert((await sPanel.locator(".mx-stems [role=alert]").count()) === 0, "no error alert for a failed master");
  assert(/inzwischen ersetzt/.test((await stemsText()) ?? ""), "reason shown");
  assert(await dockAb.isDisabled(), "dock A/B off without a usable master");

  // (c) A track fails: a clear message, and leaving for stereo starts afresh.
  const gone = (route) => route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"x"}' });
  // A failed load reads the catalog again at once (one read, answered; no
  // loop), the unchanged answer keeps the failed player, and the dock says
  // why. A fresh page load starts the 45 s catalog poll anew, so no regular
  // read falls into these steps (their duration is checked below).
  const t0 = Date.now();
  await sp.reload();
  await sPanel.waitFor({ timeout: 15000 });
  if (!(await sPanel.getAttribute("data-open"))) await sPanel.locator(".mx-song-head").click();
  await sp.evaluate(() => {
    window.__staleSeen = 0;
    window.addEventListener("mix:stale", () => window.__staleSeen++);
  });
  const reads = [];
  const onRead = (r) => {
    if (new URL(r.url()).pathname === "/api/mixing/catalog") reads.push({ at: Date.now(), req: r });
  };
  sp.on("request", onRead);
  const served = [];
  const goneTimed = async (route) => {
    served.push(Date.now());
    await gone(route);
  };
  await sp.route(isStem, goneTimed);
  await reopen({ loadAll: false });
  await sp.waitForFunction(() => !!window.__tymixStems, null, { timeout: 30000 });
  await sp.evaluate(() => {
    window.__tymixStems.__tag = "c";
  });
  await sPanel.locator(".mx-stems [role=alert]").waitFor({ timeout: 30000 });
  assert(served.length > 0, "the failing track was asked for");
  const since = () => reads.filter((x) => x.at >= served[0]);
  for (let i = 0; i < 40 && since().length === 0; i++) await sleep(100);
  const first = since()[0];
  assert(first, "catalog read again after the failed load");
  const lastGone = Math.max(...served.filter((t) => t <= first.at));
  assert(first.at - lastGone < 1500, "read at once: " + (first.at - lastGone) + " ms after the refusal");
  const answer = await first.req.response();
  assert(answer && answer.status() === 200, "read answered: " + (answer ? answer.status() : "none"));
  await sleep(2000);
  sp.off("request", onRead);
  assert(since().length === 1, "exactly one read after the refusal: " + since().length);
  assert((await sp.evaluate(() => window.__staleSeen)) === 1, "one stale signal");
  const kept = await sp.evaluate(() => ({ tag: window.__tymixStems?.__tag ?? null, phase: window.__tymixStems?.snapshot().phase ?? null }));
  assert(kept.tag === "c" && kept.phase === "error", "the unchanged answer kept the failed player: " + JSON.stringify(kept));
  assert(Date.now() - t0 < 40000, "steps ran inside one poll interval: " + (Date.now() - t0) + " ms");
  const why = (await snapOf())?.error ?? "";
  const dockSays = ((await sPanel.locator(".mx-now[data-alert]").textContent()) ?? "").trim();
  assert(why && dockSays === why, "dock names the failure: " + JSON.stringify({ why, dockSays }));
  await sp.unroute(isStem, goneTimed);
  await sPanel.getByRole("button", { name: "Zurück zu Stereo" }).click();
  const focused = await sp.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  assert(focused === "Stereo", "focus on the Stereo button, got " + focused);
  await sPanel.getByRole("group", { name: "Wiedergabe" }).getByRole("button", { name: "Spuren · 4" }).click();
  await sPanel.getByRole("button", { name: /^Spuren laden/ }).waitFor({ timeout: 5000 });
  assert((await sPanel.locator(".mx-stems [role=alert]").count()) === 0, "no old error after coming back");

  // (d) "Erneut versuchen" starts a fresh load at the same place.
  await sp.route(isStem, gone);
  await sPanel.getByRole("button", { name: /^Spuren laden/ }).click();
  await sPanel.locator(".mx-stems [role=alert]").waitFor({ timeout: 30000 });
  await sp.unroute(isStem, gone);
  await sPanel.getByRole("button", { name: "Erneut versuchen" }).click();
  await sp.waitForFunction(() => /Alle 4 Spuren geladen/.test(document.querySelector(".mx-song[data-open] .mx-stems")?.textContent ?? ""), null, { timeout: 90000 });
  assert((await sPanel.locator(".mx-stems [role=alert]").count()) === 0, "retry loaded without an error");
  const d = await snapOf();
  assert(d.phase === "ready" && !d.playing, "ready and paused after retry: " + JSON.stringify({ phase: d.phase, playing: d.playing }));
  await noOverflow(sp, "stems 390 after failures");
});

await check("stems share: the band gets the Spuren option only while the stems are shared", async () => {
  const pause = sPanel.getByRole("button", { name: "Pause", exact: true });
  if (await pause.count()) await pause.click();
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).click();
  await sPanel.getByText(/Spuren für die Band freigegeben seit/).waitFor();
  const bPanel = song(bp, "01");
  const openT3b = async () => {
    await bp.reload();
    await bPanel.locator(".mx-song-head").click();
    await bPanel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "T3-B", exact: true }).click();
  };
  await openT3b();
  await bPanel.getByRole("group", { name: "Wiedergabe" }).getByRole("button", { name: "Spuren · 4" }).waitFor();
  assert((await bPanel.getByRole("button", { name: /Spuren freigeben|Spuren-Freigabe/ }).count()) === 0, "no stems share controls for the band");
  await noOverflow(bp, "band 390 with Spuren option");
  await sPanel.getByRole("button", { name: "Spuren-Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).waitFor();
  await openT3b();
  await sleep(300);
  assert((await bPanel.getByRole("group", { name: "Wiedergabe" }).count()) === 0, "Spuren option gone after the revoke");
  await sPanel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
});

await check("stems withdrawn while the band has them open: gone without a reload", async () => {
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).click();
  await sPanel.getByText(/Spuren für die Band freigegeben seit/).waitFor();
  const bPanel = song(bp, "01");
  await bp.reload();
  await bPanel.locator(".mx-song-head").click();
  await bPanel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "T3-B", exact: true }).click();
  await bPanel.getByRole("group", { name: "Wiedergabe" }).getByRole("button", { name: "Spuren · 4" }).click();
  await bPanel.getByRole("button", { name: /^Spuren laden/ }).click();
  await bp.waitForFunction(
    () => {
      const root = document.querySelector(".mx-song[data-open] .mx-stems");
      return !!root && (/Alle \d+ Spuren geladen/.test(root.textContent ?? "") || !!root.querySelector("[role=alert]"));
    },
    null,
    { timeout: 90000 },
  );
  assert(await bp.evaluate(() => !!window.__tymixStems), "band engine open");
  // A fader suggestion of the band member, made on these stems.
  const suggestion = bPanel.getByText(/Mix-Vorschlag aus dem Spuren-Mixer/);
  if (stemsState === "ready") {
    await bPanel.getByRole("button", { name: "Testspur Drums stumm" }).click();
    await bPanel.getByRole("button", { name: "Als Mix-Vorschlag speichern" }).click();
    await suggestion.first().waitFor();
  }
  // The player's own check, before any catalog read: the same files under
  // the same release pass; after a hide and re-share in between (first
  // track unchanged) the server names a new release and the player stops.
  if (stemsState === "ready") {
    const same = await bp.evaluate(() => window.__tymixStems.debugVerify());
    assert(same.error === null && same.fails === 0 && same.verifiedAgo < 8000, "same release passes: " + JSON.stringify(same));
    await sPanel.getByRole("button", { name: "Spuren-Freigabe zurücknehmen" }).click();
    await sPanel.getByRole("button", { name: "Spuren freigeben" }).click();
    await sPanel.getByText(/Spuren für die Band freigegeben seit/).waitFor();
    const after = await bp.evaluate(() => window.__tymixStems.debugVerify());
    assert(/Freigabe oder Dateien dieser Version haben sich geändert/.test(after.error ?? ""), "re-shared release stops the player: " + JSON.stringify(after));
    // The page then drops that player with the next catalog read; open it again.
    await bp.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await bp.waitForFunction(() => window.__tymixStems === undefined, null, { timeout: 15000 });
    await bPanel.getByRole("button", { name: /^Spuren laden/ }).click();
    await bp.waitForFunction(() => !!window.__tymixStems && /Alle \d+ Spuren geladen/.test(document.querySelector(".mx-song[data-open] .mx-stems")?.textContent ?? ""), null, { timeout: 90000 });
    const fresh = await bp.evaluate(() => window.__tymixStems.debugVerify());
    assert(fresh.error === null && fresh.fails === 0, "new release opened again: " + JSON.stringify(fresh));
  }
  // Mika withdraws only the stems; the band's tab is checked again when it
  // comes back into view (and every 45 s while visible).
  await sPanel.getByRole("button", { name: "Spuren-Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).waitFor();
  await bp.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await bPanel.getByTestId("stems-stale").waitFor({ timeout: 15000 });
  assert(await bp.evaluate(() => window.__tymixStems === undefined), "engine stopped and dropped");
  // The suggestion was made on the withdrawn stems: gone without a reload.
  await bp.waitForFunction(() => !/Mix-Vorschlag aus dem Spuren-Mixer/.test(document.querySelector(".mx-song[data-open]")?.textContent ?? ""), null, { timeout: 10000 });
  assert((await suggestion.count()) === 0, "suggestion on withdrawn stems hidden");
  assert((await bPanel.locator(".mx-stems").count()) === 0, "mixer gone");
  assert((await bPanel.getByRole("group", { name: "Wiedergabe" }).count()) === 0, "Spuren option gone");
  const status = await bp.evaluate(async (id) => (await fetch(`/api/mixing/audio/${id}`, { headers: { range: "bytes=0-1" } })).status, ids.tracks[0]);
  assert(status === 404, "stem audio refused: " + status);
  await noOverflow(bp, "band 390 stems withdrawn");
  await shot(bp, "band-stems-withdrawn-390");
  await sPanel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
});

// Play on the tracks while the player code still downloads; meanwhile the
// stems are withdrawn (back to stereo, which the band member plays) and shared
// again. The late code must not start that old request on the new release.
if (stemsState === "ready") await check("stems: a start waiting for the player code never begins after a withdrawal and a new share", async () => {
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).click();
  await sPanel.getByText(/Spuren für die Band freigegeben seit/).waitFor();
  // A new page of the band member: the player code is not loaded there yet.
  const p = await phone.newPage();
  const held = [];
  let hold = true;
  const isScript = (u) => u.pathname.startsWith("/_next/static/chunks/");
  const park = (route) => {
    if (hold) held.push(route);
    else return route.continue();
  };
  const release = async () => {
    hold = false;
    for (const r of held.splice(0)) await r.continue().catch(() => undefined);
  };
  try {
    await p.goto(BASE + "/mixing");
    const panel = song(p, "01");
    await panel.waitFor({ timeout: 15000 });
    if (!(await panel.getAttribute("data-open"))) await panel.locator(".mx-song-head").click();
    await panel.getByRole("group", { name: "Versionen" }).getByRole("button", { name: "T3-B", exact: true }).click();
    const playback = panel.getByRole("group", { name: "Wiedergabe" });
    await playback.getByRole("button", { name: "Spuren · 4" }).waitFor();
    const reread = async () => {
      const got = p.waitForResponse((r) => new URL(r.url()).pathname === "/api/mixing/catalog", { timeout: 10000 });
      await p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      assert((await got).status() === 200, "catalog read");
      await sleep(300);
    };
    // From here on every script download waits: the next taps ask for the player code.
    await p.route(isScript, park);
    await playback.getByRole("button", { name: "Spuren · 4" }).click();
    await panel.getByRole("button", { name: "Abspielen", exact: true }).click();
    await sleep(500);
    assert(held.length > 0, "player code held back");
    assert(await p.evaluate(() => window.__tymixStems === undefined), "no player while its code loads");
    // Mika withdraws the stems; the page learns it with the next catalog read.
    await sPanel.getByRole("button", { name: "Spuren-Freigabe zurücknehmen" }).click();
    await sPanel.getByRole("button", { name: "Spuren freigeben" }).waitFor();
    await reread();
    await panel.getByTestId("stems-stale").waitFor({ timeout: 5000 });
    assert((await playback.count()) === 0, "back to stereo, no Spuren option");
    // The band member plays the stereo file meanwhile.
    await panel.getByRole("button", { name: "Abspielen", exact: true }).click();
    // Mika shares the stems again (a new release); the page reads it.
    await sPanel.getByRole("button", { name: "Spuren freigeben" }).click();
    await sPanel.getByText(/Spuren für die Band freigegeben seit/).waitFor();
    await reread();
    await playback.getByRole("button", { name: "Spuren · 4" }).waitFor({ timeout: 5000 });
    // Now the player code arrives.
    await release();
    await sleep(2500);
    assert(await p.evaluate(() => window.__tymixStems === undefined), "the old start did not begin");
    assert((await playback.getByRole("button", { name: "Stereo", exact: true }).getAttribute("aria-pressed")) === "true", "still on stereo");
    if (!canSkipAudio) {
      const a = await p.evaluate(() => {
        const el = document.querySelector(".mx-song[data-open] audio");
        return { paused: el ? el.paused : true, t: el ? el.currentTime : 0 };
      });
      assert(!a.paused && a.t > 0.5, "stereo plays alone: " + JSON.stringify(a));
    }
    // A new tap on the tracks opens the new release as usual, at once: the
    // code had arrived (so the old start was really dropped, not still waiting).
    await playback.getByRole("button", { name: "Spuren · 4" }).click();
    const tap = await p.evaluate(() => {
      const before = !!window.__tymixStems;
      const btn = [...document.querySelectorAll(".mx-song[data-open] .mx-stems button")].find((b) => /^Spuren laden/.test((b.textContent ?? "").trim()));
      btn?.click();
      return { before, found: !!btn, after: !!window.__tymixStems };
    });
    assert(tap.found && !tap.before && tap.after, "new player on the tap, from code already there: " + JSON.stringify(tap));
    assert((await panel.getByTestId("stems-stale").count()) === 0, "no old notice on the new player");
    await noOverflow(p, "band 390 after the late player code");
  } finally {
    await release();
    await p.close();
  }
  await sPanel.getByRole("button", { name: "Spuren-Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Spuren freigeben" }).waitFor();
  await sPanel.getByRole("button", { name: "Freigabe zurücknehmen" }).click();
  await sPanel.getByRole("button", { name: "Für Band freigeben" }).waitFor();
});
await stemsCtx.close();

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

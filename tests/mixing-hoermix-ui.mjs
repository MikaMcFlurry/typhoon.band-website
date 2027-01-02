// Headless browser check of the Hörmix view on a LOCAL server, after
// tests/mixing-hoermix-e2e.mjs has published the two test files and shared
// the larger one (run via tests/mixing-local-check.sh hoermix).
// Args: <base> <adminPw> <bandPw> <outDir> <dir with node_modules/playwright-core> <work dir of the e2e>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [, , BASE, ADMIN_PW, BAND_PW, OUT, PW_DIR, WORK] = process.argv;
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE ?? "")) throw Error("Only for local servers");
mkdirSync(OUT, { recursive: true });
const pw = createRequire(path.join(PW_DIR, "x.js"))("playwright-core");
const browser = await pw.chromium.launch({ headless: true, executablePath: process.env.PW_EXE || undefined, args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] });
const BIG = readFileSync(path.join(WORK, "hoermix-export", "Testlied-08b.mp3"));
const CMP_A = readFileSync(path.join(WORK, "hoermix-export", "Testlied-Vergleich-Strophe.mp3"));
const sha = (b) => createHash("sha256").update(b).digest("hex");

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
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `hoermix-${name}.png`), fullPage: false });

async function login(page, role, pass, name) {
  await page.goto(BASE + "/mixing");
  if (role === "admin") await page.locator("label.st-chip", { hasText: "Admin" }).click();
  else await page.fill("#mx-name", name);
  await page.fill("#mx-pw", pass);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.getByRole("button", { name: "Abmelden" }).waitFor({ timeout: 15000 });
}
async function openSong(page, code) {
  // With a song order a number can show twice (the song, and the rest of a stored song): the song comes first.
  const s = page.locator(".mx-song").filter({ has: page.locator(".mx-song-code", { hasText: new RegExp(`^${code}$`) }) }).first();
  await s.locator(".mx-song-head").click();
  const panel = page.locator(".mx-song[data-open]");
  await panel.getByRole("group", { name: "Versionen" }).waitFor({ timeout: 15000 });
  return panel;
}
async function overflow(page) {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > w + 1 || r.left < -1) && getComputedStyle(el).position !== "fixed" && !el.closest("[aria-hidden=true]"))
        bad.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`);
    }
    return { scroll: document.documentElement.scrollWidth, w, bad: bad.slice(0, 5) };
  });
}

// The e2e left a song order saved: song 01 holds one recording (29.12.).
const TITLE = "Örnek Geheimtitel";
const recOf = (panel) => panel.getByRole("group", { name: "Aufnahme 29.12.", exact: true });

// ── Admin, desktop ────────────────────────────────────────────────────────
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  await login(page, "admin", ADMIN_PW);
  await check("admin: songs of the order by number with their titles, the rest apart", async () => {
    // textContent, not innerText: the heading styles upper-case the text on screen.
    const codes = await page.locator(".mx-song-code").allTextContents();
    const titles = await page.locator(".mx-song-title").allTextContents();
    assert(codes[0] === "01" && titles[0] === TITLE, "song 01: " + codes[0] + " " + titles[0]);
    assert(codes[1] === "02" && titles[1] === "Geheimtitel Zwei", "song 02: " + codes[1] + " " + titles[1]);
    await page.getByRole("heading", { name: "Noch keinem Lied zugeordnet" }).waitFor();
    await shot(page, "admin-lieder");
  });
  await check("admin: a song of the order shows its recordings by day, takes under their day, the latest open", async () => {
    const two = await openSong(page, "02");
    const days = await two.locator(".mx-rec-h").allTextContents();
    assert(days.join("|") === "Aufnahme 29.12.|Aufnahme 30.12.", "days: " + days.join("|"));
    const parts = await two.getByRole("group", { name: "Aufnahme 29.12.", exact: true }).locator(".mx-rec-sub").allTextContents();
    assert(parts.join("|") === "Take A|Take B", "takes of 29.12.: " + parts.join("|"));
    // Two recordings: every take button says its recording; only earlier mixes there, so no "Bisherige".
    const a = two.getByRole("button", { name: "Aufnahme 29.12. · Take A: Mix-Versionen" });
    await a.waitFor();
    const latest = two.getByRole("button", { name: "Aufnahme 30.12.: Produktionsmix" });
    assert((await latest.getAttribute("aria-pressed")) === "true", "the latest recording opens");
    await two.getByRole("heading", { name: "Version wählen · Aufnahme 30.12." }).waitFor();
    await two.locator(".mx-now", { hasText: /^02 · \S+ · 30\.12\. · / }).waitFor();
    await shot(page, "admin-lieder-aufnahmen");
    await a.click();
    await two.getByRole("heading", { name: "Version wählen · Aufnahme 29.12. · Take A" }).waitFor();
    await two.locator(".mx-song-head").click();
  });
  const panel = await openSong(page, "01");
  await check("admin: the current Hörmix opens first, marked current and not mastered", async () => {
    const takes = recOf(panel);
    const chips = await takes.getByRole("button").allInnerTexts();
    assert(
      chips.map((c) => c.split("\n")[0]).join("|") === "Bisherige Versionen|Produktionsmix|Aktueller Hörmix|Neu zum Vergleich|Hörvergleich",
      "takes: " + chips.join("|"),
    );
    assert(chips.at(-1).split("\n")[1] === "2 Ausschnitte", "comparison chip: " + chips.at(-1));
    assert((await takes.getByRole("button", { name: /Aktueller Hörmix/ }).getAttribute("aria-pressed")) === "true", "Hörmix take not selected");
    const versions = panel.getByRole("group", { name: "Versionen" });
    assert((await versions.getByRole("button", { name: "08b mit Orgel", exact: true }).getAttribute("aria-pressed")) === "true", "08b mit Orgel not selected");
    await versions.getByRole("button", { name: "08b ohne Orgel", exact: true }).waitFor();
    await panel.getByText("Aktuelle Hörfassung", { exact: true }).waitFor();
    await panel.getByText("MP3 · nicht gemastert", { exact: true }).waitFor();
    await panel.getByText(/Vor dem Mastering, nicht pegelgleich/).waitFor();
    await shot(page, "admin-desktop");
  });
  await check("admin: plays and seeks past the first 3 MiB", async () => {
    await panel.getByRole("button", { name: "Abspielen", exact: true }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && !a.paused && a.currentTime > 0.3;
    }, null, { timeout: 20000 });
    // 128 kbit/s: 210 s lie at about 3.4 MB.
    await page.evaluate(() => {
      document.querySelector(".mx-song[data-open] audio").currentTime = 210;
    });
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && !a.paused && a.currentTime > 210.5 && a.currentTime < 230;
    }, null, { timeout: 20000 });
    await panel.getByRole("button", { name: "Pause", exact: true }).click().catch(() => undefined);
  });
  await check("admin: download is complete and checked (size and sha256)", async () => {
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), panel.getByRole("button", { name: "Herunterladen" }).click()]);
    assert(dl.suggestedFilename() === `01 ${TITLE} 08b mit Orgel Aufnahme 29.12. (Hörmix, nicht gemastert).mp3`, "file name " + dl.suggestedFilename());
    const file = path.join(OUT, "download.mp3");
    await dl.saveAs(file);
    const got = readFileSync(file);
    assert(got.length === BIG.length && sha(got) === sha(BIG), "downloaded bytes differ");
    await panel.getByText("Vollständig geladen und geprüft (Größe und Prüfsumme).").waitFor();
    await shot(page, "admin-download");
  });
  await check("admin: the production mix is still there, marked as earlier", async () => {
    await recOf(panel).getByRole("button", { name: /Produktionsmix/ }).click();
    await panel.getByText("Frühere Fassung", { exact: true }).first().waitFor();
    await shot(page, "admin-earlier");
  });
  await check("admin: the new version to compare is marked new, not better, and not yet ready", async () => {
    await recOf(panel).getByRole("button", { name: /Neu zum Vergleich/ }).click();
    await panel.locator(".mx-badge", { hasText: /^Neu zum Vergleich$/ }).waitFor();
    await panel.locator(".mx-badge", { hasText: /^Noch nicht bewerbungsfertig$/ }).waitFor();
    assert((await panel.locator(".mx-badge", { hasText: /^(Frühere Fassung|Aktuelle Hörfassung)$/ }).count()) === 0, "marked earlier or current");
    await shot(page, "admin-neu-zum-vergleich");
  });
  await check("admin: a note draft stays with its version, not carried to a comparison", async () => {
    const note = panel.getByLabel(/^Notiz zu /);
    const blaeser = panel.getByRole("radio", { name: "Bläser", exact: true });
    const none = panel.getByRole("radio", { name: "Keine", exact: true });
    await note.fill("Entwurf zur neuen Fassung");
    await panel.locator("label.mx-chip-cat", { hasText: "Bläser" }).click();
    await recOf(panel).getByRole("button", { name: /Hörvergleich/ }).click();
    await panel.getByRole("group", { name: "Fassungen in diesem Ausschnitt" }).waitFor();
    assert((await note.inputValue()) === "", "draft carried to the comparison");
    assert((await none.isChecked()) && !(await blaeser.isChecked()), "category carried to the comparison");
    await recOf(panel).getByRole("button", { name: /Neu zum Vergleich/ }).click();
    await panel.locator(".mx-badge", { hasText: /^Neu zum Vergleich$/ }).waitFor();
    assert((await note.inputValue()) === "Entwurf zur neuen Fassung", "draft not back on its version");
    assert(await blaeser.isChecked(), "category not back on its version");
    await note.fill("");
    await panel.locator("label.mx-chip-cat", { hasText: "Keine" }).click();
  });
  await check("admin: a comparison jumps to each version, shows which one plays, and pins notes to it", async () => {
    await recOf(panel).getByRole("button", { name: /Hörvergleich/ }).click();
    await panel.getByRole("heading", { name: "Ausschnitt wählen" }).waitFor();
    const passages = panel.getByRole("group", { name: "Ausschnitte" });
    assert((await passages.getByRole("button", { name: "ab 0:16 Strophe", exact: true }).getAttribute("aria-pressed")) === "true", "first passage not selected");
    await panel.locator(".mx-badge", { hasText: /^Noch nicht bewerbungsfertig$/ }).waitFor();
    await panel.getByText("MP3 · gleich laut · nicht gemastert", { exact: true }).waitFor();
    await panel.getByText(/4 Fassungen nacheinander, gleich laut und nicht gemastert: V1, 08b, 09, Assistenten\./).waitFor();
    const marks = panel.getByRole("group", { name: "Fassungen in diesem Ausschnitt" });
    assert((await marks.getByRole("button").count()) === 4, "four versions");
    await marks.getByRole("button", { name: "09 ab 0:18 abspielen" }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && !a.paused && a.currentTime >= 18 && a.currentTime < 27;
    }, null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector(".mx-song[data-open] .mx-chip-mark[aria-current='true']")?.textContent?.startsWith("09"), null, { timeout: 10000 });
    await panel.locator(".mx-now", { hasText: /^Jetzt 09 · / }).waitFor();
    assert((await panel.locator(".mx-tick-mark").count()) === 3, "three version starts on the seek bar");
    // A place taken at 09, then a jump to V1 before writing: the place goes with it.
    await panel.getByRole("button", { name: "Pause", exact: true }).click().catch(() => undefined);
    const note = panel.getByLabel(/^Notiz zu Hörvergleich /);
    await note.focus();
    await panel.getByRole("checkbox", { name: /^An Stelle .* · 09 anheften$/, checked: true }).waitFor({ timeout: 5000 });
    await marks.getByRole("button", { name: "V1 ab 0:00 abspielen" }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && a.currentTime < 9;
    }, null, { timeout: 10000 });
    await panel.getByRole("checkbox", { name: /^An Stelle .* · V1 anheften$/, checked: false }).waitFor({ timeout: 5000 });
    await panel.getByRole("button", { name: "Pause", exact: true }).click().catch(() => undefined);
    await panel.getByRole("heading", { name: "Hörvergleich bewerten" }).waitFor();
    assert((await panel.getByRole("group", { name: "Bewertung 1 bis 5" }).count()) === 0, "no stars for a passage of several versions");
    // The note of the e2e, with the version that was playing.
    await panel.getByRole("button", { name: /0:19 · 09 abspielen$/ }).waitFor();
    await panel.getByRole("button", { name: "Pause", exact: true }).click().catch(() => undefined);
    await shot(page, "admin-hoervergleich");
  });
  await check("admin: another passage starts at its beginning, not at the time of the last one", async () => {
    const passages = panel.getByRole("group", { name: "Ausschnitte" });
    const marks = panel.getByRole("group", { name: "Fassungen in diesem Ausschnitt" });
    // Passage A (about 36 s) at its last version, past the end of passage B (about 26 s).
    await marks.getByRole("button", { name: "Assistenten ab 0:27 abspielen" }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && !a.paused && a.currentTime >= 27;
    }, null, { timeout: 20000 });
    await passages.getByRole("button", { name: "ab 1:27 Bläser", exact: true }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && a.duration > 0 && a.duration < 30 && a.currentTime < 2;
    }, null, { timeout: 20000 });
    await panel.locator(".mx-now", { hasText: /^Jetzt V1 · / }).waitFor();
    await passages.getByRole("button", { name: "ab 0:16 Strophe", exact: true }).click();
    await page.waitForFunction(() => {
      const a = document.querySelector(".mx-song[data-open] audio");
      return a && a.duration > 30 && a.currentTime < 2;
    }, null, { timeout: 20000 });
    await panel.getByRole("button", { name: "Pause", exact: true }).click().catch(() => undefined);
  });
  await check("admin: a comparison downloads whole and checked", async () => {
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), panel.getByRole("button", { name: "Herunterladen" }).click()]);
    assert(dl.suggestedFilename() === `01 ${TITLE} ab 0.16 Strophe Aufnahme 29.12. (Hörvergleich, nicht gemastert).mp3`, "file name " + dl.suggestedFilename());
    const file = path.join(OUT, "download-vergleich.mp3");
    await dl.saveAs(file);
    assert(sha(readFileSync(file)) === sha(CMP_A), "downloaded bytes differ");
  });
  await ctx.close();
}

// ── Admin, phone ──────────────────────────────────────────────────────────
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await login(page, "admin", ADMIN_PW);
  await openSong(page, "01");
  await check("admin phone: no sideways overflow", async () => {
    const o = await overflow(page);
    assert(o.scroll <= o.w && o.bad.length === 0, `overflow ${o.scroll}>${o.w} ${o.bad.join(" | ")}`);
    await shot(page, "admin-phone");
  });
  await check("admin small phone (320 px): no sideways overflow", async () => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.waitForTimeout(300);
    const o = await overflow(page);
    assert(o.scroll <= o.w && o.bad.length === 0, `overflow ${o.scroll}>${o.w} ${o.bad.join(" | ")}`);
    await shot(page, "admin-phone-320");
  });
  await ctx.close();
}

// ── Band, phone: only the shared variant, no download ─────────────────────
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await login(page, "band", BAND_PW, "Band Test");
  const panel = await openSong(page, "01");
  await check("band: the shared Hörmix only, no download button", async () => {
    assert((await page.locator(".mx-song[data-open] .mx-song-title").textContent()) === TITLE, "song title");
    const versions = panel.getByRole("group", { name: "Versionen" });
    await versions.getByRole("button", { name: "08b mit Orgel", exact: true }).waitFor();
    assert((await versions.getByRole("button", { name: "08b ohne Orgel", exact: true }).count()) === 0, "unshared variant visible");
    assert((await panel.getByRole("button", { name: "Herunterladen" }).count()) === 0, "download offered to the band");
    await panel.getByText("Aktuelle Hörfassung", { exact: true }).waitFor();
    const o = await overflow(page);
    assert(o.scroll <= o.w && o.bad.length === 0, `overflow ${o.scroll}>${o.w}`);
    await shot(page, "band-phone");
  });
  await ctx.close();
}

await browser.close();
console.log(results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall ok");
process.exit(failures ? 1 : 0);

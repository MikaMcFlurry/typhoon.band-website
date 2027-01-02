// Headless UI check of the change-package panel against a LOCAL placeholder
// server, run by tests/mixing-local-check.sh right after
// tests/mixing-handoff-e2e.mjs on the same server: by then the pilot has
// delivered mixes without master "V2 Originalorgel" and "V3 Originalorgel"
// (V3 after a withdrawal request that came too late) and accepted notes on V3
// whose packages were withdrawn or failed, so they are free again.
// Args: <base> <adminPw> <outDir> <dir containing node_modules/playwright-core>
// Optional env PW_EXE: browser executable to use instead of Playwright's own.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";

const [, , BASE, ADMIN_PW, OUT, PW_DIR] = process.argv;
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE ?? "")) throw Error("Only for local servers");
mkdirSync(OUT, { recursive: true });
const require = createRequire(path.join(PW_DIR, "x.js"));
const pw = require("playwright-core");
const browser = await pw.chromium.launch({ headless: true, executablePath: process.env.PW_EXE || undefined, args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] });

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
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `handoff-${name}.png`), fullPage: false });

async function noOverflow(page, label) {
  const o = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > w + 1 || r.left < -1)) {
        if (getComputedStyle(el).position === "fixed" || el.closest("[aria-hidden=true]")) continue;
        bad.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
    return { scroll: document.documentElement.scrollWidth, w, bad: bad.slice(0, 5) };
  });
  assert(o.scroll <= o.w && o.bad.length === 0, `${label}: overflow ${o.scroll}>${o.w} ${o.bad.join(" | ")}`);
}
/** Controls in the panel below 44 px height. */
async function smallTargets(page) {
  return page.evaluate(() => {
    const box = document.querySelector("section[aria-labelledby=mx-handoff-h]");
    const out = [];
    for (const el of box?.querySelectorAll("button, a[href], select, label.mx-check") ?? []) {
      const r = el.getBoundingClientRect();
      if (!r.width || getComputedStyle(el).visibility === "hidden") continue;
      if (r.height < 43.5) out.push(`${el.tagName.toLowerCase()}:${(el.textContent || "").trim().slice(0, 24)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  });
}

const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const ap = await ctx.newPage();
const panel = ap.locator("section[aria-labelledby=mx-handoff-h]");
const song01 = ap.locator(".mx-song").filter({ has: ap.locator(".mx-song-code", { hasText: /^01$/ }) });

await check("admin login, notes tab shows the change-package panel with the free notes of V3", async () => {
  await ap.goto(BASE + "/mixing");
  await ap.locator("label.st-chip", { hasText: "Admin" }).click();
  await ap.fill("#mx-pw", ADMIN_PW);
  await ap.getByRole("button", { name: "Anmelden" }).click();
  await ap.getByRole("button", { name: "Abmelden" }).waitFor({ timeout: 15000 });
  await ap.getByRole("button", { name: "Notizen & Export" }).click();
  await panel.getByRole("heading", { name: "Änderungspaket an die Mischung" }).waitFor({ timeout: 15000 });
  await panel.locator("#mx-handoff-entry").waitFor({ timeout: 15000 });
  const options = await panel.locator("#mx-handoff-entry option").allTextContents();
  assert(options.length === 2 && /^01 .* · V3 Originalorgel \(nicht gemastert\) \(3\)$/.test(options[1]), "options " + options.join(" | "));
  assert((await panel.locator("#mx-handoff-entry option").nth(1).isDisabled()) === false, "V3 can get a package");
  const badges = await panel.locator(".mx-badge").allTextContents();
  assert(badges.includes("Geliefert als V2") && badges.includes("Geliefert als V3"), "delivered packages listed: " + badges.join(" | "));
  const late = await panel.locator(".mx-note").filter({ has: ap.locator(".mx-badge", { hasText: /^Geliefert als V3$/ }) }).allTextContents();
  assert(late.length === 1 && late[0].includes("War schon fertig: Der Rückzug kam zu spät."), "the late withdrawal is explained: " + late.join(" | "));
  assert((await panel.getByText("War schon fertig: Der Rückzug kam zu spät.").count()) === 1, "only for that package");
  // The list names the song as the portal does, not by the file name.
  const meta = await panel.locator(".mx-note .mx-note-meta").first().allTextContents();
  assert(/^01 /.test(meta[0] ?? "") && /Aufnahme \d{2}\.\d{2}\./.test(meta[0] ?? ""), "package meta: " + meta.join(" | "));
  assert(!badges.some((b) => b.startsWith("Freigegeben")), "nothing open yet: " + badges.join(" | "));
  assert((await panel.getByRole("button", { name: "Zurückziehen" }).count()) === 0, "nothing to withdraw");
});

const focused = () => ap.evaluate(() => document.activeElement?.id ?? "");

await check("authorise two of three notes in two steps; the package shows as waiting", async () => {
  await panel.locator("#mx-handoff-entry").selectOption({ index: 1 });
  const boxes = panel.locator("label.mx-check input[type=checkbox]");
  assert((await boxes.count()) === 3, "three notes");
  assert((await boxes.evaluateAll((b) => b.every((x) => x.checked))) === true, "all preselected");
  const texts = await panel.locator("label.mx-check").allTextContents();
  assert(/00:20|0:20/.test(texts[0]) && texts[0].includes("Schluss kürzer ausblenden"), "sorted by time: " + texts.join(" | "));
  await boxes.nth(2).uncheck();
  assert(/Mix V3 \(nicht gemastert\) · .*Originalorgel/.test(await panel.locator("#mx-handoff-full").innerText()), "the full version name under the list");
  await panel.getByRole("button", { name: "An die Mischung freigeben …" }).click();
  const confirm = panel.getByRole("group", { name: "Freigabe bestätigen" });
  await confirm.getByText(/^2 Notizen für „01 .* · V3 Originalorgel \(nicht gemastert\)“ verbindlich freigeben\?/).waitFor();
  assert((await focused()) === "mx-handoff-ask", "focus on the question: " + (await focused()));
  await noOverflow(ap, "confirm 1280");
  assert(JSON.stringify(await smallTargets(ap)) === "[]", "small targets " + JSON.stringify(await smallTargets(ap)));
  await shot(ap, "bestaetigen-1280");
  await confirm.getByRole("button", { name: "Abbrechen" }).click();
  assert((await confirm.count()) === 0, "cancel closes the confirmation");
  assert((await focused()) === "mx-handoff-go", "focus back on the button: " + (await focused()));
  await panel.getByRole("button", { name: "An die Mischung freigeben …" }).click();
  await confirm.getByRole("button", { name: "Verbindlich an die Mischung freigeben" }).click();
  await panel.getByRole("status").filter({ hasText: /^Änderungspaket freigegeben: 2 Notizen\. Es wartet jetzt auf Abholung\.$/ }).waitFor({ timeout: 10000 });
  await panel.locator(".mx-badge", { hasText: "Freigegeben · wartet auf Abholung" }).waitFor();
  assert((await focused()) === "mx-handoff-status", "focus on the result: " + (await focused()));
  // The note left over cannot get a package while this one runs: offered, but not choosable.
  const left = await panel.locator("#mx-handoff-entry option").allTextContents();
  assert(left.length === 2 && /\(1\) – ein Paket läuft schon$/.test(left[1]), "one note left, blocked: " + left.join(" | "));
  assert((await panel.locator("#mx-handoff-entry option").nth(1).isDisabled()) === true, "the blocked version is disabled");
  await noOverflow(ap, "after authorise 1280");
  await shot(ap, "freigegeben-1280");
});

await check("withdraw with confirmation; the notes are free again", async () => {
  const withdrawn = panel.locator(".mx-badge", { hasText: /^Zurückgezogen$/ });
  const before = await withdrawn.count();
  const trigger = panel.getByRole("button", { name: /^Zurückziehen ?: 01 .*V3 Originalorgel$/ });
  await trigger.click();
  const ask = panel.getByRole("group", { name: /^Rückzug bestätigen: 01 .*V3 Originalorgel$/ });
  await ask.getByText("Paket sofort zurückziehen? Deine Notizen bleiben erhalten und können neu gewählt werden.").waitFor();
  assert((await focused()).startsWith("mx-wd-ask-"), "focus on the question: " + (await focused()));
  await ask.getByRole("button", { name: "Abbrechen" }).click();
  assert((await focused()).startsWith("mx-wd-") && !(await focused()).startsWith("mx-wd-ask-"), "focus back on the button: " + (await focused()));
  await trigger.click();
  await ask.getByRole("button", { name: "Ja, zurückziehen" }).click();
  await panel.locator(".mx-badge", { hasText: "Freigegeben · wartet auf Abholung" }).waitFor({ state: "detached", timeout: 10000 });
  assert((await withdrawn.count()) === before + 1, "not picked up yet: withdrawn at once");
  await panel.getByRole("status").filter({ hasText: /^Paket zurückgezogen\. Die Notizen sind wieder frei\.$/ }).waitFor();
  assert((await focused()) === "mx-handoff-status", "focus on the result: " + (await focused()));
  const options = await panel.locator("#mx-handoff-entry option").allTextContents();
  assert(/\(3\)$/.test(options[1] ?? ""), "all three notes free again: " + options.join(" | "));
});

await check("phone widths 390 and 320: no overflow, 44 px targets", async () => {
  await panel.locator("#mx-handoff-entry").selectOption({ index: 1 });
  await panel.getByRole("button", { name: "An die Mischung freigeben …" }).click();
  for (const [w, h] of [[390, 844], [320, 640]]) {
    await ap.setViewportSize({ width: w, height: h });
    await sleep(300);
    await noOverflow(ap, `panel ${w}`);
    const small = await smallTargets(ap);
    assert(small.length === 0, `${w}: small targets ${small.join(", ")}`);
    await panel.scrollIntoViewIfNeeded();
    await shot(ap, `panel-${w}`);
  }
  await panel.getByRole("group", { name: "Freigabe bestätigen" }).getByRole("button", { name: "Abbrechen" }).click();
  await ap.setViewportSize({ width: 1280, height: 860 });
});

await check("the delivered mixes without master are labelled, the newest plays in the song panel; V1 stays", async () => {
  await ap.getByRole("button", { name: "Mixe" }).click();
  await song01.waitFor({ timeout: 15000 });
  if (!(await song01.getAttribute("data-open"))) await song01.locator(".mx-song-head").click();
  const prod = song01.getByRole("group", { name: "Take" }).getByRole("button", { name: /^Produktionsmix/ });
  if ((await prod.getAttribute("aria-pressed")) !== "true") await prod.click();
  const chips = await song01.getByRole("group", { name: "Versionen" }).getByRole("button").allTextContents();
  assert(
    JSON.stringify(chips) === JSON.stringify(["V3 Originalorgel nicht gemastert", "V2 Originalorgel nicht gemastert", "V1 Originalorgel"]),
    "newest first, the mixes without master say so: " + chips.join(","),
  );
  const labelIs = (re) => ap.waitForFunction((src) => new RegExp(src).test(document.querySelector(".mx-song[data-open] .mx-entry p.text-chalk")?.textContent ?? ""), re.source, { timeout: 10000 });
  const kind = song01.locator(".mx-entry .mx-badge", { hasText: /^Mix · nicht gemastert$/ });
  await song01.getByRole("group", { name: "Versionen" }).getByRole("button", { name: /^V2 Originalorgel/ }).click();
  await labelIs(/^Mix V2 \(nicht gemastert\)/);
  await song01.locator(".mx-entry .mx-badge", { hasText: "Hörmix (MP3) · nicht gemastert" }).waitFor();
  await kind.waitFor();
  await song01.getByRole("group", { name: "Versionen" }).getByRole("button", { name: /^V3 Originalorgel/ }).click();
  await labelIs(/^Mix V3 \(nicht gemastert\)/);
  await song01.locator(".mx-entry .mx-badge", { hasText: "Hörmix (MP3) · nicht gemastert" }).waitFor();
  await kind.waitFor();
  assert((await song01.getByRole("button", { name: "Für Band freigeben" }).count()) === 1, "not shared");
  // exact: the note buttons "… ab 0:20 abspielen" also contain the word.
  await song01.getByRole("button", { name: "Abspielen", exact: true }).click();
  await ap.waitForFunction(() => (document.querySelector(".mx-song[data-open] audio")?.currentTime ?? 0) > 1.2, null, { timeout: 15000 });
  await song01.getByRole("button", { name: "Pause", exact: true }).click();
  await noOverflow(ap, "song panel 1280");
  await shot(ap, "v3-nicht-gemastert-1280");
  await song01.getByRole("group", { name: "Versionen" }).getByRole("button", { name: /^V1 Originalorgel/ }).click();
  await song01.locator(".mx-entry .mx-badge", { hasText: /^Hörmix \(MP3\)$|Master/ }).first().waitFor();
  assert((await song01.locator(".mx-entry .mx-badge", { hasText: "nicht gemastert" }).count()) === 0, "V1 is the mastered set");
  await song01.locator(".mx-entry .mx-badge", { hasText: /^Produktionsmix$/ }).waitFor();
});

await browser.close();
console.log("[handoff ui]\n" + results.join("\n"));
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);

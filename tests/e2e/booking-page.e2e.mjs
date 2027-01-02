// Browser test (npm run test:e2e) of the public booking page, Phase A go-live T20 (mobile + desktop) and T23 (a clear
// booking error message). The REAL page (app/book/page.tsx: booking form, link notice, payment return) is bundled with
// the app's stylesheet and rendered in Chromium on a phone (390×844) and a desktop (1366×900). The server is mocked
// with page.route: /api/public/availability answers a fixed stay, /api/public/checkout answers 409 / 423 / 429.
// Checked: no horizontal overflow, prices and the pay button visible, the total sent to checkout is the one shown, and
// each refusal shows its own message in the page's language (lib/booking-errors-core.ts). Pre-installed Playwright only.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import ts from "typescript";
import { appStyles, bundle } from "./bundle.mjs";

const require = createRequire(import.meta.url);
function skip(why) {
  const optional = process.env.E2E_OPTIONAL === "1";
  console.log(`# ${optional ? "SKIP" : "FAIL"} booking-page e2e: ${why}`);
  process.exit(optional ? 0 : 1);
}
let chromium;
try { ({ chromium } = require("playwright")); } catch (e) { skip(`playwright is not installed (${String(e.message).split("\n")[0]})`); }
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");

/** A TypeScript module of the app, for the expected texts (the same ones the page renders). */
function tsModule(path) {
  const js = ts.transpileModule(readFileSync(resolve(ROOT, path), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const m = { exports: {} };
  new Function("module", "exports", "require", js)(m, m.exports, require);
  return m.exports;
}
const { CHECKOUT_ERROR_TEXT, checkoutErrorKey } = tsModule("lib/booking-errors-core.ts");

const ENTRY = `
import { createRoot } from "react-dom/client";
import BookPage from "./app/book/page";
createRoot(document.getElementById("root")!).render(<BookPage />);
`;
const HTML = `<!doctype html><html lang="el"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Book direct</title><link rel="stylesheet" href="/styles.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

const IN = "2027-07-10", OUT = "2027-07-13";
const FEE = { mode: "charge", value: 0.3, type: "percent" };
const plan = (key, name, totalCents, extra = {}) => ({ key, name, adjustmentPercent: 0, directPercent: 5, cancellationDays: 7, refundPercent: 100, totalCents, standardCents: Math.round(totalCents / 0.95), directSavingCents: Math.round(totalCents / 0.95) - totalCents, couponCents: 0, promotions: [], terms: { payNowPercent: 30, payNowCents: Math.round(totalCents * 0.3), balanceCents: totalCents - Math.round(totalCents * 0.3), autoChargeDays: 7, atHotel: false, fullPrepayment: false }, ...extra });
const AVAILABILITY = {
  ok: true, bookingOpen: true, lastMinute: false, lastMinuteDays: 7, nights: 3, cancellationDays: 7, directDiscountPercent: 5, coupon: null,
  balancePolicy: { fullPayment: false, depositPercent: 30, autoChargeDays: 7 }, policyText: "",
  cardPayment: { gateway: "Stripe", mode: "capture", note: "", fee: FEE },
  rooms: [{ roomType: "double", code: "101", name: "Double room with a long name and sea view balcony", description: "A bright room a few steps from the beach.", capacity: 2, amenities: [], characteristics: [], images: [], availableCount: 2, roomIds: [1], oneNightSurchargePercent: 0, minNights: 1,
    plans: [plan("flexible", "Flexible", 36000), plan("non_refundable", "Non-refundable", 32400, { refundPercent: 0, cancellationDays: 0, terms: { payNowPercent: 100, payNowCents: 32400, balanceCents: 0, autoChargeDays: null, atHotel: false, fullPrepayment: true } })] }],
  minStay: [], extras: [],
  charges: [{ id: 1, name: "Cleaning", category: "fee", amount_cents: 2500, multiplier: 1, total_cents: 2500, calculation_mode: "per_booking" }, { id: 2, name: "Climate resilience fee", category: "climate_resilience", amount_cents: 150, multiplier: 3, total_cents: 450, calculation_mode: "per_room_night" }],
  closed: null,
};
// What the form must send / show: 360 + 25 + 4.50 = 389.50, card fee 0.3 % = 1.17 → 390.67.
const SUBTOTAL = 36000 + 2500 + 450, CARD_FEE = Math.round(SUBTOTAL * 0.003), TOTAL = SUBTOTAL + CARD_FEE;
const REFUSALS = [[409, "ROOM_UNAVAILABLE"], [423, "BOOKING_CLOSED"], [429, "TOO_MANY"]];
const DEVICES = [
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, lang: "el" },
  { name: "desktop", viewport: { width: 1366, height: 900 }, lang: "en" },
];

const js = bundle(ROOT, ENTRY), css = appStyles(ROOT);
let browser;
try { browser = await chromium.launch(); } catch (e) { skip(`no Chromium for Playwright (${String(e.message).split("\n")[0]})`); }
let n = 0;
const ok = (what) => console.log(`ok ${++n} - ${what}`);
try {
  for (const device of DEVICES) {
    const { name, lang, ...options } = device;
    const context = await browser.newContext(options);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    let refusal = REFUSALS[0];
    const sent = [];
    await page.route("http://book.test/**", (route) => {
      const url = new URL(route.request().url()), p = url.pathname;
      if (p === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: js });
      if (p === "/styles.css") return route.fulfill({ contentType: "text/css", body: css });
      if (p === "/api/public/availability") return route.fulfill({ contentType: "application/json", body: JSON.stringify(AVAILABILITY) });
      if (p === "/api/public/checkout") { sent.push(route.request().postDataJSON()); return route.fulfill({ status: refusal[0], contentType: "application/json", body: JSON.stringify({ ok: false, error: refusal[1] }) }); }
      if (p.startsWith("/api/")) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      if (/\.(png|jpe?g|webp|svg)$/.test(p)) return route.fulfill({ contentType: "image/png", body: PNG });
      return route.fulfill({ contentType: "text/html", body: HTML });
    });
    await page.goto(`http://book.test/book?lang=${lang}&checkIn=${IN}&checkOut=${OUT}&adults=2`);
    const t = (k) => CHECKOUT_ERROR_TEXT[lang][k];
    const noOverflow = async (where) => {
      const o = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: document.documentElement.clientWidth }));
      if (process.env.PROBE && !(o.doc <= o.vw)) console.log(await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5).slice(0, 12).map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().left)}-${Math.round(e.getBoundingClientRect().right)} ${getComputedStyle(e).width}`).join("\n")));
      assert.ok(o.doc <= o.vw && o.body <= o.vw, `${name} ${where}: page wider than the screen (${JSON.stringify(o)})`);
    };
    const inView = async (locator, what) => {
      await locator.scrollIntoViewIfNeeded();
      assert.equal(await locator.isVisible(), true, `${name}: ${what} visible`);
      const box = await locator.boundingBox(), vw = options.viewport.width;
      assert.ok(box && box.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= vw + 0.5, `${name}: ${what} inside the screen width (${JSON.stringify(box)})`);
    };
    const search = page.locator(".searchBox button.primary");
    await search.waitFor({ timeout: 15_000 });
    assert.equal(await page.evaluate(() => document.documentElement.lang), lang);
    await noOverflow("search");
    await inView(search, "search button");
    await search.click();
    const rate = page.locator(".rate").first();
    await rate.waitFor({ timeout: 10_000 });
    await noOverflow("results");
    const euro = (c) => new Intl.NumberFormat(lang === "el" ? "el-GR" : "en-GB", { style: "currency", currency: "EUR" }).format(c / 100);
    const price = rate.locator("b");
    await inView(price, "room price");
    assert.match((await price.innerText()).replace(/\s/g, " "), new RegExp(euro(36000).replace(/[.$]/g, "\\$&").replace(/\s/g, "\\s")), `${name}: the flexible price ${euro(36000)} shown`);
    ok(`${name} (${lang}): search and results fit the screen, prices visible`);

    await rate.click();
    const form = page.locator("form.guestForm");
    await form.waitFor({ timeout: 10_000 });
    await noOverflow("guest form");
    // the total with the card fee, as checkout will charge it
    assert.ok((await page.locator("main.booking").innerText()).replace(/\s/g, " ").includes(euro(TOTAL).replace(/\s/g, " ")), `${name}: the total ${euro(TOTAL)} (incl. 0.3 % card fee) shown`);
    // Owner 02/01/2027: pressing pay with something missing lists exactly what, sends nothing, and focuses it.
    {
      const before = sent.length;
      await form.locator('button[type="submit"]').click();
      const box = page.locator(".missingFields[role=alert]");
      await box.waitFor({ timeout: 5_000 });
      if (process.env.E2E_SHOT_DIR) { await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/missing-${name}.png` }); }
      const items = await box.locator("li").allInnerTexts();
      assert.ok(items.length >= 7, `${name}: every missing field listed (${items.join(" | ")})`);
      assert.equal(sent.length, before, `${name}: no checkout request while something is missing`);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "firstName", `${name}: first missing field focused`);
      await form.locator('input[name="firstName"]').fill("Anna");
      await page.waitForFunction(() => ![...document.querySelectorAll(".missingFields li")].some((li) => /Όνομα$|^First name$/.test(li.textContent ?? "")));
      ok(`${name} (${lang}): pay with empty form → list of ${items.length} missing fields, nothing sent, list updates as fields are filled`);
    }
    await form.locator('input[name="firstName"]').fill("Anna");
    await form.locator('input[name="lastName"]').fill("Papadopoulou");
    await form.locator('input[name="email"]').fill("anna@example.com");
    await form.locator('input[name="phoneLocal"]').fill("6941234567");
    await form.locator('select[name="country"]').selectOption({ index: 1 });
    await form.locator('input[name="access"]').check({ force: true });
    await form.locator('input[name="policy"]').check({ force: true });
    const pay = form.locator('button[type="submit"]');
    await inView(pay, "pay button");
    assert.equal(await pay.isEnabled(), true);
    ok(`${name} (${lang}): guest form fits the screen, total and pay button visible`);

    for (const r of REFUSALS) {
      refusal = r;
      const before = sent.length;
      if (!(await form.isVisible())) { await page.locator(".rate").first().click(); await form.waitFor(); }
      for (const [field, value] of [["firstName", "Anna"], ["lastName", "Papadopoulou"], ["email", "anna@example.com"], ["phoneLocal", "6941234567"]]) if (!(await form.locator(`input[name="${field}"]`).inputValue())) await form.locator(`input[name="${field}"]`).fill(value);
      if (!(await form.locator('select[name="country"]').inputValue())) await form.locator('select[name="country"]').selectOption({ index: 1 });
      for (const box of ["access", "policy"]) await form.locator(`input[name="${box}"]`).check({ force: true });
      await form.locator('button[type="submit"]').click();
      const expected = t(checkoutErrorKey(r[0], r[1]).key);
      const alert = page.locator("p.formError[role=alert]");
      await alert.filter({ hasText: expected }).waitFor({ timeout: 10_000 });
      assert.equal(sent.length, before + 1, "one checkout request");
      assert.equal(sent.at(-1).expectedTotalCents, TOTAL, "the total shown is the total sent");
      assert.equal(sent.at(-1).language, lang);
      await inView(alert, `${r[0]} message`);
      await noOverflow(`${r[0]} message`);
      ok(`${name} (${lang}): checkout ${r[0]} ${r[1]} → «${expected.slice(0, 48)}…»`);
    }
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(`# booking-page e2e: ${n} passed`);

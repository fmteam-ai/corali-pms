// D-23 / T28 (commercial 2027, Κύμα 0): the rate widget makes no "best rate"/"you save" claims, shows no internal
// "standard rate", and its price is the stay total including mandatory charges — checked in a real browser, 6 languages.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const widget = readFileSync("public/rate-widget.js", "utf8");
const require = createRequire(import.meta.url);
type Route = { fulfill: (o: { json: unknown }) => Promise<void> };
type Page = { route: (u: string, h: (r: Route) => unknown) => Promise<void>; setContent: (h: string) => Promise<void>; click: (s: string) => Promise<void>; waitForFunction: (f: () => boolean) => Promise<unknown>; textContent: (s: string) => Promise<string | null>; screenshot: (o: { path: string }) => Promise<unknown>; close: () => Promise<void>; isVisible: (s: string) => Promise<boolean> };
type Browser = { newPage: (o?: { viewport: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };
let chromium: { launch: () => Promise<Browser> } | null = null;
try { chromium = require("playwright").chromium; } catch { chromium = null; }

test("T28: no unproven claims in any language (source)", () => {
  for (const banned of ["καλύτερη", "Κερδίζετε", "Best available", "You save", "meilleur", "économisez", "Bester Preis", "sparen", "miglior", "Risparmi", "mejor tarifa", "Ahorras", "standardCents", "Standard rate"]) assert.ok(!widget.includes(banned), banned);
});

const availability = { nights: 1, bookingOpen: true, rooms: [{ plans: [{ totalCents: 45000, standardCents: 60000 }, { totalCents: 42000, standardCents: 60000 }] }], charges: [{ name: "Climate resilience fee", total_cents: 2400 }, { name: "Zero", total_cents: 0 }] };

test("T28: real browser — total includes mandatory charges, 6 languages, closed engine hides booking", { skip: chromium ? false : "playwright not installed" }, async () => {
  const browser = await chromium!.launch();
  try {
    const expected: Record<string, RegExp> = { el: /444,00/, en: /444\.00/, fr: /444,00/, de: /444,00/, it: /444,00/, es: /444,00/ };
    for (const lang of ["el", "en", "fr", "de", "it", "es"]) {
      const page = await browser.newPage({ viewport: { width: 420, height: 520 } });
      await page.route("https://booking.test/api/public/availability**", (r: Route) => r.fulfill({ json: availability }));
      await page.setContent(`<html lang="${lang}"><body><script data-booking-url="https://booking.test/book">${widget}</script></body></html>`);
      await page.click("#corali-rate-widget .cr-head");
      await page.waitForFunction(() => /\d/.test(document.querySelector("#corali-rate-widget .cr-rate")?.textContent ?? ""));
      const text = await page.textContent("#corali-rate-widget .cr-rate");
      assert.match(text!, expected[lang], `${lang}: 420 room + 24 fee`);
      assert.match(text!, /Climate resilience fee/);
      assert.ok(!/600|180/.test(text!), `${lang}: no internal standard rate or saving`);
      await page.screenshot({ path: `docs/qa/d23/rate-widget-${lang}.png` });
      await page.close();
    }
    const page = await browser.newPage();
    await page.route("https://booking.test/api/public/availability**", (r: Route) => r.fulfill({ json: { ...availability, bookingOpen: false } }));
    await page.setContent(`<html lang="en"><body><script data-booking-url="https://booking.test/book">${widget}</script></body></html>`);
    await page.click("#corali-rate-widget .cr-head");
    await page.waitForFunction(() => /not available/.test(document.querySelector("#corali-rate-widget .cr-rate")?.textContent ?? ""));
    assert.equal(await page.isVisible("#corali-rate-widget .cr-book"), false, "no booking link while the PMS engine is closed (D-21)");
  } finally { await browser.close(); }
});

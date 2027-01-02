// Browser test (npm run test:e2e) of the reception new-booking form (owner 02/01/2027): «✍️ Δική μου τιμή» in the rate-plan
// list, price per night × nights fills the amount, terms from a real plan, the request carries the custom amount and that
// plan's key; and after a refused save the form keeps everything typed (no React form-action reset). Server mocked.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { appStyles, bundle, DEFAULT_STUBS } from "./bundle.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");
const stubs = { ...DEFAULT_STUBS, "next/navigation": `export function useRouter(){return {push(){},refresh(){}}}` };
const js = bundle(ROOT, `import { createRoot } from "react-dom/client";
import { NewReservationForm } from "./app/pms/reservations/new/new-reservation-form";
createRoot(document.getElementById("root")!).render(<NewReservationForm lang="el" rooms={[{id:12,code:"112",room_type:"Double Sea View"} as any]} defaultRoomId={12} defaultCheckIn="2027-06-16" defaultCheckOut="2027-06-19" />);`, { stubs });
const quote = { nights: 3, room: { id: 12, code: "112", roomType: "Double Sea View", free: true }, plans: [
  { key: "flexible", name: "Ευέλικτη", roomCents: 30000, totalCents: 30600, depositPercent: 50, fullPayment: false, refundPercent: 100, cancellationDays: 14 },
  { key: "nonref", name: "Μη επιστρεπτέα", roomCents: 27000, totalCents: 27600, depositPercent: 100, fullPayment: true, refundPercent: 0, cancellationDays: 0 }],
  charges: [{ id: 1, name: "Τέλος ανθεκτικότητας", category: "tax", calculationMode: "per_room_night", multiplier: 3, unitCents: 200, totalCents: 600 }], chargesCents: 600, oneNightSurchargePercent: 0, minNights: 1, closed: null, warnings: [] };
const sent = [];
const b = await chromium.launch(); const page = await b.newPage({ viewport: { width: 900, height: 1400 } });
const errors = []; page.on("pageerror", (e) => errors.push(String(e)));
await page.route("**/*", async (r) => { const u = new URL(r.request().url());
  if (u.pathname === "/") return r.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="el"><head><meta charset="utf-8"><link rel="stylesheet" href="/s.css"></head><body><main class="pms"><div id="root"></div></main><script src="/b.js"></script></body></html>` });
  if (u.pathname === "/s.css") return r.fulfill({ contentType: "text/css", body: appStyles(ROOT) });
  if (u.pathname === "/b.js") return r.fulfill({ contentType: "text/javascript", body: js });
  if (u.pathname === "/api/pms/reservations/quote") return r.fulfill({ contentType: "application/json", body: JSON.stringify({ quote }) });
  if (u.pathname === "/api/pms/reservations") { sent.push(JSON.parse(r.request().postData())); return r.fulfill({ status: 400, contentType: "application/json", body: "{}" }); }
  return r.fulfill({ status: 404, body: "" }); });
await page.goto("http://test.local/");
const sel = page.locator("select").filter({ has: page.locator('option[value="__custom__"]') });
await sel.waitFor({ timeout: 15000 });
await sel.selectOption("__custom__");
await page.getByLabel("Τιμή ανά νύχτα €").fill("85");
const total = await page.locator('input[name="total"]').inputValue();
assert.equal(total, "255.00", "85 € × 3 nights");
const bd = (await page.locator(".quoteBreakdown").innerText()).replace(/\s+/g, " ");
assert.match(bd, /Δική μου τιμή \(custom\) · 3 νύχτες 255,00 €/); assert.match(bd, /Σύνολο κράτησης 261,00 €/); assert.match(bd, /130,50 € \(50%\)/);
await page.locator('input[name="name"]').fill("Δοκιμή");
await page.locator('input[name="phoneLocal"]').fill("6941234567");

await page.locator("form").evaluate((f) => f.requestSubmit());
await page.waitForTimeout(800);
assert.equal(await sel.inputValue(), "__custom__", "plan kept after a refused save"); assert.equal(await page.locator("select[name=roomId]").inputValue(), "12", "room kept"); assert.equal(await page.locator("input[name=name]").inputValue(), "Δοκιμή", "name kept");
assert.equal(sent.length, 1); assert.equal(sent[0].roomAmount, "255.00"); assert.equal(sent[0].ratePlanKey, "flexible");
if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: true });
assert.deepEqual(errors, []);
console.log("# reception-custom-plan e2e: passed");
await b.close();

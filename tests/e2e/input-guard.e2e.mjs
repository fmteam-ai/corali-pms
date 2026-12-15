// Browser test (npm run test:e2e) of the app-wide input guard (app/input-guard.tsx, owner 12/12 + 15/12/2026:
// «στο τηλέφωνο και στα ποσά θα δέχεται μόνο αριθμούς»). The REAL component is bundled and rendered in Chromium next
// to the same kinds of fields the forms use (a local phone after a country selector, a full phone, an amount, a
// whole-number field, a field that allows negatives, a plain text field). Playwright types and pastes into each
// like a person would, and the values the page ends up with are checked — including that React (controlled input)
// sees the cleaned paste. Uses the pre-installed Playwright (no `playwright install`).
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import { bundle } from "./bundle.mjs";

const require = createRequire(import.meta.url);
function skip(why) {
  const optional = process.env.E2E_OPTIONAL === "1";
  console.log(`# ${optional ? "SKIP" : "FAIL"} input-guard e2e: ${why}`);
  process.exit(optional ? 0 : 1);
}
let chromium;
try { ({ chromium } = require("playwright")); } catch (e) { skip(`playwright is not installed (${String(e.message).split("\n")[0]})`); }
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");

const ENTRY = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { InputGuard } from "./app/input-guard";
function Form() {
  const [full, setFull] = useState("");
  return (<form>
    <InputGuard />
    <input id="local" name="phoneLocal" type="tel" inputMode="numeric" data-phone="local" />
    <input id="full" type="tel" value={full} onChange={(e) => setFull(e.target.value)} />
    <output id="fullState">{full}</output>
    <input id="amount" name="total" type="number" min="0" step="0.01" />
    <input id="nights" type="number" min={1} max={30} />
    <input id="percent" type="number" min={-50} max={100} />
    <input id="cost" inputMode="decimal" />
    <input id="euros" type="number" min="0" />
    <input id="code" inputMode="numeric" maxLength={20} />
    <input id="days" inputMode="numeric" data-numeric="integer" />
    <input id="text" name="note" />
  </form>);
}
createRoot(document.getElementById("root")!).render(<Form />);
`;
const HTML = `<!doctype html><html lang="el"><head><meta charset="utf-8"><title>guard</title></head><body><main id="root"></main><script src="/bundle.js"></script></body></html>`;

const js = bundle(ROOT, ENTRY);
let browser;
try { browser = await chromium.launch(); } catch (e) { skip(`no Chromium for Playwright (${String(e.message).split("\n")[0]})`); }
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("http://guard.test/**", (route) => {
    const p = new URL(route.request().url()).pathname;
    return p === "/bundle.js" ? route.fulfill({ contentType: "text/javascript", body: js }) : route.fulfill({ contentType: "text/html", body: HTML });
  });
  await page.goto("http://guard.test/");
  await page.locator("#local").waitFor({ timeout: 10_000 });
  const val = (sel) => page.locator(sel).inputValue();
  const paste = async (sel, text) => {
    // a real paste event carrying the text (the page is http, where the async clipboard API is not available)
    await page.locator(sel).focus();
    // returns whether the guard took the paste over (cleaned it or refused it)
    return page.locator(sel).evaluate((el, t) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", t);
      const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    }, text);
  };

  // 1. local phone: letters, +, spaces, dashes are refused while typing; paste keeps only the digits
  await page.locator("#local").pressSequentially("69a4 1-b2(3)+");
  assert.equal(await val("#local"), "694123", "local phone typed");
  await page.locator("#local").fill("");
  await paste("#local", "+1 555 123 4567");
  assert.equal(await val("#local"), "+15551234567", "a foreign number keeps its +");
  await page.locator("#local").fill("");
  await paste("#local", "694 123-4567");
  assert.equal(await val("#local"), "6941234567", "local phone pasted");
  console.log("ok 1 - local phone: digits only, a leading + for a foreign number (typed and pasted)");

  // 2. full phone: one leading +, digits, spaces; React state follows the cleaned paste
  await page.locator("#full").pressSequentially("+30 22840x 1+234");
  assert.equal(await val("#full"), "+30 22840 1234", "full phone typed");
  await page.locator("#full").fill("");
  await paste("#full", "+30 (22840) 1234");
  assert.equal(await val("#full"), "+30 22840 1234", "full phone pasted");
  assert.equal(await page.locator("#fullState").textContent(), "+30 22840 1234", "React state = cleaned paste");
  console.log("ok 2 - full phone: leading +, digits, spaces; React sees the cleaned paste");

  // 3. amount: no e / + / - / letters; one decimal point
  await page.locator("#amount").pressSequentially("1e2-+a50.5");
  assert.equal(await val("#amount"), "1250.5", "amount typed");
  await page.locator("#amount").fill("");
  await paste("#amount", "€ 1.234,50");
  assert.equal(await val("#amount"), "1234.50", "amount pasted");
  console.log("ok 3 - amount: digits and one decimal point only");

  // 4. whole-number field: no decimal point; a field with a negative minimum keeps its minus
  await page.locator("#nights").pressSequentially("3.5e");
  assert.equal(await val("#nights"), "35", "nights typed");
  await page.locator("#percent").pressSequentially("-15e");
  assert.equal(await val("#percent"), "-15", "negative percent typed");
  console.log("ok 4 - whole numbers have no decimals; a negative minimum keeps the minus");

  // 5. paste that would change the amount is refused (whole-euro field), not turned into another number
  // a script-dispatched paste never inserts by itself, so «refused» = the guard prevented it AND inserted nothing
  assert.equal(await paste("#euros", "99.90"), true, "99.90 taken over in a whole-euro field");
  assert.equal(await val("#euros"), "", "99.90 refused in a whole-euro field (not 9990)");
  assert.equal(await paste("#amount", "-30"), true);
  assert.equal(await val("#amount"), "1234.50", "a negative paste is refused; the amount stays");
  await page.locator("#cost").fill("");
  assert.equal(await paste("#cost", "1,250"), true);
  assert.equal(await val("#cost"), "", "«1,250» (€1,250 or €1.25?) refused, not guessed");
  for (const two of ["694 123 4567 / 22840 12345", "6941234567\t2284012345", "6941234567 ή 2284012345"]) {
    assert.equal(await paste("#full", two), true, two);
    assert.equal(await val("#full"), "+30 22840 1234", `«${two}» is not merged into the phone`);
  }
  assert.equal(await paste("#euros", "250"), false, "a clean paste goes through untouched");
  const dropped = await page.locator("#amount").evaluate((el) => {
    const dt = new DataTransfer(); dt.setData("text/plain", "5");
    const ev = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
    el.dispatchEvent(ev); return ev.defaultPrevented;
  });
  assert.equal(dropped, true, "a drop into a guarded field is refused");
  console.log("ok 5 - a paste that would change the amount is refused");

  // 6. text amount fields (inputMode=decimal, e.g. maintenance cost, prices): digits and ONE decimal point
  await page.locator("#cost").pressSequentially("1a2,5.0€e");
  assert.equal(await val("#cost"), "12,50", "text amount typed");
  await page.locator("#cost").fill("");
  await paste("#cost", "€ 1.234,50");
  assert.equal(await val("#cost"), "1234.50", "text amount pasted");
  console.log("ok 6 - text amounts: digits and one decimal point");

  // 6b. a whole-number text field (data-numeric="integer"): digits only
  await page.locator("#days").pressSequentially("1a4.5,d");
  assert.equal(await val("#days"), "145", "integer text field typed");
  console.log("ok 6b - whole-number text fields: digits only");

  // 7. phone/tablet keyboards send no usable key: the beforeinput path refuses letters there too
  for (const [sel, ch, refused] of [["#local", "a", true], ["#local", "5", false], ["#cost", "x", true], ["#full", " ", false], ["#amount", "e", true]]) {
    const prevented = await page.locator(sel).evaluate((el, c) => {
      el.focus();
      const ev = new InputEvent("beforeinput", { data: c, inputType: "insertText", bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    }, ch);
    assert.equal(prevented, refused, `beforeinput ${sel} «${ch}»`);
  }
  console.log("ok 7 - mobile keyboards (beforeinput) are checked too");

  // 7b. review 15/12/2026: a keyboard's clipboard suggestion inserts a whole number in ONE beforeinput — cleaned like
  // a paste (never refused as a whole because of its spaces), and React sees the result
  for (const [sel, text, want] of [["#local", "694 123 4567", "6941234567"], ["#full", "+30 694 123 4567", "+30 694 123 4567"], ["#cost", "€ 1.234,50", "1234.50"], ["#local", "694 ή 22840", ""]]) {
    await page.locator(sel).fill("");
    await page.locator(sel).evaluate((el, t) => {
      el.focus();
      const ev = new InputEvent("beforeinput", { data: t, inputType: "insertText", bubbles: true, cancelable: true });
      if (el.dispatchEvent(ev)) document.execCommand("insertText", false, t); // what the browser does when not prevented
    }, text);
    assert.equal(await val(sel), want, `one-piece insert ${sel} «${text}»`);
  }
  assert.equal(await page.locator("#fullState").textContent(), "+30 694 123 4567", "React state follows the cleaned insert");
  await page.locator("#local").fill("6941234567");
  console.log("ok 7b - a whole number inserted at once by a keyboard is cleaned like a paste");

  // 8. ordinary text fields and code fields (2FA / recovery codes) are untouched; editing keys still work
  await page.locator("#text").pressSequentially("Room 112 +e-");
  assert.equal(await val("#text"), "Room 112 +e-", "text untouched");
  await page.locator("#code").pressSequentially("AB12-CD34");
  assert.equal(await val("#code"), "AB12-CD34", "a recovery code field is untouched");
  await page.locator("#local").press("End");
  await page.locator("#local").press("Backspace");
  assert.equal(await val("#local"), "694123456", "Backspace works");
  console.log("ok 8 - text and code fields untouched; Backspace still works");

  assert.deepEqual(errors, []);
  console.log("# e2e input-guard: 9 passed");
} finally {
  await browser.close();
}

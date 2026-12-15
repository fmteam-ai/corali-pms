import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  allowsDecimal, allowsNegative, cleanNumberText, cleanPhoneText, numberCharAllowed, phoneCharAllowed,
} from "../lib/input-guard.ts";

// Owner 12/12 + 15/12/2026: «στο τηλέφωνο και στα ποσά θα δέχεται μόνο αριθμούς».
const money = { min: "0", step: "0.01" };
const textAmount = { min: null, step: "any" };
const count = { min: "1", step: null };
const wholeEuro = { min: "0", step: null };
const signed = { min: "-50", step: null };
const temp = { min: null, step: "0.5" };
const at = (value: string, s = value.length, e = s) => ({ value, selectionStart: s, selectionEnd: e });

test("number fields: digits only, never e/E/+ or letters", () => {
  for (const f of [money, textAmount, count, signed, temp]) {
    for (const d of "0123456789") assert.equal(numberCharAllowed(d, f), true);
    for (const ch of ["e", "E", "+", "a", "€", " ", "x"]) assert.equal(numberCharAllowed(ch, f), false, `${ch}`);
  }
});

test("number fields: minus only where min < 0; decimal only where step is fractional", () => {
  assert.equal(allowsNegative(money), false);
  assert.equal(allowsNegative(count), false);
  assert.equal(allowsNegative(temp), false);
  assert.equal(allowsNegative(textAmount), false);
  assert.equal(allowsNegative(signed), true);
  assert.equal(numberCharAllowed("-", money), false);
  assert.equal(numberCharAllowed("-", signed), true);
  assert.equal(allowsDecimal(money), true);
  assert.equal(allowsDecimal(temp), true);
  assert.equal(allowsDecimal(textAmount), true);
  assert.equal(allowsDecimal(count), false);
  assert.equal(allowsDecimal({ min: "0", step: "1" }), false);
  assert.equal(numberCharAllowed(".", money), true);
  assert.equal(numberCharAllowed(",", money), true);
  assert.equal(numberCharAllowed(".", count), false);
});

test("number paste: cleaned only when the amount stays the same, otherwise refused", () => {
  assert.equal(cleanNumberText("€ 1.234,50", money), "1234.50");
  assert.equal(cleanNumberText("1,234.50", money), "1234.50");
  assert.equal(cleanNumberText("12,5", textAmount), "12.5");
  assert.equal(cleanNumberText("€ 1 250", wholeEuro), "1250");
  assert.equal(cleanNumberText("1.234.567", wholeEuro), "1234567", "repeated separator = thousands");
  assert.equal(cleanNumberText("12,345,678.9", money), "12345678.9");
  assert.equal(cleanNumberText("50.", money), "50");
  assert.equal(cleanNumberText("-30", signed), "-30");
  // refused — never a different amount
  assert.equal(cleanNumberText("99.90", wholeEuro), null, "not 9990");
  assert.equal(cleanNumberText("12,5", count), null, "not 125");
  assert.equal(cleanNumberText("1e5", count), null, "not 15");
  assert.equal(cleanNumberText("-30", money), null, "not 30");
  assert.equal(cleanNumberText("12abc", money), null);
  assert.equal(cleanNumberText("abc", money), null);
  assert.equal(cleanNumberText("", money), null);
  // review 15/12/2026 (2nd): ambiguous or malformed grouping is refused, never guessed
  assert.equal(cleanNumberText("1,250", money), null, "€1,250 or €1.25 — refused");
  assert.equal(cleanNumberText("1.250", textAmount), null);
  assert.equal(cleanNumberText("1.250", wholeEuro), null);
  assert.equal(cleanNumberText("1.23.4", money), null);
  assert.equal(cleanNumberText("1.234,5.6", money), null);
  assert.equal(cleanNumberText("1,2.345", money), null);
  assert.equal(cleanNumberText(",5", money), null);
  // 4th review 15/12/2026: two amounts in one paste are refused, never joined
  for (const t of ["100\t200", "100\n200", "€ 50 € 60", "12 5", "€50€", "1 2", "50 60"]) assert.equal(cleanNumberText(t, money), null, JSON.stringify(t));
  assert.equal(cleanNumberText("1 250,50 €", money), "1250.50");
  assert.equal(cleanNumberText("12 345 678", wholeEuro), "12345678");
  assert.equal(cleanNumberText(" 85 ", wholeEuro), "85");
});

test("local phone (after a country selector): digits, or a leading + for another country", () => {
  const f = { kind: "local" as const, ...at("") };
  for (const d of "0123456789") assert.equal(phoneCharAllowed(d, f), true);
  for (const ch of [" ", "-", "a", "(", "Ω"]) assert.equal(phoneCharAllowed(ch, f), false, ch);
  assert.equal(phoneCharAllowed("+", f), true, "+ first");
  assert.equal(phoneCharAllowed("+", { kind: "local", ...at("1555") }), false, "+ only first");
  assert.equal(cleanPhoneText("694 123-4567", f), "6941234567");
  assert.equal(cleanPhoneText("(694) 123.4567", f), "6941234567");
  // review 15/12/2026 finding 4: a US number in a form whose selector says GB keeps its "+"
  assert.equal(cleanPhoneText("+1 555 123 4567", f), "+15551234567");
  // review 15/12/2026 (5th): the «(0)» after a country code is not dialled — dropped, never kept as a digit
  assert.equal(cleanPhoneText("+44 (0)20 7946 0000", f), "+442079460000");
  assert.equal(cleanPhoneText("+49 (0) 30 1234567", f), "+49301234567");
  assert.equal(cleanPhoneText("+49(0)301234567", f), "+49301234567");
  assert.equal(cleanPhoneText("+44 20 (0)7946 0000", f), "", "a «(0)» elsewhere in a + number: refused, not guessed");
  assert.equal(cleanPhoneText("+4420(0)79460000", f), "", "7th review: not after the area code either");
  assert.equal(cleanPhoneText("(0)20 7946 0000", f), "02079460000", "without + the 0 is a real digit");
});

test("full phone: digits, spaces, one leading +; a selection that holds the + may be replaced", () => {
  const empty = { kind: "full" as const, ...at("") };
  assert.equal(phoneCharAllowed("+", empty), true);
  assert.equal(phoneCharAllowed(" ", empty), false, "no leading space");
  assert.equal(phoneCharAllowed(" ", { kind: "full", ...at("+30") }), true);
  assert.equal(phoneCharAllowed("5", empty), true);
  assert.equal(phoneCharAllowed("a", empty), false);
  assert.equal(phoneCharAllowed("-", empty), false);
  assert.equal(phoneCharAllowed("+", { kind: "full", ...at("30") }), false, "+ only first");
  assert.equal(phoneCharAllowed("+", { kind: "full", ...at("+30", 0) }), false, "only one +");
  assert.equal(phoneCharAllowed("+", { kind: "full", ...at("+30", 0, 3) }), true, "whole value selected");
  assert.equal(cleanPhoneText("+30 (22840) 1234", empty), "+30 22840 1234");
  assert.equal(cleanPhoneText("22840  1234", empty), "22840 1234");
  assert.equal(cleanPhoneText("+44 (0)20 7946 0000", empty), "+44 20 7946 0000", "review 15/12/2026: «(0)» dropped");
  assert.equal(cleanPhoneText("+30 1", { kind: "full", ...at("+44", 0) }), "", "a second + is refused, not dropped");
  assert.equal(cleanPhoneText("reception", empty), "");
  // never merged into one number, never stripped of its country code
  assert.equal(cleanPhoneText("694 123 4567 / 22840 12345", empty), "");
  assert.equal(cleanPhoneText("6941234567\n2284012345", { kind: "local", ...at("") }), "");
  assert.equal(cleanPhoneText("+30 694 123 4567", { kind: "full", ...at("69") }), "", "+ cannot go after digits");
  // 3rd review 15/12/2026: no other separators, annotations or run-together numbers
  for (const t of ["6941234567\t2284012345", "6941234567 ή 2284012345", "6941234567 or 2284012345", "694 123 4567 - 22840 12345", "22840 12345 ext. 12", "tel: 22840 1234", "694 123-4567 κιν."]) {
    assert.equal(cleanPhoneText(t, { kind: "local", ...at("") }), "", `local: ${t}`);
    assert.equal(cleanPhoneText(t, empty), "", `full: ${t}`);
  }
  assert.equal(cleanPhoneText("1234567890123456", empty), "", "16 digits = two numbers");
  // counted together with what stays in the field
  assert.equal(cleanPhoneText("2284012345", { kind: "local", ...at("6941234567") }), "", "a second number after the first");
  assert.equal(cleanPhoneText("2284012345", { kind: "local", ...at("6941234567", 0, 10) }), "2284012345", "replacing the whole number");
  assert.equal(phoneCharAllowed("1", { kind: "local", ...at("123456789012345") }), false, "16th digit refused");
  // nothing typed or pasted in front of a "+" that stays
  assert.equal(phoneCharAllowed("6", { kind: "full", ...at("+30694", 0) }), false);
  assert.equal(phoneCharAllowed("6", { kind: "full", ...at("+30694", 0, 6) }), true, "the selection holds the +");
  assert.equal(cleanPhoneText("69", { kind: "local", ...at("+44", 0) }), "");
});

/** Every <input …> tag in full: braces and quotes are followed, so a ">" inside onChange={(e) => …} does not end it. */
function inputTags(src: string): string[] {
  const out: string[] = [];
  let i = src.indexOf("<input");
  while (i >= 0) {
    let depth = 0, quote = "", j = i + 6;
    if (/[\w-]/.test(src[j] ?? "")) { i = src.indexOf("<input", j); continue; }
    for (; j < src.length; j++) {
      const c = src[j];
      if (quote) { if (c === quote && src[j - 1] !== "\\") quote = ""; continue; }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push(src.slice(i, j + 1));
    i = src.indexOf("<input", j);
  }
  return out;
}

test("coverage: the guard is mounted for the whole app; every phone and amount input is a guarded field", () => {
  const layout = readFileSync("app/layout.tsx", "utf8");
  assert.match(layout, /<InputGuard \/>/);
  const guard = readFileSync("app/input-guard.tsx", "utf8");
  for (const ev of ["keydown", "beforeinput", "paste", "drop"]) assert.match(guard, new RegExp(`addEventListener\\("${ev}"`));
  const files = execFileSync("git", ["ls-files", "app/**/*.tsx"], { encoding: "utf8" }).trim().split("\n");
  const offenders: string[] = [];
  const guarded = (tag: string) => /type="(number|tel)"/.test(tag) || /type=\{[^}]*"tel"[^}]*\}/.test(tag) || /inputMode=(\{[^}]*)?"decimal"/.test(tag) || /data-numeric="(decimal|integer)"/.test(tag);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const tag of inputTags(src)) {
      if (/type="(password|hidden|date|month|time|checkbox|radio|range|file|email|url|search|color|datetime-local)"/.test(tag)) continue;
      const phone = /(name="phoneLocal"|value=\{[\w.]*([pP]hone|whatsappNumber)\}|[pP]hone[\w.]*\}[^>]*onChange)/.test(tag);
      const amount = /(value|name)=(\{[\w.]*([pP]rice|[aA]mount|[cC]ost|Eur\b|Cents|[tT]otal|[pP]aid|[bB]udget|[fF]ee|[cC]ap\b|[rR]ate\b)[\w.]*\}|"(total|paid|amount|price|priceEur|cost|feeValue)")/.test(tag);
      if ((phone || amount) && !guarded(tag)) offenders.push(`${f}: ${tag.slice(0, 100)}`);
      if (/name="phoneLocal"/.test(tag) && !/data-phone="local"/.test(tag)) offenders.push(`${f}: phoneLocal without data-phone="local"`);
    }
  }
  // the reviewed text amounts (15/12/2026 finding 1) are guarded
  for (const [f, needle] of [
    ["app/pms/maintenance/notice-modal.tsx", "value={cost}"], ["app/pms/departments/departments-manager.tsx", "value={item.price}"],
    ["app/pms/partners/partners.tsx", "value={item.priceEur}"], ["app/pms/pricing/seasons/bulk-prices.tsx", "value={price}"],
    ["app/partner/partner-app.tsx", "value={f.priceEur}"], ["app/pms/marketing/analytics-tools.tsx", "value={st.vatPercent}"],
  ] as const) {
    const tag = readFileSync(f, "utf8").match(new RegExp(`<input\\b[^>]*${needle.replace(/[{}.]/g, "\\$&")}[^>]*>`))?.[0] ?? "";
    assert.ok(tag && guarded(tag), `${f} ${needle}`);
  }
  assert.match(readFileSync("app/pms/integrations/provider-manager.tsx", "utf8"), /inputMode=\{name==="feeValue"\?"decimal":undefined\}/);
  // the campaigns unsubscribe address is a phone number for WhatsApp (2nd review 15/12/2026, finding 2)
  assert.match(readFileSync("app/pms/campaigns/campaigns.tsx", "utf8"), /type=\{unsub\.channel === "email" \? "email" : "tel"\} value=\{unsub\.address\}/);
  // the extractor reads whole tags: an attribute written after an inline arrow handler is still seen
  assert.deepEqual(inputTags('<input onChange={(e) => set(e.target.value)} value={price} />'), ['<input onChange={(e) => set(e.target.value)} value={price} />']);
  assert.deepEqual(offenders, []);
});

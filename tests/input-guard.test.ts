import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  allowsDecimal, allowsNegative, cleanNumberText, cleanPhoneText, numberCharAllowed, phoneCharAllowed,
} from "../lib/input-guard.ts";

const money = { min: "0", step: "0.01" };
const count = { min: "1", step: null };
const signed = { min: "-50", step: null };
const temp = { min: null, step: "0.5" };

test("number fields: digits only, never e/E/+", () => {
  for (const f of [money, count, signed, temp]) {
    for (const d of "0123456789") assert.equal(numberCharAllowed(d, f), true);
    for (const ch of ["e", "E", "+", "a", "€", " ", "x"]) assert.equal(numberCharAllowed(ch, f), false, `${ch}`);
  }
});

test("number fields: minus only where min < 0; decimal only where step is fractional", () => {
  assert.equal(allowsNegative(money), false);
  assert.equal(allowsNegative(count), false);
  assert.equal(allowsNegative(temp), false);
  assert.equal(allowsNegative(signed), true);
  assert.equal(numberCharAllowed("-", money), false);
  assert.equal(numberCharAllowed("-", signed), true);
  assert.equal(allowsDecimal(money), true);
  assert.equal(allowsDecimal(temp), true);
  assert.equal(allowsDecimal(count), false);
  assert.equal(allowsDecimal({ min: "0", step: "any" }), true);
  assert.equal(allowsDecimal({ min: "0", step: "1" }), false);
  assert.equal(numberCharAllowed(".", money), true);
  assert.equal(numberCharAllowed(",", money), true);
  assert.equal(numberCharAllowed(".", count), false);
});

test("number paste is cleaned", () => {
  assert.equal(cleanNumberText("€ 1.234,50", money), "1234.50");
  assert.equal(cleanNumberText("1,234.50", money), "1234.50");
  assert.equal(cleanNumberText("50.", money), "50");
  assert.equal(cleanNumberText("12.5", money), "12.5");
  assert.equal(cleanNumberText("12,5", money), "12.5");
  assert.equal(cleanNumberText("-30", money), "30");
  assert.equal(cleanNumberText("-30", signed), "-30");
  assert.equal(cleanNumberText("1e5", count), "15");
  assert.equal(cleanNumberText("3.7", count), "37");
  assert.equal(cleanNumberText("abc", money), "");
});

test("local phone (country chosen separately): digits only", () => {
  const f = { kind: "local" as const, value: "", selectionStart: 0 };
  for (const d of "0123456789") assert.equal(phoneCharAllowed(d, f), true);
  for (const ch of ["+", " ", "-", "a", "(", "Ω"]) assert.equal(phoneCharAllowed(ch, f), false, ch);
  assert.equal(cleanPhoneText("+30 694-123 4567", f), "306941234567");
  assert.equal(cleanPhoneText("call 6941234567", f), "6941234567");
});

test("full phone: digits, spaces, one leading +", () => {
  const empty = { kind: "full" as const, value: "", selectionStart: 0 };
  assert.equal(phoneCharAllowed("+", empty), true);
  assert.equal(phoneCharAllowed(" ", empty), true);
  assert.equal(phoneCharAllowed("5", empty), true);
  assert.equal(phoneCharAllowed("a", empty), false);
  assert.equal(phoneCharAllowed("-", empty), false);
  assert.equal(phoneCharAllowed("+", { kind: "full", value: "30", selectionStart: 2 }), false, "+ only first");
  assert.equal(phoneCharAllowed("+", { kind: "full", value: "+30", selectionStart: 0 }), false, "only one +");
  assert.equal(cleanPhoneText("+30 (22840) 1234", empty), "+30 22840 1234");
  assert.equal(cleanPhoneText("tel: 22840  1234", empty), "22840 1234");
  assert.equal(cleanPhoneText("+30 1", { kind: "full", value: "+44", selectionStart: 0 }), "30 1");
});

test("the guard is mounted for the whole app and every phone input is a tel field", () => {
  const layout = readFileSync("app/layout.tsx", "utf8");
  assert.match(layout, /<InputGuard \/>/);
  const guard = readFileSync("app/input-guard.tsx", "utf8");
  for (const ev of ["keydown", "beforeinput", "paste", "drop"]) assert.match(guard, new RegExp(`addEventListener\\("${ev}"`));
  const files = execFileSync("git", ["ls-files", "app/**/*.tsx"], { encoding: "utf8" }).trim().split("\n");
  const offenders: string[] = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/<input\b[^>]*>/g)) {
      const tag = m[0];
      const isPhone = /(name="phoneLocal"|value=\{[\w.]*[pP]hone\}|phone\b[^>]*onChange)/.test(tag) && !/type="(password|hidden)"/.test(tag);
      if (isPhone && !/type="tel"/.test(tag)) offenders.push(`${f}: ${tag.slice(0, 80)}`);
      if (/name="phoneLocal"/.test(tag) && !/data-phone="local"/.test(tag)) offenders.push(`${f}: phoneLocal without data-phone="local"`);
    }
  }
  assert.deepEqual(offenders, []);
});

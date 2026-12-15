// Owner 12/12/2026 + 15/12/2026: phone and amount fields accept numbers only («στο τηλέφωνο και στα ποσά θα δέχεται
// μόνο αριθμούς»). Pure rules (no DOM) — used by app/input-guard.tsx, tested in tests/input-guard.test.ts and in the
// browser by tests/e2e/input-guard.e2e.mjs.
//
// Which fields: <input type="number">; <input type="tel">; and text inputs that are amounts — inputMode="decimal"
// (money, percentages) or data-numeric="decimal" | "integer". Anything else (2FA codes, recovery codes, names) is
// untouched.

/** What a number field allows. `min`/`step` are the field's own attributes (for a text amount: step "any"). */
export type NumberField = { min: string | null; step: string | null };
/** A phone field. "local" = the number after a country selector: digits, or a leading "+" for a number from another
 *  country (lib/dial-codes.ts internationalPhone keeps it). "full" = digits, spaces and one leading "+". */
export type PhoneField = { kind: "local" | "full"; value: string; selectionStart: number; selectionEnd: number };

/** True when the step is a whole number (or absent: the browser default step is 1). */
function integerStep(step: string | null): boolean {
  if (step === null || step.trim() === "") return true;
  if (step === "any") return false;
  const n = Number(step);
  return Number.isFinite(n) && Number.isInteger(n);
}

/** True when the field may hold a negative number: only when its own min is below zero. */
export function allowsNegative(f: NumberField): boolean {
  if (f.min === null || f.min.trim() === "") return false;
  const n = Number(f.min);
  return Number.isFinite(n) && n < 0;
}

/** True when the field may hold decimals: a step that is not a whole number (e.g. 0.01, 0.5, "any"). */
export function allowsDecimal(f: NumberField): boolean {
  return !integerStep(f.step);
}

/** One typed character in a number field. Exponents ("e", "E") and "+" are never allowed. */
export function numberCharAllowed(ch: string, f: NumberField): boolean {
  if (/^\d$/.test(ch)) return true;
  if (ch === "-") return allowsNegative(f);
  if (ch === "." || ch === ",") return allowsDecimal(f);
  return false;
}

/**
 * Text pasted (or dropped) into a number field. Returns the number to insert, or null to REFUSE the paste — never a
 * different amount than the one pasted:
 *  - spaces and a currency sign (€ $ £) are dropped: "€ 1 250" → "1250";
 *  - in a decimal field the LAST "." or "," is the decimal point and earlier ones are thousands separators
 *    ("1.234,50" and "1,234.50" → "1234.50");
 *  - refused: letters or other signs ("1e5", "12abc"), a minus where the field has no negative minimum, and any
 *    separator in a whole-number field ("99.90" in a whole-euro field is refused, not turned into 9990).
 */
export function cleanNumberText(text: string, f: NumberField): string | null {
  const t = text.replace(/[\s€$£ ]/g, "");
  if (!t) return null;
  let body = t;
  let neg = false;
  if (body.startsWith("-")) { neg = true; body = body.slice(1); }
  if (neg && !allowsNegative(f)) return null;
  if (!/^[\d.,]+$/.test(body) || !/\d/.test(body)) return null;
  const lastSep = Math.max(body.lastIndexOf("."), body.lastIndexOf(","));
  if (lastSep >= 0 && !allowsDecimal(f)) return null;
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (/\d/.test(ch)) out += ch;
    else if (i === lastSep) out += ".";
  }
  if (out.startsWith(".")) out = "0" + out;
  if (out.endsWith(".")) out = out.slice(0, -1);
  return (neg ? "-" : "") + out;
}

/** May a "+" go at the caret: only at the very start, and only if no other "+" stays outside the selection. */
function plusAllowed(f: PhoneField): boolean {
  if (f.selectionStart !== 0) return false;
  return !f.value.slice(f.selectionEnd).includes("+");
}

/** One typed character in a phone field at the caret: digits; "+" only first; a space only in a full number. */
export function phoneCharAllowed(ch: string, f: PhoneField): boolean {
  if (/^\d$/.test(ch)) return true;
  if (ch === "+") return plusAllowed(f);
  if (ch === " ") return f.kind === "full";
  return false;
}

/** Text pasted (or dropped) into a phone field, cleaned: the digits (and spaces in a full number), with a leading "+"
 *  kept when the pasted number starts with one and the caret allows it. Returns "" when nothing usable is left. */
export function cleanPhoneText(text: string, f: PhoneField): string {
  const t = text.trim();
  const digits = f.kind === "local" ? t.replace(/\D/g, "") : t.replace(/[^\d ]/g, "").replace(/\s+/g, " ").trim();
  const plus = t.startsWith("+") && plusAllowed(f) && digits !== "";
  return (plus ? "+" : "") + digits;
}

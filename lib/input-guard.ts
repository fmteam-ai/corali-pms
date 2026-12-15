// Owner 12/12/2026 + 15/12/2026: phone and amount fields accept numbers only.
// Pure rules (no DOM) — used by app/input-guard.tsx and tested in tests/input-guard.test.ts.

/** What a number field allows, read from its own min/step attributes. */
export type NumberField = { min: string | null; step: string | null };
/** A phone field: "local" = the number after a separate country selector (digits only); "full" may start with "+". */
export type PhoneField = { kind: "local" | "full"; value: string; selectionStart: number };

function isInteger(v: string | null): boolean {
  if (v === null || v.trim() === "" || v === "any") return v === null || v.trim() === "";
  const n = Number(v);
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
  if (f.step === "any") return true;
  return !isInteger(f.step);
}

/** One typed character in a number field. Exponents ("e", "E") and "+" are never allowed. */
export function numberCharAllowed(ch: string, f: NumberField): boolean {
  if (/^\d$/.test(ch)) return true;
  if (ch === "-") return allowsNegative(f);
  if (ch === "." || ch === ",") return allowsDecimal(f);
  return false;
}

/** Text pasted into a number field, cleaned: digits, a leading minus (if allowed) and — if decimals are allowed — the
 *  LAST "." or "," as the decimal point (so "1.234,50" and "1,234.50" both become 1234.50; other separators dropped). */
export function cleanNumberText(text: string, f: NumberField): string {
  const t = text.trim();
  const neg = allowsNegative(f) && t.startsWith("-");
  const lastSep = allowsDecimal(f) ? Math.max(t.lastIndexOf("."), t.lastIndexOf(",")) : -1;
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (/\d/.test(ch)) out += ch;
    else if (i === lastSep && out) out += ".";
  }
  if (out.endsWith(".")) out = out.slice(0, -1);
  return (neg && out ? "-" : "") + out;
}

/** One typed character in a phone field at the caret. Digits always; a space in a full number; "+" only first. */
export function phoneCharAllowed(ch: string, f: PhoneField): boolean {
  if (/^\d$/.test(ch)) return true;
  if (f.kind === "local") return false;
  if (ch === " ") return true;
  if (ch === "+") return f.selectionStart === 0 && !f.value.includes("+");
  return false;
}

/** Text pasted into a phone field, cleaned the same way. */
export function cleanPhoneText(text: string, f: PhoneField): string {
  const t = text.trim();
  const digits = f.kind === "local" ? t.replace(/\D/g, "") : t.replace(/[^\d ]/g, "").replace(/\s+/g, " ").trim();
  const plus = f.kind === "full" && t.startsWith("+") && f.selectionStart === 0 && !f.value.includes("+");
  return (plus ? "+" : "") + digits;
}

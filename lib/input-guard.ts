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
 * different amount than the one pasted (independent reviews 15/12/2026):
 *  - one currency sign (€ $ £) at the start or end and thousands spaces are dropped: "€ 1 250" → "1250"; a tab, a
 *    line break, a second sign or any other space means two amounts and is refused ("100 200", "€ 50 € 60");
 *  - thousands grouping is understood only when it is unmistakable: the same separator repeated with groups of three
 *    ("1.234.567" → 1234567), or both kinds with the last one as the decimal point ("1.234,50" / "1,234.50" → 1234.50);
 *  - one separator followed by exactly three digits ("1,250", "1.250") could be €1,250 or €1.25 — refused;
 *  - one separator otherwise is the decimal point ("12,5" → 12.5), in a field that allows decimals;
 *  - refused: letters or other signs ("1e5", "12abc"), a minus where the field has no negative minimum, malformed
 *    grouping ("1.23.4"), and a decimal amount in a whole-number field ("99.90" is refused, not turned into 9990).
 */
export function cleanNumberText(text: string, f: NumberField): string | null {
  // ONE amount: no tab / line break (two spreadsheet cells), at most one currency sign at its start or end, and spaces
  // only as thousands grouping ("1 250"), never between two amounts ("100 200", "€ 50 € 60", "12 5")
  const raw = text.replace(/\u00a0/g, " ").trim();
  if (/[\t\n\r]/.test(raw)) return null;
  const m = raw.match(/^([€$£])?\s*([^€$£]*?)\s*([€$£])?$/);
  if (!m || (m[1] && m[3])) return null;
  let body = m[2];
  if (/\s/.test(body)) {
    if (!/^-?\d{1,3}( \d{3})+([.,]\d+)?$/.test(body)) return null;
    body = body.replace(/ /g, "");
  }
  let neg = false;
  if (body.startsWith("-")) { neg = true; body = body.slice(1); }
  if (neg && !allowsNegative(f)) return null;
  if (!/^\d[\d.,]*$/.test(body)) return null;
  const seps = body.replace(/\d/g, "");
  let intPart = body;
  let frac = "";
  if (seps.length > 0) {
    const last = seps[seps.length - 1];
    const kinds = new Set(seps);
    if (kinds.size === 2) {
      // both kinds: the last separator is the decimal point; it must appear once, all earlier ones the other kind
      if (seps.indexOf(last) !== seps.length - 1) return null;
      const at = body.lastIndexOf(last);
      intPart = body.slice(0, at);
      frac = body.slice(at + 1);
      if (!grouped(intPart)) return null;
      intPart = intPart.replace(/[.,]/g, "");
    } else if (seps.length > 1) {
      // the same separator repeated: thousands grouping only
      if (!grouped(body)) return null;
      intPart = body.replace(/[.,]/g, "");
    } else {
      const at = body.indexOf(last);
      const after = body.slice(at + 1);
      if (after.length === 3) return null; // "1,250": €1,250 or €1.25 — ambiguous
      intPart = body.slice(0, at);
      frac = after;
    }
  }
  if (frac !== "" && !allowsDecimal(f)) return null;
  if (!/^\d+$/.test(intPart) || (frac !== "" && !/^\d+$/.test(frac))) return null;
  return (neg ? "-" : "") + intPart + (frac ? "." + frac : "");
}

/** "1.234.567" / "12,345": a first group of 1–3 digits, then groups of exactly three after one kind of separator. */
function grouped(s: string): boolean {
  return /^\d{1,3}([.,]\d{3})+$/.test(s) && new Set(s.replace(/\d/g, "")).size === 1;
}

/** The longest phone number (E.164: 15 digits). More digits in the field = more than one number. */
export const PHONE_MAX_DIGITS = 15;

/** Digits that stay in the field outside the selection (the typed/pasted text replaces the selection). */
function keptDigits(f: PhoneField): number {
  return (f.value.slice(0, f.selectionStart) + f.value.slice(f.selectionEnd)).replace(/\D/g, "").length;
}

/** May a "+" go at the caret: only at the very start, and only if no other "+" stays outside the selection. */
function plusAllowed(f: PhoneField): boolean {
  if (f.selectionStart !== 0) return false;
  return !f.value.slice(f.selectionEnd).includes("+");
}

/** One typed character in a phone field at the caret: digits; "+" only first; a space only in a full number; nothing
 *  in front of a "+" that stays (typing "6" before "+30…" would break the number). */
export function phoneCharAllowed(ch: string, f: PhoneField): boolean {
  if (ch === "+") return plusAllowed(f);
  const beforePlus = f.selectionStart === 0 && f.value.slice(f.selectionEnd).startsWith("+");
  if (/^\d$/.test(ch)) return !beforePlus && keptDigits(f) < PHONE_MAX_DIGITS;
  if (ch === " ") return f.kind === "full" && !beforePlus && f.selectionStart > 0;
  return false;
}



/**
 * Text pasted into a phone field. ONE phone number, written the usual ways — digits, spaces, "-", ".", "(", ")" and a
 * leading "+" — is cleaned: its digits (and spaces in a full number), with its "+". Anything else is refused ("")
 * rather than guessed (independent reviews 15/12/2026): letters or other signs ("ή", "or", "ext. 12", a tab between
 * two spreadsheet cells, "/"), more than 15 digits together with what stays in the field (two numbers run together), a "+" that cannot go at the caret, and
 * digits in front of a "+" that stays in the field. The «(0)» written after a country code is dropped («+44 (0)20 7946
 * 0000» → «+44 20 7946 0000»), never kept as a digit.
 */
export function cleanPhoneText(text: string, f: PhoneField): string {
  // review 15/12/2026: the «(0)» of European numbers («+44 (0)20 …», «+49 (0) 30 …») is NOT dialled after the country
  // code — dropped right after «+<code>»; a «(0)» anywhere else in a «+» number is refused (it would change the number)
  const t = text.trim().replace(/^(\+\d{1,3})[ .-]?\(0\)/, "$1 "); // country codes have 1–3 digits
  if (!/^\+?[\d ().-]+$/.test(t)) return "";
  if (t.startsWith("+") && t.includes("(0)")) return "";
  const digitsOnly = t.replace(/\D/g, "");
  if (!digitsOnly || digitsOnly.length + keptDigits(f) > PHONE_MAX_DIGITS) return "";
  if (t.startsWith("+") && !plusAllowed(f)) return "";
  if (!t.startsWith("+") && f.selectionStart === 0 && f.value.slice(f.selectionEnd).startsWith("+")) return "";
  const digits = f.kind === "local" ? digitsOnly : t.replace(/[^\d ]/g, "").replace(/\s+/g, " ").trim();
  return (t.startsWith("+") ? "+" : "") + digits;
}

// Owner 12/12/2026 (NEXT-PACKAGE-NOTES line 3): the new-reservation form takes only numbers in Phone, Total and Already
// paid — phone: digits (a «+» only at the start, spaces allowed); amounts: a number with up to 2 decimals, comma or dot.
// The same rules in the browser and on the server (app/api/pms/reservations). Pure and alias-free (tests import it).

const AMOUNT = /^\d{1,7}(?:[.,]\d{1,2})?$/;
const PHONE_LOCAL = /^\+?[\d ]{0,24}$/;
const PHONE_STORED = /^\+?\d[\d ]{3,24}$/;

/** «120», «120,5», «120.50» → cents; empty → 0 when `optional`; anything else (letters, 3 decimals, «1.000,00») → null. */
export function parseEuroAmount(text: unknown, optional = false): number | null {
  const s = String(text ?? "").trim();
  if (!s) return optional ? 0 : null;
  if (!AMOUNT.test(s)) return null;
  const [whole, frac = ""] = s.replace(",", ".").split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** What staff type in the phone box (the country code is chosen beside it): digits and spaces, «+» only first. */
export function validLocalPhone(text: unknown): boolean {
  const s = String(text ?? "").trim();
  return PHONE_LOCAL.test(s) && (s.match(/\d/g)?.length ?? 0) <= 20;
}

/** The stored phone (e.g. «+30 6912345678»): empty, or digits with an optional leading «+» and spaces. */
export function validStoredPhone(text: unknown): boolean {
  const s = String(text ?? "").trim();
  return s === "" || PHONE_STORED.test(s);
}

/** Cents as an amount for an input box: 12050 → «120.50». */
export function centsToInput(cents: number): string {
  return Number.isFinite(cents) ? (Math.round(cents) / 100).toFixed(2) : "";
}

/** Owner 26/12/2026: date inputs follow the browser (03/05/2027 may read as 5 March): the stay in words beside them —
 *  «Παρ 5 Μαρτίου 2027 → Κυρ 7 Μαρτίου 2027 · 2 νύχτες». null for an incomplete or reversed stay. */
export function stayInWords(checkIn: string, checkOut: string, locale: string, nightWords: [string, string]): string | null {
  const ok = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));
  if (!ok(checkIn) || !ok(checkOut) || checkOut <= checkIn) return null;
  const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const words = (d: string) => fmt.formatToParts(new Date(`${d}T12:00:00Z`)).filter((p) => p.type !== "literal").map((p) => p.value).join(" ");
  const nights = Math.round((Date.parse(`${checkOut}T12:00:00Z`) - Date.parse(`${checkIn}T12:00:00Z`)) / 86_400_000);
  return `${words(checkIn)} → ${words(checkOut)} · ${nights} ${nights === 1 ? nightWords[0] : nightWords[1]}`;
}

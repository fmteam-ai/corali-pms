import type { BookingLanguage } from "@/lib/booking-i18n";
import { missingFieldLabel, MISSING_TITLE } from "../../scripts/missing-fields-core.mjs";

/** Owner 02/01/2027: when «Συνέχεια στην ασφαλή πληρωμή» is pressed with something missing, say exactly what. */
export function missingTitle(lang: BookingLanguage) {
  return MISSING_TITLE[lang] ?? MISSING_TITLE.en;
}

/** Required fields of the guest form that are empty / invalid / unticked, in page order (deduplicated by name). */
export function missingFields(form: HTMLFormElement, lang: BookingLanguage, mark = true) {
  const labels: string[] = [];
  let first: HTMLElement | null = null;
  const seen = new Set<string>();
  for (const el of Array.from(form.elements) as (HTMLInputElement | HTMLSelectElement)[]) {
    if (!("checkValidity" in el) || !el.name || el.disabled) continue;
    const bad = !el.checkValidity();
    if (mark) { if (bad) el.setAttribute("aria-invalid", "true"); else el.removeAttribute("aria-invalid"); }
    if (!bad || seen.has(el.name)) continue;
    seen.add(el.name);
    first ??= el;
    labels.push(missingFieldLabel(lang, el.name, el.type === "email" && el.value.trim() !== ""));
  }
  return { labels, first };
}

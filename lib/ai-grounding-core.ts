// Directive 2027 §5 — M-AICALL number grounding. Every number with a unit that an AI text states (a price in €, a
// percentage, a number of nights / rooms / guests) must match a FACT the server supplied: same value, same unit, and —
// when the caller asks for it — the same period and the same context (which room, which plan, which channel).
// An ungrounded number means the text is not used as is: the caller falls back (guest chat → built-in answer) or keeps
// it as a draft for a person (AI Commercial Manager, Social). Nothing is «corrected» silently. Alias-free for tests.

export type Unit = "EUR" | "%" | "nights" | "rooms" | "guests";
export type Period = { from: string; to: string }; // ISO dates, to exclusive
export type Fact = { value: number; unit: Unit; period?: Period | null; context?: string[]; label?: string };
export type Claim = { text: string; value: number; unit: Unit; sentence: string; periods: Period[] };
export type Finding = { claim: Claim; fact: Fact | null; reason: "ok" | "value" | "period" | "period_missing" | "context" };
export type GroundingOptions = { requirePeriod?: boolean; requireContext?: boolean; defaultPeriod?: Period | null };

/** A number written the Greek way (1.234,56) or the English way (1,234.56); null when ambiguous or invalid. */
export function parseNumber(raw: string): number | null {
  const s = raw.replace(/\s/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastDot = s.lastIndexOf("."), lastComma = s.lastIndexOf(",");
  let n: string;
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? "." : ",", thou = dec === "." ? "," : ".";
    n = s.split(thou).join("").replace(dec, ".");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const parts = s.split(sep);
    // «1.200» / «1,200» = thousands (groups of three); «12,50» / «12.5» = decimals.
    n = parts.length > 2 || parts[parts.length - 1].length === 3 ? parts.join("") : parts.join(".");
  } else n = s;
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

const MONTHS: Record<string, number> = {
  ιανουαρ: 1, φεβρουαρ: 2, μαρτ: 3, απριλ: 4, μαι: 5, μαΐ: 5, ιουν: 6, ιουλ: 7, αυγουστ: 8, σεπτεμβρ: 9, οκτωβρ: 10, νοεμβρ: 11, δεκεμβρ: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** Dates and months a sentence names (ISO dates → that day; a month name → the whole month of `year`). */
export function periodsIn(sentence: string, year: number): Period[] {
  const out: Period[] = [];
  for (const m of sentence.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const d = `${m[1]}-${m[2]}-${m[3]}`;
    const next = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    out.push({ from: d, to: next });
  }
  const f = fold(sentence);
  for (const [stem, month] of Object.entries(MONTHS)) {
    if (new RegExp(`(^|[^a-zα-ω])${fold(stem)}`).test(f)) {
      const from = `${year}-${String(month).padStart(2, "0")}-01`;
      const to = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
      if (!out.some((p) => p.from === from)) out.push({ from, to });
    }
  }
  return out;
}

const NUM = String.raw`\d[\d.,]*(?:\s\d{3})*`;
const PATTERNS: { unit: Unit; re: RegExp }[] = [
  // Review §8-12: a price without a currency sign but «per night», and the first number of a range («120-150€»).
  { unit: "EUR", re: new RegExp(String.raw`(${NUM})\s?(?:per\s+night\b|a\s+night\b|\/\s?night\b|ανά\s+(?:βράδυ|νύχτα|διανυκτέρευση)|το\s+βράδυ|τη\s+βραδιά|τη\s+νύχτα|τη\s+διανυκτέρευση)`, "giu") },
  { unit: "EUR", re: new RegExp(String.raw`(${NUM})(?=\s?[-–]\s?${NUM}\s?(?:€|ευρώ|ευρω|euros?\b|eur\b))`, "giu") },
  { unit: "EUR", re: new RegExp(String.raw`(?:€|\beur\b|\beuro\b)\s?(${NUM})|(${NUM})\s?(?:€|ευρώ|ευρω|euros?\b|eur\b)`, "giu") },
  { unit: "%", re: new RegExp(String.raw`(${NUM})\s?(?:%|τοις\s+εκατό|percent\b)`, "giu") },
  { unit: "nights", re: new RegExp(String.raw`(${NUM})\s(?:νύχτες|νύχτα|νυχτες|νυχτα|διανυκτερεύσεις|διανυκτέρευση|nights?\b)`, "giu") },
  { unit: "rooms", re: new RegExp(String.raw`(${NUM})\s(?:δωμάτια|δωμάτιο|rooms?\b)`, "giu") },
  { unit: "guests", re: new RegExp(String.raw`(${NUM})\s(?:άτομα|άτομο|επισκέπτες|ενήλικες|guests?\b|adults?\b|persons?\b|people\b)`, "giu") },
];

/** Every number-with-unit claim in a text, with its sentence and the periods that sentence names. */
export function extractClaims(text: string, year = new Date().getUTCFullYear()): Claim[] {
  const sentences = text.split(/(?<=[.!;?;·\n])\s+(?=\S)/u);
  const claims: Claim[] = [];
  for (const sentence of sentences) {
    const periods = periodsIn(sentence, year);
    const taken: [number, number][] = [];
    const found: (Claim & { at: number })[] = [];
    for (const { unit, re } of PATTERNS) {
      for (const m of sentence.matchAll(re)) {
        const raw = (m[1] ?? m[2] ?? "").trim();
        const start = m.index ?? 0, end = start + m[0].length;
        if (taken.some(([a, b]) => start < b && end > a)) continue;
        const value = parseNumber(raw);
        if (value === null) continue;
        taken.push([start, end]);
        found.push({ text: m[0].trim(), value, unit, sentence: sentence.trim(), periods, at: start });
      }
    }
    for (const f of found.sort((a, b) => a.at - b.at)) claims.push({ text: f.text, value: f.value, unit: f.unit, sentence: f.sentence, periods: f.periods });
  }
  return claims;
}

const same = (unit: Unit, a: number, b: number) => (unit === "EUR" ? Math.round(a * 100) === Math.round(b * 100) : unit === "%" ? Math.abs(a - b) < 0.05 : a === b);
const overlaps = (p: Period, f: Period) => p.from < f.to && f.from < p.to;

/** Grounds each claim; ok only when every claim matched a fact on value, unit and (if required) period and context. */
export function groundClaims(claims: Claim[], facts: Fact[], opt: GroundingOptions = {}): { ok: boolean; findings: Finding[] } {
  const findings = claims.map((claim): Finding => {
    const byValue = facts.filter((f) => f.unit === claim.unit && same(f.unit, f.value, claim.value));
    if (!byValue.length) return { claim, fact: null, reason: "value" };
    let best: Finding | null = null;
    for (const fact of byValue) {
      const periods = claim.periods.length ? claim.periods : opt.defaultPeriod ? [opt.defaultPeriod] : [];
      let reason: Finding["reason"] = "ok";
      if (fact.period) {
        if (!periods.length) { if (opt.requirePeriod) reason = "period_missing"; }
        // A named day must fall inside the fact's period; a named month must overlap it.
        else if (!periods.every((p) => overlaps(p, fact.period!))) reason = "period";
      }
      if (reason === "ok" && opt.requireContext && fact.context?.length) {
        const s = fold(claim.sentence);
        if (!fact.context.some((k) => s.includes(fold(k)))) reason = "context";
      }
      if (reason === "ok") return { claim, fact, reason };
      best ??= { claim, fact, reason };
    }
    return best!;
  });
  return { ok: findings.every((f) => f.reason === "ok"), findings };
}

export const groundText = (text: string, facts: Fact[], opt: GroundingOptions = {}, year?: number) => groundClaims(extractClaims(text, year), facts, opt);

/**
 * Facts from TRUSTED server text (the server-computed availability, the hotel's own catalogue and policy): every €
 * amount written there, plus each stay total ÷ nights (the per-night price a reply may quote). Chat mode: value + unit.
 */
export function eurFactsFromTrustedText(trusted: string, nights: number | null): Fact[] {
  const facts: Fact[] = [];
  for (const c of extractClaims(trusted)) {
    if (c.unit !== "EUR") continue;
    facts.push({ value: c.value, unit: "EUR" });
    if (nights && nights > 1) {
      const perNight = Math.round((c.value * 100) / nights) / 100;
      facts.push({ value: perNight, unit: "EUR", label: "per_night" });
    }
  }
  return facts;
}

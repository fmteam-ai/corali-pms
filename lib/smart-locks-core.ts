// Owner request 26/12/2026: Tuya smart locks — pure helpers shared by the PMS routes and pages (unit tested).
import type { PmsKey, PmsTranslator } from "@/lib/pms-i18n";

const AUDIT_KEYS = ["action", "deviceId", "roomId", "bookingId", "id", "enabled", "kind", "channel", "label", "unlockFamily", "unlockId", "staffUserId", "settings"];

/** What a smart-lock route writes to audit_logs: an allow-list of the body, so no door code can ever be recorded. */
export function auditBody(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([k]) => AUDIT_KEYS.includes(k)));
}

export type LockEventView = { id: number; kind: string; at: number; approx: boolean; method: string; who: string; bookingId: number | null; exitAt: number | null; roomId: number | null };

/** A door code status that still opens the door although the booking no longer has it (offline codes cannot be revoked). */
export const stillOpens = (c: { mode: string; status: string; valid_to: number | null }, now: number) =>
  c.mode === "offline" && ["superseded", "cancelled", "ended"].includes(c.status) && Number(c.valid_to ?? 0) > now;

/** «Είσοδος: Μαρία 14:02 (δακτυλικό)» / «Κλείδωσε 14:05» — the same words on the reservation page. */
export function eventText(t: PmsTranslator, e: LockEventView, when: (ms: number) => string): string {
  const at = `${when(e.at)}${e.approx && e.kind !== "entry" ? ` (${t("sl.approx")})` : ""}`;
  if (e.kind !== "entry") return t(`sl.ev.${e.kind}` as PmsKey, { when: at });
  const method = t(`sl.m.${e.method || "other"}` as PmsKey);
  return `${t("sl.entry", { who: e.who || t("sl.unknown"), when: at, method })}${e.approx ? ` · ${t("sl.byTime")}` : ""}${e.exitAt ? ` · ${t("sl.exit", { when: when(e.exitAt) })}` : ""}`;
}


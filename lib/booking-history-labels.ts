// Display texts of the booking history (source, actor, action) for the PMS pages; client-safe (no DB, no server APIs).
import type { PmsKey, PmsTranslator } from "./pms-i18n";
import type { Actor, BookingSource, HistoryEvent } from "./booking-history-core";

/** A key that may not exist (an action written by code newer than the texts) falls back to the raw value. */
export function tryT(t: PmsTranslator, key: string, fallback: string): string {
  const v = t(key as PmsKey);
  return v === key ? fallback : v;
}

/** «Μαρία Π.» for a staff user, else «Επισκέπτης» / «Σύστημα» / «Stripe» / «Channex» / «API key-name». */
export function actorText(t: PmsTranslator, actor: Actor | null | undefined): string {
  if (!actor) return t("hist.actor.unknown");
  if (actor.kind === "staff") return actor.name ?? t("hist.actor.staff");
  if (actor.kind === "api") return actor.name ? `API ${actor.name}` : t("hist.actor.api");
  if (actor.kind === "unknown") return actor.name ?? t("hist.actor.unknown");
  return t(`hist.actor.${actor.kind}` as PmsKey);
}

/** Source without the actor: «Online», «Ρεσεψιόν · τηλέφωνο», «Booking.com», «Επισκέπτης». */
export function sourceText(t: PmsTranslator, s: BookingSource): string {
  if (s.kind === "ota") return s.ota ?? t("hist.src.ota");
  const base = t(`hist.src.${s.kind}` as PmsKey);
  if (!s.channel) return base;
  return `${base} · ${tryT(t, `hist.channel.${s.channel}`, s.channel)}`;
}

/** Who made it: the staff user at reception, the guest online, Channex for an OTA; null when unknown or already said. */
export function sourceBy(t: PmsTranslator, s: BookingSource): string | null {
  if (s.kind === "online") return t("hist.actor.guest");
  if (s.kind === "guest" || !s.by) return null;
  return actorText(t, s.by);
}

/** The headline of a history event. */
export function eventTitle(t: PmsTranslator, e: HistoryEvent): string {
  if (e.kind === "created" || e.kind === "change" || e.kind === "checkin") return tryT(t, `hist.action.${e.action}`, e.action);
  if (e.kind === "folio") return `${t("hist.folio")}: ${tryT(t, `folio.type.${e.action}`, e.action)}`;
  if (e.kind === "fiscal") return t("hist.fiscal");
  return tryT(t, `hist.log.${e.action}`, e.action);
}

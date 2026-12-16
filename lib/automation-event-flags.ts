import { ALWAYS_ON_EVENTS, eventOn, triggeredEvents } from "../scripts/automation-core.mjs";
import { messageEvents, type MessageEvent } from "./message-templates";

/** 56th review LOW-1: a saved settings row shown exactly as the message cron reads it — a message missing from an older
 * row is off (not the default «on»), triggered ones on unless switched off, the balance reminder on unless switched off
 * (whatever the main switch). 57th review LOW-1: while the main switch is off no scheduled message is sent, so a scheduled
 * message missing from the row (a row created by another page) shows the first-time default — saving changes nothing sent. */
export function savedEventFlags(saved: unknown, mainOn = true, defaults: Partial<Record<MessageEvent, boolean>> = {}): Record<MessageEvent, boolean> {
  const flags = saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, boolean>) : {};
  const scheduled = (e: string) => !triggeredEvents.includes(e) && !ALWAYS_ON_EVENTS.includes(e);
  return Object.fromEntries(messageEvents.map((e) => [e, !mainOn && scheduled(e) && !(e in flags) ? Boolean(defaults[e]) : Boolean(eventOn(e, flags, true))])) as Record<MessageEvent, boolean>;
}

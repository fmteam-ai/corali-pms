import { eventOn } from "../scripts/automation-core.mjs";
import { messageEvents, type MessageEvent } from "./message-templates";

/** 56th review LOW-1: a saved settings row shown exactly as the message cron reads it — a message missing from an older
 * row is off (not the default «on»), triggered ones on unless switched off, the balance reminder on unless switched off. */
export function savedEventFlags(saved: unknown): Record<MessageEvent, boolean> {
  const flags = saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, boolean>) : {};
  return Object.fromEntries(messageEvents.map((e) => [e, Boolean(eventOn(e, flags, true))])) as Record<MessageEvent, boolean>;
}

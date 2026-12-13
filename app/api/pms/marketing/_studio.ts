// Social Manager S5 — shared helpers of the Content Studio / Calendar API routes.
import { z } from "zod";
import { StudioError } from "@/lib/marketing/studio";
import { athensToUtc } from "@/lib/marketing/calendar-core";

export function studioFail(e: unknown, label: string): Response {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues.map((i) => i.path.join(".")) }, { status: 400 });
  if (e instanceof StudioError) {
    const status = e.code === "NOT_FOUND" ? 404 : e.code === "OWNER_ONLY" ? 403 : /^(INVALID_INPUT|INVALID_URL|INVALID_SCOPE|INVALID_KEY|INVALID_LOCAL_TIME|VIDEO_NOT_SUPPORTED_YET)$/.test(e.code) ? 400 : 409;
    return Response.json({ ok: false, error: e.code, problems: e.details }, { status });
  }
  const m = e instanceof Error ? e.message : "";
  if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
  if (m === "INVALID_LOCAL_TIME") return Response.json({ ok: false, error: m }, { status: 400 });
  console.error(label, e);
  return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
}

/** Athens date + time from the form → instant (DST-safe); both empty → null. */
export function whenFrom(date?: string | null, time?: string | null): number | null {
  if (!date) return null;
  return athensToUtc(date, time || "19:00");
}

export const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const timeStr = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

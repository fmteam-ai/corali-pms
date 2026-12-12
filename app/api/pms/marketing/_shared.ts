// Social Manager S3 — shared error mapping for the marketing API routes.
import { z } from "zod";

export function marketingFail(e: unknown, label: string): Response {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues.map((i) => i.path.join(".")) }, { status: 400 });
  const m = e instanceof Error ? e.message : "";
  if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
  if (m === "GUARD_FAILED") return Response.json({ ok: false, error: m, problems: (e as { problems?: string[] }).problems ?? [] }, { status: 422 });
  if (m === "CODE_TAKEN") return Response.json({ ok: false, error: m }, { status: 409 });
  console.error(label, e);
  return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
}

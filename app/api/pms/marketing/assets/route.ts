// S2 · Media Asset & Rights Management API. Every action needs a signed-in staff user with marketing.draft
// (withdraw: marketing.draft or marketing.killswitch), is scoped to the user's owner_id, versioned in asset_versions
// and recorded in audit_logs (audited). Rights / consent are set ONLY through «confirm», by the signed-in person —
// the strict schemas reject any other field (status, confirmedBy, …) and there is no path for the AI.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { AssetError, assetsState, confirmRights, importRoomPhotos, registerUpload, withdrawAsset, type Q } from "@/lib/marketing/assets";
import { PEOPLE_PICTURED, type Actor } from "@/lib/marketing/assets-core";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";

const id = z.number().int().positive();
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("register"), title: z.string().trim().max(200).default(""), dataUrl: z.string().max(3_500_000) }),
  z.strictObject({ action: z.literal("import_room_photos") }),
  z.strictObject({
    action: z.literal("confirm"), id,
    creator: z.string().trim().max(200), source: z.string().trim().max(300), licence: z.string().trim().max(300),
    licenceExpiresAt: z.number().int().positive().nullable(), peoplePictured: z.enum(PEOPLE_PICTURED), consentRef: z.string().trim().max(300).default(""),
    attested: z.boolean(),
    // Video & Reels: music tracks also need the licence page (https) and whether the licence asks for attribution.
    licenceUrl: z.string().trim().max(500).optional(), attributionRequired: z.boolean().nullable().optional(), attributionText: z.string().trim().max(300).optional(),
  }),
  z.strictObject({ action: z.literal("withdraw"), id, reason: z.string().trim().max(300).default("") }),
]);

const poolQ: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

const state = (ownerId: string) => assetsState(poolQ, ownerId);

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  if (e instanceof AssetError) {
    const status = e.code === "NOT_FOUND" ? 404 : e.code === "CHANGED_MEANWHILE" || e.code === "ALREADY_REGISTERED" || e.code === "INVALID_TRANSITION" ? 409 : 400;
    return Response.json({ ok: false, error: e.code, errors: e.details }, { status });
  }
  if (e instanceof Error && e.message === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  console.error("marketing assets", e);
  return Response.json({ ok: false, error: "SAVE_FAILED" }, { status: 500 });
}

export async function GET() {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try { return Response.json({ ok: true, ...(await state(u.ownerId)) }); } catch (e) { return fail(e); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    // Withdrawing (stopping use) is also allowed to a holder of the kill switch; everything else needs marketing.draft.
    const mayDraft = can(u.role, "marketing.draft", u.permissions);
    if (x.action === "withdraw" ? !(mayDraft || can(u.role, "marketing.killswitch", u.permissions)) : !mayDraft) return forbidden(u, "marketing.draft", `marketing.assets.${x.action}`);
    const actor: Actor = { kind: "staff", id: u.id };
    const tx = <T,>(work: (q: Q) => Promise<T>) => withTransaction((c) => work((sql, params) => c.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>));
    const lock = (q: Q, assetId: number) => q(`SELECT id FROM marketing_assets WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [u.ownerId, assetId]);
    let extra: Record<string, unknown> = {};
    if (x.action === "register") {
      const a = await tx((q) => registerUpload(q, u.ownerId, actor, { title: x.title, dataUrl: x.dataUrl }));
      extra = { id: a.id };
    } else if (x.action === "import_room_photos") {
      extra = await tx((q) => importRoomPhotos(q, u.ownerId, actor));
    } else if (x.action === "confirm") {
      const rights = { creator: x.creator, source: x.source, licence: x.licence, licenceExpiresAt: x.licenceExpiresAt, peoplePictured: x.peoplePictured, consentRef: x.consentRef, attested: x.attested };
      const audio = x.licenceUrl !== undefined || x.attributionRequired !== undefined ? { licenceUrl: x.licenceUrl ?? "", attributionRequired: x.attributionRequired ?? null, attributionText: x.attributionText ?? "" } : null;
      await tx(async (q) => { await lock(q, x.id); return confirmRights(q, u.ownerId, x.id, actor, rights, Date.now(), audio); });
    } else {
      await tx(async (q) => { await lock(q, x.id); return withdrawAsset(q, u.ownerId, x.id, actor, x.reason); });
    }
    return Response.json({ ok: true, ...extra, ...(await state(u.ownerId)) });
  } catch (e) {
    return fail(e);
  }
}

// The file data is not copied into the audit log (only its title); everything else of the request is.
export const POST = audited("marketing_asset", handlePOST, { redact: (b) => ({ ...b, dataUrl: b.dataUrl ? "[file]" : undefined }) });

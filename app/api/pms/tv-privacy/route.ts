import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { classifyRoomAccount, privacyOverview } from "@/lib/tv-privacy";
import { isRemovableGuestPackage } from "../../../../scripts/tv-privacy-core.mjs";
import { acknowledgeMismatch, approveInstallation, identityOverview, rejectInstallation, releaseBinding } from "../../../../scripts/tv-identity.mjs";
import { approveLegacyPairing, unpairLegacy } from "../../../../scripts/tv-device-auth.mjs";
import { verifyStepUp } from "@/lib/step-up";
import { needsOwner2fa } from "@/lib/tv-privacy-owner-actions";
import { addProtectedIdentity, identityCount, MAX_IDENTS, removeProtectedIdentity } from "../../../../scripts/tv-account-registry.mjs";

// v207 final validation plan (owner 4/12/2026): changing a guest-removal switch, or the hotel's protected / classified
// accounts, needs the OWNER with a fresh password + 2FA code (logged). The normal check-out never asks for it.
const stepUp = z.object({ password: z.string().max(200).optional(), code: z.string().max(20).optional() }).optional();
const input = z.discriminatedUnion("action", [
  // Admin: which rooms' TVs are cleared at check-out.
  z.object({ action: z.literal("room"), roomId: z.number().int().positive(), enabled: z.boolean(), executor: z.enum(["gateway", "tv_agent"]).optional() }),
  // 1.28: per room, the TV may remove the guest's classified Android profiles at check-out (off by default; admin only)
  z.object({ stepUp, action: z.literal("removeProfiles"), roomId: z.number().int().positive(), enabled: z.boolean() }),
  // v207: per room, the TV may remove guest Google accounts (user 0) through the signed cleanup component (off by default; admin only)
  z.object({ stepUp, action: z.literal("removeAccounts"), roomId: z.number().int().positive(), enabled: z.boolean() }),
  // v207 final, admin: an account of the room's TV is the hotel's (never removed) or the guest's (removable at check-out)
  z.object({ stepUp, action: z.literal("classifyAccount"), roomId: z.number().int().positive(), tag: z.string().regex(/^[0-9a-f]{16}$/), cls: z.enum(["HOTEL", "GUEST"]) }),
  // certification gates, admin: a hotel Google account protected on EVERY TV (the address is not stored, only its identity)
  z.object({ stepUp, action: z.literal("protectIdentity"), email: z.string().trim().min(3).max(254), label: z.string().trim().max(40).optional() }),
  z.object({ stepUp, action: z.literal("unprotectIdentity"), ident: z.string().regex(/^[0-9a-f]{64}$/) }),
  // Admin: the same for several rooms at once (only the fields given change).
  z.object({ action: z.literal("rooms"), roomIds: z.array(z.number().int().positive()).min(1).max(200), enabled: z.boolean().optional(), executor: z.enum(["gateway", "tv_agent"]).optional() }),
  // Reception / housekeeping lead: the app screens were checked on the TV after the clearing.
  z.object({ action: z.literal("review"), jobId: z.number().int().positive() }),
  // v205: reception checked by hand the TV of a departure that has NO clearing job (clearing switched on later).
  z.object({ action: z.literal("review_departure"), bookingId: z.number().int().positive(), roomId: z.number().int().positive().optional() }),
  // Admin: try a failed / unverified job again (the gateway re-checks for a new guest before every clear).
  z.object({ action: z.literal("retry"), jobId: z.number().int().positive() }),
  // Admin: remove ONE guest-installed app the gateway reported for this check-out (never a protected package).
  z.object({ action: z.literal("approve_uninstall"), jobId: z.number().int().positive(), package: z.string().max(150) }),
  // v206 (Phase 1), admin: an installation waiting for staff becomes the room's verified TV (the previous one is
  // superseded, never deleted) — or is rejected (stays recorded, never verified).
  z.object({ action: z.literal("approve_install"), installationId: z.number().int().positive() }),
  z.object({ action: z.literal("reject_install"), installationId: z.number().int().positive() }),
  // Reception: the room's TV was checked after a DEVICE_IDENTITY_MISMATCH alert (it returns on the next mismatch).
  z.object({ action: z.literal("ack_identity"), screenId: z.number().int().positive() }),
  // Admin: the room has no verified TV any more (TV replaced / to be set up again); the installation stays recorded.
  z.object({ action: z.literal("release_binding"), screenId: z.number().int().positive() }),
  // Red team P1, admin: pair the old TV (Corali TV ≤ 1.20) of a room with the 6-digit code shown on its screen — or
  // pair it no more (TV replaced, link suspected copied). Only the paired TV page gets the room's guest data.
  z.object({ action: z.literal("pair_legacy"), screenId: z.number().int().positive(), code: z.string().regex(/^[0-9]{6}$/) }),
  z.object({ action: z.literal("unpair_legacy"), screenId: z.number().int().positive() }),
]);

export async function GET() {
  const u = await requireApiUser("reservations.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, ...(await privacyOverview(u.ownerId)), identity: await identityOverview(db(), u.ownerId) }, { headers: { "Cache-Control": "no-store" } });
}

async function handlePOST(request: Request) {
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const x = parsed.data;
  const u = await requireApiUser(x.action === "review" || x.action === "review_departure" || x.action === "ack_identity" ? "reservations.write" : "integrations.write");
  if (u instanceof Response) return u;
  try { assertTrustedOrigin(request); } catch { return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }); }
  if (needsOwner2fa(x.action)) {
    if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_VERIFICATION_REQUIRED" }, { status: 403 });
    const why = await verifyStepUp(u.ownerId, u.id, `tv_privacy.${x.action}`, (x as { stepUp?: { password?: string; code?: string } }).stepUp, { requireSecondFactor: true });
    if (why) return Response.json({ ok: false, error: why }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (x.action === "approve_install" || x.action === "reject_install" || x.action === "ack_identity" || x.action === "release_binding" || x.action === "pair_legacy" || x.action === "unpair_legacy") {
    const client = await db().connect();
    let res: { ok: boolean; error?: string };
    try {
      await client.query("BEGIN");
      res = x.action === "approve_install" ? await approveInstallation(client, { owner: u.ownerId, installationId: x.installationId, staffId: String(u.id) })
        : x.action === "reject_install" ? await rejectInstallation(client, { owner: u.ownerId, installationId: x.installationId, staffId: String(u.id) })
        : x.action === "release_binding" ? await releaseBinding(client, { owner: u.ownerId, screenId: x.screenId, staffId: String(u.id) })
        : x.action === "pair_legacy" ? await approveLegacyPairing(client, { owner: u.ownerId, screenId: x.screenId, code: x.code, staffId: String(u.id) })
        : x.action === "unpair_legacy" ? await unpairLegacy(client, { owner: u.ownerId, screenId: x.screenId })
        : await acknowledgeMismatch(client, { owner: u.ownerId, screenId: x.screenId });
      await client.query(res.ok ? "COMMIT" : "ROLLBACK");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    if (!res.ok) return Response.json({ ok: false, error: res.error ?? "NOT_ALLOWED" }, { status: 409 });
    return Response.json({ ok: true, ...(await privacyOverview(u.ownerId)), identity: await identityOverview(db(), u.ownerId) });
  }
  let r;
  if (x.action === "room") {
    r = await db().query(`UPDATE tv_screens SET privacy_clear=$3,privacy_executor=COALESCE($4,privacy_executor) WHERE owner_id=$1 AND room_id=$2`, [u.ownerId, x.roomId, x.enabled ? 1 : 0, x.executor ?? null]);
  } else if (x.action === "removeProfiles") {
    // 1.28: separate, explicit switch (audited by the wrapper); the TV still removes only profiles it classifies as the guest's
    // only the room's currently paired, ACTIVE device; a re-paired TV starts with it off
    r = await db().query(`UPDATE tv_devices d SET privacy_remove_profiles=$3 FROM tv_screens s WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1 AND d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND d.status='ACTIVE' AND s.install_id='tv2:'||d.device_id`, [u.ownerId, x.roomId, x.enabled ? 1 : 0]);
  } else if (x.action === "removeAccounts") {
    // v207: its own explicit switch (audited by the wrapper), same scope as the profile switch: only the room's paired,
    // ACTIVE device; re-pairing / revocation / firmware change turn it off again (scripts/tv2.mjs)
    r = await db().query(`UPDATE tv_devices d SET privacy_remove_accounts=$3 FROM tv_screens s WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1 AND d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND d.status='ACTIVE' AND s.install_id='tv2:'||d.device_id`, [u.ownerId, x.roomId, x.enabled ? 1 : 0]);
  } else if (x.action === "protectIdentity") {
    const ident = await addProtectedIdentity(db(), { owner: u.ownerId, email: x.email, label: x.label ?? null, by: u.id });
    if (!ident && (await identityCount(db(), u.ownerId)) >= MAX_IDENTS) return Response.json({ ok: false, error: "IDENTITIES_FULL" }, { status: 409 });
    if (!ident) return Response.json({ ok: false, error: "INVALID_EMAIL" }, { status: 400 });
    r = { rowCount: 1 };
  } else if (x.action === "unprotectIdentity") {
    r = { rowCount: await removeProtectedIdentity(db(), { owner: u.ownerId, ident: x.ident }) };
  } else if (x.action === "classifyAccount") {
    r = { rowCount: await classifyRoomAccount(u.ownerId, x.roomId, x.tag, x.cls, u.id) };
  } else if (x.action === "rooms") {
    if (x.enabled === undefined && x.executor === undefined) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    r = await db().query(`UPDATE tv_screens SET privacy_clear=COALESCE($3,privacy_clear),privacy_executor=COALESCE($4,privacy_executor) WHERE owner_id=$1 AND room_id = ANY($2::bigint[])`, [u.ownerId, x.roomIds, x.enabled === undefined ? null : x.enabled ? 1 : 0, x.executor ?? null]);
  } else if (x.action === "review") {
    // Only a finished clearing can be marked as checked; the review never changes the job's own result.
    // v205: any clearing without proven success, or stuck (failed, partial, unverified, dry run, blocked, READY without
    // full evidence, TV offline / retrying / waiting for staff): staff checked that TV by hand. This settles it for the
    // turnover, the check-in rule and the alert alike (scripts/tv-privacy-verdict-core.mjs STAFF_SETTLES) — never a
    // clearing RUNNING right now. A later admin re-queue (retry, app removal) clears the check.
    r = await db().query(
      // (6th review L2: a job nothing ran for yet — QUEUED / RETRY_PENDING — is settled by the check: STAFF_CHECK, never
      //  left «queued» forever; nothing will claim a checked job)
      `UPDATE tv_privacy_jobs SET staff_checked_at_ms=$3,staff_checked_by=$4,status=CASE WHEN status IN ('QUEUED','RETRY_PENDING') THEN 'STAFF_CHECK' ELSE status END,
          finished_at_ms=CASE WHEN status IN ('QUEUED','RETRY_PENDING') THEN $3 ELSE finished_at_ms END WHERE owner_id=$1 AND id=$2 AND status IN ('CLEARED_LOCAL_NEEDS_REVIEW','FAILED','PARTIAL','UNVERIFIED','DRY_RUN','BLOCKED_NEW_GUEST','BLOCKED_UNREGISTERED','BLOCKED_SECURITY','READY','QUEUED','RETRY_PENDING','NEEDS_STAFF') AND staff_checked_at_ms IS NULL`,
      [u.ownerId, x.jobId, Date.now(), u.id],
    );
  } else if (x.action === "review_departure") {
    // Only a real check-out of a room with an active TV, and only when that departure has no clearing job at all.
    const now = Date.now();
    // review 15/12/2026 (HIGH-2): or the room a checked-in guest was MOVED OUT of (roomId; proven by the move's audit row)
    r = await db().query(
      `INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms,staff_checked_by,finished_at_ms)
       SELECT d.owner_id,d.id,d.room_id,s.id,d.out_at,$3,'STAFF_CHECK','staff',$3,$4,$3
         FROM (SELECT b.owner_id,b.id,b.room_id,COALESCE(b.checked_out_at,$3) AS out_at FROM bookings b
                WHERE b.owner_id=$1 AND b.id=$2 AND b.status='checked_out' AND ($5::bigint IS NULL OR b.room_id=$5::bigint)
               UNION ALL
               SELECT a.owner_id,a.booking_id,$5::bigint,max(a.created_at) FROM reservation_audit a
                WHERE $5::bigint IS NOT NULL AND a.owner_id=$1 AND a.booking_id=$2 AND a.action='move' AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'status' END)='checked_in'
                  AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END)=($5::bigint)::text AND ((CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)) IS DISTINCT FROM ($5::bigint)::text
                GROUP BY a.owner_id,a.booking_id) d
         JOIN tv_screens s ON s.owner_id=d.owner_id AND s.room_id=d.room_id AND s.active=1
        WHERE NOT EXISTS (SELECT 1 FROM tv_privacy_jobs j WHERE j.owner_id=d.owner_id AND j.booking_id=d.id AND j.room_id=d.room_id)
        ORDER BY d.out_at DESC LIMIT 1
       ON CONFLICT (owner_id,booking_id,room_id) DO NOTHING`,
      [u.ownerId, x.bookingId, now, u.id, x.roomId ?? null],
    );
  } else if (x.action === "approve_uninstall") {
    if (!isRemovableGuestPackage(x.package)) return Response.json({ ok: false, error: "PROTECTED_PACKAGE" }, { status: 400 });
    // Only a package the gateway itself reported as added for this check-out, and only while no new guest arrived.
    r = await db().query(
      `INSERT INTO tv_privacy_uninstalls(owner_id,job_id,room_id,package,approved_by,approved_at_ms)
         SELECT j.owner_id,j.id,j.room_id,$3,$4,$5 FROM tv_privacy_jobs j
          WHERE j.owner_id=$1 AND j.id=$2 AND j.added_packages ? $3 AND j.status NOT IN ('BLOCKED_NEW_GUEST','QUEUED','RUNNING')
            AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=j.owner_id AND b.room_id=j.room_id AND b.id<>j.booking_id AND (b.status='checked_in' OR COALESCE(b.checked_in_at,0)>j.checkout_at_ms))
       ON CONFLICT (owner_id,job_id,package) DO NOTHING`,
      [u.ownerId, x.jobId, x.package, u.id, Date.now()],
    );
    // v205: an approved removal is pending work on that TV — an earlier manual staff check no longer settles the job.
    if (r.rowCount) await db().query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL,staff_checked_by=NULL WHERE owner_id=$1 AND id=$2`, [u.ownerId, x.jobId]);
    // v162: a TV that clears itself removes it on its next run (the room is pending again until then).
    if (r.rowCount) await db().query(`UPDATE tv_privacy_jobs SET status='RETRY_PENDING',next_retry_ms=0,error_code='GUEST_APP_REMOVAL',staff_checked_at_ms=NULL,staff_checked_by=NULL WHERE owner_id=$1 AND id=$2 AND executor='tv_agent' AND status IN ('READY','NEEDS_STAFF','RETRY_PENDING')`, [u.ownerId, x.jobId]);
  } else {
    // Gateway jobs start again; TV jobs (v162) that wait for a retry / a staff re-check run at the TV's next check.
    // v205: a re-queued clearing must prove itself again — any earlier manual staff check no longer settles it.
    r = await db().query(
      `UPDATE tv_privacy_jobs SET status=CASE WHEN executor='tv_agent' THEN status ELSE 'QUEUED' END,attempt_count=CASE WHEN executor='tv_agent' THEN attempt_count ELSE 0 END,
              error_code=CASE WHEN executor='tv_agent' THEN error_code ELSE '' END,next_retry_ms=0,claim_hash=NULL,lease_until_ms=NULL,staff_checked_at_ms=NULL,staff_checked_by=NULL,finished_at_ms=CASE WHEN executor='tv_agent' THEN finished_at_ms ELSE NULL END
        WHERE owner_id=$1 AND id=$2 AND (status IN ('FAILED','PARTIAL','UNVERIFIED','DRY_RUN','BLOCKED_SECURITY') OR (executor='tv_agent' AND status IN ('RETRY_PENDING','NEEDS_STAFF')))`,
      [u.ownerId, x.jobId],
    );
  }
  if (!r.rowCount) return Response.json({ ok: false, error: "NOT_ALLOWED" }, { status: 409 });
  return Response.json({ ok: true, ...(await privacyOverview(u.ownerId)), identity: await identityOverview(db(), u.ownerId) });
}

// certification review: a protected identity's e-mail address is never stored — not in the audit log either
export const POST = audited("tv_privacy", handlePOST, { redact: (b) => ("email" in b ? { ...b, email: "[protected identity — not stored]" } : b) });

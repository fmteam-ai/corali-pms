import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { tv2Overview } from "@/lib/tv2-admin";
import { recordAudit } from "@/lib/audit";
import { verifyStepUp } from "@/lib/step-up";
import { approveEvidence, confirmCleanupTrial, confirmSelfCheck, confirmTest, confirmTests, createProfile, recordEvidence, revokeCapability, startCleanupTrial, startTrial, startTrials } from "../../../../scripts/tv2.mjs";
import { isTestEnvironment } from "@/lib/tv-pilot";

const cap = z.string().max(40), mech = z.string().max(40), fw = z.string().min(1).max(200);
// v207 (owner decision 2/12/2026): the central administrator verifies EVERY action here (password + 2FA code)
const stepUp = z.object({ password: z.string().max(200).optional(), code: z.string().max(20).optional() }).optional();
const input = z.discriminatedUnion("action", [
  z.object({ stepUp, action: z.literal("create_profile"), manufacturer: z.string().min(1).max(60), model: z.string().min(1).max(80), label: z.string().max(120).optional(), limits: z.object({ volume: z.object({ min: z.number().int().min(0).max(100), max: z.number().int().min(0).max(100), defaultOn: z.number().int().min(0).max(100) }).optional() }).optional() }),
  // a controlled test on a real TV of this model + firmware (PASS counts only after a SECOND admin approves it)
  z.object({ stepUp, action: z.literal("record_evidence"), profileId: z.number().int().positive(), capability: cap, mechanism: mech, buildFingerprint: fw, result: z.enum(["PASS", "FAIL"]), method: z.string().min(3).max(80), evidence: z.record(z.string(), z.unknown()).optional(), deviceId: z.string().regex(/^[a-z2-7]{20}$/).optional() }),
  // one step from the device card: «tested on this TV and it worked» (profile, firmware, mechanism from the TV itself)
  z.object({ stepUp, action: z.literal("confirm_test"), deviceId: z.string().regex(/^[a-z2-7]{20}$/), capability: cap, note: z.string().max(300).optional() }),
  // a 15-minute test of ONE capability on ONE TV (central administrator, verified): its commands may reach that TV
  z.object({ stepUp, action: z.literal("start_trial"), deviceId: z.string().regex(/^[a-z2-7]{20}$/), capability: cap }),
  // v207 (owner 4/12/2026): a SUPERVISED test of the check-out clearing — one room, its latest job, 30′, TEST database only
  z.object({ stepUp, action: z.literal("start_cleanup_trial"), roomId: z.number().int().positive() }),
  // …and its approval: the TV's own measured result of that trial → privacy_cleanup VERIFIED for this model + firmware
  z.object({ stepUp, action: z.literal("confirm_cleanup_trial"), roomId: z.number().int().positive() }),
  // owner 13/12/2026 «Έλεγχος τηλεόρασης»: several capabilities of ONE TV under ONE verification — the same startTrial /
  // confirmTest per capability (every gate unchanged), one audit row per trial / approval
  z.object({ stepUp, action: z.literal("start_trials"), deviceId: z.string().regex(/^[a-z2-7]{20}$/), capabilities: z.array(cap).min(1).max(12) }),
  z.object({ stepUp, action: z.literal("confirm_tests"), deviceId: z.string().regex(/^[a-z2-7]{20}$/), capabilities: z.array(cap).min(1).max(12), note: z.string().max(300).optional() }),
  // …and the confirmation of the passed steps of the automatic self-check (re-proven from the TV's read-back)
  z.object({ stepUp, action: z.literal("confirm_selfcheck"), deviceId: z.string().regex(/^[a-z2-7]{20}$/) }),
  z.object({ stepUp, action: z.literal("approve_evidence"), id: z.number().int().positive(), note: z.string().max(500).optional() }),
  z.object({ stepUp, action: z.literal("revoke_capability"), profileId: z.number().int().positive(), capability: cap, mechanism: mech, buildFingerprint: fw, reason: z.string().max(500).optional() }),
]);

const OWNER_VERIFIED_ACTIONS = new Set(["start_trial", "start_trials", "confirm_test", "confirm_tests", "confirm_selfcheck", "approve_evidence", "start_cleanup_trial", "confirm_cleanup_trial"]);
/** v207: TV model profiles and their per-firmware capability evidence (fail-closed). */
async function handlePOST(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try { assertTrustedOrigin(request); } catch { return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }); }
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const x = parsed.data, owner = u.ownerId, by = String(u.id);
  // the central administrator («owner»): a fresh verification for every action, logged (ok and failed)
  let ownerVerified = false;
  // review 13/12/2026: every action that can end in an owner_verified approval (or starts the trial it rests on) needs
  // the account's 2FA — a password alone never passes for these
  if (u.role === "owner") {
    const why = await verifyStepUp(owner, u.id, `tv_profiles.${x.action}`, x.stepUp, { requireSecondFactor: OWNER_VERIFIED_ACTIONS.has(x.action) });
    if (why) return Response.json({ ok: false, error: why }, { status: 401, headers: { "Cache-Control": "no-store" } });
    ownerVerified = true;
  }
  const testEnvironment = x.action === "start_cleanup_trial" || x.action === "confirm_cleanup_trial" ? await isTestEnvironment(owner) : false;
  const res = await withTransaction((c) => {
    switch (x.action) {
      case "create_profile": return createProfile(c, { owner, manufacturer: x.manufacturer, model: x.model, label: x.label, limits: x.limits ?? {}, by });
      case "record_evidence": return recordEvidence(c, { owner, profileId: x.profileId, capability: x.capability, mechanism: x.mechanism, buildFingerprint: x.buildFingerprint, result: x.result, method: x.method, evidence: x.evidence ?? {}, deviceId: x.deviceId ?? null, by });
      case "approve_evidence": return approveEvidence(c, { owner, id: x.id, by, role: u.role, ownerVerified, note: x.note ?? "" }).then(async (t) => {
        if (t.ok && (t as { mode?: string }).mode === "owner_verified") await recordAudit({ ownerId: owner, userId: u.id, action: "tv.evidence.owner_self_approved", entity: "tv_capability_evidence", entityId: x.id, after: { mode: "owner_verified", verified: true, via: "approve_evidence" } }, c);
        return t;
      });
      // the audit row is written in the SAME transaction: no running trial without its record
      case "start_trial": return startTrial(c, { owner, deviceId: x.deviceId, capability: x.capability, by, role: u.role, ownerVerified }).then(async (t) => {
        if (t.ok) await recordAudit({ ownerId: owner, userId: u.id, action: "tv.capability.trial_started", entity: "tv_device", entityId: x.deviceId, after: { capability: t.capability, mechanism: t.mechanism, until: t.until } }, c);
        return t;
      });
      case "start_cleanup_trial": return startCleanupTrial(c, { owner, roomId: x.roomId, by, role: u.role, ownerVerified, testEnvironment }).then(async (t) => {
        if (t.ok) await recordAudit({ ownerId: owner, userId: u.id, action: "tv.capability.cleanup_trial_started", entity: "tv_privacy_job", entityId: (t as { jobId?: number }).jobId ?? null, after: { roomId: x.roomId, mechanism: t.mechanism, until: t.until } }, c);
        return t;
      });
      case "confirm_cleanup_trial": return confirmCleanupTrial(c, { owner, roomId: x.roomId, by, role: u.role, ownerVerified, testEnvironment }).then(async (t) => {
        if (t.ok) await recordAudit({ ownerId: owner, userId: u.id, action: "tv.evidence.owner_self_approved", entity: "tv_capability_evidence", entityId: (t as { id?: number }).id ?? null, after: { mode: "owner_verified", capability: "privacy_cleanup", roomId: x.roomId, jobId: (t as { jobId?: number }).jobId ?? null, mechanism: t.mechanism } }, c);
        return t;
      });
      case "confirm_test": return confirmTest(c, { owner, deviceId: x.deviceId, capability: x.capability, note: x.note ?? "", by, role: u.role, ownerVerified }).then(async (t) => {
        if (t.ok && (t as { mode?: string }).mode === "owner_verified") await recordAudit({ ownerId: owner, userId: u.id, action: "tv.evidence.owner_self_approved", entity: "tv_capability_evidence", entityId: (t as { id?: number }).id ?? null, after: { mode: "owner_verified", verified: true, via: "confirm_test", capability: x.capability, deviceId: x.deviceId } }, c);
        return t;
      });
      case "start_trials": return startTrials(c, { owner, deviceId: x.deviceId, capabilities: x.capabilities, by, role: u.role, ownerVerified }).then(async (t) => {
        for (const r of ((t as { results?: { ok: boolean; capability: string; mechanism?: string; until?: number }[] }).results ?? [])) {
          if (t.ok && r.ok) await recordAudit({ ownerId: owner, userId: u.id, action: "tv.capability.trial_started", entity: "tv_device", entityId: x.deviceId, after: { capability: r.capability, mechanism: r.mechanism, until: r.until, batch: true } }, c);
        }
        return t;
      });
      case "confirm_tests": return confirmTests(c, { owner, deviceId: x.deviceId, capabilities: x.capabilities, note: x.note ?? "", by, role: u.role, ownerVerified }).then(async (t) => {
        for (const r of ((t as { results?: { ok: boolean; capability: string; id?: number; mode?: string | null }[] }).results ?? [])) {
          if (r.ok && r.mode === "owner_verified") await recordAudit({ ownerId: owner, userId: u.id, action: "tv.evidence.owner_self_approved", entity: "tv_capability_evidence", entityId: r.id ?? null, after: { mode: "owner_verified", verified: true, via: "confirm_tests", capability: r.capability, deviceId: x.deviceId } }, c);
        }
        return t;
      });
      case "confirm_selfcheck": return confirmSelfCheck(c, { owner, deviceId: x.deviceId, by, role: u.role, ownerVerified }).then(async (t) => {
        for (const r of ((t as { results?: { ok: boolean; capability: string; id?: number; mode?: string | null }[] }).results ?? [])) {
          if (r.ok) await recordAudit({ ownerId: owner, userId: u.id, action: r.mode === "owner_verified" ? "tv.evidence.owner_self_approved" : "tv.evidence.recorded", entity: "tv_capability_evidence", entityId: r.id ?? null, after: { mode: r.mode ?? "two_person", verified: r.mode === "owner_verified", via: "confirm_selfcheck", run: (t as { run?: number }).run ?? null, capability: r.capability, deviceId: x.deviceId } }, c);
        }
        return t;
      });
      case "revoke_capability": return revokeCapability(c, { owner, profileId: x.profileId, capability: x.capability, mechanism: x.mechanism, buildFingerprint: x.buildFingerprint, reason: x.reason ?? "", by });
    }
  });
  if (!res.ok) return Response.json(res, { status: 409, headers: { "Cache-Control": "no-store" } });

  // 13/12/2026: batch / self-check actions also return their per-capability results (the wizard and the card use them)
  const extra = res as { results?: unknown; confirmed?: unknown };
  return Response.json({ ...(await tv2Overview(owner)), ok: true, ...(extra.results !== undefined ? { results: extra.results } : {}), ...(extra.confirmed !== undefined ? { confirmed: extra.confirmed } : {}) }, { headers: { "Cache-Control": "no-store" } });
}
export const POST = audited("tv_profile", handlePOST);

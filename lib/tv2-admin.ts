// v207: PMS side of Corali TV 1.22 devices — overview for the «Τηλεοράσεις» page (fingerprints, capabilities, history).
import { db } from "@/lib/db";
import { activeCleanupTrial, autoCoverage, cleanupTrialResult, activeTrials, currentWindow, deviceCapabilities, ensureDefaultProfiles, firmwareChanges, profileFor, selfCheckStatus, TRIAL_CAPABILITIES } from "../scripts/tv2.mjs";
import { COLOURS, CAPABILITY_NAMES, CAPABILITIES, IDENTIFY_MS, fingerprint } from "../scripts/tv2-core.mjs";

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const colour = (k: string) => COLOURS.find((c) => c.key === k)!;

export async function tv2Overview(ownerId: string) {
  const c = db();
  await ensureDefaultProfiles(c, ownerId);
  const now = Date.now();
  const window = await currentWindow(c, ownerId, now);
  const rows = (await c.query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND (status IN ('PENDING','ACTIVE') OR decided_at>$2) ORDER BY CASE status WHEN 'PENDING' THEN 0 WHEN 'ACTIVE' THEN 1 ELSE 2 END, created_at DESC LIMIT 500`, [ownerId, now - 30 * 86_400_000])).rows;
  const screens = (await c.query(`SELECT s.id,s.install_id,r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 ORDER BY r.code`, [ownerId])).rows
    .map((s) => ({ screenId: Number(s.id), room: String(s.code), hasTv: Boolean(s.install_id), tvKind: s.install_id ? (String(s.install_id).startsWith("tv2:") ? "1.22" : "1.21") : null }));
  const roomOf = new Map(screens.map((s) => [s.screenId, s.room]));
  const active = rows.filter((d) => d.status === "ACTIVE");
  const fwChanges = new Map((await firmwareChanges(c, ownerId, now)).map((x) => [x.deviceId, x]));
  const devices = [];
  for (const d of rows) {
    const p = await profileFor(c, ownerId, d);
    const caps = await deviceCapabilities(c, ownerId, d);
    const events = (await c.query(`SELECT e.kind,e.detail_json,e.at,u.display_name AS who FROM tv_device_events e LEFT JOIN pms_staff_users u ON u.owner_id=e.owner_id AND u.id::text=e.by_user WHERE e.owner_id=$1 AND e.device_id=$2 ORDER BY e.at DESC LIMIT 20`, [ownerId, d.device_id])).rows
      .map((e) => ({ kind: String(e.kind), at: Number(e.at), who: e.who ? String(e.who) : null, detail: String(e.detail_json).slice(0, 300) }));
    const identifyLive = Boolean(d.identify_requested_at) && now - Number(d.identify_requested_at) <= IDENTIFY_MS + 5 * 60_000;
    devices.push({
      deviceId: String(d.device_id), status: String(d.status), room: d.tv_screen_id ? roomOf.get(Number(d.tv_screen_id)) ?? null : null, screenId: num(d.tv_screen_id),
      model: `${d.manufacturer} ${d.model}`.trim(), firmware: String(d.build_fingerprint), android: String(d.android_release), app: num(d.app_version),
      attestation: String(d.attestation), keySecurity: String(d.key_security), ip: String(d.last_ip), createdAt: Number(d.created_at), lastSeenAt: Number(d.last_seen_at),
      profile: p ? String(p.label) : null,
      caps: CAPABILITY_NAMES.map((n) => ({ name: n, critical: CAPABILITIES[n].critical, ...caps[n] })),
      // the fingerprint is shown in the PMS only for PENDING devices while an identify request is live
      fingerprint: d.status === "PENDING" && identifyLive ? fingerprint(String(d.public_key_spki), String(d.identify_nonce ?? "")).map((f) => ({ shape: f.shape, colour: f.colour, hex: colour(f.colour).hex, el: colour(f.colour).el })) : null,
      identifyRequestedAt: num(d.identify_requested_at), identifyAckAt: num(d.identify_ack_at), correlation: d.correlation ? String(d.correlation) : null, correlatedAt: num(d.correlated_at),
      // «possible reinstall»: a pending device of the same model as an active one
      maybeReinstallOf: d.status === "PENDING" ? active.filter((a) => a.manufacturer === d.manufacturer && a.model === d.model).map((a) => roomOf.get(Number(a.tv_screen_id))).filter(Boolean) : [],
      events,
      // v207: unacknowledged firmware / model change (capabilities already off) — «Ελέγχθηκε» closes the alert
      firmwareChange: fwChanges.get(String(d.device_id)) ?? null,
      // v207: running owner-verified trials (capability → until) and which capabilities can be tried here
      trials: Object.fromEntries(Object.entries(await activeTrials(c, ownerId, d, now)).map(([k, t]) => [k, t.until])),
      trialCaps: TRIAL_CAPABILITIES,
      // v207: a running supervised check-out clearing test (until) — null when none
      cleanupTrial: (await activeCleanupTrial(c, ownerId, d, now))?.until ?? null,
      // …and its result waiting for the central administrator's approval (job id) — null when none
      cleanupResult: (await cleanupTrialResult(c, ownerId, d, now))?.jobId ?? null,
      // owner 13/12/2026: the latest automatic self-check (running / passed — waiting for a person's confirmation — / failed)
      selfCheck: d.status === "ACTIVE" ? await selfCheckStatus(c, ownerId, d, now) : null,
      // owner 13/12/2026: what an automatic check could NOT cover on this TV now, and why (whatever the run state) —
      // the card asks a technician for these instead of offering a check that would cover nothing
      autoCover: d.status === "ACTIVE" ? await autoCoverage(c, ownerId, d, caps) : [],
    });
  }
  const profiles = [];
  for (const p of (await c.query(`SELECT * FROM tv_profiles WHERE owner_id=$1 ORDER BY label`, [ownerId])).rows) {
    const ev = (await c.query(
      `SELECT e.*,a.display_name AS by_name,b.display_name AS approved_name FROM tv_capability_evidence e
         LEFT JOIN pms_staff_users a ON a.owner_id=e.owner_id AND a.id::text=e.by_user LEFT JOIN pms_staff_users b ON b.owner_id=e.owner_id AND b.id::text=e.approved_by
        WHERE e.owner_id=$1 AND e.profile_id=$2 ORDER BY e.at DESC LIMIT 100`, [ownerId, p.id])).rows;
    profiles.push({
      id: Number(p.id), label: String(p.label), match: `${p.match_manufacturer} / ${p.match_model}`, limits: JSON.parse(String(p.limits_json || "{}")),
      evidence: ev.map((e) => ({ id: Number(e.id), capability: String(e.capability), mechanism: String(e.mechanism), firmware: String(e.build_fingerprint), result: String(e.result), method: String(e.method), at: Number(e.at), by: e.by_name ? String(e.by_name) : String(e.by_user), byId: String(e.by_user), approvedAt: num(e.approved_at), approvedBy: e.approved_name ? String(e.approved_name) : null, approvalMode: String(e.approval_mode ?? "two_person"), ...evidenceDetail(e) })),
    });
  }
  return { window, screens, devices, profiles, capabilities: CAPABILITY_NAMES.map((n) => ({ name: n, mechanisms: CAPABILITIES[n].mechanisms, critical: CAPABILITIES[n].critical })) };
}

/** v207 (owner review 2/12/2026): what the evidence rests on and who reviewed it — shown with every PASS. */
function evidenceDetail(e: Record<string, unknown>): { proof: string; review: string } {
  let ev: Record<string, unknown> = {}, rv: Record<string, unknown> = {};
  try { ev = JSON.parse(String(e.evidence_json ?? "{}")); } catch { ev = {}; }
  try { rv = e.review_json ? JSON.parse(String(e.review_json)) : {}; } catch { rv = {}; }
  const p = ev.proof as { kind?: string; room?: string; commands?: { id: number; command: string; result: string }[] } | undefined;
  const proof = ev.measuredProof === true && p
    ? `μετρημένο από την TV${p.room ? ` (δωμάτιο ${p.room})` : ""}: ${(p.commands ?? []).map((c) => `#${c.id} ${c.command}${c.result ? ` [${c.result.slice(0, 60)}]` : ""}`).join(" · ")}`
    : typeof ev.evidenceRef === "string" ? `αποδεικτικά: ${ev.evidenceRef.slice(0, 200)}` : "χωρίς αποδεικτικά (δεν εγκρίνεται)";
  const checks = (rv.checks ?? {}) as Record<string, unknown>;
  const review = rv.at ? `έλεγχος: ${rv.mode === "owner_verified" ? "κεντρικός διαχειριστής με επαλήθευση" : "δεύτερος διαχειριστής"} · ${checks.measuredByTv ? "μέτρηση TV ✓" : "χωρίς μέτρηση TV"} · ${checks.realDevice ? "πραγματική TV ✓" : "χωρίς συσκευή"}${rv.note ? ` · «${String(rv.note).slice(0, 120)}»` : ""}` : "";
  return { proof, review };
}

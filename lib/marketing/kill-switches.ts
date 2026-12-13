// Social Manager S7 — ONE source of truth for «stop» (kill switches) across the marketing modules.
//
// Decision (documented in docs/social-manager/S7-ANALYTICS-EL.md):
//  • The table `marketing_kill_switches` (S5) is the single source of truth. A row (scope 'channel', key 'all') stops
//    everything; a channel row stops that channel: facebook / instagram / tiktok (publisher + inbox auto-replies on that
//    platform), whatsapp / email (inbox auto-replies, messages), 'ads' (Meta ads), 'inbox' (every automatic inbox reply);
//    a campaign row (scope 'campaign', key = campaign key / ad cid) stops that campaign's posts and its ad campaign.
//  • `ads_settings.kill_switch` (S4) is kept only as a MIRROR of the 'ads' channel row (S4's button writes both; the
//    S5 release of 'ads' clears it). Older rows set before S7 are still honoured: the ads stop = 'all' OR 'ads' OR the
//    legacy flag. Nothing reads the legacy flag alone.
//  • `inbox_settings.activation_step` (S6) is NOT a kill switch: it is the activation level (1 suggestions, 2 pms-test,
//    3 production). Lowering it to 1 stops auto-send too, but a kill switch stops auto-send whatever the step is.
//  • Staff replies (a person typed and sent them from the inbox): a channel / 'inbox' switch stops only AUTOMATIC
//    replies — staff may still answer a guest who wrote; the master switch 'all' stops EVERYTHING, staff sends included
//    (sendViaOutbox and the legacy /api/pms/social «reply» action refuse with KILL_SWITCH_ALL). The booking-message auto reply (app notification + e-mail copy) is
//    the 'email' channel: 'all', 'inbox' or 'email' stops it.
//  • Engaging only ever stops; releasing is the owner's (S5 rule). Nothing restarts by itself: paused ads need a person
//    to re-activate, cancelled posts need a new approval, auto-send resumes only if the activation step still allows it.
// Alias-free so tests can import it.
import { isKilled, listKillSwitches, type KillSwitch } from "./studio.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export const KILL_SOURCE_OF_TRUTH = "marketing_kill_switches" as const;
export const INBOX_PLATFORMS = ["facebook", "instagram", "whatsapp"] as const;
export const PUBLISH_PLATFORMS = ["facebook", "instagram", "tiktok"] as const;

/** Why automatic inbox replies on `platform` are stopped by a kill switch (null = not stopped by one). */
export function inboxKillReason(switches: KillSwitch[], platform: string): string | null {
  if (isKilled(switches, "inbox")) return "KILL_SWITCH";
  if (platform && isKilled(switches, platform)) return "KILL_SWITCH";
  return null;
}

/** The ads stop: master 'all' / 'ads' or the legacy S4 flag; per campaign also a campaign row with the ad's cid. */
export function adsKill(switches: KillSwitch[], legacyFlag: boolean) {
  const killSwitch = legacyFlag || isKilled(switches, "ads");
  return { killSwitch, campaignKilled: (cid: string) => killSwitch || (!!cid && isKilled(switches, "ads", cid)) };
}

export type KillSource = { source: "marketing_kill_switches" | "ads_settings" | "inbox_settings"; key: string; reason: string; at: number | null };
export type KillStatus = {
  sourceOfTruth: typeof KILL_SOURCE_OF_TRUTH;
  all: boolean;
  switches: KillSwitch[];
  ads: { stopped: boolean; by: KillSource[]; legacyFlag: boolean };
  inbox: { autoSendStoppedAll: boolean; byPlatform: Record<(typeof INBOX_PLATFORMS)[number], boolean>; activationStep: number; by: KillSource[] };
  publisher: Record<(typeof PUBLISH_PLATFORMS)[number], boolean>;
  campaigns: KillSwitch[];
};

/** Everything that is stopped right now, from every module, explained (for the dashboard). Read-only. */
export async function killStatus(q: Q, ownerId: string): Promise<KillStatus> {
  const [switches, ads, inbox] = await Promise.all([
    listKillSwitches(q, ownerId),
    q(`SELECT kill_switch,kill_switch_at,kill_switch_reason FROM ads_settings WHERE owner_id=$1`, [ownerId]).then((r) => r.rows[0] ?? null),
    q(`SELECT activation_step FROM inbox_settings WHERE owner_id=$1`, [ownerId]).then((r) => r.rows[0] ?? null),
  ]);
  const active = switches.filter((k) => k.active);
  const masterOf = (key: string): KillSource[] => active.filter((k) => k.scope === "channel" && k.key === key).map((k) => ({ source: "marketing_kill_switches", key: `channel:${k.key}`, reason: k.reason, at: k.engagedAt }));
  const legacyFlag = ads?.kill_switch === true;
  const adsBy = [...masterOf("all"), ...masterOf("ads"), ...(legacyFlag ? [{ source: "ads_settings" as const, key: "kill_switch", reason: String(ads?.kill_switch_reason ?? ""), at: ads?.kill_switch_at === null || ads?.kill_switch_at === undefined ? null : Number(ads.kill_switch_at) }] : [])];
  const step = Number(inbox?.activation_step ?? 1) || 1;
  const byPlatform = Object.fromEntries(INBOX_PLATFORMS.map((p) => [p, inboxKillReason(switches, p) !== null])) as KillStatus["inbox"]["byPlatform"];
  const inboxBy = [...masterOf("all"), ...masterOf("inbox"), ...INBOX_PLATFORMS.flatMap((p) => masterOf(p)), ...(step === 1 ? [{ source: "inbox_settings" as const, key: "activation_step=1", reason: "SUGGESTIONS_ONLY", at: null }] : [])];
  return {
    sourceOfTruth: KILL_SOURCE_OF_TRUTH,
    all: isKilled(switches, "all"),
    switches,
    ads: { stopped: adsKill(switches, legacyFlag).killSwitch, by: adsBy, legacyFlag },
    inbox: { autoSendStoppedAll: isKilled(switches, "inbox"), byPlatform, activationStep: step, by: inboxBy },
    publisher: Object.fromEntries(PUBLISH_PLATFORMS.map((p) => [p, isKilled(switches, p)])) as KillStatus["publisher"],
    campaigns: active.filter((k) => k.scope === "campaign"),
  };
}

/** For the ads guard / activation / creation: the effective stop from the one source of truth (+ legacy mirror). */
export async function adsKillState(q: Q, ownerId: string) {
  const [switches, ads] = await Promise.all([
    listKillSwitches(q, ownerId),
    q(`SELECT kill_switch FROM ads_settings WHERE owner_id=$1`, [ownerId]).then((r) => r.rows[0] ?? null),
  ]);
  return adsKill(switches, ads?.kill_switch === true);
}

/** For the inbox's automatic replies (S6) and the booking-message auto reply: stopped by a kill switch? */
export async function inboxAutoSendKilled(q: Q, ownerId: string, platform: string): Promise<string | null> {
  return inboxKillReason(await listKillSwitches(q, ownerId), platform);
}

/** Staff (manual) inbox sends: only the master switch 'all' stops them (a channel switch stops automatic replies only). */
export async function staffSendKilled(q: Q, ownerId: string): Promise<string | null> {
  return isKilled(await listKillSwitches(q, ownerId), "all") ? "KILL_SWITCH_ALL" : null;
}

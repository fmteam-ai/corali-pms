import { agentCheck, maybeSweepSilentLockWatch } from "@/lib/tv-commands";
import { pendingUrgent, screenRoom } from "@/lib/tv-messages";
import { agentAccountsSeen, agentBaselineSeen, agentPrivacyClaim, deviceHeaders, tv2CommandGate, tv2SelfCheckForIdentity, tvAutoLanguage, tvIdentity } from "@/lib/tv-privacy";
import { mayClear, mayUseScreen, normalizeBinding } from "../../../../../../scripts/tv-identity-core.mjs";
import { parseStandbyDiag } from "../../../../../../scripts/tv-command-core.mjs";

const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/**
 * Light check for the Corali TV app (every 20 seconds in the background): an unseen urgent message and, for apps ≥ 1.8
 * (they send ?s=<screen on 1/0>&v=<versionCode>&a=<screen-off permission 1/0>; ≥ 1.9 also vol=<0-100>&mute=<1/0>&fixed=<1/0>
 * &clamped=1 and caps=<JSON of the capabilities read on the TV>; ≥ 1.10 prev=<applied policy rev>), the next command (once)
 * and the room's sound policy. ≥ 1.13 (v162): bl=<time its guest-free baseline was saved> and, after a check-out in a
 * room whose TV clears itself, `privacy` = the clearing to run now (once per lease).
 * `screen: null` keeps a 1.7 app from acting on the v157 fields.
 * ≥ 1.21 (v206): headers X-Corali-Install / X-Corali-Device-Key, and bv=<binding version>&bb=<binding of its baseline>. `identity` answers which
 * state the PMS sees; only a VERIFIED installation gets a clearing run, and a MISMATCH (another installation / an old
 * client on an enrolled TV / an installation of another room) gets nothing and changes no screen state.
 */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    const pending = await pendingUrgent(token);
    if (pending === undefined) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: noStore });
    const q = new URL(request.url).searchParams;
    const flag = (k: string) => (q.get(k) === "1" ? true : q.get(k) === "0" ? false : null);
    const v = Number(q.get("v"));
    const version = Number.isInteger(v) && v > 0 && v < 100000 ? v : null;
    const found = await screenRoom(token);
    // ≥ 1.21: the installation id and its device key come in headers (X-Corali-Install / X-Corali-Device-Key).
    const dh = deviceHeaders(request);
    const identity = found ? await tvIdentity(found.ownerId, found.screenId, dh.installId, q.get("bv"), version, dh.deviceKey) : null;
    // v206: a client whose identity does not match the room's verified TV is not this room's TV — no state, no commands.
    const room = found && mayUseScreen(identity) ? found : null;
    const vol = Number(q.get("vol"));
    let caps: Record<string, unknown> | null = null;
    try { const c = q.get("caps"); if (c && c.length < 2000) caps = JSON.parse(c); } catch { caps = null; }
    // owner 13/12/2026: the automatic self-check after a firmware / app change advances before the gate is computed
    if (room) await tv2SelfCheckForIdentity(room.ownerId, identity);
    const gate = room ? await tv2CommandGate(room.ownerId, identity) : null;
    // 1.29: the TV's language follows the stay (VERIFIED devices only) — queued before the check so it goes out now
    if (room) { try { await tvAutoLanguage(room.ownerId, identity); } catch (e) { console.error("TV auto language failed", e); } }
    const answer = room ? await agentCheck(room.ownerId, room.roomId, {
      interactive: flag("s"), version: Number.isInteger(v) && v > 0 && v < 100000 ? v : null, admin: flag("a"),
      // ≥ 1.31 (owner 15/12/2026): «loc» = the Android language now (BCP-47, e.g. «es-ES»), shown on the room's card
      locale: ((l) => (/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(l) ? l : null))((q.get("loc") ?? "").replace(/-[uxUX]-.*$/, "")),
      volume: q.has("vol") && Number.isInteger(vol) && vol >= 0 && vol <= 100 ? vol : null, muted: flag("mute"), fixed: flag("fixed"), caps, clamped: q.get("clamped") === "1",
      // ≥ 1.10: the policy revision the TV applied (confirms resets and policy changes).
      policyRev: /^\d{1,15}$/.test(q.get("prev") ?? "") ? Number(q.get("prev")) : null,
      // ≥ 1.14 (v163): enabled states of Settings / side panel, "s<n>a<n>h<n>" — the real «Lock Menu Key».
      // ≥ 1.16: + "g<n>e<n>" (mk) = hotel_menu_key_lock and hotel_enable as Android reports them.
      // 1.26: «lu» = the lock of every Android user (L / U / M / ?), only after the factory flags (mk)
      menuLock: /^s[0-4x]a[0-4x]h[0-4x](p[0-4x])?$/.test(q.get("lk") ?? "") ? `${q.get("lk")}${/^g[0-9x]e[0-9x]$/.test(q.get("mk") ?? "") ? `${q.get("mk")}${/^[LUM?]$/.test(q.get("lu") ?? "") ? `u${q.get("lu")}` : ""}` : ""}` : null,
      // ≥ 1.15 (v164): Network Standby Manager state — locks held, Low Power Standby, idle, validated network.
      standby: q.has("ns") ? parseStandbyDiag(Object.fromEntries(q.entries())) : null,
      // 1.26: the TV's own lock watch — seconds since its last confirmed run (-1: none yet) and its last error code
      lockWatch: /^-?\d{1,7}$/.test(q.get("lw") ?? "") ? { age: Number(q.get("lw")) >= 0 ? Number(q.get("lw")) : null, error: /^[A-Z0-9_]{1,40}$/.test(q.get("le") ?? "") ? q.get("le") : null } : null,
    }, gate) : { command: null, policy: null, standby: null };
    // 1.26: TVs of this hotel that went silent → SECURITY DEGRADED (once a minute at most)
    if (room) maybeSweepSilentLockWatch(room.ownerId);
    let privacy = null;
    let bhOk = false;
    if (room) {
      const bl = Number(q.get("bl"));
      // The baseline's binding counts only from the room's own installation (1.21+); older apps: none (not valid for v2).
      const own = identity?.state === "VERIFIED" || identity?.state === "STALE_BINDING";
      if (/^\d{12,14}$/.test(q.get("bl") ?? "") && bl <= Date.now() + 86_400_000) await agentBaselineSeen(room.ownerId, room.roomId, bl, own ? normalizeBinding(q.get("bb")) : null);
      // v207 final (≥ 1.29): «ac» = the TV's user-0 accounts as salted tags, read now; «bh» = its baseline's (hotel) tags
      // «aa» = how many seconds before this request the TV read «ac»; «bhOk» tells the TV the baseline tags were taken
      // «locked»: the TV's own lock watch confirms every user LOCKED, read recently, no error (positive evidence for the registry)
      if (q.has("ac") || q.has("bh")) {
        const lw = Number(q.get("lw"));
        const locked = q.get("lu") === "L" && /^\d{1,7}$/.test(q.get("lw") ?? "") && lw <= 180 && !q.has("le");
        try {
          bhOk = (await agentAccountsSeen(room.ownerId, identity, q.has("ac") ? q.get("ac") : null, q.has("bh") && q.has("bl") ? q.get("bh") : null, Number(q.get("aa") ?? "x"),
            { bl, bb: normalizeBinding(q.get("bb")), locked })).bh;
        } catch (e) { console.error("TV account sightings failed", e); } // review: never loses the poll's delivered command
      }
      if (mayClear(identity)) privacy = await agentPrivacyClaim(room.ownerId, room.roomId, version, identity);
    }
    const id = identity ? { state: identity.state, code: identity.code, bindingVersion: identity.state === "VERIFIED" || identity.state === "STALE_BINDING" ? identity.binding : null, screenId: identity.state === "MISMATCH" ? null : identity.screenId } : null;
    if (found && !room) return Response.json({ ok: true, urgent: null, wake: false, screen: null, command: null, policy: null, privacy: null, standby: null, identity: id }, { headers: noStore });
    // v207: «wake» of an urgent message turns the screen on — for a 1.22 device only with a verified wake capability.
    return Response.json({ ok: true, urgent: pending?.id ?? null, wake: (pending?.wake ?? false) && (!gate || gate("SCREEN_ON")), screen: null, command: answer.command, policy: answer.policy, privacy, standby: answer.standby ?? null, identity: id, ...(bhOk ? { bhOk: true } : {}) }, { headers: noStore });
  } catch (e) {
    console.error("TV urgent check failed", e);
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: noStore });
  }
}

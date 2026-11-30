// v206 (owner request 30/11/2026): every item of the home-page action list that needs action (🔴 / 🟠) also becomes
// ONE bell notification, like the other PMS notifications — once when it appears, again only if it went away and came
// back. Run by the per-minute automation cron every 5 minutes (scripts/run-message-automations.mjs).
import { buildActionItems } from "./action-center-core.mjs";
import { loadActionRows } from "./action-center-load.mjs";

/**
 * v206 review: one channel per event. These are already announced on the bell (and by e-mail / push) by the
 * Reliability Center's alerts, so the action list does not announce them a second time — they stay on the home page.
 *   tv-privacy:*  → rel tv-privacy-risk · tv-id:* → rel tv-identity · tv-lock:* with a guest in → tv-settings-unlocked-occupied
 */
export const announcedElsewhere = (i) => i.key.startsWith("tv-privacy:") || i.key.startsWith("tv-id:") || (i.key.startsWith("tv-lock:") && i.level === "fail");

/** @returns {Promise<{told:number, resolved:number, failed:string[], capped:string[]}>} */
export async function runActionNotifications({ pool, owner, now = Date.now() }) {
  const { input, failed, capped = [] } = await loadActionRows((sql, values) => pool.query(sql, values), owner, now);
  const el = buildActionItems(input, "el", now).filter((i) => i.level !== "info" && !announcedElsewhere(i));
  const en = new Map(buildActionItems(input, "en", now).map((i) => [i.key, i.text]));
  const open = new Map((await pool.query(`SELECT key FROM pms_action_alerts WHERE owner_id=$1 AND resolved_at IS NULL`, [owner])).rows.map((r) => [String(r.key), true]));
  let told = 0, resolved = 0;
  for (const i of el) {
    if (open.has(i.key)) { await pool.query(`UPDATE pms_action_alerts SET last_seen_at=$3,text=$4 WHERE owner_id=$1 AND key=$2`, [owner, i.key, now, i.text]); open.delete(i.key); continue; }
    // New (or back after it had been resolved): one notification, linked to the section where it is fixed.
    const r = await pool.query(
      `INSERT INTO pms_action_alerts(owner_id,key,level,text,link,first_at,last_seen_at,resolved_at) VALUES($1,$2,$3,$4,$5,$6,$6,NULL)
       ON CONFLICT (owner_id,key) DO UPDATE SET level=EXCLUDED.level,text=EXCLUDED.text,link=EXCLUDED.link,first_at=EXCLUDED.first_at,last_seen_at=EXCLUDED.last_seen_at,resolved_at=NULL
       WHERE pms_action_alerts.resolved_at IS NOT NULL RETURNING key`,
      [owner, i.key, i.level, i.text, i.link, now]);
    if (!r.rows.length) continue;
    await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,$4,$5)`,
      [owner, `${i.level === "fail" ? "🔴" : "🟠"} ${i.text}`.slice(0, 300), `${i.level === "fail" ? "🔴" : "🟠"} ${en.get(i.key) ?? i.text}`.slice(0, 300), i.link, now]);
    told++;
  }
  // Areas that could not be read are not marked resolved (no false «all clear»).
  for (const key of open.keys()) {
    if (failed.length) break;
    if (capped.includes(key.split(":")[0])) continue;   // a full list: absent ≠ resolved
    await pool.query(`UPDATE pms_action_alerts SET resolved_at=$3 WHERE owner_id=$1 AND key=$2 AND resolved_at IS NULL`, [owner, key, now]);
    resolved++;
  }
  return { told, resolved, failed, capped };
}

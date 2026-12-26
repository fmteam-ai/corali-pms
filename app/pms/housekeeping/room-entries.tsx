// Owner request 26/12/2026: who entered which room today (Tuya smart locks) — for supervisors on the housekeeping page.
// Review 26/12/2026: and, always visible, any OLD door code that still opens a room's door (until it expires or staff
// mark it «Καθαρίστηκε στην κλειδαριά» on the reservation page). No code values here.
import { pmsLocale, pmsT, type PmsLang } from "@/lib/pms-i18n";
import { staleDoorCodes, todayRoomEntries } from "@/lib/smart-locks";
import { eventText } from "@/lib/smart-locks-core";

export async function RoomEntries({ ownerId, lang }: { ownerId: string; lang: PmsLang }) {
  const [rows, stale] = await Promise.all([todayRoomEntries(ownerId), staleDoorCodes(ownerId)]);
  if (!rows.length && !stale.length) return null;
  const t = pmsT(lang);
  const when = (ms: number) => new Date(ms).toLocaleTimeString(pmsLocale(lang), { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
  const whenDay = (ms: number) => new Date(ms).toLocaleString(pmsLocale(lang), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
  return (
    <>
      {stale.length > 0 && (
        <div className="card">
          <b>🔐 {t("dc.staleTitle")}</b>
          <ul>{stale.map((c) => (
            <li key={c.id} className="error"><b>{c.roomCode}</b> · {t("dc.staleRoom", { to: whenDay(c.validTo) })}{c.bookingId ? <> · <a href={`/pms/reservations/${c.bookingId}`}>{c.reference || c.bookingId}</a></> : null}
              <br /><small>{t(c.hasClearCode ? "dc.staleHint" : "dc.staleHintNoClear")}</small></li>
          ))}</ul>
        </div>
      )}
      {rows.length > 0 && (
        <details className="card">
          <summary><b>🔐 {t("sl.entries")}</b> ({rows.length})</summary>
          <ul>{rows.map((e) => <li key={e.id}><b>{e.roomCode}</b> · {eventText(t, e, when)}</li>)}</ul>
          <small className="muted">{t("sl.entriesHelp")}</small>
        </details>
      )}
    </>
  );
}

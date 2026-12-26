// Owner request 26/12/2026: who entered which room today (Tuya smart locks) — for supervisors on the housekeeping page.
import { pmsLocale, pmsT, type PmsLang } from "@/lib/pms-i18n";
import { todayRoomEntries } from "@/lib/smart-locks";
import { eventText } from "@/lib/smart-locks-core";

export async function RoomEntries({ ownerId, lang }: { ownerId: string; lang: PmsLang }) {
  const rows = await todayRoomEntries(ownerId);
  if (!rows.length) return null;
  const t = pmsT(lang);
  const when = (ms: number) => new Date(ms).toLocaleTimeString(pmsLocale(lang), { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
  return (
    <details className="card">
      <summary><b>🔐 {t("sl.entries")}</b> ({rows.length})</summary>
      <ul>{rows.map((e) => <li key={e.id}><b>{e.roomCode}</b> · {eventText(t, e, when)}</li>)}</ul>
      <small className="muted">{t("sl.entriesHelp")}</small>
    </details>
  );
}

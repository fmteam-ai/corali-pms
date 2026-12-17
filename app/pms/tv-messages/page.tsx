import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { hotelToday } from "@/lib/tape-chart";
import { loadTvSettings } from "@/lib/tv";
import { hotelTime, roomsStay } from "@/lib/tv-stay";
import { listTvMessages } from "@/lib/tv-messages";
import { TvMessages } from "./tv-messages";

export default async function TvMessagesPage() {
  const u = await requireUser("reservations.read");
  const { lang, t } = await getPmsT();
  const at = new Date(), today = hotelToday(at), nowTime = hotelTime(at), settings = await loadTvSettings(u.ownerId);
  // Owner 17/12/2026: a room is «occupied» (and named) exactly when its TV shows a guest — the TV's own rule
  // (lib/tv-stay: checked in, the departing guest until check-out time) — never a booking that has not arrived yet.
  const [roomRows, messages] = await Promise.all([
    db().query(`SELECT r.id,r.code FROM rooms r JOIN tv_screens s ON s.owner_id=r.owner_id AND s.room_id=r.id AND s.active=1 WHERE r.owner_id=$1 AND r.active=1 ORDER BY r.code`, [u.ownerId]),
    listTvMessages(u.ownerId),
  ]);
  const stays = await roomsStay(db(), u.ownerId, roomRows.rows.map((r) => Number(r.id)), today, nowTime, settings.checkOutTime);
  const rooms = roomRows.rows.map((r) => ({ id: Number(r.id), code: String(r.code), guest: stays.get(Number(r.id))?.guest_name ?? null }));
  return (
    <section>
      <div className="pageTitle"><div><h1>{t("tvm.title")}</h1><p>{t("tvm.subtitle")}</p></div></div>
      <TvMessages lang={lang} rooms={rooms} initialMessages={messages} canSend={can(u.role, "reservations.write", u.permissions)} />
    </section>
  );
}

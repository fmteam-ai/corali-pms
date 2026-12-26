import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { roomNoticeSql } from "@/lib/maintenance-db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { HousekeepingBoard } from "./board";
import { HousekeepingServices } from "./services";
import { hkServiceRows } from "@/lib/hk-services";
import { messageTargets } from "@/lib/hk-mobile";
import { HkMessages } from "./hk-messages";
import { RoomEntries } from "./room-entries";
import { settleRoomDnd } from "../../../scripts/room-vacate.mjs";

export default async function HousekeepingPage() {
  const u = await requireUser("housekeeping.read");
  const { lang, t } = await getPmsT();
  await settleRoomDnd(db(), u.ownerId); // 7th review: no departed guest's DND keeps a room from being cleaned
  const [tasks, rooms, services, staff] = await Promise.all([
    db().query(
      `SELECT t.*,r.code room_code,r.room_type,s.display_name assigned_name,hi.staff_user_id::int AS inspector_id,iu.display_name inspector_name FROM housekeeping_tasks t
         JOIN rooms r ON r.id=t.room_id AND r.owner_id=t.owner_id
         LEFT JOIN pms_staff_users s ON s.owner_id=t.owner_id AND s.id::text=t.assigned_to
         LEFT JOIN housekeeping_room_inspectors hi ON hi.owner_id=t.owner_id AND hi.room_id=t.room_id
         LEFT JOIN pms_staff_users iu ON iu.owner_id=hi.owner_id AND iu.id=hi.staff_user_id
        WHERE t.owner_id=$1 AND (t.status<>'ready' OR t.inspected_at>(extract(epoch from now())*1000)::bigint-86400000)
          AND ($2<>'housekeeping' OR t.assigned_to=$3 OR (t.status IN ('cleaned','repaired') AND (hi.staff_user_id=$4 OR $5)))
        ORDER BY CASE t.status WHEN 'out_of_order' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'todo' THEN 2 WHEN 'cleaned' THEN 3 WHEN 'repaired' THEN 3 ELSE 4 END, r.code`,
      [u.ownerId, u.role, String(u.id), u.id, can(u.role, "housekeeping.inspect", u.permissions)],
    ),
    db().query(
      `SELECT r.id,r.code,r.operational_status,(SELECT t.status FROM housekeeping_tasks t WHERE t.owner_id=r.owner_id AND t.room_id=r.id AND t.status<>'ready' ORDER BY t.id DESC LIMIT 1) AS open_task_status,(SELECT s.dnd_since FROM tv_screens s WHERE s.owner_id=r.owner_id AND s.room_id=r.id) AS dnd_since,(SELECT min(q.created_at) FROM tv_requests q WHERE q.owner_id=r.owner_id AND q.room_id=r.id AND q.kind='cleaning' AND q.status='open') AS clean_req,${roomNoticeSql}
         FROM rooms r WHERE r.owner_id=$1 AND r.active=1 ORDER BY r.code`,
      [u.ownerId],
    ),
    hkServiceRows(u.ownerId, undefined, true), // (settled above)
    messageTargets(u.ownerId),
  ]);
  return (
    <section className="hkPage">
      <div className="pageTitle"><div><h1>{t("hkb.title")}</h1><p>{t("hkb.subtitle")}</p></div>{can(u.role, "users.manage", u.permissions) && <Link className="secondaryLink" href="/pms/housekeeping/settings">{t("hkb.settings")}</Link>}</div>
      <HousekeepingServices lang={lang} initial={services} canWrite={can(u.role, "housekeeping.write", u.permissions)} />
      <HkMessages lang={lang} me={u.id} targets={staff} rooms={rooms.rows.map((r) => ({ id: Number(r.id), code: String(r.code) }))} />
      {can(u.role, "housekeeping.inspect", u.permissions) && <RoomEntries ownerId={u.ownerId} lang={lang} />}
      <HousekeepingBoard lang={lang} initialTasks={tasks.rows} rooms={rooms.rows} userId={u.id} canInspect={can(u.role, "housekeeping.inspect", u.permissions)} canWrite={can(u.role, "housekeeping.write", u.permissions)} canResolve={can(u.role, "maintenance.resolve", u.permissions)} />
    </section>
  );
}

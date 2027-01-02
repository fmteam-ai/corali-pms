import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { roomTypeOverview } from "@/lib/room-type-settings-db";
import { can } from "@/lib/security/permissions";
import { RoomTypesManager } from "./room-types-manager";

/** Owner 02/01/2027: PMS → Δωμάτια → Τύποι δωματίων — price per night and online availability per room type. */
export default async function RoomTypesPage() {
  const u = await requireUser("pricing.read");
  const { lang, t } = await getPmsT();
  const types = await roomTypeOverview(db(), u.ownerId, lang === "en" ? "en" : "el");
  return (
    <section>
      <div className="pageTitle">
        <div><h1>{t("rt.title")}</h1><p>{t("rt.subtitle")}</p></div>
        <Link className="secondaryLink" href="/pms/rooms/manage">{t("nav.roomsManage")}</Link>
      </div>
      <RoomTypesManager lang={lang} types={types} canEdit={can(u.role, "pricing.edit", u.permissions)} />
    </section>
  );
}

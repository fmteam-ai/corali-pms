import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { surchargeRoomTypes } from "../../../../scripts/one-night-surcharge-core.mjs";
import { OneNightManager } from "./one-night-manager";

/** Owner 19/12/2026: surcharge on one-night stays — on / off, percentage, period and room categories. */
export default async function OneNightPage() {
  const u = await requireUser("pricing.read");
  const { lang, t } = await getPmsT();
  const [types, rules] = await Promise.all([
    db().query(`SELECT r.room_type, min(c.name_el) AS name_el, min(c.name_en) AS name_en, count(*)::int AS rooms, max(r.base_rate_cents)::bigint AS price FROM rooms r LEFT JOIN room_categories c ON c.id=r.category_id AND c.owner_id=r.owner_id WHERE r.owner_id=$1 GROUP BY r.room_type ORDER BY r.room_type`, [u.ownerId]),
    db().query(`SELECT id,percent,starts_on,ends_on,room_types,active,updated_at FROM one_night_surcharges WHERE owner_id=$1 ORDER BY starts_on NULLS FIRST,id`, [u.ownerId]),
  ]);
  return (
    <section className="srPage">
      <div className="pageTitle"><div><h1>{t("on.title")}</h1><p>{t("on.subtitle")}</p></div></div>
      <OneNightManager
        lang={lang}
        types={types.rows.map((x) => ({ type: String(x.room_type), label: (lang === "en" ? x.name_en || x.name_el : x.name_el || x.name_en) || String(x.room_type), rooms: Number(x.rooms), priceCents: Number(x.price) || 0 }))}
        rules={rules.rows.map((r) => ({ id: Number(r.id), percent: Number(r.percent), starts_on: r.starts_on || null, ends_on: r.ends_on || null, room_types: surchargeRoomTypes(r.room_types), active: Number(r.active) }))}
        canCreate={can(u.role, "pricing.create", u.permissions)}
        canEdit={can(u.role, "pricing.edit", u.permissions)}
        canDelete={can(u.role, "pricing.delete", u.permissions)}
      />
    </section>
  );
}

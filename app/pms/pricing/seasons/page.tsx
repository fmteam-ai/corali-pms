import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { BulkPrices } from "./bulk-prices";
import { SeasonRates } from "./season-rates";
import { loadTypeInventory, emptyTypeInventory } from "../../../../scripts/room-type-inventory-core.mjs";

export default async function SeasonRatesPage() {
  const u = await requireUser("pricing.read");
  const { lang, t } = await getPmsT();
  const [rooms, rules, today, typeInv] = await Promise.all([
    db().query(`SELECT r.code,r.room_type,r.base_rate_cents,COALESCE(NULLIF(c.name_el,''),NULLIF(c.name_en,''),'') AS guest_name,c.display_order FROM rooms r LEFT JOIN room_categories c ON c.id=r.category_id AND c.owner_id=r.owner_id WHERE r.owner_id=$1 AND r.active=1 ORDER BY r.room_type,r.code`, [u.ownerId]),
    db().query(`SELECT id,name,room_type,room_codes,weekdays,starts_on,ends_on,price_cents,active,updated_at FROM rate_rules WHERE owner_id=$1 AND price_cents IS NOT NULL AND source<>'auto' ORDER BY starts_on,id`, [u.ownerId]),
    db().query(`SELECT to_char(now() AT TIME ZONE 'Europe/Athens','YYYY-MM-DD') AS d`),
    // owner 02/01/2027: the price per room type — the same rule as the booking engine (scripts/room-type-inventory-core.mjs)
    loadTypeInventory((sql, params) => db().query(sql, params), u.ownerId).catch(() => emptyTypeInventory()),
  ]);
  return (
    <section className="srPage">
      <div className="pageTitle"><div><h1>{t("sr.title")}</h1><p>{t("sr.subtitle")}</p></div></div>
      {can(u.role, "pricing.edit", u.permissions) && can(u.role, "pricing.create", u.permissions) && <BulkPrices lang={lang} today={String(today.rows[0].d)} rooms={rooms.rows.map((r) => ({ code: String(r.code), roomType: String(r.room_type) }))} />}
      <SeasonRates
        lang={lang}
        today={String(today.rows[0].d)}
        rooms={rooms.rows.map((r) => ({ code: String(r.code), roomType: String(r.room_type), baseCents: Number(r.base_rate_cents), guestName: String(r.guest_name ?? ""), displayOrder: r.display_order === null || r.display_order === undefined ? null : Number(r.display_order) }))}
        rules={rules.rows.map((r) => ({ id: Number(r.id), name: String(r.name ?? ""), room_type: r.room_type || null, room_codes: String(r.room_codes ?? "[]"), weekdays: String(r.weekdays ?? "[]"), starts_on: String(r.starts_on), ends_on: String(r.ends_on), price_cents: Number(r.price_cents), active: Number(r.active), updated_at: Number(r.updated_at) }))}
        canCreate={can(u.role, "pricing.create", u.permissions)}
        canEdit={can(u.role, "pricing.edit", u.permissions)}
        canDelete={can(u.role, "pricing.delete", u.permissions)}
        typePrices={Object.fromEntries(Object.entries(typeInv.types).map(([k, v]) => [k, v.baseCents]))}
      />
    </section>
  );
}

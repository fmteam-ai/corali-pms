import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { CLOSED_PERIOD_KIND } from "../../../../scripts/closed-periods-core.mjs";
import { ClosedPeriodsManager } from "./closed-manager";

/** Owner 26/12/2026: «Κλείσιμο κρατήσεων για περίοδο» — closes booking and payment on every channel for chosen periods. */
export default async function ClosedPeriodsPage() {
  const u = await requireUser("pricing.read");
  const { lang, t } = await getPmsT();
  const rows = await db().query(`SELECT id,starts_on,ends_on,active,guest_message FROM booking_restrictions WHERE owner_id=$1 AND kind=$2 ORDER BY starts_on,id`, [u.ownerId, CLOSED_PERIOD_KIND]);
  return (
    <section className="srPage">
      <div className="pageTitle"><div><h1>{t("cpd.title")}</h1><p>{t("cpd.subtitle")}</p></div></div>
      <ClosedPeriodsManager
        lang={lang}
        periods={rows.rows.map((r) => ({ id: Number(r.id), startsOn: String(r.starts_on), endsOn: String(r.ends_on), active: Number(r.active) === 1, message: String(r.guest_message ?? "") }))}
        canCreate={can(u.role, "pricing.create", u.permissions)}
        canEdit={can(u.role, "pricing.edit", u.permissions)}
        canDelete={can(u.role, "pricing.delete", u.permissions)}
      />
    </section>
  );
}

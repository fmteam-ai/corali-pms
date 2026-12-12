import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { assetsState, type Q } from "@/lib/marketing/assets";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { AssetsManager } from "./assets-manager";

/** S2 · photo / video library with usage rights: nothing is used publicly before a person confirms its rights. */
export default async function MarketingAssetsPage() {
  const u = await requireUser("marketing.draft");
  const { lang, t } = await getPmsT();
  const q: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
  const initial = await assetsState(q, u.ownerId);
  return (
    <section>
      <div className="pageTitle"><div><h1>{t("ma.title")}</h1><p>{t("ma.subtitle")}</p></div></div>
      <AssetsManager lang={lang} initial={initial} canWithdraw={can(u.role, "marketing.draft", u.permissions) || can(u.role, "marketing.killswitch", u.permissions)} />
    </section>
  );
}

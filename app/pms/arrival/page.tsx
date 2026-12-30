import { loadArrivalSettings } from "@/lib/arrival-db";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { loadCheckinPrefsConfig } from "@/lib/checkin-prefs-db";
import { CheckinFieldsEditor } from "./checkin-fields-editor";
import { ArrivalEditor } from "./editor";

export default async function ArrivalPage() {
  const u = await requireUser("integrations.read");
  const { lang, t } = await getPmsT();
  const settings = await loadArrivalSettings(db(), u.ownerId);
  const checkinFields = await loadCheckinPrefsConfig(db(), u.ownerId);
  const canEdit = can(u.role, "integrations.write", u.permissions);
  return (
    <section>
      <div className="pageTitle"><div><h1>{t("arr.title")}</h1><p>{t("arr.subtitle")}</p></div></div>
      <ArrivalEditor lang={lang} initial={settings} canEdit={canEdit} />
      <CheckinFieldsEditor lang={lang} initial={checkinFields} canEdit={canEdit} />
    </section>
  );
}

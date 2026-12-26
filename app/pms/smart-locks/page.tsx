import { requireUser } from "@/lib/auth";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { SmartLocks } from "./smart-locks";

/** Owner request 26/12/2026: Tuya smart locks — lock ↔ room, door codes per booking, the one-door test, entries. */
export default async function SmartLocksPage() {
  const u = await requireUser("rooms.read");
  const { lang, t } = await getPmsT();
  return (
    <section>
      <div className="pageTitle"><div><h1>{t("sl.title")}</h1><p>{t("sl.subtitle")}</p></div></div>
      <SmartLocks lang={lang} canSetup={can(u.role, "rooms.write", u.permissions)} />
    </section>
  );
}

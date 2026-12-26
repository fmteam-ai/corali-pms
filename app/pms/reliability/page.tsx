import { requireUser } from "@/lib/auth";
import { reliabilityState } from "@/lib/reliability";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { ReliabilityView } from "./reliability-view";
import { db } from "@/lib/db";
import { refundsDueList } from "@/lib/refund-due";
import { RefundsDueList } from "../refunds-due-list";

/** v188 Operational Reliability Center: did every service finish its work? */
export default async function ReliabilityPage() {
  const u = await requireUser("reservations.read");
  const { lang } = await getPmsT();
  const state = await reliabilityState(u.ownerId);
  // cancelled reservations with money still owed back (amounts only for staff who see folios)
  const refunds = can(u.role, "folios.read", u.permissions) ? await refundsDueList(db(), u.ownerId).catch((e) => { console.error("refunds due list failed", e); return []; }) : [];
  return (
    <section>
      <div className="pageTitle"><div><h1>{lang === "el" ? "Κέντρο αξιοπιστίας" : "Reliability center"}</h1><p>{lang === "el" ? "Όχι μόνο αν κάθε υπηρεσία είναι online, αλλά αν ολοκληρώθηκε κάθε εργασία της: κάθε μεταβολή διαθεσιμότητας προς τα OTA, κάθε μήνυμα, κάθε παραστατικό myDATA, κάθε συσκευή." : "Not only whether each service is online, but whether each task finished: every availability change to the OTAs, every message, every myDATA document, every device."}</p></div></div>
      <RefundsDueList lang={lang} rows={refunds} />
      <ReliabilityView lang={lang} initial={state} canAct={can(u.role, "reservations.write", u.permissions)} />
    </section>
  );
}

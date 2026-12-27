import Link from "next/link";
import { pmsLocale, pmsT, type PmsLang } from "@/lib/pms-i18n";
import type { RefundDueRow } from "@/lib/refund-due";

/** «Ακυρωμένες με οφειλόμενη επιστροφή»: amount, days waiting, link to the reservation (Reliability center and PMS home). */
export function RefundsDueList({ lang, rows }: { lang: PmsLang; rows: RefundDueRow[] }) {
  if (!rows.length) return null;
  const t = pmsT(lang);
  const money = (c: number) => new Intl.NumberFormat(pmsLocale(lang), { style: "currency", currency: "EUR" }).format(c / 100);
  return (
    <article className="card refundsDue" data-refunds-due={rows.length}>
      <h2>↩ {t("refunds.title")} ({rows.length})</h2>
      <p className="muted"><small>{t("refunds.help")}</small></p>
      <div className="tableWrap"><table><thead><tr><th>{t("refunds.reference")}</th><th>{t("refunds.amount")}</th><th>{t("refunds.waiting")}</th></tr></thead>
        <tbody>{rows.slice(0, 30).map((r) => (
          <tr key={r.id} className={r.days >= 7 ? "debit" : ""}>
            <td><Link href={`/pms/reservations/${r.id}`}>{r.reference}</Link> · {r.guestName}</td>
            <td><b>{money(r.dueCents)}</b>{r.cardFeeCents > 0 && <><br /><small className="muted" data-card-fee-kept={r.cardFeeCents}>{t("refunds.cardFeeKept", { amount: money(r.cardFeeCents) })}</small></>}</td>
            <td>{t("refunds.days", { n: String(r.days) })}</td>
          </tr>
        ))}</tbody></table></div>
      {rows.length > 30 && <small className="muted">+{rows.length - 30}</small>}
    </article>
  );
}

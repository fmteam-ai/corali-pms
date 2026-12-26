// Reservation page: «Ιστορικό αλλαγών» — the merged timeline of a booking (lib/booking-history), newest first.
// A server component: collapsible with <details>, no client JavaScript. Amounts and folio lines only for folio readers.
import { historyValue, athensDateTime, type HistoryEvent } from "@/lib/booking-history-core";
import { actorText, eventTitle } from "@/lib/booking-history-labels";
import { pmsLocale, pmsStatus, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

const FIRST = 15;

export function BookingHistory({ lang, events, financial }: { lang: PmsLang; events: HistoryEvent[]; financial: boolean }) {
  const t = pmsT(lang);
  const locale = pmsLocale(lang);
  const money = (cents: number) => new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(Number(cents) / 100);
  const fmt = { money, status: (s: string) => pmsStatus(lang, s) };
  const date = (d: string) => (d ? new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`)) : "—");
  // amounts (and a manual price's engine vs typed amount) only for folio readers
  const shown = events.filter((e) => financial || (e.kind !== "folio" && e.kind !== "fiscal")).map((e) => (financial ? e : { ...e, pricing: null, changes: e.changes.filter((c) => c.field !== "total_cents" && c.field !== "balance_cents") }));
  const item = (e: HistoryEvent, i: number) => (
    <li key={`${e.kind}-${e.at}-${i}`} className={`historyItem ${e.kind}`}>
      <div className="historyHead">
        <time dateTime={new Date(e.at).toISOString()}>{athensDateTime(e.at, locale)}</time>
        <strong>{eventTitle(t, e)}</strong>
        <span className="historyActor">{actorText(t, e.actor)}</span>
      </div>
      {(e.detail || (financial && e.amountCents !== null)) && (
        <p className="historyDetail">{e.detail}{financial && e.amountCents !== null && <b> {money(e.amountCents)}</b>}</p>
      )}
      {financial && e.pricing && (
        <p className="historyDetail">{t("hist.price.engine")}: {e.pricing.engineCents === null ? t("hist.price.noEngine") : money(e.pricing.engineCents)}{e.pricing.plan ? ` (${e.pricing.plan})` : ""} → {t("hist.price.manual")}: <b>{e.pricing.manualCents === null ? "—" : money(e.pricing.manualCents)}</b></p>
      )}
      {e.closed && (
        <p className="historyDetail">{t("hist.closed.dates")}: {e.closed.dates.length ? `${date(e.closed.dates[0])} – ${date(e.closed.dates[e.closed.dates.length - 1])} (${e.closed.dates.length})` : `${date(e.closed.from)} – ${date(e.closed.to)}`}</p>
      )}
      {e.changes.length > 0 && (
        <ul className="historyChanges">
          {e.changes.map((c) => (
            <li key={c.field}><span>{t(`hist.field.${c.field}` as PmsKey)}:</span> <del>{historyValue(c.field, c.from, fmt)}</del> → <ins>{historyValue(c.field, c.to, fmt)}</ins></li>
          ))}
        </ul>
      )}
    </li>
  );
  return (
    <article className="wide bookingHistory">
      <details open>
        <summary><h2>{t("res.history")}</h2> <small>{t("hist.count", { n: shown.length })}</small></summary>
        {shown.length === 0 ? <p>{t("hist.empty")}</p> : <ol className="historyList">{shown.slice(0, FIRST).map(item)}</ol>}
        {shown.length > FIRST && (
          <details className="historyOlder">
            <summary>{t("hist.older", { n: shown.length - FIRST })}</summary>
            <ol className="historyList">{shown.slice(FIRST).map((e, i) => item(e, i + FIRST))}</ol>
          </details>
        )}
      </details>
    </article>
  );
}

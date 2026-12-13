// Social Manager S3 — Revenue opportunities & direct booking links (Greek first, phone-friendly). Read-only view of
// the gaps below the owner's occupancy target, with the reasoned suggestion for each; a link builder that only
// returns links the live booking engine confirms; marketing offers (proposed here, approved by the owner in the
// Approval Center); and, for the owner, the target and guard-rail settings.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { getPmsSnapshot, marketingQuery } from "@/lib/marketing/pms-adapter";
import { findOpportunities, loadMarketingSettings } from "@/lib/marketing/opportunities-core";
import { listOffers } from "@/lib/marketing/offers-core";
import { LinkBuilder, OfferForm, SettingsForm } from "./tools";

const euro = (c: number | null) => (c === null || c === undefined ? "—" : new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100));
const CHANNEL: Record<string, [string, string]> = {
  organic_social: ["Οργανικές αναρτήσεις FB/IG", "Organic FB/IG posts"], instagram_stories: ["Instagram Stories", "Instagram Stories"],
  email_past_guests: ["E-mail σε προηγούμενους επισκέπτες (με συγκατάθεση)", "E-mail to past guests (with consent)"], meta_ads: ["Διαφήμιση Meta (εντός ορίου)", "Meta ads (within limit)"],
};

export default async function MarketingOpportunitiesPage() {
  const u = await requireUser("marketing.analytics");
  const el = (await getPmsLang()) !== "en";
  const [rawSettings, rawSnapshot, rawOffers] = await Promise.all([loadMarketingSettings(marketingQuery, u.ownerId), getPmsSnapshot(u.ownerId), listOffers(marketingQuery, u.ownerId, 20)]);
  // Review fix K1: ADR, expected ad cost, margins and money settings only with reports.financial (read-only sees «—»).
  const mayMoney = can(u.role, MONEY_PERMISSION, u.permissions);
  const opps = moneyFor(mayMoney, findOpportunities(rawSnapshot, rawSettings));
  const [settings, snapshot, offers] = [moneyFor(mayMoney, rawSettings), moneyFor(mayMoney, rawSnapshot), moneyFor(mayMoney, rawOffers)];
  const mayContent = can(u.role, "marketing.draft", u.permissions), mayApprove = can(u.role, "marketing.approve", u.permissions);
  const next = snapshot.days.slice(0, 30), occ30 = next.length ? Math.round(next.reduce((s, d) => s + d.occupancyPercent, 0) / next.length) : 0;
  const roomTypes = Object.keys(snapshot.capacity.byType).sort();
  const approvedCodes = offers.filter((o) => o.status === "approved" && o.active).map((o) => o.code);
  return (
    <section className="revenuePage" style={{ maxWidth: 1000 }}>
      <div className="pageTitle"><div><h1>{el ? "Ευκαιρίες εσόδων & απευθείας κρατήσεις" : "Revenue opportunities & direct booking"}</h1>
        <p>{el ? "Κενά κάτω από τον στόχο πληρότητας στις επόμενες 7 / 14 / 30 / 60 ημέρες, με αιτιολογημένη πρόταση. Τίποτα δεν δημοσιεύεται, δεν στέλνεται και δεν πληρώνεται από εδώ." : "Gaps below the occupancy target in the next 7 / 14 / 30 / 60 days, with a reasoned suggestion. Nothing is published, sent or paid from here."}</p></div></div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(140px,1fr))", gap: 8, margin: "12px 0" }}>
        {[
          [el ? "Στόχος πληρότητας" : "Occupancy target", `${settings.occupancyTargetPercent}%`],
          [el ? "Πληρότητα 30 ημερών" : "Next 30 days", `${occ30}%`],
          [el ? "ADR 60 ημερών" : "ADR next 60 days", snapshot.adr.horizonCents ? euro(snapshot.adr.horizonCents) : "—"],
          [el ? "ADR πέρσι (STLY)" : "ADR STLY", snapshot.adr.stlyCents ? euro(snapshot.adr.stlyCents) : "—"],
          [el ? "Pickup 7 ημερών" : "Pickup 7 days", `${snapshot.pickup.last7RoomNights >= 0 ? "+" : ""}${snapshot.pickup.last7RoomNights}`],
          [el ? "Ακυρώσεις 30 ημερών" : "Cancellations 30 days", String(snapshot.cancellations.last30Bookings)],
        ].map(([k, v]) => <div key={k} className="card" style={{ padding: 10, border: "1px solid var(--border, #ddd)", borderRadius: 10 }}><small>{k}</small><div style={{ fontSize: 22, fontWeight: 700 }}>{v}</div></div>)}
      </div>
      {snapshot.originMix.length > 0 && <p><small>{el ? "Προέλευση κρατήσεων (επόμενες 60 ημέρες): " : "Booking origin (next 60 days): "}{snapshot.originMix.map((o) => `${o.channel} ${o.sharePercent}%`).join(" · ")}</small></p>}

      <h2>{el ? "Ευκαιρίες" : "Opportunities"} ({opps.length})</h2>
      {opps.length === 0 && <p>{el ? "Κανένα κενό κάτω από τον στόχο (οι ημερομηνίες sold-out εξαιρούνται)." : "No gap below the target (sold-out dates are excluded)."}</p>}
      <div style={{ display: "grid", gap: 10 }}>
        {opps.map((o) => (
          <article key={o.id} id={o.id} style={{ border: "1px solid var(--border, #ddd)", borderLeft: `6px solid ${o.severity === "high" ? "#c0392b" : o.severity === "medium" ? "#e0a100" : "#7f8c8d"}`, borderRadius: 10, padding: 12 }}>
            <h3 style={{ margin: "0 0 4px" }}>{o.from} → {o.to} · {o.nights} {el ? "νύχτες" : "nights"} · {el ? "ορίζοντας" : "horizon"} {o.horizon}</h3>
            <p style={{ margin: "0 0 6px" }}><strong>{o.avgOccupancyPercent}%</strong> / {o.targetPercent}% · {el ? "λείπουν" : "short by"} {o.roomNightsToTarget} {el ? "διανυκτερεύσεις" : "room nights"} · {el ? "πέρσι" : "last year"} {o.lyOccupancyPercent}%</p>
            <p style={{ margin: "0 0 6px" }}>{el ? o.suggestion.creativeIdea.el : o.suggestion.creativeIdea.en}</p>
            <ul style={{ margin: "0 0 6px", paddingLeft: 18 }}>
              <li>{el ? "Αγορά / γλώσσα" : "Market / language"}: {o.suggestion.market} / {o.suggestion.language}</li>
              <li>{el ? "Κανάλια" : "Channels"}: {o.suggestion.channels.map((c) => CHANNEL[c]?.[el ? 0 : 1] ?? c).join(" · ")}</li>
              <li>{el ? "Παράθυρο δημοσίευσης" : "Publishing window"}: {o.suggestion.window.publishFrom} → {o.suggestion.window.publishUntil}</li>
              <li>{el ? "Αναμενόμενο κόστος" : "Expected cost"}: {o.suggestion.expectedCost.paid ? `${euro(o.suggestion.expectedCost.minCents)} – ${euro(o.suggestion.expectedCost.maxCents)}` : (el ? "0 € (χωρίς διαφήμιση)" : "€0 (no ads)")}</li>
              <li>{el ? "Διαθέσιμα" : "Available"}: {o.availableByType.map((t) => `${t.roomType} ×${t.minAvailable}`).join(", ") || "—"}</li>
            </ul>
            <details><summary>{el ? "Γιατί;" : "Why?"}</summary><ul>{o.suggestion.reasons.map((r, i) => <li key={i}>{el ? r.el : r.en}</li>)}</ul></details>
          </article>
        ))}
      </div>

      {mayContent && <>
        <h2>{el ? "Σύνδεσμος απευθείας κράτησης" : "Direct booking link"}</h2>
        <LinkBuilder el={el} roomTypes={roomTypes} offerCodes={approvedCodes} presets={opps.slice(0, 6).map((o) => ({ id: o.id, from: o.from, to: o.to, lang: o.suggestion.language }))} />
      </>}

      <h2>{el ? "Προσφορές marketing" : "Marketing offers"}</h2>
      <p><small>{el ? "Κάθε προσφορά περνά από μέγιστη έκπτωση, ελάχιστο περιθώριο, λήξη και όρους, και ενεργοποιείται μόνο με έγκριση του ιδιοκτήτη στο " : "Every offer passes max discount, min margin, expiry and terms, and is activated only by the owner's approval in the "}<Link href="/pms/approvals">{el ? "Κέντρο εγκρίσεων" : "Approval center"}</Link>.</small></p>
      {offers.length > 0 && <div className="tableWrap"><table className="table"><thead><tr><th>{el ? "Κωδικός" : "Code"}</th><th>{el ? "Έκπτωση" : "Discount"}</th><th>{el ? "Λήξη" : "Expiry"}</th><th>{el ? "Κατάσταση" : "Status"}</th><th>{el ? "Περιθώριο" : "Margin"}</th></tr></thead>
        <tbody>{offers.map((o) => <tr key={o.id}><td>{o.code}</td><td>{o.proposal.discountType === "fixed" ? euro(o.proposal.discountValue) : `${o.proposal.discountValue}%`}</td><td>{o.proposal.validTo}</td><td>{o.status}{o.active ? " ✓" : ""}</td><td>{o.guard.marginPercent ?? "—"}%</td></tr>)}</tbody></table></div>}
      {mayContent && <OfferForm el={el} opportunityIds={opps.map((o) => o.id)} />}

      {mayApprove && <>
        <h2>{el ? "Στόχοι και όρια (ιδιοκτήτης)" : "Targets and limits (owner)"}</h2>
        <SettingsForm el={el} settings={rawSettings} />
      </>}
    </section>
  );
}

"use client";
// Social Manager S3 — link builder, offer proposal and owner settings (Greek first; one column on the phone).
import { useState } from "react";
import type { MarketingSettings } from "@/lib/marketing/opportunities-core";

const PROBLEMS: Record<string, [string, string]> = {
  SOLD_OUT: ["Sold out για αυτές τις ημερομηνίες.", "Sold out for these dates."],
  ROOM_TYPE_UNAVAILABLE: ["Ο τύπος δωματίου δεν είναι διαθέσιμος.", "The room type is not available."],
  OFFER_NOT_APPROVED: ["Η προσφορά δεν είναι εγκεκριμένη και ενεργή.", "The offer is not approved and active."],
  OFFER_EXPIRED: ["Η προσφορά έχει λήξει.", "The offer has expired."],
  OFFER_NOT_APPLICABLE: ["Η προσφορά δεν ισχύει για αυτές τις ημερομηνίες.", "The offer does not apply to these dates."],
  BOOKING_CLOSED: ["Οι online κρατήσεις είναι κλειστές για αυτές τις ημερομηνίες.", "Online booking is closed for these dates."],
  DATES_PAST: ["Οι ημερομηνίες είναι στο παρελθόν.", "The dates are in the past."],
  INVALID_DATES: ["Μη έγκυρες ημερομηνίες.", "Invalid dates."],
  TOO_LONG: ["Πάνω από 60 νύχτες.", "More than 60 nights."],
  STALE_AVAILABILITY: ["Ο έλεγχος είναι παλιός — ελέγξτε ξανά.", "The check is stale — check again."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."],
  // Route contract audit: the remaining link problems and the route's error codes.
  INVALID_PARTY: ["Μη έγκυρος αριθμός ατόμων / δωματίων.", "Invalid number of guests / rooms."], INVALID_ROOM_TYPE: ["Μη έγκυρος τύπος δωματίου.", "Invalid room type."],
  INVALID_OFFER: ["Μη έγκυρος κωδικός προσφοράς.", "Invalid offer code."], INVALID_LANG: ["Μη υποστηριζόμενη γλώσσα.", "Unsupported language."],
  INVALID_CID: ["Μη έγκυρο cid (λατινικά, αριθμοί, «-», «_»).", "Invalid cid (Latin letters, digits, «-», «_»)."], INVALID_UTM: ["Συμπληρώστε utm_source / medium / campaign.", "Fill in utm_source / medium / campaign."],
  FORBIDDEN: ["Δεν έχετε δικαίωμα για αυτή την ενέργεια.", "You do not have permission for this action."], UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."], FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
};
const field: React.CSSProperties = { display: "grid", gap: 4, fontSize: 14 };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8, alignItems: "end" };

async function send(url: string, method: string, body: unknown) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json().catch(() => ({ ok: false, error: "FAILED" }));
}

export function LinkBuilder({ el, roomTypes, offerCodes, presets }: { el: boolean; roomTypes: string[]; offerCodes: string[]; presets: { id: string; from: string; to: string; lang: string }[] }) {
  const [v, setV] = useState({ checkIn: presets[0]?.from ?? "", checkOut: presets[0]?.to ?? "", adults: 2, roomType: "", offerCode: "", lang: presets[0]?.lang ?? "el", cid: presets[0] ? `opp-${presets[0].id}` : "", source: "instagram", medium: "social", campaign: "" });
  const [out, setOut] = useState<{ url?: string; msg: string; until?: number } | null>(null);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV({ ...v, [k]: k === "adults" ? Number(e.target.value) : e.target.value });
  async function build() {
    setOut({ msg: el ? "Έλεγχος διαθεσιμότητας…" : "Checking availability…" });
    const j = await send("/api/pms/marketing/links", "POST", { checkIn: v.checkIn, checkOut: v.checkOut, adults: v.adults, lang: v.lang, roomType: v.roomType || null, offerCode: v.offerCode || null, cid: v.cid, utm: { source: v.source, medium: v.medium, campaign: v.campaign || v.cid } });
    if (j.ok && j.url) setOut({ url: j.url, msg: `${el ? "Διαθέσιμο από" : "Available from"} ${(j.check.priceFromCents / 100).toFixed(2)} €`, until: j.validUntil });
    else setOut({ msg: ((j.check?.problems as string[] | undefined) ?? [j.error ?? "INVALID_INPUT"]).map((p) => PROBLEMS[p]?.[el ? 0 : 1] ?? p).join(" ") });
  }
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {presets.length > 0 && <label style={field}>{el ? "Από ευκαιρία" : "From opportunity"}<select onChange={(e) => { const p = presets.find((x) => x.id === e.target.value); if (p) setV({ ...v, checkIn: p.from, checkOut: p.to, lang: p.lang, cid: `opp-${p.id}` }); }}>{presets.map((p) => <option key={p.id} value={p.id}>{p.from} → {p.to}</option>)}</select></label>}
      <div style={grid}>
        <label style={field}>{el ? "Άφιξη" : "Check-in"}<input type="date" value={v.checkIn} onChange={set("checkIn")} /></label>
        <label style={field}>{el ? "Αναχώρηση" : "Check-out"}<input type="date" value={v.checkOut} onChange={set("checkOut")} /></label>
        <label style={field}>{el ? "Ενήλικες" : "Adults"}<input type="number" min={1} max={10} value={v.adults} onChange={set("adults")} /></label>
        <label style={field}>{el ? "Τύπος δωματίου" : "Room type"}<select value={v.roomType} onChange={set("roomType")}><option value="">{el ? "Οποιοσδήποτε" : "Any"}</option>{roomTypes.map((t) => <option key={t}>{t}</option>)}</select></label>
        <label style={field}>{el ? "Εγκεκριμένη προσφορά" : "Approved offer"}<select value={v.offerCode} onChange={set("offerCode")}><option value="">—</option>{offerCodes.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label style={field}>{el ? "Γλώσσα" : "Language"}<select value={v.lang} onChange={set("lang")}>{["el", "en", "de", "it", "fr", "es"].map((l) => <option key={l}>{l}</option>)}</select></label>
        <label style={field}>cid<input value={v.cid} onChange={set("cid")} pattern="[A-Za-z0-9_-]{1,64}" /></label>
        <label style={field}>utm_source<input value={v.source} onChange={set("source")} /></label>
        <label style={field}>utm_medium<input value={v.medium} onChange={set("medium")} /></label>
        <label style={field}>utm_campaign<input value={v.campaign} onChange={set("campaign")} placeholder={v.cid} /></label>
      </div>
      <button type="button" onClick={build} disabled={!v.checkIn || !v.checkOut || !v.cid}>{el ? "Έλεγχος & δημιουργία συνδέσμου" : "Check & build link"}</button>
      {out && <div role="status"><p>{out.msg}</p>{out.url && <><input readOnly value={out.url} style={{ width: "100%" }} onFocus={(e) => e.target.select()} /><small>{el ? "Ισχύει ο έλεγχος έως" : "Check valid until"} {out.until ? new Date(out.until).toLocaleTimeString("el-GR") : ""} — {el ? "ελέγξτε ξανά πριν από τη χρήση." : "check again before use."}</small></>}</div>}
    </div>
  );
}

const GUARD: Record<string, [string, string]> = {
  CODE_INVALID: ["Κωδικός: 3–40 κεφαλαία λατινικά, αριθμοί ή «-».", "Code: 3–40 capital Latin letters, digits or «-»."],
  DISCOUNT_TOO_HIGH: ["Η έκπτωση ξεπερνά το μέγιστο.", "Discount above the maximum."],
  EXPIRY_TOO_FAR: ["Η λήξη είναι πέρα από το όριο.", "Expiry beyond the limit."],
  EXPIRED: ["Η λήξη είναι στο παρελθόν.", "Expiry in the past."],
  MARGIN_UNKNOWN: ["Άγνωστο περιθώριο: ο ιδιοκτήτης πρέπει να ορίσει κόστος ανά διανυκτέρευση.", "Margin unknown: the owner must set the cost per room night."],
  MARGIN_TOO_LOW: ["Περιθώριο κάτω από το ελάχιστο.", "Margin below the minimum."],
  TERMS_MISSING: ["Γράψτε όρους (ελληνικά και αγγλικά).", "Write terms (Greek and English)."],
  CODE_TAKEN: ["Ο κωδικός υπάρχει ήδη.", "The code already exists."],
  // Route contract audit: the remaining guard problems and the route's error codes.
  DISCOUNT_INVALID: ["Μη έγκυρη έκπτωση.", "Invalid discount."], EXPIRY_INVALID: ["Μη έγκυρη ημερομηνία λήξης.", "Invalid expiry date."],
  MAX_USES_INVALID: ["Μέγιστες χρήσεις 1–500.", "Max uses 1–500."], STARTS_AFTER_EXPIRY: ["Η έναρξη είναι μετά τη λήξη.", "The start is after the expiry."],
  STAY_WINDOW_INVALID: ["Μη έγκυρες ημερομηνίες διαμονής.", "Invalid stay dates."], GUARD_FAILED: ["Η προσφορά δεν περνά τα όρια.", "The offer fails the guard rails."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία (όροι τουλάχιστον 20 χαρακτήρες).", "Check the fields (terms at least 20 characters)."],
  FORBIDDEN: ["Δεν έχετε δικαίωμα για αυτή την ενέργεια.", "You do not have permission for this action."], UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."], FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
};

export function OfferForm({ el, opportunityIds }: { el: boolean; opportunityIds: string[] }) {
  const [msg, setMsg] = useState("");
  async function submit(f: FormData) {
    const j = await send("/api/pms/marketing/offers", "POST", {
      code: String(f.get("code") ?? ""), discountType: f.get("type") === "fixed" ? "fixed" : "percentage", discountValue: Math.round(Number(f.get("value")) * (f.get("type") === "fixed" ? 100 : 1)),
      validFrom: f.get("validFrom"), validTo: f.get("validTo"), stayFrom: f.get("stayFrom") || null, stayTo: f.get("stayTo") || null, maxUses: Number(f.get("maxUses")), combinable: false,
      termsEl: String(f.get("termsEl") ?? ""), termsEn: String(f.get("termsEn") ?? ""), opportunityId: f.get("opportunityId") || null,
    });
    setMsg(j.ok ? (el ? "Υποβλήθηκε για έγκριση στο Κέντρο εγκρίσεων (ο κωδικός μένει ανενεργός μέχρι τότε)." : "Submitted for approval in the Approval center (the code stays inactive until then).")
      : ((j.problems as string[] | undefined) ?? [j.error]).map((p) => GUARD[p]?.[el ? 0 : 1] ?? p).join(" "));
  }
  return (
    <form action={submit} style={{ display: "grid", gap: 8 }}>
      <div style={grid}>
        <label style={field}>{el ? "Κωδικός" : "Code"}<input name="code" required pattern="[A-Za-z0-9-]{3,40}" /></label>
        <label style={field}>{el ? "Είδος" : "Type"}<select name="type"><option value="percentage">%</option><option value="fixed">€</option></select></label>
        <label style={field}>{el ? "Αξία" : "Value"}<input name="value" type="number" min={1} step="1" required /></label>
        <label style={field}>{el ? "Ισχύει από" : "Valid from"}<input name="validFrom" type="date" required /></label>
        <label style={field}>{el ? "Λήξη" : "Expiry"}<input name="validTo" type="date" required /></label>
        <label style={field}>{el ? "Διαμονή από" : "Stay from"}<input name="stayFrom" type="date" /></label>
        <label style={field}>{el ? "Διαμονή έως" : "Stay to"}<input name="stayTo" type="date" /></label>
        <label style={field}>{el ? "Μέγιστες χρήσεις" : "Max uses"}<input name="maxUses" type="number" min={1} max={500} defaultValue={20} required /></label>
        <label style={field}>{el ? "Ευκαιρία" : "Opportunity"}<select name="opportunityId"><option value="">—</option>{opportunityIds.map((id) => <option key={id}>{id}</option>)}</select></label>
      </div>
      <label style={field}>{el ? "Όροι (ελληνικά)" : "Terms (Greek)"}<textarea name="termsEl" minLength={20} required rows={2} /></label>
      <label style={field}>{el ? "Όροι (αγγλικά)" : "Terms (English)"}<textarea name="termsEn" minLength={20} required rows={2} /></label>
      <button type="submit">{el ? "Υποβολή για έγκριση" : "Submit for approval"}</button>
      {msg && <p role="status">{msg}</p>}
    </form>
  );
}

export function SettingsForm({ el, settings }: { el: boolean; settings: MarketingSettings }) {
  const [msg, setMsg] = useState("");
  async function submit(f: FormData) {
    const cost = String(f.get("cost") ?? "").trim();
    const j = await send("/api/pms/marketing/settings", "PUT", {
      occupancyTargetPercent: Number(f.get("target")), maxMonthlyAdsCents: Math.round(Number(f.get("ads")) * 100), maxDiscountPercent: Number(f.get("maxDiscount")),
      minMarginPercent: Number(f.get("minMargin")), costPerRoomNightCents: cost === "" ? null : Math.round(Number(cost) * 100), maxOfferValidityDays: Number(f.get("validity")), minGapRoomNights: Number(f.get("minGap")),
    });
    setMsg(j.ok ? (el ? "Αποθηκεύτηκε." : "Saved.") : (el ? "Δεν αποθηκεύτηκε: ελέγξτε τις τιμές." : "Not saved: check the values."));
  }
  return (
    <form action={submit} style={{ display: "grid", gap: 8 }}>
      <div style={grid}>
        <label style={field}>{el ? "Στόχος πληρότητας %" : "Occupancy target %"}<input name="target" type="number" min={1} max={100} defaultValue={settings.occupancyTargetPercent} /></label>
        <label style={field}>{el ? "Μηνιαίο όριο διαφήμισης €" : "Monthly ads limit €"}<input name="ads" type="number" min={0} step="1" defaultValue={settings.maxMonthlyAdsCents / 100} /></label>
        <label style={field}>{el ? "Μέγιστη έκπτωση %" : "Max discount %"}<input name="maxDiscount" type="number" min={0} max={50} defaultValue={settings.maxDiscountPercent} /></label>
        <label style={field}>{el ? "Ελάχιστο περιθώριο %" : "Min margin %"}<input name="minMargin" type="number" min={0} max={95} defaultValue={settings.minMarginPercent} /></label>
        <label style={field}>{el ? "Κόστος ανά διανυκτέρευση €" : "Cost per room night €"}<input name="cost" type="number" min={0} step="0.01" defaultValue={settings.costPerRoomNightCents === null ? "" : settings.costPerRoomNightCents / 100} /></label>
        <label style={field}>{el ? "Μέγιστη διάρκεια προσφοράς (ημέρες)" : "Max offer validity (days)"}<input name="validity" type="number" min={1} max={365} defaultValue={settings.maxOfferValidityDays} /></label>
        <label style={field}>{el ? "Ελάχιστο κενό (διανυκτερεύσεις)" : "Min gap (room nights)"}<input name="minGap" type="number" min={1} max={1000} defaultValue={settings.minGapRoomNights} /></label>
      </div>
      <button type="submit">{el ? "Αποθήκευση" : "Save"}</button>
      {msg && <p role="status">{msg}</p>}
    </form>
  );
}

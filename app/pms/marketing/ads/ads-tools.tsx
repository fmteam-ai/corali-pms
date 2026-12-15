"use client";
// Social Manager S4 — ads actions, proposal form, kill switch and owner settings (Greek first; one column on the phone).
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

const field: React.CSSProperties = { display: "grid", gap: 4, fontSize: 14 };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8, alignItems: "end" };
const euro = (c: number | null) => (c === null || c === undefined ? "—" : new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100));

const ERR: Record<string, [string, string]> = {
  MODE_CHANGED: ["Η καμπάνια δημιουργήθηκε σε άλλη λειτουργία (δοκιμαστική ή sandbox): δημιουργήστε νέα πρόταση σε πραγματική λειτουργία.", "The campaign was created in another mode (test or sandbox): create a new proposal in live mode."],
  FORBIDDEN: ["Δεν έχετε δικαίωμα για αυτή την ενέργεια.", "You are not allowed to do this."],
  VALIDATION_FAILED: ["Η πρόταση δεν περνά τους ελέγχους:", "The proposal fails the checks:"],
  ACTIVATION_REFUSED: ["Η ενεργοποίηση δεν επιτρέπεται τώρα:", "Activation is not allowed now:"],
  LANDING_UNAVAILABLE: ["Η σελίδα κράτησης δεν είναι διαθέσιμη για αυτές τις ημερομηνίες:", "The booking page is not available for these dates:"],
  KILL_SWITCH: ["Οι διαφημίσεις είναι σταματημένες (kill switch).", "Ads are stopped (kill switch)."],
  LIVE_CONFIRMATION_REQUIRED: ["Για πραγματικό λογαριασμό γράψτε ακριβώς: ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ", "For a real account type exactly: ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ"],
  PAUSE_FIRST: ["Σταματήστε πρώτα την καμπάνια.", "Pause the campaign first."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."],
  // Route contract audit: every code the ads route can answer has a text.
  NOT_FOUND: ["Η καμπάνια δεν βρέθηκε — ανανεώστε τη σελίδα.", "Campaign not found — reload the page."],
  CONCURRENT_CHANGE: ["Άλλαξε στο μεταξύ — ανανεώστε και ξαναδοκιμάστε.", "Changed meanwhile — reload and try again."],
  ALREADY_IN_PROGRESS: ["Η ενέργεια εκτελείται ήδη — περιμένετε.", "Already in progress — wait."], BUSY: ["Γίνεται άλλη ενέργεια στη Meta — δοκιμάστε σε λίγο.", "Another Meta action is running — try again shortly."],
  CID_TAKEN: ["Ο κωδικός μέτρησης (cid) χρησιμοποιείται ήδη.", "The tracking code (cid) is already used."], CID_IMMUTABLE: ["Ο κωδικός μέτρησης δεν αλλάζει μετά τη δημιουργία.", "The tracking code cannot change after creation."],
  NOT_EDITABLE: ["Η καμπάνια δεν αλλάζει σε αυτή την κατάσταση.", "The campaign cannot be edited in this state."], NOT_DRAFT: ["Μόνο πρόχειρα υποβάλλονται.", "Only drafts can be submitted."],
  NOT_APPROVED: ["Δεν έχει εγκριθεί ακόμη (Κέντρο εγκρίσεων).", "Not approved yet (Approval Center)."], NOT_ACTIVATABLE: ["Δεν ενεργοποιείται σε αυτή την κατάσταση.", "Cannot be activated in this state."],
  NOT_PAUSABLE: ["Δεν σταματά σε αυτή την κατάσταση.", "Cannot be paused in this state."], OBJECTIVE_LOCKED_ON_META: ["Ο στόχος δεν αλλάζει αφού δημιουργηθεί στη Meta.", "The objective cannot change once created on Meta."],
  DAILY_ABOVE_LIFETIME: ["Το ημερήσιο budget ξεπερνά το συνολικό.", "The daily budget is above the lifetime budget."], DAILY_BUDGET_INVALID: ["Μη έγκυρο ημερήσιο budget.", "Invalid daily budget."],
  PAGE_NOT_SET: ["Ορίστε πρώτα το Facebook Page ID (ρυθμίσεις διαφημίσεων).", "Set the Facebook Page ID first (ads settings)."],
  ACTIVATION_FAILED: ["Η ενεργοποίηση απέτυχε στη Meta:", "Activation failed on Meta:"], ACTIVATION_UNCERTAIN: ["Αβέβαιη ενεργοποίηση — έγινε προσπάθεια παύσης· ελέγξτε στο Ads Manager.", "Uncertain activation — a pause was attempted; check Ads Manager."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."], UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."],
  FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
};
const PROBLEM: Record<string, [string, string]> = {
  ADS_LIMIT_NOT_SET: ["Δεν έχει οριστεί μηνιαίο όριο διαφημίσεων (0 = καμία διαφήμιση).", "No monthly ads limit set (0 = no ads)."],
  DAILY_ABOVE_APP_LIMIT: ["Το ημερήσιο budget ξεπερνά το ημερήσιο όριο.", "Daily budget above the daily limit."],
  LIFETIME_ABOVE_MONTHLY_LIMIT: ["Το συνολικό budget ξεπερνά το μηνιαίο όριο.", "Lifetime budget above the monthly limit."],
  ROOMS_UNAVAILABLE: ["Δεν υπάρχουν διαθέσιμα δωμάτια για αυτές τις ημερομηνίες.", "No rooms available for these dates."],
  ROOMS_SOLD_OUT: ["Τα δωμάτια εξαντλήθηκαν.", "Rooms sold out."],
  ROOMS_UNKNOWN: ["Άγνωστη διαθεσιμότητα (έως 120 ημέρες μπροστά).", "Availability unknown (up to 120 days ahead)."],
  ASSET_NOT_USABLE: ["Η φωτογραφία δεν έχει εγκεκριμένα δικαιώματα.", "The photo has no approved rights."],
  TRACKING_DISABLED: ["Custom / lookalike κοινά και Pixel είναι κλειστά μέχρι νομική έγκριση.", "Custom / lookalike audiences and Pixel are closed until legal approval."],
  RUN_AFTER_STAY: ["Η προβολή πρέπει να τελειώνει πριν από την αναχώρηση.", "Ads must end before the stay ends."],
  DAILY_LIMIT_EXCEEDED: ["Θα ξεπεραστεί το ημερήσιο όριο.", "The daily limit would be exceeded."],
  MONTHLY_LIMIT_NEAR: ["Η δαπάνη του μήνα είναι κοντά στο όριο.", "This month's spend is near the limit."],
  ACCOUNT_NOT_RESPONDING: ["Ο λογαριασμός διαφημίσεων δεν απαντά.", "The ad account is not responding."],
  TOKEN_EXPIRED: ["Το token της Meta έληξε.", "The Meta token has expired."],
  APPROVAL_INVALID: ["Η έγκριση δεν ισχύει πια (άλλαξε η πρόταση).", "The approval is no longer valid (the proposal changed)."],
  MODE_CHANGED: ["Η καμπάνια δημιουργήθηκε σε άλλη λειτουργία (δοκιμαστική ή sandbox) και δεν ενεργοποιείται ποτέ με πραγματική δαπάνη: δημιουργήστε νέα πρόταση σε πραγματική λειτουργία (η παλιά μόνο σταματά / τερματίζεται).", "The campaign was created in another mode (test or sandbox) and can never be activated with real spend: create a new proposal in live mode (the old one can only be paused / ended)."],
  // Route contract audit: the remaining check codes of the proposal / guard / activation.
  ACCOUNT_DISABLED: ["Ο λογαριασμός διαφημίσεων είναι απενεργοποιημένος στη Meta.", "The ad account is disabled on Meta."],
  AUDIENCE_INVALID: ["Μη έγκυρο κοινό (χώρες, ηλικίες 18–65, γλώσσες).", "Invalid audience (countries, ages 18–65, languages)."],
  CAMPAIGN_BUDGET_NEAR: ["Η καμπάνια πλησιάζει το συνολικό της budget.", "The campaign is near its lifetime budget."],
  CID_INVALID: ["Μη έγκυρος κωδικός μέτρησης (cid).", "Invalid tracking code (cid)."],
  CREATIVE_TEXT_MISSING: ["Συμπληρώστε τίτλο και κείμενο διαφήμισης.", "Fill in the headline and ad text."],
  DAILY_LIMIT_NEAR: ["Η δαπάνη της ημέρας είναι κοντά στο όριο.", "Today's spend is near the limit."],
  EXPECTED_COST_MISMATCH: ["Το αναμενόμενο κόστος δεν ταιριάζει με τα budgets — αποθηκεύστε ξανά.", "The expected cost does not match the budgets — save again."],
  LANDING_INVALID: ["Μη έγκυρη σελίδα κράτησης για τη διαφήμιση.", "Invalid booking page for the ad."],
  LIFETIME_BUDGET_INVALID: ["Μη έγκυρο συνολικό budget.", "Invalid lifetime budget."],
  LIMIT_NOT_SET: ["Δεν έχει οριστεί όριο διαφημίσεων.", "No ads limit set."],
  MEASUREMENT_INVALID: ["Μη έγκυρη μέθοδος μέτρησης.", "Invalid measurement method."],
  NAME_MISSING: ["Γράψτε όνομα καμπάνιας.", "Enter a campaign name."],
  NEEDS_META_UPDATE: ["Η καμπάνια στη Meta χρειάζεται ενημέρωση — δημιουργήστε την ξανά.", "The campaign on Meta needs an update — create it again."],
  NOT_ON_META: ["Δεν έχει δημιουργηθεί ακόμη στη Meta.", "Not created on Meta yet."],
  OBJECTIVE_INVALID: ["Μη έγκυρος στόχος.", "Invalid objective."],
  ROOMS_MISSING: ["Επιλέξτε τουλάχιστον έναν τύπο δωματίου.", "Choose at least one room type."],
  RUN_DATES_INVALID: ["Μη έγκυρες ημερομηνίες προβολής.", "Invalid run dates."], RUN_ENDED: ["Η περίοδος προβολής έληξε.", "The run period has ended."],
  RUN_IN_PAST: ["Η προβολή ξεκινά στο παρελθόν.", "The run starts in the past."], RUN_TOO_LONG: ["Πολύ μεγάλη διάρκεια προβολής.", "The run is too long."],
  SANDBOX_NO_ACTIVATION: ["Σε sandbox η διαφήμιση δεν ενεργοποιείται (καμία πραγματική δαπάνη).", "In sandbox the ad is never activated (no real spend)."],
  STAY_DATES_INVALID: ["Μη έγκυρες ημερομηνίες διαμονής.", "Invalid stay dates."], STAY_IN_PAST: ["Η διαμονή είναι στο παρελθόν.", "The stay is in the past."],
  STAY_TOO_FAR: ["Η διαμονή είναι πολύ μακριά (έως 120 ημέρες).", "The stay is too far ahead (up to 120 days)."],
  INSUFFICIENT_DATA: ["Ανεπαρκή δεδομένα.", "Insufficient data."],
  // LANDING_UNAVAILABLE carries the booking-link check's problems (lib/marketing/booking-links-core.ts LinkProblem).
  INVALID_DATES: ["Μη έγκυρες ημερομηνίες συνδέσμου.", "Invalid link dates."], DATES_PAST: ["Οι ημερομηνίες έχουν περάσει.", "The dates are in the past."],
  TOO_LONG: ["Πολύ μεγάλη διαμονή για σύνδεσμο κράτησης.", "Stay too long for a booking link."], INVALID_PARTY: ["Μη έγκυρος αριθμός ατόμων.", "Invalid party size."],
  INVALID_CID: ["Μη έγκυρος κωδικός καμπάνιας (CID).", "Invalid campaign code (CID)."], INVALID_UTM: ["Μη έγκυρες παράμετροι UTM.", "Invalid UTM parameters."],
  INVALID_ROOM_TYPE: ["Άγνωστος τύπος δωματίου.", "Unknown room type."], INVALID_OFFER: ["Μη έγκυρη προσφορά.", "Invalid offer."], INVALID_LANG: ["Μη υποστηριζόμενη γλώσσα.", "Unsupported language."],
  SOLD_OUT: ["Δεν υπάρχει διαθεσιμότητα για αυτές τις ημερομηνίες.", "No availability for these dates."], ROOM_TYPE_UNAVAILABLE: ["Ο τύπος δωματίου δεν είναι διαθέσιμος.", "The room type is not available."],
  OFFER_NOT_APPROVED: ["Η προσφορά δεν έχει εγκριθεί.", "The offer is not approved."], OFFER_EXPIRED: ["Η προσφορά έληξε.", "The offer has expired."],
  OFFER_NOT_APPLICABLE: ["Η προσφορά δεν ισχύει για αυτή τη διαμονή.", "The offer does not apply to this stay."], STALE_AVAILABILITY: ["Η διαθεσιμότητα άλλαξε· δοκιμάστε ξανά.", "Availability changed; try again."],
  BOOKING_CLOSED: ["Οι online κρατήσεις δεν είναι ανοιχτές για αυτές τις ημερομηνίες.", "Online booking is not open for these dates."],
};
const describe = (j: { error?: string; problems?: string[] }, el: boolean) => [(ERR[j.error ?? ""] ?? PROBLEM[j.error ?? ""])?.[el ? 0 : 1] ?? j.error ?? "", ...(j.problems ?? []).filter((p) => p !== j.error).map((p) => (PROBLEM[p] ?? ERR[p])?.[el ? 0 : 1] ?? p)].join(" ");

async function post(body: unknown) {
  const r = await fetch("/api/pms/marketing/ads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json().catch(() => ({ ok: false, error: "FAILED" }));
}

function useAction(el: boolean) {
  const router = useRouter();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (body: Record<string, unknown>, done?: string) => {
    setBusy(true); setMsg("");
    const j = await post(body);
    setBusy(false);
    if (j.ok) {
      const r = j.result as { status?: string; code?: string; ok?: boolean } | null;
      setMsg(r?.status === "uncertain" ? (el ? "Αβέβαιη απάντηση από τη Meta — γίνεται έλεγχος, μην ξαναπατήσετε." : "Uncertain answer from Meta — being checked, do not retry.") : r?.status === "failed" || r?.ok === false ? `${el ? "Απέτυχε" : "Failed"}: ${r.code ?? ""}` : (done ?? (el ? "Έγινε." : "Done.")));
      router.refresh();
    } else setMsg(describe(j, el));
  };
  return { msg, busy, run };
}

export function AdsActions({ el, id, status, mayDraft, maySpend, mayStop }: { el: boolean; id: number; status: string; mayDraft: boolean; maySpend: boolean; mayStop: boolean }) {
  const { msg, busy, run } = useAction(el);
  const b = (label: string, body: Record<string, unknown>, confirmText?: string) => <button type="button" disabled={busy} onClick={() => { if (!confirmText || window.confirm(confirmText)) void run({ id, ...body }); }}>{label}</button>;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
      {mayDraft && (status === "draft" || status === "rejected") && b(el ? "Υποβολή για έγκριση" : "Submit for approval", { action: "submit" })}
      {mayDraft && status === "approved" && b(el ? "Δημιουργία στη Meta (σε παύση)" : "Create on Meta (paused)", { action: "create" })}
      {maySpend && (status === "created" || status === "paused") && b(el ? "Ενεργοποίηση (ξεκινά η δαπάνη)" : "Activate (spend starts)", { action: "activate" }, el ? "Να ενεργοποιηθεί η διαφήμιση; Από εδώ και πέρα υπάρχει δαπάνη έως τα εγκεκριμένα όρια." : "Activate this ad? From now on it spends, up to the approved limits.")}
      {mayStop && (status === "active" || status === "created") && b(el ? "Παύση" : "Pause", { action: "pause", reason: "MANUAL" })}
      {mayStop && ["created", "paused", "active", "approved", "draft", "rejected"].includes(status) && b(el ? "Λήξη" : "End", { action: "end", reason: "MANUAL" }, el ? "Οριστική λήξη της καμπάνιας;" : "End this campaign for good?")}
      {msg && <p role="status" style={{ width: "100%", margin: 0 }}>{msg}</p>}
    </div>
  );
}

export function KillSwitch({ el, on, mayTurnOff }: { el: boolean; on: boolean; mayTurnOff: boolean }) {
  const { msg, busy, run } = useAction(el);
  const [reason, setReason] = useState("");
  return (
    <div style={{ border: "1px solid var(--border, #ddd)", borderRadius: 10, padding: 10, display: "grid", gap: 6 }}>
      <strong>{el ? "Kill switch διαφημίσεων" : "Ads kill switch"}: {on ? (el ? "ΣΤΑΜΑΤΗΜΕΝΕΣ" : "STOPPED") : (el ? "επιτρέπονται" : "allowed")}</strong>
      <input placeholder={el ? "Λόγος" : "Reason"} value={reason} onChange={(e) => setReason(e.target.value)} />
      {!on && <button type="button" disabled={busy} onClick={() => window.confirm(el ? "Να σταματήσουν ΟΛΕΣ οι διαφημίσεις τώρα;" : "Stop ALL ads now?") && void run({ action: "kill", on: true, reason })}>{el ? "Σταμάτημα όλων των διαφημίσεων" : "Stop all ads"}</button>}
      {on && mayTurnOff && <button type="button" disabled={busy} onClick={() => void run({ action: "kill", on: false, reason })}>{el ? "Επιτρέπονται ξανά (καμία δεν ενεργοποιείται αυτόματα)" : "Allow again (nothing re-activates automatically)"}</button>}
      <button type="button" disabled={busy} onClick={() => void run({ action: "run" }, el ? "Έλεγχος ολοκληρώθηκε." : "Check completed.")}>{el ? "Έλεγχος τώρα (δαπάνη & αυτόματη παύση)" : "Check now (spend & auto-pause)"}</button>
      {msg && <p role="status" style={{ margin: 0 }}>{msg}</p>}
    </div>
  );
}

export function ProposalForm({ el, assets, roomTypes, limits }: { el: boolean; assets: { id: number; title: string }[]; roomTypes: string[]; limits: { monthlyCents: number | null; dailyCents: number | null; limitSet: boolean } }) {
  const { msg, busy, run } = useAction(el);
  const [v, setV] = useState({ name: "", objective: "OUTCOME_TRAFFIC", stayFrom: "", stayTo: "", runFrom: "", runUntil: "", countries: "GR", ageMin: 25, ageMax: 65, languages: "el", rooms: [] as string[], daily: 10, lifetime: 100, assetId: assets[0]?.id ?? 0, headline: "", primaryText: "", cta: "BOOK_TRAVEL", lang: "el" });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setV({ ...v, [k]: ["ageMin", "ageMax", "daily", "lifetime", "assetId"].includes(k) ? Number(e.target.value) : e.target.value });
  const days = useMemo(() => (v.runFrom && v.runUntil && v.runUntil >= v.runFrom ? Math.round((Date.parse(v.runUntil) - Date.parse(v.runFrom)) / 86_400_000) + 1 : 0), [v.runFrom, v.runUntil]);
  const expected = Math.min(Math.round(v.lifetime * 100), Math.round(v.daily * 100) * days);
  if (!limits.limitSet) return <p>{el ? "Πρώτα ο ιδιοκτήτης ορίζει μηνιαίο όριο διαφημίσεων (Ευκαιρίες εσόδων → Στόχοι και όρια). Χωρίς όριο δεν γίνεται καμία διαφήμιση." : "The owner must first set a monthly ads limit (Revenue opportunities → Targets and limits). Without a limit there are no ads."}</p>;
  if (!assets.length) return <p>{el ? "Χρειάζεται τουλάχιστον μία φωτογραφία με εγκεκριμένα δικαιώματα." : "At least one photo with approved rights is needed."}</p>;
  const submit = () => run({
    action: "propose", name: v.name, objective: v.objective, stayFrom: v.stayFrom, stayTo: v.stayTo, runFrom: v.runFrom, runUntil: v.runUntil,
    audience: { countries: v.countries.split(/[\s,]+/).map((c) => c.trim().toUpperCase()).filter(Boolean), ageMin: v.ageMin, ageMax: v.ageMax, languages: v.languages.split(/[\s,]+/).map((c) => c.trim().toLowerCase()).filter(Boolean) },
    roomTypes: v.rooms, dailyBudgetCents: Math.round(v.daily * 100), lifetimeBudgetCents: Math.round(v.lifetime * 100), measurement: "cid_clicks_bookings",
    creative: { assetId: v.assetId, headline: v.headline, primaryText: v.primaryText, cta: v.cta, lang: v.lang },
  }, el ? "Το πρόχειρο αποθηκεύτηκε. Υποβάλετέ το για έγκριση." : "Draft saved. Submit it for approval.");
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div style={grid}>
        <label style={field}>{el ? "Όνομα" : "Name"}<input value={v.name} onChange={set("name")} /></label>
        <label style={field}>{el ? "Στόχος" : "Objective"}<select value={v.objective} onChange={set("objective")}><option value="OUTCOME_TRAFFIC">{el ? "Επισκέψεις στη σελίδα κράτησης" : "Traffic to the booking page"}</option><option value="OUTCOME_AWARENESS">{el ? "Αναγνωρισιμότητα" : "Awareness"}</option><option value="OUTCOME_ENGAGEMENT">{el ? "Αλληλεπίδραση" : "Engagement"}</option></select></label>
        <label style={field}>{el ? "Διαμονή από" : "Stay from"}<input type="date" value={v.stayFrom} onChange={set("stayFrom")} /></label>
        <label style={field}>{el ? "Διαμονή έως" : "Stay to"}<input type="date" value={v.stayTo} onChange={set("stayTo")} /></label>
        <label style={field}>{el ? "Προβολή από" : "Run from"}<input type="date" value={v.runFrom} onChange={set("runFrom")} /></label>
        <label style={field}>{el ? "Προβολή έως" : "Run until"}<input type="date" value={v.runUntil} onChange={set("runUntil")} /></label>
        <label style={field}>{el ? "Χώρες (π.χ. GR, DE)" : "Countries (e.g. GR, DE)"}<input value={v.countries} onChange={set("countries")} /></label>
        <label style={field}>{el ? "Ηλικία από" : "Age from"}<input type="number" min={18} max={65} value={v.ageMin} onChange={set("ageMin")} /></label>
        <label style={field}>{el ? "Ηλικία έως" : "Age to"}<input type="number" min={18} max={65} value={v.ageMax} onChange={set("ageMax")} /></label>
        <label style={field}>{el ? "Γλώσσες κοινού (el, en…)" : "Audience languages (el, en…)"}<input value={v.languages} onChange={set("languages")} /></label>
        <label style={field}>{el ? "Ημερήσιο budget €" : "Daily budget €"}<input type="number" min={1} step="1" value={v.daily} onChange={set("daily")} /></label>
        <label style={field}>{el ? "Συνολικό budget €" : "Lifetime budget €"}<input type="number" min={1} step="1" value={v.lifetime} onChange={set("lifetime")} /></label>
      </div>
      <fieldset><legend>{el ? "Διαθέσιμα δωμάτια που προβάλλονται" : "Available rooms promoted"}</legend>
        {roomTypes.map((t) => <label key={t} style={{ marginRight: 12 }}><input type="checkbox" checked={v.rooms.includes(t)} onChange={(e) => setV({ ...v, rooms: e.target.checked ? [...v.rooms, t] : v.rooms.filter((x) => x !== t) })} /> {t}</label>)}
      </fieldset>
      <div style={grid}>
        <label style={field}>{el ? "Φωτογραφία (μόνο εγκεκριμένες)" : "Photo (approved only)"}<select value={v.assetId} onChange={set("assetId")}>{assets.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}</select></label>
        <label style={field}>{el ? "Τίτλος" : "Headline"}<input maxLength={80} value={v.headline} onChange={set("headline")} /></label>
        <label style={field}>{el ? "Κουμπί" : "Button"}<select value={v.cta} onChange={set("cta")}><option value="BOOK_TRAVEL">{el ? "Κράτηση" : "Book now"}</option><option value="LEARN_MORE">{el ? "Μάθετε περισσότερα" : "Learn more"}</option></select></label>
        <label style={field}>{el ? "Γλώσσα σελίδας κράτησης" : "Booking page language"}<select value={v.lang} onChange={set("lang")}>{["el", "en", "de", "it", "fr", "es"].map((l) => <option key={l}>{l}</option>)}</select></label>
      </div>
      <label style={field}>{el ? "Κείμενο διαφήμισης" : "Ad text"}<textarea rows={3} maxLength={500} value={v.primaryText} onChange={set("primaryText")} /></label>
      <p><small>{el ? "Μέθοδος μέτρησης: κλικ στη σελίδα κράτησης με cid + κρατήσεις στο PMS (χωρίς Pixel). Αναμενόμενο κόστος έως" : "Measurement: clicks to the booking page with cid + PMS bookings (no Pixel). Expected cost up to"} <strong>{euro(expected)}</strong> ({days} {el ? "ημέρες" : "days"}). {el ? "Όρια: ημερήσιο" : "Limits: daily"} {euro(limits.dailyCents)}, {el ? "μηνιαίο" : "monthly"} {euro(limits.monthlyCents)}.</small></p>
      <button type="button" disabled={busy || !v.name || !v.rooms.length || !v.stayFrom || !v.stayTo || !v.runFrom || !v.runUntil} onClick={() => void submit()}>{el ? "Αποθήκευση πρότασης" : "Save proposal"}</button>
      {msg && <p role="status">{msg}</p>}
    </div>
  );
}

export function AdsSettingsForm({ el, settings }: { el: boolean; settings: { adAccountId: string; pageId: string; sandbox: boolean; tokenConfigured: boolean; dailyLimitCents: number; nearLimitPercent: number } }) {
  const { msg, busy, run } = useAction(el);
  const [v, setV] = useState({ adAccountId: settings.adAccountId, pageId: settings.pageId, sandbox: settings.sandbox, token: "", daily: settings.dailyLimitCents / 100, near: settings.nearLimitPercent, confirmLive: "" });
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <p><small>{el ? "Χωρίς λογαριασμό και token όλα τρέχουν σε δοκιμαστική λειτουργία (καμία κλήση στη Meta). Για δοκιμή χρησιμοποιήστε sandbox ad account της Meta. Το token αποθηκεύεται κρυπτογραφημένο." : "Without an account and a token everything runs in test mode (no Meta calls). For a trial use a Meta sandbox ad account. The token is stored encrypted."}</small></p>
      <div style={grid}>
        <label style={field}>Ad account ID<input value={v.adAccountId} placeholder="act_123…" onChange={(e) => setV({ ...v, adAccountId: e.target.value })} /></label>
        <label style={field}>Facebook Page ID<input value={v.pageId} onChange={(e) => setV({ ...v, pageId: e.target.value })} /></label>
        <label style={field}>{el ? "Access token" : "Access token"} {settings.tokenConfigured ? "✓" : ""}<input type="password" autoComplete="off" value={v.token} placeholder={settings.tokenConfigured ? (el ? "αποθηκευμένο — κενό = διατήρηση" : "stored — empty keeps it") : ""} onChange={(e) => setV({ ...v, token: e.target.value })} /></label>
        <label style={field}>{el ? "Ημερήσιο όριο εφαρμογής € (0 = μηνιαίο / 30)" : "App daily limit € (0 = monthly / 30)"}<input type="number" min={0} step="0.01" value={v.daily} onChange={(e) => setV({ ...v, daily: Number(e.target.value) })} /></label>
        <label style={field}>{el ? "Αυτόματη παύση στο % του ορίου" : "Auto-pause at % of the limit"}<input type="number" min={50} max={100} value={v.near} onChange={(e) => setV({ ...v, near: Number(e.target.value) })} /></label>
        <label style={field}><span><input type="checkbox" checked={v.sandbox} onChange={(e) => setV({ ...v, sandbox: e.target.checked })} /> {el ? "Sandbox (χωρίς πραγματική δαπάνη)" : "Sandbox (no real spend)"}</span></label>
      </div>
      {!v.sandbox && settings.sandbox && <label style={field}>{el ? "Γράψτε ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ για πραγματικό λογαριασμό" : "Type ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ for a real account"}<input value={v.confirmLive} onChange={(e) => setV({ ...v, confirmLive: e.target.value })} /></label>}
      <button type="button" disabled={busy} onClick={() => void run({ action: "settings", adAccountId: v.adAccountId.trim(), pageId: v.pageId.trim(), sandbox: v.sandbox, ...(v.token.trim() ? { token: v.token.trim() } : {}), dailyLimitCents: Math.round(v.daily * 100), nearLimitPercent: v.near, ...(v.confirmLive ? { confirmLive: v.confirmLive } : {}) }, el ? "Αποθηκεύτηκε." : "Saved.")}>{el ? "Αποθήκευση" : "Save"}</button>
      {msg && <p role="status">{msg}</p>}
    </div>
  );
}

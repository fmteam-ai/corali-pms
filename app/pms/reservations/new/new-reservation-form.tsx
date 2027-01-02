"use client";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import { countryCodes } from "@/lib/country-codes";
import { countryGuestLanguage, dialCodes, flag, internationalPhone } from "@/lib/dial-codes";
import { centsToInput, parseEuroAmount, stayInWords, validLocalPhone } from "@/lib/reception-input-core";
import type { ReceptionQuote } from "@/lib/reception-quote";

type Room = { id: number; code: string; room_type: string };
const subscribeNever = () => () => {};

/**
 * Reception new reservation. Owner 26/12/2026: when dates, room and guests are chosen the accommodation amount is filled
 * from the booking engine (POST /api/pms/reservations/quote → lib/reception-quote.ts: rates, offers, one-night surcharge,
 * rate plans, mandatory charges), with the breakdown, the suggested deposit and warnings. Staff may type another amount:
 * the server records who and the engine's amount. Phone and amounts take numbers only (checked on the server too).
 */
const CUSTOM_PLAN = "__custom__";

export function NewReservationForm({ lang, rooms, defaultRoomId, defaultCheckIn, defaultCheckOut }: { lang: PmsLang; rooms: Room[]; defaultRoomId?: number; defaultCheckIn?: string; defaultCheckOut?: string }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [msg, setMsg] = useState(""), [phoneCountry, setPhoneCountry] = useState("GR");
  const [guestLang, setGuestLang] = useState<string>(lang);
  const [langTouched, setLangTouched] = useState(false);
  const [checkIn, setCheckIn] = useState(defaultCheckIn ?? ""), [checkOut, setCheckOut] = useState(defaultCheckOut ?? "");
  const [roomId, setRoomId] = useState<string>(defaultRoomId ? String(defaultRoomId) : "");
  const [adults, setAdults] = useState("2"), [children, setChildren] = useState("0");
  // The quote and the stay it was made for: after any change of dates, room or guests the old quote is never used (its
  // price, charges or plans) and creating waits until the new one has arrived (review 26/12/2026).
  const [quoted, setQuoted] = useState<{ key: string; quote: ReceptionQuote | null } | null>(null);
  const [planKey, setPlanKey] = useState("");
  // Owner 02/01/2027: «στο πλάνο τιμής να υπάρχει δυνατότητα προσθήκης και custom τιμής» — a «Δική μου τιμή» choice with a
  // price per night (or a total); cancellation / deposit terms are taken from a plan staff pick.
  const [custom, setCustom] = useState(false), [perNight, setPerNight] = useState(""), [termsKey, setTermsKey] = useState("");
  // The amount box: filled from the engine until staff type their own (manual), then kept.
  const [amount, setAmount] = useState(""), [manual, setManual] = useState(false), [paid, setPaid] = useState("0");
  const [overrideClosed, setOverrideClosed] = useState(false), [busy, setBusy] = useState(false);
  // Country and phone as on the guest booking form: country list in the staff language, phone with its international prefix.
  // Built in the browser only (country names differ between the server's and the browser's ICU data).
  const ready = useSyncExternalStore(subscribeNever, () => true, () => false);
  const countries = useMemo(() => { if (!ready) return []; const display = new Intl.DisplayNames([pmsLocale(lang)], { type: "region" }), collator = new Intl.Collator(pmsLocale(lang)); return countryCodes.map((code) => ({ code, name: display.of(code) ?? code })).sort((a, b) => collator.compare(a.name, b.name)); }, [lang, ready]);
  const dialOptions = useMemo(() => countries.filter((x) => dialCodes[x.code]), [countries]);
  const euro = (c: number) => new Intl.NumberFormat(pmsLocale(lang), { style: "currency", currency: "EUR" }).format(c / 100);
  const day = (d: string) => new Intl.DateTimeFormat(pmsLocale(lang), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
  const words = ready ? stayInWords(checkIn, checkOut, pmsLocale(lang), [t("new.nightOne"), t("new.nightMany")]) : null;

  // Price the stay with the booking engine whenever dates, room or guests change (debounced; a later answer wins).
  const stayKey = `${roomId}|${checkIn}|${checkOut}|${adults}|${children}`;
  useEffect(() => {
    if (!checkIn || !checkOut || checkOut <= checkIn) return;
    const controller = new AbortController();
    const id = setTimeout(async () => {
      try {
        const r = await fetch("/api/pms/reservations/quote", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal, body: JSON.stringify({ roomId: roomId ? Number(roomId) : null, checkIn, checkOut, adults: Math.max(1, Number(adults) || 1), children: Math.max(0, Number(children) || 0) }) });
        const d = await r.json().catch(() => ({}));
        if (!controller.signal.aborted) setQuoted({ key: stayKey, quote: r.ok && d.quote ? (d.quote as ReceptionQuote) : null });
      } catch { /* aborted, or offline: no engine price, the amount can be typed */ if (!controller.signal.aborted) setQuoted({ key: stayKey, quote: null }); }
    }, 300);
    return () => { clearTimeout(id); controller.abort(); };
  }, [stayKey, checkIn, checkOut, roomId, adults, children]);
  const datesValid = Boolean(checkIn && checkOut && checkOut > checkIn);
  const quoting = datesValid && quoted?.key !== stayKey;
  const quote = !quoting && quoted?.key === stayKey ? quoted.quote : null;
  const plan = quote?.plans.find((p) => p.key === (custom ? termsKey : planKey)) ?? quote?.plans[0] ?? null;
  // The engine's amount goes into the box unless staff typed their own.
  const engineCents = plan?.roomCents ?? null;
  const shownAmount = !manual && engineCents !== null ? centsToInput(engineCents) : amount;
  const typedCents = parseEuroAmount(shownAmount);
  // A manual price only when staff edited the box (never a stale or reloaded engine amount)
  const isManual = manual && engineCents !== null && typedCents !== null && typedCents !== engineCents;
  const chargesCents = quote?.chargesCents ?? 0;
  const grand = (typedCents ?? 0) + chargesCents;

  async function submit(f: FormData) {
    setMsg("");
    if (quoting) { setMsg(t("new.quotePending")); return; }
    const phoneLocal = String(f.get("phoneLocal") ?? "").trim();
    if (!validLocalPhone(phoneLocal)) { setMsg(t("new.invalidPhone")); return; }
    if (parseEuroAmount(shownAmount) === null || parseEuroAmount(paid, true) === null) { setMsg(t("new.invalidAmount")); return; }
    const body = { guestName: f.get("name"), guestEmail: f.get("email") || null, guestPhone: phoneLocal ? internationalPhone(String(f.get("phoneCountry") ?? phoneCountry), phoneLocal) : "", guestCountry: f.get("country") || "", guestLanguage: f.get("language"), roomId: roomId ? Number(roomId) : null, checkIn, checkOut, channel: f.get("channel"), adults: Math.max(1, Number(adults) || 1), children: Math.max(0, Number(children) || 0), roomAmount: shownAmount, paidAmount: paid, ...(plan ? { ratePlanKey: plan.key } : {}), overrideClosed, specialRequests: f.get("requests"), whatsappOptIn: f.get("whatsappOptIn") === "on", emailMarketingOptIn: f.get("emailMarketingOptIn") === "on" };
    setBusy(true);
    try {
      const r = await fetch("/api/pms/reservations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), d = await r.json().catch(() => ({}));
      if (r.ok) { router.push(`/pms/reservations/${d.booking.id}`); router.refresh(); return; }
      const key = `err.${d.error}` as PmsKey;
      setMsg(d.error && t(key) !== key ? t(key) : t("new.checkFields"));
    } finally { setBusy(false); }
  }

  const warning = (w: string) => w === "MIN_STAY" ? t("new.w.MIN_STAY", { n: quote?.minNights ?? 1 }) : w === "CLOSED" && quote?.closed ? t("new.w.CLOSED", { from: day(quote.closed.from), to: day(quote.closed.to), reopens: day(quote.closed.reopensOn) }) : t(`new.w.${w}` as PmsKey);
  const cancelText = (p: NonNullable<typeof plan>) => p.refundPercent <= 0 ? t("new.nonRefundable") : p.refundPercent < 100 ? t("new.partRefund", { pct: p.refundPercent, days: p.cancellationDays }) : t("new.freeCancel", { days: p.cancellationDays });

  return <form onSubmit={(e) => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }} className="policyForm bookingAdminForm">
    <div className="two"><label>{t("new.name")}<input name="name" required /></label><label>Email<input name="email" type="email" /></label></div>
    <div className="two"><label>{t("new.phone")}<span className="phoneField"><select name="phoneCountry" aria-label={t("new.phoneCountry")} value={phoneCountry} onChange={(e) => setPhoneCountry(e.target.value)}>{dialOptions.map((x) => <option value={x.code} key={x.code}>{flag(x.code)} +{dialCodes[x.code]} · {x.name}</option>)}</select><input name="phoneLocal" type="tel" inputMode="tel" data-phone="local" autoComplete="off" pattern="\+?[0-9 ]*" title={t("new.invalidPhone")} /></span></label><label>{t("new.country")}<select name="country" defaultValue="" onChange={(e) => { if (dialCodes[e.target.value]) setPhoneCountry(e.target.value); if(e.target.value&&!langTouched)setGuestLang(countryGuestLanguage(e.target.value)); }}><option value="">{t("new.chooseCountry")}</option>{countries.map((x) => <option value={x.code} key={x.code}>{x.name}</option>)}</select></label></div>
    <div className="two"><label>{t("new.arrival")}<input name="checkIn" type="date" required value={checkIn} onChange={(e) => setCheckIn(e.target.value)} /></label><label>{t("new.departure")}<input name="checkOut" type="date" required value={checkOut} min={checkIn || undefined} onChange={(e) => setCheckOut(e.target.value)} /></label></div>
    {words && <p className="stayWords" aria-live="polite">📅 {words}</p>}
    <label>{t("new.room")}<select name="roomId" value={roomId} onChange={(e) => setRoomId(e.target.value)}><option value="">{t("new.unassigned")}</option>{rooms.map((r) => <option value={r.id} key={r.id}>{r.code} · {r.room_type}</option>)}</select></label>
    <div className="two"><label>{t("new.adults")}<input name="adults" type="number" min="1" max="20" value={adults} onChange={(e) => setAdults(e.target.value)} /></label><label>{t("new.children")}<input name="children" type="number" min="0" max="20" value={children} onChange={(e) => setChildren(e.target.value)} /></label></div>
    {quoting && <p className="muted" aria-live="polite">{t("new.quoteLoading")}</p>}
    {quote && quote.warnings.length > 0 && <ul className="formWarnings" role="alert">{quote.warnings.map((w) => <li key={w}>⚠️ {warning(w)}</li>)}</ul>}
    {quote?.closed && <label className="check"><input type="checkbox" checked={overrideClosed} onChange={(e) => setOverrideClosed(e.target.checked)} /> {t("new.overrideClosed")}</label>}
    {quote && quote.plans.length > 0 && <label>{t("new.plan")}<select value={custom ? CUSTOM_PLAN : plan?.key ?? ""} onChange={(e) => { if (e.target.value === CUSTOM_PLAN) { setCustom(true); setTermsKey(plan?.key ?? ""); setManual(true); setAmount(""); setPerNight(""); } else { setCustom(false); setPlanKey(e.target.value); setManual(false); setAmount(""); } }}>{quote.plans.map((p) => <option key={p.key} value={p.key}>{p.name} · {euro(p.totalCents)}</option>)}<option value={CUSTOM_PLAN}>✍️ {t("new.customPlan")}</option></select></label>}
    {custom && quote && <div className="two customPlan"><label>{t("new.customPerNight")}<input type="text" inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" title={t("new.invalidAmount")} value={perNight} autoFocus onChange={(e) => { setPerNight(e.target.value); const c = parseEuroAmount(e.target.value); setManual(true); setAmount(c !== null ? centsToInput(c * quote.nights) : ""); }} /></label><label>{t("new.customTerms")}<select value={plan?.key ?? ""} onChange={(e) => setTermsKey(e.target.value)}>{quote.plans.map((p) => <option key={p.key} value={p.key}>{p.name} · {cancelText(p)}</option>)}</select></label></div>}
    <div className="two"><label>{t("new.roomAmount")}<input name="total" type="text" inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,2})?" title={t("new.invalidAmount")} required value={shownAmount} onChange={(e) => { setAmount(e.target.value); setManual(true); }} /></label><label>{t("new.paid")}<input name="paid" type="text" inputMode="decimal" pattern="[0-9]{0,7}([.,][0-9]{1,2})?" title={t("new.invalidAmount")} value={paid} onChange={(e) => setPaid(e.target.value)} /></label></div>
    {isManual && <p className="formWarnings" role="note">✍️ {t("new.manualPrice", { amount: euro(engineCents!) })} <button type="button" className="linkButton" onClick={() => { setManual(false); setAmount(""); }}>{t("new.useEngine")}</button></p>}
    {quote && <section className="quoteBreakdown" aria-label={t("new.breakdown")}>
      <h3>{t("new.breakdown")}</h3>
      <p><span>{t("new.accommodation")}{custom ? ` · ${t("new.customPlan")}` : plan ? ` · ${plan.name}` : ""} · {quote.nights} {quote.nights === 1 ? t("new.nightOne") : t("new.nightMany")}</span><b>{typedCents !== null ? euro(typedCents) : "—"}</b></p>
      {quote.oneNightSurchargePercent > 0 && <p className="muted">{t("new.oneNight", { pct: quote.oneNightSurchargePercent })}</p>}
      {quote.charges.filter((c) => c.totalCents > 0).map((c) => <p key={c.id}><span>{c.name} · {c.multiplier} × {euro(c.unitCents)}</span><b>{euro(c.totalCents)}</b></p>)}
      <p className="grand"><span>{t("new.grandTotal")}</span><b>{euro(grand)}</b></p>
      {chargesCents > 0 && <p className="muted">{t("new.chargesAdded")}</p>}
      {plan && <p className="muted">{plan.fullPayment ? t("new.fullPayment", { amount: euro(grand) }) : t("new.deposit", { amount: euro(Math.round(grand * plan.depositPercent / 100)), pct: plan.depositPercent })} · {cancelText(plan)}</p>}
    </section>}
    <div className="two"><label>{t("new.channel")}<select name="channel"><option value="direct">Direct</option><option value="phone">{t("new.channelPhone")}</option><option value="walk_in">Walk-in</option><option value="booking.com">Booking.com</option><option value="expedia">Expedia</option><option value="airbnb">Airbnb</option></select></label><label>{t("new.language")}<select name="language" value={guestLang} onChange={e=>{setGuestLang(e.target.value);setLangTouched(true)}}><option value="el">Ελληνικά</option><option value="en">English</option><option value="fr">Français</option><option value="de">Deutsch</option><option value="it">Italiano</option><option value="es">Español</option></select></label></div>
    <label>{t("new.requests")}<textarea name="requests" maxLength={2000} /></label>
    <label><input type="checkbox" name="whatsappOptIn" /> {t("new.whatsapp")}</label>
    <label><input type="checkbox" name="emailMarketingOptIn" /> {t("new.emailReview")}</label>
    <button disabled={busy || quoting || Boolean(quote?.closed && !overrideClosed)} title={quoting ? t("new.quotePending") : undefined}>{t("new.create")}</button>
    <p className="error">{msg}</p>
  </form>;
}

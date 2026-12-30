"use client";
// Owner 30/12/2026: the booking form «Important access information» box — show / hide, guest confirmation required or
// not, the owner's own title, text and checkbox wording (Greek + English), with a preview.
import { useState } from "react";
import type { PmsLang } from "@/lib/pms-i18n";
import { LIMITS, defaultBookingAccessConfig, type AccessTextKey, type BookingAccessConfig, type BuiltinAccessTexts } from "../../../scripts/booking-access-core.mjs";

const T = {
  el: {
    title: "Πληροφορίες πρόσβασης στη φόρμα κράτησης",
    intro: "Το κίτρινο πλαίσιο «Σημαντικές πληροφορίες πρόσβασης» που βλέπει ο επισκέπτης στα στοιχεία κράτησης, πριν την πληρωμή.",
    enabled: "Εμφάνιση", required: "Υποχρεωτική επιβεβαίωση από τον πελάτη",
    requiredHint: "Ο πελάτης πρέπει να τσεκάρει το κουτάκι για να προχωρήσει στην πληρωμή. Αν το κλείσετε, το πλαίσιο εμφανίζεται μόνο ως πληροφορία, χωρίς κουτάκι.",
    hiddenHint: "Το πλαίσιο δεν εμφανίζεται στη φόρμα κράτησης και δεν ζητείται επιβεβαίωση.",
    el: "Ελληνικά", en: "English", fTitle: "Τίτλος", fText: "Κείμενο", fCheckbox: "Κείμενο επιβεβαίωσης",
    otherLangs: "Στις άλλες γλώσσες (γαλλικά, γερμανικά, ιταλικά, ισπανικά) ο επισκέπτης βλέπει το αγγλικό κείμενο, αν το αλλάξετε· αλλιώς την υπάρχουσα μετάφραση.",
    emptyHint: "Αν αδειάσετε ένα πεδίο, εμφανίζεται το αρχικό κείμενο.",
    preview: "Προεπισκόπηση", previewOff: "(το πλαίσιο δεν εμφανίζεται)",
    reset: "Επαναφορά προεπιλογής", resetConfirm: "Επαναφορά στο αρχικό πλαίσιο (εμφάνιση, υποχρεωτική επιβεβαίωση, αρχικά κείμενα); Πατήστε μετά «Αποθήκευση».",
    resetDone: "Επανήλθε η προεπιλογή — πατήστε «Αποθήκευση» για να ισχύσει.",
    save: "Αποθήκευση", saved: "Αποθηκεύτηκε.", failed: "Δεν αποθηκεύτηκε.", tooLong: "Πολύ μεγάλο κείμενο (έως {n} χαρακτήρες).",
  },
  en: {
    title: "Access information on the booking form",
    intro: "The yellow «Important access information» box guests see in the booking details, before paying.",
    enabled: "Show", required: "Guest confirmation required",
    requiredHint: "The guest must tick the box to go on to payment. Switched off, the box is information only, without a checkbox.",
    hiddenHint: "The box is not shown on the booking form and no confirmation is asked.",
    el: "Ελληνικά", en: "English", fTitle: "Title", fText: "Text", fCheckbox: "Confirmation text",
    otherLangs: "In the other languages (French, German, Italian, Spanish) guests see the English text if you change it, otherwise the existing translation.",
    emptyHint: "An empty field shows the original text.",
    preview: "Preview", previewOff: "(the box is not shown)",
    reset: "Restore default", resetConfirm: "Restore the original box (shown, confirmation required, original texts)? Then press «Save».",
    resetDone: "Default restored — press «Save» to apply it.",
    save: "Save", saved: "Saved.", failed: "Not saved.", tooLong: "Text too long (up to {n} characters).",
  },
} as const;

const FIELDS: { key: AccessTextKey; label: "fTitle" | "fText" | "fCheckbox" }[] = [{ key: "title", label: "fTitle" }, { key: "text", label: "fText" }, { key: "checkbox", label: "fCheckbox" }];

export function AccessNoticeEditor({ lang, initial, builtin, canEdit }: { lang: PmsLang; initial: BookingAccessConfig; builtin: BuiltinAccessTexts; canEdit: boolean }) {
  const t = T[lang === "el" ? "el" : "en"];
  const [c, setC] = useState(initial);
  const [tab, setTab] = useState<"el" | "en">(lang === "el" ? "el" : "en");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  // what the guest sees in this language: the owner's text, or the original one
  const shown = (key: AccessTextKey, l: "el" | "en") => c[key][l] ?? builtin[l]?.[key] ?? "";
  const setText = (key: AccessTextKey, value: string) => setC((v) => ({ ...v, [key]: { ...v[key], [tab]: value } }));

  async function save() {
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch("/api/pms/booking-access", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ config: c }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.config) { setC(d.config); setMsg(t.saved); return; }
      const long = Array.isArray(d.errors) ? d.errors.find((e: { code: string }) => e.code === "TOO_LONG") : null;
      setMsg(long ? t.tooLong.replace("{n}", String(long.max)) : t.failed);
    } catch {
      setMsg(t.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="card accessNoticeEditor">
      <h2>{t.title}</h2>
      <p className="hint">{t.intro}</p>
      <fieldset disabled={!canEdit}>
        <div className="accessSwitches">
          <label className="switch"><input type="checkbox" checked={c.enabled} onChange={(e) => setC((v) => ({ ...v, enabled: e.target.checked }))} /><span aria-hidden="true" /> {t.enabled}</label>
          <label className="switch"><input type="checkbox" checked={c.required} disabled={!c.enabled} onChange={(e) => setC((v) => ({ ...v, required: e.target.checked }))} /><span aria-hidden="true" /> {t.required}</label>
        </div>
        <p className="hint">{c.enabled ? t.requiredHint : t.hiddenHint}</p>
        <div className="segmented" role="group">
          {(["el", "en"] as const).map((l) => <button key={l} type="button" aria-pressed={tab === l} onClick={() => setTab(l)}>{t[l]}</button>)}
        </div>
        {FIELDS.map(({ key, label }) => (
          <label key={key} className="accessField">
            {t[label]}
            {key === "text"
              ? <textarea rows={4} maxLength={LIMITS.text} value={shown(key, tab)} placeholder={builtin[tab]?.[key]} onChange={(e) => setText(key, e.target.value)} />
              : <input maxLength={LIMITS[key]} value={shown(key, tab)} placeholder={builtin[tab]?.[key]} onChange={(e) => setText(key, e.target.value)} />}
            <small>{shown(key, tab).length}/{LIMITS[key]}</small>
          </label>
        ))}
        <p className="notice">ℹ️ {t.otherLangs} {t.emptyHint}</p>
        <div className="accessPreview">
          <b>{t.preview} · {t[tab]}</b>
          {c.enabled ? (
            <div className="access">
              <b>{shown("title", tab) || builtin[tab]?.title}</b>
              <p style={{ whiteSpace: "pre-line" }}>{shown("text", tab) || builtin[tab]?.text}</p>
              {c.required && <label className="check"><input type="checkbox" disabled /><span>{shown("checkbox", tab) || builtin[tab]?.checkbox}</span></label>}
            </div>
          ) : <p className="hint">{t.previewOff}</p>}
        </div>
      </fieldset>
      {canEdit && (
        <div className="actions">
          <button type="button" disabled={busy} onClick={save}>{t.save}</button>
          <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (confirm(t.resetConfirm)) { setC(defaultBookingAccessConfig()); setMsg(t.resetDone); } }}>{t.reset}</button>
        </div>
      )}
      <p className="notice" role="status">{msg}</p>
    </article>
  );
}

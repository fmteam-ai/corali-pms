"use client";
// Owner 30/12/2026: the online check-in «Your preferences (optional)» fields — switch on/off, edit, add, delete, order.
import { useState } from "react";
import { prefFormTexts } from "@/lib/guest-prefs-core";
import type { PmsLang } from "@/lib/pms-i18n";
import { BUILTIN_FIELDS, LIMITS, type CheckinPrefsConfig, type CheckinPrefsFieldConfig, type CustomFieldConfig, type CustomFieldType, type ElEn } from "../../../scripts/checkin-prefs-core.mjs";

const T = {
  el: {
    title: "Πεδία προτιμήσεων στο online check-in", intro: "Η ενότητα «Οι προτιμήσεις σας (προαιρετικά)» της φόρμας online check-in. Ό,τι απαντήσει ο επισκέπτης φαίνεται στην κράτηση και στο προφίλ του.",
    section: "Εμφάνιση της ενότητας στη φόρμα", note: "Τα βασικά πεδία δεν διαγράφονται· μπορείτε να τα απενεργοποιήσετε.",
    active: "Ενεργό", edit: "Επεξεργασία", close: "Κλείσιμο", del: "Διαγραφή", confirmDel: "Διαγραφή του πεδίου «{n}»; Οι απαντήσεις που έχουν ήδη δοθεί μένουν στα προφίλ των επισκεπτών.",
    up: "Πάνω", down: "Κάτω", builtin: "Βασικό", own: "Δικό σας", add: "+ Νέο πεδίο", chooseType: "Τι είδους πεδίο;",
    text: "Κείμενο", checkbox: "Ναι/Όχι", select: "Λίστα επιλογών", labelEl: "Ετικέτα (Ελληνικά)", labelEn: "Ετικέτα (Αγγλικά)",
    labelHint: "Στις άλλες γλώσσες ο επισκέπτης βλέπει την αγγλική ετικέτα (αν την αλλάξετε) ή την υπάρχουσα μετάφραση.",
    ownHint: "Στις άλλες γλώσσες (γαλλικά, γερμανικά, ιταλικά, ισπανικά) ο επισκέπτης βλέπει τα αγγλικά.",
    options: "Επιλογές", optEl: "Ελληνικά", optEn: "Αγγλικά", addOption: "+ Επιλογή", removeOption: "Αφαίρεση επιλογής",
    room: "Να φαίνεται και στην καθαριότητα (προετοιμασία δωματίου)", save: "Αποθήκευση", saved: "Αποθηκεύτηκε.", failed: "Δεν αποθηκεύτηκε.",
    required: "Συμπληρώστε ετικέτα στα Ελληνικά και στα Αγγλικά σε κάθε νέο πεδίο και σε κάθε επιλογή· μια λίστα θέλει τουλάχιστον μία επιλογή.",
    max: "Έως {n} δικά σας πεδία.", off: "ανενεργό", unnamed: "(χωρίς όνομα)",
  },
  en: {
    title: "Online check-in preference fields", intro: "The «Your preferences (optional)» section of the online check-in form. Guest answers show on the reservation and the guest profile.",
    section: "Show the section on the form", note: "Built-in fields cannot be deleted; you can switch them off.",
    active: "Active", edit: "Edit", close: "Close", del: "Delete", confirmDel: "Delete the field «{n}»? Answers already given stay on the guest profiles.",
    up: "Up", down: "Down", builtin: "Built-in", own: "Yours", add: "+ New field", chooseType: "What kind of field?",
    text: "Text", checkbox: "Yes/No", select: "List of options", labelEl: "Label (Greek)", labelEn: "Label (English)",
    labelHint: "In other languages guests see the English label (if you change it) or the existing translation.",
    ownHint: "In the other languages (French, German, Italian, Spanish) guests see the English text.",
    options: "Options", optEl: "Greek", optEn: "English", addOption: "+ Option", removeOption: "Remove option",
    room: "Show to housekeeping too (room preparation)", save: "Save", saved: "Saved.", failed: "Not saved.",
    required: "Fill in a Greek and an English label for every new field and option; a list needs at least one option.",
    max: "Up to {n} fields of your own.", off: "off", unnamed: "(no name)",
  },
} as const;

const builtinType = new Map(BUILTIN_FIELDS.map((f) => [f.id as string, f]));
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

export function CheckinFieldsEditor({ lang, initial, canEdit }: { lang: PmsLang; initial: CheckinPrefsConfig; canEdit: boolean }) {
  const t = T[lang === "el" ? "el" : "en"];
  const [c, setC] = useState(initial);
  const [open, setOpen] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const setField = (id: string, fn: (f: CheckinPrefsFieldConfig) => CheckinPrefsFieldConfig) => setC((v) => ({ ...v, fields: v.fields.map((f) => (f.id === id ? fn(f) : f)) }));
  const move = (i: number, d: -1 | 1) => setC((v) => { const fields = [...v.fields]; const j = i + d; if (j < 0 || j >= fields.length) return v; [fields[i], fields[j]] = [fields[j], fields[i]]; return { ...v, fields }; });
  const customCount = c.fields.filter((f) => !f.builtin).length;
  // the default (built-in) texts as the guest sees them today
  const def = (key: string, l: "el" | "en") => prefFormTexts[l][key] ?? key;
  const nameOf = (f: CheckinPrefsFieldConfig) => (f.builtin ? f.label?.el || def(f.id, "el") : f.label.el || f.label.en) || t.unnamed;
  const typeOf = (f: CheckinPrefsFieldConfig): CustomFieldType => (f.builtin ? builtinType.get(f.id)!.type : f.type);

  function add(type: CustomFieldType) {
    const f: CustomFieldConfig = { id: newId("c_"), builtin: false, type, enabled: true, label: { el: "", en: "" }, ...(type === "select" ? { options: [{ id: newId("o"), label: { el: "", en: "" } }] } : {}) };
    setC((v) => ({ ...v, fields: [...v.fields, f] }));
    setOpen(f.id);
    setPicking(false);
  }

  async function save() {
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch("/api/pms/checkin-form", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ config: c }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.config) { setC(d.config); setMsg(t.saved); return; }
      const codes: string[] = Array.isArray(d.errors) ? d.errors.map((e: { code: string }) => e.code) : [];
      setMsg(codes.includes("TOO_MANY_FIELDS") ? t.max.replace("{n}", String(LIMITS.customFields)) : codes.length ? t.required : t.failed);
    } catch {
      setMsg(t.failed);
    } finally {
      setBusy(false);
    }
  }

  const labelInputs = (label: ElEn | undefined, placeholder: { el: string; en: string } | null, onChange: (l: ElEn) => void, max: number) => (
    <div className="two">
      <label>{t.labelEl}<input value={label?.el ?? ""} maxLength={max} placeholder={placeholder?.el} onChange={(e) => onChange({ ...label, el: e.target.value })} /></label>
      <label>{t.labelEn}<input value={label?.en ?? ""} maxLength={max} placeholder={placeholder?.en} onChange={(e) => onChange({ ...label, en: e.target.value })} /></label>
    </div>
  );

  return (
    <section className="card checkinFieldsEditor">
      <h2>{t.title}</h2>
      <p className="hint">{t.intro}</p>
      <fieldset disabled={!canEdit}>
        <label className="inline"><input type="checkbox" checked={c.enabled} onChange={(e) => setC((v) => ({ ...v, enabled: e.target.checked }))} /> {t.section}</label>
        <p className="notice">ℹ️ {t.note}</p>
        <ol className="checkinFieldList">
          {c.fields.map((f, i) => {
            const type = typeOf(f);
            return (
              <li key={f.id} className={f.enabled ? "" : "muted"}>
                <div className="checkinFieldRow">
                  <b>{nameOf(f)}</b> <small>· {t[type]} · {f.builtin ? t.builtin : t.own}{!f.enabled || !c.enabled ? ` · ${t.off}` : ""}</small>
                  <span className="checkinFieldActions">
                    <label className="inline"><input type="checkbox" checked={f.enabled} onChange={(e) => setField(f.id, (x) => ({ ...x, enabled: e.target.checked }))} /> {t.active}</label>
                    <button type="button" className="secondaryButton" aria-label={t.up} title={t.up} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                    <button type="button" className="secondaryButton" aria-label={t.down} title={t.down} disabled={i === c.fields.length - 1} onClick={() => move(i, 1)}>↓</button>
                    <button type="button" className="secondaryButton" aria-expanded={open === f.id} onClick={() => setOpen(open === f.id ? null : f.id)}>{open === f.id ? t.close : t.edit}</button>
                    {!f.builtin && <button type="button" className="secondaryButton danger" onClick={() => { if (confirm(t.confirmDel.replace("{n}", nameOf(f)))) setC((v) => ({ ...v, fields: v.fields.filter((x) => x.id !== f.id) })); }}>{t.del}</button>}
                  </span>
                </div>
                {open === f.id && (
                  <div className="checkinFieldEdit">
                    {labelInputs(f.label, f.builtin ? { el: def(f.id, "el"), en: def(f.id, "en") } : null, (label) => setField(f.id, (x) => ({ ...x, label }) as CheckinPrefsFieldConfig), LIMITS.label)}
                    <small>{f.builtin ? t.labelHint : t.ownHint}</small>
                    {f.builtin && type === "select" && (
                      <fieldset><legend>{t.options}</legend>
                        {builtinType.get(f.id)!.options!.map((oid) => {
                          const o = f.options?.find((x) => x.id === oid);
                          const setO = (patch: { label?: ElEn; enabled?: false | undefined }) => setField(f.id, (x) => {
                            const b = x as typeof f;
                            const rest = (b.options ?? []).filter((y) => y.id !== oid);
                            const cur = { id: oid, label: o?.label, enabled: o?.enabled, ...patch };
                            return { ...b, options: [...rest, cur] };
                          });
                          return (
                            <div key={oid} className="checkinOption">
                              <label className="inline"><input type="checkbox" checked={o?.enabled !== false} onChange={(e) => setO({ enabled: e.target.checked ? undefined : false })} /> {t.active}</label>
                              <input aria-label={`${t.optEl} · ${def(oid, "el")}`} value={o?.label?.el ?? ""} placeholder={def(oid, "el")} maxLength={LIMITS.option} onChange={(e) => setO({ label: { ...o?.label, el: e.target.value } })} />
                              <input aria-label={`${t.optEn} · ${def(oid, "en")}`} value={o?.label?.en ?? ""} placeholder={def(oid, "en")} maxLength={LIMITS.option} onChange={(e) => setO({ label: { ...o?.label, en: e.target.value } })} />
                            </div>
                          );
                        })}
                      </fieldset>
                    )}
                    {!f.builtin && f.type === "select" && (
                      <fieldset><legend>{t.options}</legend>
                        {(f.options ?? []).map((o, k) => (
                          <div key={o.id} className="checkinOption">
                            <input aria-label={t.optEl} placeholder={t.optEl} value={o.label.el} maxLength={LIMITS.option} onChange={(e) => setField(f.id, (x) => ({ ...x, options: (x as CustomFieldConfig).options!.map((y, j) => (j === k ? { ...y, label: { ...y.label, el: e.target.value } } : y)) }) as CustomFieldConfig)} />
                            <input aria-label={t.optEn} placeholder={t.optEn} value={o.label.en} maxLength={LIMITS.option} onChange={(e) => setField(f.id, (x) => ({ ...x, options: (x as CustomFieldConfig).options!.map((y, j) => (j === k ? { ...y, label: { ...y.label, en: e.target.value } } : y)) }) as CustomFieldConfig)} />
                            <button type="button" className="secondaryButton" aria-label={t.removeOption} title={t.removeOption} onClick={() => setField(f.id, (x) => ({ ...x, options: (x as CustomFieldConfig).options!.filter((_, j) => j !== k) }) as CustomFieldConfig)}>✕</button>
                          </div>
                        ))}
                        {(f.options?.length ?? 0) < LIMITS.options && <button type="button" className="secondaryButton" onClick={() => setField(f.id, (x) => ({ ...x, options: [...((x as CustomFieldConfig).options ?? []), { id: newId("o"), label: { el: "", en: "" } }] }) as CustomFieldConfig)}>{t.addOption}</button>}
                      </fieldset>
                    )}
                    {!f.builtin && <label className="inline"><input type="checkbox" checked={f.room === true} onChange={(e) => setField(f.id, (x) => { const n = { ...(x as CustomFieldConfig) }; if (e.target.checked) n.room = true; else delete n.room; return n; })} /> {t.room}</label>}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {customCount < LIMITS.customFields ? (
          picking ? (
            <div className="checkinTypePick" role="group" aria-label={t.chooseType}>
              <span>{t.chooseType}</span>
              {(["text", "checkbox", "select"] as const).map((type) => <button key={type} type="button" className="secondaryButton" onClick={() => add(type)}>{t[type]}</button>)}
              <button type="button" className="linkButton" onClick={() => setPicking(false)}>{t.close}</button>
            </div>
          ) : <button type="button" className="secondaryButton" onClick={() => setPicking(true)}>{t.add}</button>
        ) : <p className="hint">{t.max.replace("{n}", String(LIMITS.customFields))}</p>}
      </fieldset>
      {canEdit && <button type="button" disabled={busy} onClick={save}>{t.save}</button>}
      <p className="notice" role="status">{msg}</p>
    </section>
  );
}

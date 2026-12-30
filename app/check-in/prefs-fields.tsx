"use client";
import type { BookingLanguage } from "@/lib/booking-i18n";
import { checkinPrefsForm } from "@/lib/guest-prefs-core";
import { defaultCheckinPrefsConfig, type ResolvedPrefsField, type ResolvedPrefsForm } from "../../scripts/checkin-prefs-core.mjs";

/** Today's form, until the owner's set-up arrives from /api/public/arrival-options. */
export const defaultPrefsForm = (lang: BookingLanguage) => checkinPrefsForm(defaultCheckinPrefsConfig(), lang);

/** The form field name of a preference: built-ins as before (pref_pillow, dietary, …), the owner's own as pref_c_…. */
const nameOf = (f: ResolvedPrefsField) => (f.id === "dietary" || f.id === "allergies" ? f.id : `pref_${f.id}`);

/**
 * Optional preferences at online check-in (see `prefsFromForm`), as the owner set them up in the PMS. Consecutive lists
 * share a grid and consecutive yes/no fields a row, so the default set-up looks exactly like the original form.
 */
export function PrefsFields({ form }: { form: ResolvedPrefsForm }) {
  if (!form.enabled) return null;
  const groups: ResolvedPrefsField[][] = [];
  for (const f of form.fields) {
    const last = groups.at(-1);
    if (last && f.type !== "text" && last[0].type === f.type) last.push(f); else groups.push([f]);
  }
  const one = (f: ResolvedPrefsField) => {
    if (f.type === "select") return <label key={f.id}>{f.label}<select name={nameOf(f)} defaultValue=""><option value="">{form.any}</option>{(f.options ?? []).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></label>;
    if (f.type === "checkbox") return <label key={f.id} className="guestCheck"><input type="checkbox" name={nameOf(f)} /><span>{f.label}</span></label>;
    return <label key={f.id}>{f.label}<input name={nameOf(f)} maxLength={f.max} /></label>;
  };
  return (
    <fieldset className="prefsFields">
      <legend>{form.title}</legend>
      <p className="hint">{form.hint}</p>
      {groups.map((g) => g[0].type === "select" ? <div key={g[0].id} className="prefsGrid">{g.map(one)}</div> : g[0].type === "checkbox" ? <div key={g[0].id} className="prefsChecks">{g.map(one)}</div> : one(g[0]))}
    </fieldset>
  );
}

/** The answers as sent to /api/public/check-in (`prefs`; dietary / allergies travel as their own fields). */
export function prefsFromForm(data: FormData, form: ResolvedPrefsForm) {
  const out: Record<string, unknown> = {}, custom: Record<string, string | boolean> = {};
  for (const f of form.enabled ? form.fields : []) {
    if (f.id === "dietary" || f.id === "allergies") continue;
    const raw = data.get(nameOf(f));
    const v = f.type === "checkbox" ? raw === "on" : String(raw ?? "");
    if (f.builtin) out[f.id] = v; else custom[f.id] = v;
  }
  return { ...out, custom };
}

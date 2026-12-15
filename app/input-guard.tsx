"use client";

// Owner 12/12/2026 + 15/12/2026: in every form, phone fields and amount fields accept numbers only. One listener for
// the whole app, so a new form is covered without extra code. Covered fields and rules: lib/input-guard.ts.
import { useEffect } from "react";
import { cleanNumberText, cleanPhoneText, numberCharAllowed, phoneCharAllowed, type NumberField, type PhoneField } from "../lib/input-guard";

type Guarded = { el: HTMLInputElement; number?: NumberField; textAmount?: boolean; phone?: PhoneField };

function fieldOf(t: EventTarget | null): Guarded | null {
  if (!(t instanceof HTMLInputElement) || t.readOnly || t.disabled) return null;
  if (t.type === "number") return { el: t, number: { min: t.getAttribute("min"), step: t.getAttribute("step") } };
  if (t.type === "tel") {
    const kind = t.dataset.phone === "local" || t.name === "phoneLocal" ? "local" : "full";
    const len = t.value.length;
    return { el: t, phone: { kind, value: t.value, selectionStart: t.selectionStart ?? len, selectionEnd: t.selectionEnd ?? len } };
  }
  if (t.type === "text" || t.type === "") {
    const mode = t.dataset.numeric ?? (t.inputMode === "decimal" ? "decimal" : "");
    if (mode === "decimal" || mode === "integer") {
      return { el: t, textAmount: true, number: { min: t.getAttribute("min"), step: mode === "decimal" ? "any" : null } };
    }
  }
  return null;
}

/** The field's text outside the current selection (what stays when the typed/pasted text replaces the selection). */
function kept(el: HTMLInputElement): string {
  const s = el.selectionStart ?? el.value.length;
  const e = el.selectionEnd ?? el.value.length;
  return el.value.slice(0, s) + el.value.slice(e);
}

function charAllowed(ch: string, f: Guarded): boolean {
  if (f.phone) return phoneCharAllowed(ch, f.phone);
  if (!numberCharAllowed(ch, f.number!)) return false;
  if (f.textAmount) {
    // a text amount has no browser validation: one decimal point, a minus only first
    const rest = kept(f.el);
    if ((ch === "." || ch === ",") && /[.,]/.test(rest)) return false;
    if (ch === "-" && ((f.el.selectionStart ?? 0) !== 0 || rest.includes("-"))) return false;
  }
  return true;
}

/** The text a paste/drop may insert, or null to refuse it. */
function cleaned(text: string, f: Guarded): string | null {
  if (f.phone) {
    const clean = cleanPhoneText(text, f.phone);
    return clean === "" ? null : clean;
  }
  const n = cleanNumberText(text, f.number!);
  if (n === null) return null;
  if (f.textAmount) {
    const rest = kept(f.el);
    if (n.includes(".") && /[.,]/.test(rest)) return null;
    if (n.startsWith("-") && ((f.el.selectionStart ?? 0) !== 0 || rest.includes("-"))) return null;
  }
  return n;
}

/** True while the guard itself inserts cleaned text (its own insert must not be checked again as typing). */
let inserting = false;

/** Insert text the way typing does, at the caret / over the selection, so React sees the change. */
function insert(el: HTMLInputElement, text: string) {
  el.focus();
  inserting = true;
  try {
    if (document.execCommand("insertText", false, text)) return;
  } finally {
    inserting = false;
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  let next: string;
  if (el.type !== "number") {
    const s = el.selectionStart ?? el.value.length;
    const e = el.selectionEnd ?? el.value.length;
    next = el.value.slice(0, s) + text + el.value.slice(e);
  } else {
    // a number field has no caret position: add at the end, as typing would — only when the result is still one valid
    // number of that field; otherwise the pasted amount alone (never two amounts run together)
    const joined = el.value + text;
    next = el.value !== "" && cleanNumberText(joined, { min: el.getAttribute("min"), step: el.getAttribute("step") }) === joined ? joined : text;
  }
  setter?.call(el, next);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function InputGuard() {
  useEffect(() => {
    // desktop keyboards: block the key before anything is inserted (number fields do not fire a useful beforeinput)
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.key.length !== 1) return;
      const f = fieldOf(e.target);
      if (f && !charAllowed(e.key, f)) e.preventDefault();
    };
    // phone/tablet keyboards (key is often "Unidentified"): check the text about to be inserted
    // review 15/12/2026: a keyboard's clipboard suggestion inserts a whole number at once — cleaned like a paste
    const onBeforeInput = (e: InputEvent) => {
      if (inserting || e.inputType !== "insertText" || !e.data || e.isComposing) return;
      const f = fieldOf(e.target);
      if (!f) return;
      if (e.data.length > 1) {
        const clean = cleaned(e.data, f);
        if (clean === e.data) return;
        e.preventDefault();
        if (clean) insert(f.el, clean);
        return;
      }
      if (!charAllowed(e.data, f)) e.preventDefault();
    };
    // paste: let through what is already clean; clean it when that keeps its meaning; refuse the rest. drop: refused
    const onTransfer = (e: ClipboardEvent | DragEvent) => {
      const f = fieldOf(e.target);
      if (!f) return;
      // a drop lands where the mouse is, not at the caret the rules check: guarded fields take typing and paste only
      if (e.type === "drop") { e.preventDefault(); return; }
      const data = (e as ClipboardEvent).clipboardData;
      const text = data?.getData("text") ?? "";
      const clean = cleaned(text, f);
      if (clean === text) return;
      e.preventDefault();
      if (clean) insert(f.el, clean);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("beforeinput", onBeforeInput as EventListener, true);
    document.addEventListener("paste", onTransfer as EventListener, true);
    document.addEventListener("drop", onTransfer as EventListener, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("beforeinput", onBeforeInput as EventListener, true);
      document.removeEventListener("paste", onTransfer as EventListener, true);
      document.removeEventListener("drop", onTransfer as EventListener, true);
    };
  }, []);
  return null;
}

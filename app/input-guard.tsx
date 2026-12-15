"use client";

// Owner 12/12/2026 + 15/12/2026: in every form, phone fields (type="tel") and number fields (amounts, nights, …)
// accept numbers only. One listener for the whole app, so a new form is covered without extra code.
// Rules: lib/input-guard.ts.
import { useEffect } from "react";
import { cleanNumberText, cleanPhoneText, numberCharAllowed, phoneCharAllowed, type NumberField, type PhoneField } from "../lib/input-guard";

function fieldOf(t: EventTarget | null): { el: HTMLInputElement; number?: NumberField; phone?: PhoneField } | null {
  if (!(t instanceof HTMLInputElement) || t.readOnly || t.disabled) return null;
  if (t.type === "number") return { el: t, number: { min: t.getAttribute("min"), step: t.getAttribute("step") } };
  if (t.type === "tel") {
    const kind = t.dataset.phone === "local" || t.name === "phoneLocal" ? "local" : "full";
    return { el: t, phone: { kind, value: t.value, selectionStart: t.selectionStart ?? t.value.length } };
  }
  return null;
}

function charAllowed(ch: string, f: NonNullable<ReturnType<typeof fieldOf>>): boolean {
  return f.number ? numberCharAllowed(ch, f.number) : phoneCharAllowed(ch, f.phone!);
}

/** Insert text the way typing does, so React sees the change (controlled inputs keep their state). */
function insert(el: HTMLInputElement, text: string) {
  el.focus();
  if (!text) return;
  if (!document.execCommand("insertText", false, text)) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, el.value + text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

export function InputGuard() {
  useEffect(() => {
    // desktop keyboards: block the key before anything is inserted (number fields do not fire a useful beforeinput)
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      const f = fieldOf(e.target);
      if (f && !charAllowed(e.key, f)) e.preventDefault();
    };
    // phone/tablet keyboards (key is often "Unidentified"): check the text about to be inserted
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType !== "insertText" || !e.data) return;
      const f = fieldOf(e.target);
      if (!f) return;
      for (const ch of e.data) if (!charAllowed(ch, f)) { e.preventDefault(); return; }
    };
    // paste and drop: keep only the allowed characters
    const onPaste = (e: ClipboardEvent) => {
      const f = fieldOf(e.target);
      if (!f) return;
      const text = e.clipboardData?.getData("text") ?? "";
      const clean = f.number ? cleanNumberText(text, f.number) : cleanPhoneText(text, f.phone!);
      if (clean === text) return;
      e.preventDefault();
      insert(f.el, clean);
    };
    const onDrop = (e: DragEvent) => { if (fieldOf(e.target)) e.preventDefault(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("beforeinput", onBeforeInput as EventListener, true);
    document.addEventListener("paste", onPaste, true);
    document.addEventListener("drop", onDrop, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("beforeinput", onBeforeInput as EventListener, true);
      document.removeEventListener("paste", onPaste, true);
      document.removeEventListener("drop", onDrop, true);
    };
  }, []);
  return null;
}

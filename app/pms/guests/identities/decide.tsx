"use client";
import { useState } from "react";

export function DecideIdentity({ a, b, el }: { a: string; b: string; el: boolean }) {
  const [msg, setMsg] = useState("");
  async function send(same: boolean) {
    const r = await fetch("/api/pms/guests/identity", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a, b, same }) });
    const j = await r.json().catch(() => ({ ok: false }));
    setMsg(j.ok ? (el ? "Καταχωρίστηκε" : "Saved") : `${el ? "Σφάλμα" : "Error"}: ${j.error ?? r.status}`);
    if (j.ok) location.reload();
  }
  return <span><button type="button" onClick={() => void send(true)}>{el ? "Ίδιος επισκέπτης" : "Same guest"}</button> <button type="button" onClick={() => void send(false)}>{el ? "Διαφορετικοί" : "Different guests"}</button> {msg}</span>;
}

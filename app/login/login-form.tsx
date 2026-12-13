"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { pmsT, type PmsLang } from "@/lib/pms-i18n";

export function LoginForm({ lang }: { lang: PmsLang }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The 2FA code is asked only for accounts that turned 2FA on (the server says so after the password).
  const [needCode, setNeedCode] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const data = new FormData(event.currentTarget);
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: data.get("username"), password: data.get("password"), totp: data.get("totp") ?? "" }),
    });
    setBusy(false);
    if (!response.ok) {
      const fail = await response.json().catch(() => ({}));
      if (fail.error === "SECOND_FACTOR_REQUIRED") { setNeedCode(true); setError(""); return; }
      if (fail.error === "TOTP_REPLAYED") { setNeedCode(true); setError(t("login.totpReplayed")); return; }
      setError(response.status === 429 ? t("login.locked") : t("login.invalid"));
      return;
    }
    const done = await response.json().catch(() => ({}));
    router.replace(done.home === "/staff" ? "/staff" : "/pms");
    router.refresh();
  }

  return (
    <form className="loginForm" onSubmit={submit}>
      <label>{t("login.username")}<input name="username" autoComplete="username" required maxLength={100} /></label>
      <label>{t("login.password")}<input name="password" type="password" autoComplete="current-password" required minLength={8} /></label>
      {needCode && <label>{t("login.totp")}<small className="muted">{t("login.totpHelp")}</small><input name="totp" inputMode="numeric" autoComplete="one-time-code" maxLength={20} required autoFocus /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy}>{busy ? t("login.checking") : t("login.submit")}</button>
    </form>
  );
}

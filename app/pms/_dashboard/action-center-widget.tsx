"use client";
import Link from "next/link";
import { pmsT, type PmsLang } from "@/lib/pms-i18n";
import type { ActionItem } from "../../../scripts/action-center-core.mjs";

/** v206: today's actions for arrivals, departures, room TVs and defects — each one links to where it is fixed. */
export function ActionCenter({ lang, items, failed }: { lang: PmsLang; items: ActionItem[]; failed: string[] }) {
  const t = pmsT(lang);
  return (
    <div className="actionCenter">
      {failed.length > 0 && <p className="notice">{t("ac.partial")} <small>({failed.join(", ")})</small></p>}
      {items.length === 0 ? <p className="credit">{t("ac.none")}</p> : (
        <ul className="actionList">
          {items.map((i) => (
            <li key={i.key} className={`action-${i.level}`}>
              <span className="actionDot" aria-hidden>{i.level === "fail" ? "🔴" : i.level === "warn" ? "🟠" : "🔵"}</span>
              <span className="actionText">{i.text}</span>
              <Link className="secondaryButton actionGo" href={i.link}>{i.action} →</Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

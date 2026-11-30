"use client";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * A section of the Corali TV page that opens and closes with an arrow; closed by default, remembered per browser.
 * `card`: a whole card (Sound, Standby, …) instead of a part inside one.
 */
export function Fold({ title, count, big, card, anchor, children }: { title: string; count?: number; big?: boolean; card?: boolean; anchor?: string; children: ReactNode }) {
  const key = `corali.tv.fold.${title}`;
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => { try { if (ref.current && localStorage.getItem(key) === "1") ref.current.open = true; } catch { /* private mode */ } }, [key]);
  // v206: a link from the home-page action list (…/pms/tv#tv-sound) opens the target section and every section around
  // it, then scrolls to it.
  useEffect(() => {
    const open = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      const target = id ? document.getElementById(id) : null;
      if (!target || !ref.current || !ref.current.contains(target)) return;
      ref.current.open = true;
      if (anchor === id) setTimeout(() => target.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [anchor]);
  return (
    <details ref={ref} id={anchor} className={`tvFold${big || card ? " big" : ""}${card ? " hubCard tvFoldCard" : ""}`} onToggle={(e) => { try { localStorage.setItem(key, e.currentTarget.open ? "1" : "0"); } catch { /* private mode */ } }}>
      <summary>{big || card ? <h2>{title}</h2> : <h3>{title}</h3>}{count !== undefined && <span className="tvFoldCount">{count}</span>}</summary>
      <div className="tvFoldBody">{children}</div>
    </details>
  );
}

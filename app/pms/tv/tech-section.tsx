"use client";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * Owner 13/12/2026: the ONE collapsed technician section of PMS → Corali TV («Για τεχνικό / προχωρημένες ρυθμίσεις»).
 * Closed by default; a link to something inside it (…/pms/tv#tv-sound, a notification's #tv-rooms) opens it.
 */
export function TechSection({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const open = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      const target = id ? document.getElementById(id) : null;
      if (target && ref.current && (ref.current.contains(target) || target === ref.current)) ref.current.open = true;
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return (
    <details ref={ref} className="tvTech" id="tv-tech">
      <summary><h2>{title}</h2><small>{sub}</small></summary>
      <div className="tvTechBody">{children}</div>
    </details>
  );
}

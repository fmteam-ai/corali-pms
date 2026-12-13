"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * Owner 13/12/2026: the ONE collapsed technician section of PMS → Corali TV («Για τεχνικό / προχωρημένες ρυθμίσεις»).
 * Closed by default; a link into it (…/pms/tv#tv-sound, a notification's #tv-rooms) opens it. Review 13/12/2026: its
 * managers (each one polls the server) are mounted only once it has been opened.
 */
export function TechSection({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    const open = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (!id || !ref.current) return;
      const target = document.getElementById(id);
      // a target outside (e.g. a room card) leaves it closed; one not on the page yet lives inside
      if (target && !ref.current.contains(target) && target !== ref.current) return;
      ref.current.open = true;
      setOpened(true);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  useEffect(() => {
    if (!opened) return;
    const id = decodeURIComponent(window.location.hash.slice(1));
    const t = id ? window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 300) : 0;
    return () => window.clearTimeout(t);
  }, [opened]);
  return (
    <details ref={ref} className="tvTech" id="tv-tech" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) setOpened(true); }}>
      <summary><h2>{title}</h2><small>{sub}</small></summary>
      <div className="tvTechBody">{opened ? children : null}</div>
    </details>
  );
}

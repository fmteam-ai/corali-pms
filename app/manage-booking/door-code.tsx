"use client";
// Owner request 26/12/2026: My booking → the stay's door code (Tuya smart lock), from the day before arrival.
import { useEffect, useState } from "react";
import type { BookingLanguage } from "@/lib/booking-i18n";

export function DoorCode({ token, lang }: { token: string; lang: BookingLanguage }) {
  const [door, setDoor] = useState<{ title: string; text: string; code: string } | null>(null);
  useEffect(() => {
    let live = true;
    void fetch(`/api/public/door-code?token=${encodeURIComponent(token)}&lang=${lang}`, { cache: "no-store" }).then((r) => r.json()).then((d) => { if (live && d?.ok) setDoor(d.door); }).catch(() => {});
    return () => { live = false; };
  }, [token, lang]);
  if (!door) return null;
  return (
    <section className="gOrders gRoom" aria-label={door.title}>
      <h3>🔑 {door.title}</h3>
      <p className="gWifiPass" style={{ fontSize: "1.6em", letterSpacing: "0.15em" }}>{door.code}</p>
      <p>{door.text}</p>
    </section>
  );
}

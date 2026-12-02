import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsT } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { listScreens, loadTvSettings } from "@/lib/tv";
import { loadPowerSettings } from "@/lib/tv-power";
import { placesUsage } from "@/lib/nearby-places";
import { providerCredentials } from "@/lib/provider-connections";
import { TvManager } from "./tv-manager";
import { SoundManager } from "./sound-manager";
import { PrivacyManager } from "./privacy-manager";
import { StandbyManager } from "./standby-manager";
import { TvIr } from "./tv-ir";
import { TvDevicesManager } from "./tv-devices-manager";
import { RoomTvCards } from "./room-tv-cards";
import { pilotAvailable, TV_APP_PILOT } from "@/lib/tv-pilot";

export default async function TvPage() {
  const u = await requireUser("integrations.read");
  const { lang, t } = await getPmsT();
  const [settings, screens, power, usage, google] = await Promise.all([loadTvSettings(u.ownerId), listScreens(u.ownerId), loadPowerSettings(u.ownerId), placesUsage(u.ownerId).catch(() => ({ today: 0, month: 0 })), providerCredentials(u.ownerId, "googlePlaces").catch(() => null)]);
  // v207 PILOT: 1.21 → 1.22 for one room — test environment, owner / admin, signed file present
  const pilot = (u.role === "owner" || u.role === "admin") && (await pilotAvailable(u.ownerId)) ? { name: TV_APP_PILOT.name, fromVersion: TV_APP_PILOT.fromVersion } : null;
  return (
    <section>
      <div className="pageTitle"><div><h1>{t("tv.title")}</h1><p>{t("tv.subtitle")}</p></div><Link className="secondaryLink" href="/pms/tv/cards">{t("tv.printCards")}</Link></div>
      {can(u.role, "reservations.read", u.permissions) && <RoomTvCards canSound={can(u.role, "reservations.write", u.permissions)} canScreen={can(u.role, "integrations.write", u.permissions)} canLock={u.role === "owner" || u.role === "admin"} isOwner={u.role === "owner"}
        embed={{
          tv: { lang, initialSettings: settings, initialScreens: screens, initialPower: power, places: { google: Boolean(google?.active && google.secrets.apiKey), ...usage }, canEdit: can(u.role, "integrations.write", u.permissions), pilot },
          sound: { lang, canCommand: can(u.role, "reservations.write", u.permissions), canPolicy: can(u.role, "integrations.write", u.permissions) },
          devices: { canAdmin: can(u.role, "integrations.write", u.permissions), isOwner: u.role === "owner" },
          privacy: { lang, canAdmin: can(u.role, "integrations.write", u.permissions), canReview: can(u.role, "reservations.write", u.permissions) },
          ir: can(u.role, "rooms.read", u.permissions) ? { lang, canSetup: can(u.role, "rooms.write", u.permissions), canSwitch: can(u.role, "housekeeping.write", u.permissions) } : null,
        }} />}
      <h2 style={{ marginTop: 24 }}>Γενικές ρυθμίσεις — όλα τα δωμάτια / ξενοδοχείο</h2>
      <p className="muted">Ό,τι αφορά μία TV είναι στη γραμμή του δωματίου της, πιο πάνω. Εδώ: ρυθμίσεις για όλο το ξενοδοχείο (οθόνη καλωσορίσματος, προεπιλογές ήχου, ενέργειες σε πολλά δωμάτια μαζί, εγκατάσταση νέας TV).</p>
      <TvManager lang={lang} initialSettings={settings} initialScreens={screens} initialPower={power} places={{ google: Boolean(google?.active && google.secrets.apiKey), ...usage }} canEdit={can(u.role, "integrations.write", u.permissions)} pilot={pilot} />
      <SoundManager lang={lang} canCommand={can(u.role, "reservations.write", u.permissions)} canPolicy={can(u.role, "integrations.write", u.permissions)} />
      <StandbyManager lang={lang} canAdmin={can(u.role, "integrations.write", u.permissions)} canDiag={can(u.role, "reservations.write", u.permissions)} />
      {can(u.role, "rooms.read", u.permissions) && <TvIr lang={lang} rooms={screens.map((x) => ({ id: x.room_id, code: x.room_code }))} canSetup={can(u.role, "rooms.write", u.permissions)} canSwitch={can(u.role, "housekeeping.write", u.permissions)} />}
      <TvDevicesManager canAdmin={can(u.role, "integrations.write", u.permissions)} isOwner={u.role === "owner"} />
      <PrivacyManager lang={lang} canAdmin={can(u.role, "integrations.write", u.permissions)} canReview={can(u.role, "reservations.write", u.permissions)} />
    </section>
  );
}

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
import { TvIr } from "./tv-ir";
import { TvDevicesManager } from "./tv-devices-manager";
import { RoomTvCards } from "./room-tv-cards";
import { SimpleRoomCards } from "./room-tv-simple";
import { TechSection } from "./tech-section";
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
      {/* owner 13/12/2026: «απλά και λειτουργικά» — one simple card per room for everyone; everything technical below, closed */}
      {can(u.role, "reservations.read", u.permissions) && <SimpleRoomCards canSound={can(u.role, "reservations.write", u.permissions)} canScreen={can(u.role, "integrations.write", u.permissions)} canLock={u.role === "owner" || u.role === "admin"} canAdmin={can(u.role, "integrations.write", u.permissions)} canReview={can(u.role, "reservations.write", u.permissions)} isOwner={u.role === "owner"} canPolicy={can(u.role, "integrations.write", u.permissions)} />}
      <TechSection title="Για τεχνικό / προχωρημένες ρυθμίσεις" sub="λειτουργίες ανά μοντέλο, firmware, αποδεικτικά, ήχος, εγκατάσταση, καθαρισμός, ιστορικό">
          <div className="notice tvFallback">
            <b>Αν δεν ξεκλειδώνει από το PMS (φυσική εναλλακτική):</b> βγάλτε την τηλεόραση από την πρίζα για 1 λεπτό και ξανασυνδέστε την. Μόλις ανοίξει, συνδεθείτε με
            <code> adb connect &lt;IP της τηλεόρασης&gt;:5555</code> από υπολογιστή στο ίδιο δίκτυο και δώστε το ξεκλείδωμα χειροκίνητα
            (το ADB της εφαρμογής κλείνει συχνά μετά από επανεκκίνηση — μετά πατήστε «Κλείδωμα» στο PMS).
          </div>
          {can(u.role, "reservations.read", u.permissions) && <RoomTvCards canSound={can(u.role, "reservations.write", u.permissions)} canScreen={can(u.role, "integrations.write", u.permissions)} canLock={u.role === "owner" || u.role === "admin"} isOwner={u.role === "owner"}
            embed={{
              tv: { lang, initialSettings: settings, initialScreens: screens, initialPower: power, places: { google: Boolean(google?.active && google.secrets.apiKey), ...usage }, canEdit: can(u.role, "integrations.write", u.permissions), pilot },
              sound: { lang, canCommand: can(u.role, "reservations.write", u.permissions), canPolicy: can(u.role, "integrations.write", u.permissions) },
              devices: { canAdmin: can(u.role, "integrations.write", u.permissions), isOwner: u.role === "owner" },
              privacy: { lang, canAdmin: can(u.role, "integrations.write", u.permissions), canReview: can(u.role, "reservations.write", u.permissions) },
              standby: { lang, canAdmin: can(u.role, "integrations.write", u.permissions), canDiag: can(u.role, "reservations.write", u.permissions) },
              ir: can(u.role, "rooms.read", u.permissions) ? { lang, canSetup: can(u.role, "rooms.write", u.permissions), canSwitch: can(u.role, "housekeeping.write", u.permissions) } : null,
            }} />}
          <h3 style={{ marginTop: 18 }}>Ρυθμίσεις για όλο το ξενοδοχείο</h3>
          <p className="muted">Οθόνη καλωσορίσματος, προεπιλογές ήχου, ενέργειες σε επιλεγμένα δωμάτια μαζί, εγκατάσταση νέας τηλεόρασης, καθαρισμός στο check-out.</p>
          <TvManager lang={lang} initialSettings={settings} initialScreens={screens} initialPower={power} places={{ google: Boolean(google?.active && google.secrets.apiKey), ...usage }} canEdit={can(u.role, "integrations.write", u.permissions)} pilot={pilot} />
          <SoundManager lang={lang} canCommand={can(u.role, "reservations.write", u.permissions)} canPolicy={can(u.role, "integrations.write", u.permissions)} />
          {can(u.role, "rooms.read", u.permissions) && <TvIr lang={lang} rooms={screens.map((x) => ({ id: x.room_id, code: x.room_code }))} canSetup={can(u.role, "rooms.write", u.permissions)} canSwitch={can(u.role, "housekeeping.write", u.permissions)} />}
          <TvDevicesManager canAdmin={can(u.role, "integrations.write", u.permissions)} isOwner={u.role === "owner"} />
          <PrivacyManager lang={lang} canAdmin={can(u.role, "integrations.write", u.permissions)} canReview={can(u.role, "reservations.write", u.permissions)} />
      </TechSection>
    </section>
  );
}

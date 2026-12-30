import { arrivalOptions } from "@/lib/arrival";
import { loadArrivalSettings } from "@/lib/arrival-db";
import { bookingLanguage } from "@/lib/booking-i18n";
import { loadCheckinPrefsConfig } from "@/lib/checkin-prefs-db";
import { checkinPrefsForm } from "@/lib/guest-prefs-core";
import { db } from "@/lib/db";
import { env } from "@/lib/env";

export async function GET(request: Request) {
  const lang = bookingLanguage(new URL(request.url).searchParams.get("lang"));
  const settings = await loadArrivalSettings(db(), env().PMS_OWNER_ID);
  // + the check-in «Your preferences» fields as the owner set them up (labels and options only)
  const prefsForm = checkinPrefsForm(await loadCheckinPrefsConfig(db(), env().PMS_OWNER_ID), lang);
  return Response.json({ ok: true, ...arrivalOptions(settings, lang), prefsForm }, { headers: { "Cache-Control": "public, max-age=300" } });
}

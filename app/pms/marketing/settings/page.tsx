// Social Manager — Marketing → Ρυθμίσεις. Section «Αυτόματοι υπότιτλοι» (speech-to-text for video subtitles): a paid
// service, OFF until the owner switches it on, enters the API key and sets a monthly cap. Owner only (marketing.spend).
// Reading this page calls no provider; the API key is never sent to the browser (only «ορίστηκε ✓»).
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { aiSpend } from "@/lib/ai-gateway";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { loadTranscribeSettings } from "@/lib/marketing/transcribe";
import { PRICE_AS_OF } from "@/lib/marketing/transcribe-provider";
import { TranscribeSettingsForm } from "./transcribe-settings-form";

export default async function MarketingSettingsPage() {
  const u = await requireUser("marketing.spend");
  const el = (await getPmsLang()) !== "en";
  const [settings, spend] = await Promise.all([loadTranscribeSettings(marketingQuery, u.ownerId), aiSpend(u.ownerId).catch(() => null)]);
  return (
    <section style={{ maxWidth: 820 }}>
      <div className="pageTitle"><div>
        <h1>{el ? "Marketing — ρυθμίσεις" : "Marketing — settings"}</h1>
        <p>{el ? "Ρυθμίσεις που αφορούν πληρωμένες υπηρεσίες. Μόνο ο ιδιοκτήτης τις αλλάζει." : "Settings for paid services. Only the owner changes them."}</p>
      </div></div>
      <section style={{ border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12 }}>
        <h2 style={{ fontSize: 18, marginTop: 0 }}>{el ? "Αυτόματοι υπότιτλοι" : "Automatic subtitles"}</h2>
        <p>{el
          ? "Η ομιλία ενός βίντεο γίνεται κείμενο υποτίτλων από εξωτερική υπηρεσία (OpenAI Whisper, καλή υποστήριξη ελληνικών). Κόστος περίπου 0,006 $ ανά λεπτό ήχου (~0,01 € με στρογγυλοποίηση) — η εκτίμηση εμφανίζεται πριν από κάθε βίντεο. Στέλνεται μόνο ο ήχος, μόνο για βίντεο του ξενοδοχείου με εγκεκριμένα δικαιώματα."
          : "A video's speech becomes subtitle text through an outside service (OpenAI Whisper, good Greek support). About $0.006 per audio minute (~€0.01 rounded) — the estimate is shown before each video. Only the sound is sent, only for hotel-owned videos with approved rights."}</p>
        <TranscribeSettingsForm el={el} settings={settings} eurPerUsd={spend?.eurPerUsd ?? null} priceAsOf={PRICE_AS_OF} />
        <p style={{ marginBottom: 0 }}><small>{el ? "Το μηνιαίο όριο είναι το όριο της λειτουργίας «marketing_transcribe» στην πύλη AI (σε $, όπως χρεώνει ο πάροχος). Δείτε και " : "The monthly cap is the AI gateway limit of the feature «marketing_transcribe» (in $, as the provider bills). See also "}<Link href="/pms/ai-usage">{el ? "Κόστος AI" : "AI cost"}</Link>.</small></p>
      </section>
    </section>
  );
}

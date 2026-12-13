// Social Manager S5 — AI Content Studio (Greek first, phone-friendly). Drafts for Facebook / Instagram (feed, Reels,
// Stories) and TikTok (manual package) in 6 languages, each with its per-platform preview and checks (truth check,
// dimensions / duration / format, asset rights); the owner approves the exact content. Nothing is posted from here.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { listAssets } from "@/lib/marketing/assets";
import { findOpportunities, loadMarketingSettings } from "@/lib/marketing/opportunities-core";
import { getPmsSnapshot } from "@/lib/marketing/pms-adapter";
import { studioState } from "@/lib/marketing/studio";
import { studioQ } from "@/lib/marketing/studio-app";
import { StudioClient } from "./studio-client";

export default async function ContentStudioPage() {
  const u = await requireUser("marketing.draft");
  const el = (await getPmsLang()) !== "en";
  const [state, assets, settings, snapshot] = await Promise.all([studioState(studioQ, u.ownerId), listAssets(studioQ, u.ownerId), loadMarketingSettings(studioQ, u.ownerId), getPmsSnapshot(u.ownerId)]);
  const opps = findOpportunities(snapshot, settings).slice(0, 12).map((o) => ({ id: o.id, from: o.from, to: o.to, language: o.suggestion.language }));
  return (
    <section style={{ maxWidth: 1100 }}>
      <div className="pageTitle"><div>
        <h1>{el ? "Content Studio" : "Content Studio"}</h1>
        <p>{el
          ? "Κείμενα, hashtags, CTA, briefs και σενάρια βίντεο για Facebook, Instagram (feed, Reels, Stories) και TikTok, σε 6 γλώσσες. Κάθε κείμενο περνά έλεγχο αλήθειας από το brand profile· τιμές και διαθεσιμότητα μόνο από ελεγμένο σύνδεσμο κράτησης. Εγκρίνει μόνο ο ιδιοκτήτης."
          : "Captions, hashtags, CTAs, briefs and video scripts for Facebook, Instagram (feed, Reels, Stories) and TikTok, in 6 languages. Every text passes a truth check against the brand profile; prices and availability only from a checked booking link. Only the owner approves."}</p>
        <p><Link href="/pms/marketing/calendar">{el ? "→ Ημερολόγιο περιεχομένου" : "→ Content calendar"}</Link> · <Link href="/pms/marketing/assets">{el ? "Φωτογραφίες & δικαιώματα" : "Photos & rights"}</Link></p>
      </div></div>
      <StudioClient
        el={el}
        initial={{ ...state, assets: assets.filter((a) => a.usable && a.kind !== "audio").map((a) => ({ id: a.id, title: a.title, kind: a.kind, previewUrl: a.previewUrl })) }}
        opportunities={opps}
        mayApprove={can(u.role, "marketing.approve", u.permissions)}
      />
    </section>
  );
}

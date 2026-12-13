import { requireUser } from "@/lib/auth";
import { videoState } from "@/lib/marketing/video";
import { videoQ } from "@/lib/marketing/video-app";
import { getPmsT } from "@/lib/pms-lang";
import { VideoEditor } from "./video-editor";

/** Video & Reels · server-side video editor: trims, aspect, music, overlays, subtitles → preview → owner approval. */
export default async function MarketingVideoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const u = await requireUser("marketing.draft");
  const { lang } = await getPmsT();
  const sp = await searchParams;
  const item = Number(Array.isArray(sp.item) ? sp.item[0] : sp.item);
  const initial = await videoState(videoQ, u.ownerId);
  const el = lang === "el";
  return (
    <section>
      <div className="pageTitle"><div>
        <h1>{el ? "Επεξεργασία βίντεο" : "Video editor"}</h1>
        <p>{el
          ? "Reels, Stories και βίντεο feed: κοπή, κάδρο, μουσική με άδεια, κείμενα και υπότιτλοι. Η επεξεργασία γίνεται στον server· τίποτα δεν δημοσιεύεται χωρίς την έγκριση του ιδιοκτήτη."
          : "Reels, Stories and feed video: trim, framing, licensed music, text and subtitles. Rendering runs on the server; nothing is published without the owner's approval."}</p>
      </div></div>
      <VideoEditor lang={lang} initial={initial} linkItemId={Number.isSafeInteger(item) && item > 0 ? item : null} />
    </section>
  );
}

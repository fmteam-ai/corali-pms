# Βίντεο: έρχεται σε επόμενη έκδοση (review fix S2)

Η βιβλιοθήκη υλικού (S2) δέχεται σήμερα **μόνο φωτογραφίες** (JPEG / PNG / WebP). Δεν υπάρχει ανέβασμα βίντεο.
Γι' αυτό οι μορφές που χρειάζονται βίντεο δεν θα περνούσαν ποτέ τους ελέγχους (`NEEDS_VIDEO`):

| Μορφή | Κατάσταση |
|---|---|
| `facebook_reel` — Facebook Reel | απενεργοποιημένη |
| `instagram_reel` — Instagram Reel | απενεργοποιημένη |
| `tiktok_video` — TikTok (χειροκίνητα) | απενεργοποιημένη |

Μέχρι να υπάρξει ανέβασμα βίντεο:

- **Content Studio (UI):** οι τρεις μορφές φαίνονται γκρι και δεν επιλέγονται, με τη σημείωση «Βίντεο: έρχεται σε επόμενη έκδοση».
- **API `/api/pms/marketing/studio`:** `generate` με μορφή βίντεο και `submit` ενός παλιού στοιχείου βίντεο απαντούν
  `400 { error: "VIDEO_NOT_SUPPORTED_YET", problems: [<μορφές>] }` αντί να δημιουργούν στοιχεία που μένουν για πάντα σε `NEEDS_VIDEO`.
- **Ημερολόγιο:** οι προτάσεις TikTok από τις ευκαιρίες εσόδων δεν εμφανίζονται· το `seed` αρνείται μορφή βίντεο με το ίδιο σφάλμα.
- **Πυρήνας** (`lib/marketing/content-core.ts`, `studio.ts createItems`, έλεγχοι πλατφόρμας): οι μορφές παραμένουν ορισμένες,
  ώστε να ενεργοποιηθούν ξανά μόλις προστεθεί ανέβασμα βίντεο — αρκεί να αδειάσει η λίστα `VIDEO_SOON_FORMATS`
  στο `lib/marketing/studio-labels.ts`.

Video: coming in a later version — the API refuses the video-only formats with `VIDEO_NOT_SUPPORTED_YET`; the core keeps them.

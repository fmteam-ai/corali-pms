// Social Manager S5 — labels for the Content Studio / Calendar pages (no imports: safe in client components).

export const LANG_LIST = ["el", "en", "fr", "de", "it", "es"] as const;
export const LANG_LABEL: Record<string, string> = { el: "Ελληνικά", en: "English", fr: "Français", de: "Deutsch", it: "Italiano", es: "Español" };

/** Format → [Greek, English, preview ratio w/h, manual?]. */
export const FORMAT_LABEL: Record<string, { el: string; en: string; ratio: number; manual: boolean }> = {
  facebook_feed: { el: "Facebook ανάρτηση", en: "Facebook post", ratio: 1.91, manual: false },
  facebook_story: { el: "Facebook Story", en: "Facebook Story", ratio: 9 / 16, manual: false },
  facebook_reel: { el: "Facebook Reel", en: "Facebook Reel", ratio: 9 / 16, manual: false },
  instagram_feed: { el: "Instagram ανάρτηση", en: "Instagram post", ratio: 4 / 5, manual: false },
  instagram_reel: { el: "Instagram Reel", en: "Instagram Reel", ratio: 9 / 16, manual: false },
  instagram_story: { el: "Instagram Story", en: "Instagram Story", ratio: 9 / 16, manual: false },
  tiktok_video: { el: "TikTok (χειροκίνητα)", en: "TikTok (manual)", ratio: 9 / 16, manual: true },
};
/**
 * Review fix S2 kept the video-only formats (Reels, TikTok video) disabled until video upload existed. Video & Reels
 * (docs/social-manager/VIDEO-REELS-EL.md) built upload + the server-side editor, so the list is EMPTY: every format is
 * enabled. The mechanism stays (a format listed here is disabled in the Studio form, left out of calendar suggestions
 * and refused by the API with VIDEO_NOT_SUPPORTED_YET) in case a format must be switched off again.
 */
export const VIDEO_SOON_FORMATS: readonly string[] = [];
export const videoNotSupportedYet = (format: string) => VIDEO_SOON_FORMATS.includes(format);
export const VIDEO_SOON_TEXT: [string, string] = ["Βίντεο: έρχεται σε επόμενη έκδοση", "Video: coming in a later version"];
export const CAPTION_MAX: Record<string, number> = { facebook_feed: 5000, facebook_story: 0, facebook_reel: 2200, instagram_feed: 2200, instagram_reel: 2200, instagram_story: 0, tiktok_video: 2200 };

export const TOPIC_LABEL: Record<string, [string, string]> = {
  rooms: ["Δωμάτια", "Rooms"], access: ["Πρόσβαση / άφιξη", "Access / arrival"], beach: ["Παραλία", "Beach"], area: ["Περιοχή", "Area"],
  food: ["Φαγητό / ταβέρνες", "Food / tavernas"], offer: ["Απευθείας κράτηση / προσφορά", "Direct booking / offer"], season: ["Εποχή", "Season"], general: ["Γενικό", "General"],
};
export const MARKET_LABEL: Record<string, [string, string]> = {
  GR: ["Ελλάδα", "Greece"], DE: ["Γερμανία/Αυστρία", "Germany/Austria"], IT: ["Ιταλία", "Italy"], FR: ["Γαλλία/Βέλγιο", "France/Belgium"], ES: ["Ισπανία", "Spain"], INTL: ["Διεθνές", "International"],
};
export const STATUS_LABEL: Record<string, [string, string]> = {
  draft: ["Πρόχειρο", "Draft"], pending_approval: ["Προς έγκριση", "Awaiting approval"], approved: ["Εγκρίθηκε (πακέτο έτοιμο)", "Approved (package ready)"],
  scheduled: ["Προγραμματισμένο", "Scheduled"], rejected: ["Απορρίφθηκε", "Rejected"], cancelled: ["Ακυρώθηκε", "Cancelled"], published: ["Δημοσιεύτηκε", "Published"], failed: ["Απέτυχε η δημοσίευση", "Publishing failed"], uncertain: ["Αβέβαιο αν δημοσιεύτηκε — ελέγξτε", "Uncertain whether published — check"],
};
export const ERROR_LABEL: Record<string, [string, string]> = {
  CHECKS_FAILED: ["Οι έλεγχοι δεν πέρασαν.", "The checks did not pass."], VIDEO_NOT_SUPPORTED_YET: ["Βίντεο: έρχεται σε επόμενη έκδοση.", "Video: coming in a later version."], INVALID_TRANSITION: ["Δεν επιτρέπεται σε αυτή την κατάσταση.", "Not allowed in this state."],
  ALREADY_PUBLISHING: ["Η ανάρτηση στέλνεται ή στάλθηκε ήδη.", "The post is being sent or was sent."], LINK_NOT_USABLE: ["Ο σύνδεσμος δεν πέρασε τον live έλεγχο.", "The link failed its live check."],
  INVALID_URL: ["Μη έγκυρος σύνδεσμος TikTok.", "Invalid TikTok link."], NOT_APPROVED: ["Δεν έχει εγκριθεί.", "Not approved."], KILL_SWITCH: ["Το κανάλι είναι σε παύση.", "The channel is paused."],
  OWNER_ONLY: ["Μόνο ο ιδιοκτήτης.", "Owner only."], FORBIDDEN: ["Δεν έχετε δικαίωμα.", "Not allowed."], NOT_ACTIVE: ["Δεν είναι ενεργό.", "Not active."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."], FAILED: ["Κάτι πήγε στραβά.", "Something went wrong."],
  // Route contract audit: every code the Studio / Calendar routes and the Approval Center can answer has a text.
  NOT_FOUND: ["Δεν βρέθηκε (ίσως διαγράφηκε) — ανανεώστε τη σελίδα.", "Not found (maybe removed) — reload the page."],
  CONCURRENT_CHANGE: ["Άλλαξε από άλλον στο μεταξύ — ανανεώστε και ελέγξτε ξανά.", "Changed by someone else meanwhile — reload and check again."],
  NOT_MANUAL: ["Μόνο για χειροκίνητες δημοσιεύσεις (TikTok).", "Only for manual posts (TikTok)."],
  INVALID_KEY: ["Μη έγκυρο κλειδί αιτήματος — ανανεώστε τη σελίδα.", "Invalid request key — reload the page."],
  INVALID_SCOPE: ["Μη έγκυρο κανάλι / καμπάνια.", "Invalid channel / campaign."],
  INVALID_LOCAL_TIME: ["Η ώρα δεν υπάρχει σε ώρα Ελλάδας (αλλαγή ώρας) — διαλέξτε άλλη.", "That time does not exist in Athens time (clock change) — choose another."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε τη σελίδα.", "The request did not come from the PMS page — reload the page."],
  CONTENT_CHANGED: ["Το περιεχόμενο άλλαξε από τότε που το είδατε — ανανεώστε και ελέγξτε ξανά.", "The content changed since you saw it — reload and check again."],
  STALE_VIEW: ["Η σελίδα είναι παλιά (πάνω από 30′) — ανανεώστε.", "The page is old (over 30′) — reload."],
  NOT_PENDING: ["Έχει ήδη αποφασιστεί.", "Already decided."], ALREADY_HANDLED: ["Έχει ήδη αποφασιστεί.", "Already decided."],
  IN_PROGRESS: ["Η απόφαση εκτελείται ήδη.", "The decision is already running."], IN_PROGRESS_OR_DECIDED: ["Κάποιος άλλος το αποφασίζει ή το αποφάσισε ήδη.", "Someone else is deciding or has decided it."],
  EXPIRED: ["Παλιό αίτημα έγκρισης — ελέγξτε το ξανά.", "Old approval request — check it again."], REASON_REQUIRED: ["Γράψτε λόγο απόρριψης.", "Write a reason for rejecting."],
  UNKNOWN_SOURCE: ["Άγνωστο είδος έγκρισης.", "Unknown approval kind."],
  PRICE_CHANGED: ["Η τιμή του συνδέσμου άλλαξε — ελέγξτε ξανά τον σύνδεσμο.", "The link's price changed — check the link again."],
  PRICE_CONTENT_TOO_EARLY: ["Η τιμή ισχύει λιγότερο από την ώρα δημοσίευσης — ελέγξτε ξανά τον σύνδεσμο πιο κοντά στη δημοσίευση.", "The price check expires before the post time — re-check the link closer to posting."],
  MEDIA_URL_UNAVAILABLE: ["Η φωτογραφία / το βίντεο δεν είναι διαθέσιμο δημόσια — ελέγξτε τα δικαιώματα στο Υλικό.", "The photo / video is not publicly available — check its rights in Assets."],
  // Calendar kill switch («all» / «ads» / a campaign): the Meta ads could not be paused now; the ads guard pauses them on its next run.
  ADS_PAUSE_DEFERRED_TO_GUARD: ["Οι διαφημίσεις Meta δεν σταμάτησαν αμέσως· θα σταματήσουν στον επόμενο αυτόματο έλεγχο (λίγα λεπτά). Ελέγξτε τη σελίδα Διαφημίσεις.", "The Meta ads did not stop right away; the next automatic check (a few minutes) stops them. Check the Ads page."],
};

export const TRUTH_TEXT: Record<string, [string, string]> = {
  AMENITY_NOT_IN_PROFILE: ["Αναφέρεται παροχή που δεν υπάρχει στο brand profile", "Mentions a facility that is not in the brand profile"],
  ACCESS_FACTS_MISSING: ["Θέμα δωμάτια/πρόσβαση: πρέπει να αναφέρονται τα σκαλοπάτια και ότι δεν υπάρχει ανελκυστήρας", "Rooms / access topic: must mention the steps and that there is no lift"],
  PRICE_NOT_FROM_ADAPTER: ["Τιμή που δεν προέρχεται από ελεγμένο σύνδεσμο κράτησης (S3)", "Price not from a checked booking link (S3)"],
  DISCOUNT_NOT_FROM_ADAPTER: ["Έκπτωση/ποσοστό που δεν προέρχεται από εγκεκριμένη προσφορά", "Discount / percentage not from an approved offer"],
  AVAILABILITY_NOT_FROM_ADAPTER: ["Διαθεσιμότητα που δεν προέρχεται από ελεγμένο σύνδεσμο κράτησης (S3)", "Availability not from a checked booking link (S3)"],
  LINK_CHECK_FAILED: ["Ο σύνδεσμος κράτησης δεν πέρασε τον live έλεγχο", "The booking link failed its live check"],
};

export const PLATFORM_TEXT: Record<string, [string, string]> = {
  CAPTION_TOO_LONG: ["Το κείμενο είναι πολύ μεγάλο", "Caption too long"], HASHTAGS_NOT_SHOWN: ["Τα hashtags δεν εμφανίζονται σε Stories", "Hashtags are not shown in Stories"],
  TOO_MANY_HASHTAGS: ["Πάρα πολλά hashtags", "Too many hashtags"], CAPTION_EMPTY: ["Λείπει το κείμενο", "Caption missing"], MEDIA_REQUIRED: ["Χρειάζεται φωτογραφία/βίντεο", "Needs a photo / video"],
  ASSET_NOT_APPROVED: ["Το αρχείο δεν έχει εγκεκριμένα δικαιώματα", "Asset rights not approved"], ASSET_NOT_CONFIRMED_BY_PERSON: ["Τα δικαιώματα δεν επιβεβαιώθηκαν από άνθρωπο", "Rights not confirmed by a person"],
  ASSET_LICENCE_EXPIRED: ["Η άδεια του αρχείου έληξε", "Asset licence expired"], ASSET_NEEDS_LOCATION_STRIP: ["Το αρχείο έχει ακόμη στοιχεία τοποθεσίας", "Asset still carries location data"],
  NEEDS_IMAGE: ["Η μορφή θέλει φωτογραφία", "This format needs an image"], NEEDS_VIDEO: ["Η μορφή θέλει βίντεο", "This format needs a video"], FORMAT_NOT_ACCEPTED: ["Μη αποδεκτός τύπος αρχείου", "File type not accepted"],
  DIMENSIONS_UNKNOWN: ["Άγνωστες διαστάσεις", "Dimensions unknown"], TOO_SMALL: ["Πολύ μικρή ανάλυση", "Resolution too small"], ASPECT_RATIO: ["Λάθος αναλογία διαστάσεων", "Wrong aspect ratio"],
  DURATION_UNKNOWN: ["Άγνωστη διάρκεια βίντεο", "Video duration unknown"], DURATION: ["Διάρκεια εκτός ορίων", "Duration out of range"],
  ASSET_SOURCE_NOT_USABLE: ["Κάποιο αρχείο πηγής του βίντεο δεν έχει πλέον εγκεκριμένα δικαιώματα", "A source of the video no longer has approved rights"],
  ATTRIBUTION_MISSING: ["Η άδεια της μουσικής ζητά αναφορά δημιουργού στη λεζάντα", "The music licence requires attribution in the caption"],
  MEDIA_CHANGED: ["Το βίντεο άλλαξε μετά τον έλεγχο", "The video changed after the check"],
};

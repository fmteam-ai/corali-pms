// Video & Reels — Greek / English texts of the upload and editor errors (client-safe: no server imports).

export const VIDEO_ERROR_TEXT: Record<string, [string, string]> = {
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."],
  FORBIDDEN: ["Δεν έχετε δικαίωμα για αυτή την ενέργεια.", "You do not have permission for this action."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  INVALID_FILE: ["Δεν αναγνωρίστηκε ως βίντεο (mp4 / mov / webm) ή μουσική (mp3 / m4a / wav / ogg).", "Not a recognised video (mp4 / mov / webm) or music file (mp3 / m4a / wav / ogg)."],
  FILE_TOO_LARGE: ["Το αρχείο ξεπερνά το όριο μεγέθους.", "The file is over the size limit."],
  INVALID_CHUNK: ["Σφάλμα στη μεταφορά τμήματος· δοκιμάστε ξανά.", "A part failed to transfer; try again."],
  OFFSET_MISMATCH: ["Η μεταφορά συνεχίζει από άλλο σημείο· δοκιμάστε ξανά.", "The upload resumed at another point; try again."],
  UPLOAD_CLOSED: ["Η μεταφορά έκλεισε ή έληξε· ξεκινήστε από την αρχή.", "The upload is closed or expired; start again."],
  UPLOAD_INCOMPLETE: ["Η μεταφορά δεν ολοκληρώθηκε.", "The upload is not complete."],
  DISK_FULL: ["Δεν υπάρχει αρκετός χώρος στον server.", "Not enough disk space on the server."],
  NOT_A_VIDEO: ["Το αρχείο δεν περιέχει εικόνα βίντεο.", "The file contains no video picture."],
  NOT_AUDIO: ["Το αρχείο δεν είναι μουσική (ή περιέχει εικόνα).", "The file is not a music track (or has a picture)."],
  DURATION_UNSUPPORTED: ["Η διάρκεια δεν υποστηρίζεται (βίντεο έως 15 λεπτά, μουσική έως 10).", "Unsupported duration (video up to 15 minutes, music up to 10)."],
  PROCESSING_FAILED: ["Η επεξεργασία του αρχείου απέτυχε (ffmpeg).", "Processing the file failed (ffmpeg)."],
  ALREADY_REGISTERED: ["Το ίδιο αρχείο υπάρχει ήδη στη βιβλιοθήκη.", "The same file is already in the library."],
  NOT_FOUND: ["Δεν βρέθηκε.", "Not found."],
  INVALID_RECIPE: ["Η επεξεργασία έχει λάθη:", "The edit has problems:"],
  INVALID_SOURCE: ["Λάθος είδος αρχείου στην επεξεργασία (βίντεο / μουσική / λογότυπο).", "Wrong file kind in the edit (video / music / logo)."],
  SOURCE_NOT_USABLE: ["Κάποιο αρχείο δεν έχει επιβεβαιωμένα δικαιώματα / άδεια (Υλικό).", "A file has no confirmed rights / licence (Assets)."],
  RECIPE_STALE: ["Η επεξεργασία άλλαξε· αποθηκεύστε ξανά.", "The edit changed; save again."],
  NO_CONTENT_ITEM: ["Συνδέστε πρώτα την επεξεργασία με περιεχόμενο του Content Studio (ή δημιουργήστε λεζάντα με AI).", "Link the edit to a Content Studio item first (or create a caption with AI)."],
  ITEM_FORMAT_MISMATCH: ["Η μορφή του περιεχομένου δεν ταιριάζει με την πλατφόρμα της επεξεργασίας.", "The content format does not match the edit's platform."],
  ITEM_NOT_FOUND: ["Το περιεχόμενο δεν βρέθηκε.", "Content item not found."],
  ACTOR_NOT_PERSON: ["Μόνο άνθρωπος μπορεί να το κάνει.", "Only a person can do this."],
  LICENCE_URL_REQUIRED: ["Η μουσική χρειάζεται σύνδεσμο της άδειας (https://…).", "Music needs the licence link (https://…)."],
  ATTRIBUTION_ANSWER_REQUIRED: ["Απαντήστε αν η άδεια απαιτεί αναφορά δημιουργού.", "Answer whether the licence requires attribution."],
  ATTRIBUTION_TEXT_REQUIRED: ["Γράψτε το κείμενο αναφοράς (θα μπει στη λεζάντα).", "Enter the attribution text (it goes into the caption)."],
  AUDIO_NEEDS_MIGRATION: ["Η βάση χρειάζεται μία ενημέρωση για μουσική (βλ. VIDEO-REELS-EL.md, ενότητα «Μετάβαση»).", "The database needs a one-off update for music (see VIDEO-REELS-EL.md, «Migration»)."],
  PREVIEW_LIMIT: ["Συμπληρώθηκε το ημερήσιο όριο προεπισκοπήσεων· δοκιμάστε αύριο ή υποβάλετε για έγκριση.", "Daily preview limit reached; try tomorrow or submit for approval."],
  CODEC_UNSUPPORTED: ["Η κωδικοποίηση του αρχείου δεν υποστηρίζεται (βίντεο H.264 / HEVC / VP8 / VP9 / AV1).", "Unsupported encoding (video H.264 / HEVC / VP8 / VP9 / AV1)."],
  RESOLUTION_TOO_LARGE: ["Πολύ μεγάλη ανάλυση ή ρυθμός καρέ (έως 4096 px, 120 fps).", "Resolution or frame rate too high (up to 4096 px, 120 fps)."],
  TOO_MANY_UPLOADS: ["Υπάρχουν ήδη ανοιχτές μεταφορές· ολοκληρώστε ή περιμένετε να λήξουν.", "Uploads already in progress; finish them or wait for them to expire."],
  STORAGE_FULL: ["Γέμισε ο χώρος βίντεο του ξενοδοχείου· ανακαλέστε παλιά αρχεία ή αυξήστε το όριο.", "The hotel's video storage is full; withdraw old files or raise the limit."],
  UPLOAD_FAILED: ["Η μεταφορά απέτυχε.", "The upload failed."],
  // submitVideo → submitItem (StudioError) codes, previously shown as the generic FAILED (route contract audit).
  CHECKS_FAILED: ["Το περιεχόμενο δεν περνά τους ελέγχους (κείμενο, δικαιώματα, κανάλι) — δείτε το Content Studio.", "The content does not pass its checks (text, rights, channel) — see Content Studio."],
  INVALID_TRANSITION: ["Το περιεχόμενο δεν είναι πια πρόχειρο (ίσως στάλθηκε ήδη για έγκριση) — ανανεώστε τη σελίδα.", "The content is no longer a draft (it may already be awaiting approval) — refresh the page."],
  CONCURRENT_CHANGE: ["Κάποιος άλλος το άλλαξε στο μεταξύ — ανανεώστε τη σελίδα.", "Someone else changed it meanwhile — refresh the page."],
  FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
  NETWORK: ["Πρόβλημα σύνδεσης· η μεταφορά συνεχίζει όταν επανέλθει.", "Connection problem; the upload resumes when it is back."],
};

export function videoErrorText(code: string, lang: "el" | "en" = "el"): string {
  const t = VIDEO_ERROR_TEXT[code] ?? VIDEO_ERROR_TEXT.FAILED;
  return lang === "el" ? t[0] : t[1];
}

export const JOB_STATUS_TEXT: Record<string, [string, string]> = {
  queued: ["Σε αναμονή", "Queued"], running: ["Επεξεργάζεται", "Rendering"], done: ["Έτοιμο", "Done"], failed: ["Απέτυχε", "Failed"], cancelled: ["Ακυρώθηκε", "Cancelled"],
};

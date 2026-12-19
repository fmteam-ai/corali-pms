"use client";
// PMS → Corali TV → «Καθαρισμός στο check-out (GDPR)» (v161): rooms whose TV is cleared at check-out, the on-prem
// gateway's last contact, each check-out's result per app as the gateway reported it, guest-installed apps (removal
// only by explicit approval, one by one), staff review, and the TV capability status (what is and is not proven).
import { useCallback, useEffect, useState } from "react";
import { needsOwner2fa } from "@/lib/tv-privacy-owner-actions";
import type { PrivacyJob } from "@/lib/tv-privacy";
import { cleanupState, TV_CAPABILITIES } from "../../../scripts/tv-privacy-core.mjs";
import { privacyJobVerdict } from "../../../scripts/tv-privacy-verdict-core.mjs";
import type { IdentityInstallation, IdentityScreen } from "../../../scripts/tv-identity.mjs";
import { Fold } from "./fold";

type Room = { room_id: number; room_code: string; enabled: boolean; executor: string; baseline_at: number | null; app_version: number | null; remove_profiles?: boolean; remove_accounts?: boolean; accounts?: { tag: string; cls: string; first_seen: number; by: string | null }[] };
type Uncovered = { booking_id: number; booking_ref: string; room_code: string; room_id: number; checkout_at_ms: number; protected: boolean };
type Data = { jobs: PrivacyJob[]; rooms: Room[]; gateway: { lastSeenAt: number; dryRun: boolean | null } | null; bridgeConfigured: boolean; uncovered?: Uncovered[]; protectedIds?: { ident: string; label: string | null; source: string; created_at: number }[]; identity?: { screens: IdentityScreen[]; installations: IdentityInstallation[] } };
/** v206: «ready» only with the shared verdict (complete evidence), never the raw READY status. */
const verdictOf = (j: PrivacyJob) => privacyJobVerdict({ status: j.status, checks: j.checks, readyAt: j.ready_at_ms, staffCheckedAt: j.staff_checked_at_ms });
const proven = (j: PrivacyJob) => verdictOf(j).state === "done";
/** Proven automatically by the TV (READY with complete evidence), not settled by a manual staff check. */
const autoReady = (j: PrivacyJob) => verdictOf(j).code === "READY";
const staffSettled = (j: PrivacyJob) => verdictOf(j).code === "STAFF_VERIFIED";
/** Nothing left to do for this check-out: proven by the TV, or checked by staff. */
const settled = (j: PrivacyJob) => autoReady(j) || staffSettled(j);

const EL: Record<string, string> = {
  title: "Καθαρισμός στο check-out (GDPR)",
  help: "Στο check-out ενός δωματίου με ενεργό καθαρισμό, ο υπολογιστής-gateway του ξενοδοχείου (στο τοπικό δίκτυο, με ADB) σβήνει τα δεδομένα του επισκέπτη από YouTube, Netflix, Prime Video, Disney+ και YouTube Music. Ο λογαριασμός Google του ξενοδοχείου, το Corali TV, το καλωσόρισμα, το Wi-Fi και οι ρυθμίσεις Hotel Mode δεν αγγίζονται. Το «καθαρίστηκε» σημαίνει τοπικό σβήσιμο δεδομένων της εφαρμογής — όχι πιστοποιημένη αποσύνδεση: ελέγξτε την οθόνη κάθε εφαρμογής και πατήστε «Ελέγχθηκε».",
  help2: "Από τη v162 μπορεί να το κάνει η ίδια η τηλεόραση (Corali TV 1.13, «Εκτέλεση: η ίδια η TV»), χωρίς υπολογιστή: καθαρίζει εφαρμογές και προσωρινά αρχεία και ελέγχει για λογαριασμό Google, προφίλ ή Bluetooth επισκέπτη (από τη v206 δεν αφαιρεί τίποτα από αυτά αυτόματα — τα αφαιρεί το προσωπικό). Μέχρι να αποδειχθούν όλα, το δωμάτιο δείχνει «Εκκρεμεί εκκαθάριση προσωπικών δεδομένων» και η TV ξαναδοκιμάζει μόνη της. Από τη v206 (Corali TV 1.21) καθαρίζει μόνο η επιβεβαιωμένη εγκατάσταση της TV του δωματίου. Ο τοπικός καθαρισμός ΔΕΝ αφαιρεί την TV από τον λογαριασμό του επισκέπτη στον πάροχο (Google, Netflix κ.λπ.) — γι' αυτό η TV ζητά από τον επισκέπτη να αποσυνδεθεί πριν φύγει.",
  idTitle: "Ταυτότητα TV (εγκατάσταση Corali TV)", idHelp: "Κάθε εγκατάσταση του Corali TV (1.21+) έχει δικό της τυχαίο αναγνωριστικό. Επιβεβαιώνεται με τον 6ψήφιο κωδικό του δωματίου ή με «Έγκριση» εδώ. Μόνο η επιβεβαιωμένη εγκατάσταση κάνει τον καθαρισμό στο check-out· μετά από επανεγκατάσταση ή διαγραφή δεδομένων της εφαρμογής χρειάζεται νέα επιβεβαίωση και νέα αρχική κατάσταση. Τίποτα δεν διαγράφεται ή ανακαλείται αυτόματα.",
  idInstall: "Εγκατάσταση", idBinding: "Έκδοση σύνδεσης", idBaseline: "Αρχική κατάσταση", idNone: "καμία επιβεβαιωμένη (εφαρμογή ≤ 1.20 ή χωρίς έγκριση)", idValid: "✓ για αυτή τη σύνδεση", idOutdated: "παλιά / άλλης σύνδεσης — αποθηκεύστε νέα στην TV",
  notEnrolled: "⚠ χωρίς επιβεβαιωμένη TV: η αυτόματη εκκαθάριση δεν είναι διαθέσιμη μέχρι Corali TV 1.21 + επιβεβαίωση (κάθε αναχώρηση: έλεγχος από το προσωπικό)", staffChecked: "✓ ελέγχθηκε χειροκίνητα από το προσωπικό", idRelease: "Αποδέσμευση", idReleaseConfirm: "Η TV του δωματίου {r} δεν θα είναι πλέον επιβεβαιωμένη (π.χ. αντικαταστάθηκε). Η εγκατάσταση μένει καταγεγραμμένη· η εκκαθάριση στο check-out δεν εκτελείται μέχρι νέα επιβεβαίωση. Συνέχεια;", idMove: "ζητά μεταφορά στο", idTvHint: "Το αναγνωριστικό φαίνεται και στην οθόνη ρυθμίσεων του Corali TV (1.21) — συγκρίνετέ το πριν την έγκριση.",
  idMismatch: "⚠ DEVICE_IDENTITY_MISMATCH", idAck: "Ελέγχθηκε η TV", idPending: "Εγκαταστάσεις σε αναμονή / ιστορικό", idApprove: "Έγκριση", idReject: "Απόρριψη",
  idApproveConfirm: "Η εγκατάσταση {i} γίνεται η επιβεβαιωμένη TV του δωματίου {r}.\n\nΑν υπάρχει άλλη επιβεβαιωμένη εγκατάσταση, θα αντικατασταθεί (δεν διαγράφεται). Η αρχική κατάσταση της TV πρέπει να αποθηκευτεί ξανά.",
  lpNotPaired: "🔒 Παλιά TV χωρίς σύνδεση: η οθόνη δείχνει μόνο λογότυπο και κωδικό — κανένα στοιχείο επισκέπτη. Πληκτρολογήστε τον 6ψήφιο κωδικό που βλέπετε στην TV του δωματίου.",
  lpPaired: "✓ Παλιά TV συνδεδεμένη ({t}, {u}) — μόνο αυτή παίρνει τα στοιχεία του δωματίου", lpPending: "αιτήματα σύνδεσης", lpBrowser: "browser",
  lpCode: "Κωδικός TV", lpPair: "Σύνδεση", lpRepair: "Νέα σύνδεση", lpUnpair: "Αποσύνδεση", lpBadCode: "Ο κωδικός έχει 6 ψηφία.",
  lpUnpairConfirm: "Η παλιά TV του δωματίου {r} δεν θα παίρνει πλέον στοιχεία του δωματίου (θα δείχνει κωδικό σύνδεσης μέχρι νέα σύνδεση). Συνέχεια;",
  i_APPROVED: "✓ επιβεβαιωμένη", i_PENDING: "⏳ αναμένει έγκριση", i_SUPERSEDED: "αντικαταστάθηκε", i_REJECTED: "απορρίφθηκε", i_UNBOUND: "μεταφέρθηκε σε άλλο δωμάτιο", idSeen: "τελευταία επαφή",
  p_SETTINGS_NOT_LOCKED: "οι ρυθμίσεις της TV δεν είναι κλειδωμένες — Lock στο Corali TV → Ήχος & έλεγχος", p_PROTECTED_GUEST_APP: "ο επισκέπτης εγκατέστησε εφαρμογή με προστατευμένο όνομα (π.χ. com.google.*) — δεν καθαρίζεται αυτόματα: ελέγξτε / αφαιρέστε τη στην TV", p_AUTHORIZE: "η TV δεν ζήτησε έγκριση πριν την εκκαθάριση — νέα προσπάθεια", p_IDENTITY: "η ταυτότητα της TV δεν επιβεβαιώθηκε (DEVICE_IDENTITY_MISMATCH) — δεν έγινε καθαρισμός", p_BASELINE_BINDING: "η αρχική κατάσταση είναι άλλου δωματίου / εγκατάστασης ή παλιά — αποθηκεύστε νέα στην TV",
  p_ACCOUNTS_UNKNOWN: "οι λογαριασμοί της TV δεν διαβάστηκαν (άγνωστο) — ελέγξτε τη TV", p_PROFILES_UNKNOWN: "τα προφίλ της TV δεν διαβάστηκαν (άγνωστο) — ελέγξτε τη TV", p_BLUETOOTH_UNKNOWN: "το Bluetooth δεν διαβάστηκε (κλειστό ή χωρίς πρόσβαση: άγνωστο) — ελέγξτε τη TV",
  p_HOTEL_ACCOUNT_MISSING: "ο λογαριασμός Google του ξενοδοχείου λείπει ή άλλαξε στην TV", p_HOTEL_ACCOUNT_UNKNOWN: "ο λογαριασμός του ξενοδοχείου δεν επιβεβαιώθηκε", p_PROTECTED_SETTINGS: "ρυθμίσεις του ξενοδοχείου (δίκτυο, κλείδωμα, εφαρμογές, ήχος) άλλαξαν ή δεν επιβεβαιώθηκαν — ελέγξτε τη TV",
  gateway: "Gateway", gwNever: "δεν έχει συνδεθεί ποτέ", gwOnline: "συνδεδεμένο", gwOffline: "εκτός σύνδεσης από", dry: "δοκιμαστική λειτουργία (χωρίς διαγραφές)", live: "κανονική λειτουργία",
  notConfigured: "Η σύνδεση gateway δεν είναι ενεργή: χρειάζεται TV_PRIVACY_BRIDGE_TOKEN (≥ 32 χαρακτήρες) στο runtime.env του PMS (οδηγίες: tools/tv-privacy-gateway/INSTALL-GR.md).",
  rooms: "Δωμάτια με καθαρισμό στο check-out",
  roomsHelp: "Τσεκαρισμένο = η TV του δωματίου καθαρίζεται στο check-out. «Εκτέλεση»: ποιος κάνει τον καθαρισμό — η ίδια η TV (Corali TV 1.13+, χωρίς υπολογιστή) ή ο υπολογιστής-gateway στο δίκτυο του ξενοδοχείου.",
  allRooms: "Όλα τα δωμάτια", allOn: "Ενεργοποίηση καθαρισμού", allOff: "Απενεργοποίηση καθαρισμού", allTv: "Εκτέλεση: η ίδια η TV", allGw: "Εκτέλεση: gateway",
  bulkConfirm: "{a} σε {n} δωμάτια;", history: "Ιστορικό ανά check-out", room: "Δωμάτιο", booking: "Κράτηση", checkout: "Check-out", status: "Αποτέλεσμα", apps: "Εφαρμογές", guestApps: "Εφαρμογές επισκέπτη", review: "Έλεγχος προσωπικού",
  reviewed: "Ελέγχθηκε", markReviewed: "Ελέγχθηκε", retry: "Επανάληψη", remove: "Αφαίρεση", removeConfirm: "Αφαίρεση της εφαρμογής «{p}» από την τηλεόραση του δωματίου {r};\n\nΘα αφαιρεθεί μόνο αυτή η εφαρμογή, μόνο αν δεν έχει κάνει check-in νέος επισκέπτης. Τα δεδομένα της θα χαθούν.",
  none: "—", noJobs: "Δεν υπάρχουν ακόμα check-out με καθαρισμό.", caps: "Κατάσταση δυνατοτήτων τηλεόρασης (όπως έχει τεκμηριωθεί)", failed: "Η ενέργεια δεν επιτράπηκε ή απέτυχε.",
  // v207 final validation plan: removal switches + hotel accounts need the owner's password AND 2FA code (never at check-out)
  o2fa: "Επαλήθευση ιδιοκτήτη (κωδικός + 2FA) για αλλαγές στην αφαίρεση λογαριασμών/προφίλ και στους λογαριασμούς ξενοδοχείου", o2faPw: "Κωδικός σύνδεσης", o2faCode: "Κωδικός 2FA",
  e_OWNER_VERIFICATION_REQUIRED: "Μόνο ο ιδιοκτήτης (κεντρικός διαχειριστής) μπορεί να το αλλάξει.", e_STEP_UP_REQUIRED: "Γράψτε τον κωδικό σύνδεσης και τον κωδικό 2FA.", e_STEP_UP_FAILED: "Λάθος κωδικός ή 2FA.",
  e_SECOND_FACTOR_REQUIRED: "Χρειάζεται και ο κωδικός 2FA.", e_TOTP_REPLAYED: "Ο κωδικός 2FA χρησιμοποιήθηκε ήδη — περιμένετε τον επόμενο κωδικό.", e_SECOND_FACTOR_NOT_ENABLED: "Ενεργοποιήστε πρώτα το 2FA στον λογαριασμό σας.", e_STEP_UP_LOCKED: "Πολλές λάθος προσπάθειες — ξανά σε 15′.",
  s_QUEUED: "⏳ σε αναμονή του gateway",
  pendingTitle: "Εκκρεμεί εκκαθάριση προσωπικών δεδομένων", settledTitle: "✓ Ολοκληρώθηκε — ελέγχθηκε από το προσωπικό", autoRemoved: "αφαιρέθηκε αυτόματα", settledDetails: "Λεπτομέρειες του καθαρισμού", moreHistory: "Παλαιότερα check-out ({n})", lessHistory: "Μόνο τα πιο πρόσφατα", staleResult: "Τελευταίο αποτέλεσμα {d}, από παλιά σύνδεση της TV — δεν ισχύει σήμερα. MANUAL CLEANUP REQUIRED: έλεγχος από το προσωπικό.", readyTitle: "✓ Έτοιμη για τον επόμενο επισκέπτη",
  a_QUEUED: "η τηλεόραση δεν έχει συνδεθεί ακόμα (κλειστή ή εκτός δικτύου) — θα γίνει μόλις συνδεθεί",
  a_RUNNING: "εκτελείται τώρα στην τηλεόραση", a_RETRY_PENDING: "νέα προσπάθεια αυτόματα", a_NEEDS_STAFF: "χρειάζεται ενέργεια προσωπικού",
  s_READY: "✓ καθαρίστηκε από τα στοιχεία του επισκέπτη — έτοιμη για τον επόμενο", s_RETRY_PENDING: "⏳ εκκρεμεί — νέα προσπάθεια", s_NEEDS_STAFF: "⚠ εκκρεμεί — ενέργεια προσωπικού",
  p_ADB: "η τηλεόραση δεν μπόρεσε να εκτελέσει τον καθαρισμό (ADB)", p_BASELINE: "δεν έχει αποθηκευτεί η αρχική κατάσταση της TV (ρυθμίσεις Corali TV → «Αποθήκευση αρχικής κατάστασης»)",
  p_APPS: "αποτυχία καθαρισμού εφαρμογής", p_GUEST_APPS: "αποτυχία καθαρισμού εφαρμογής επισκέπτη", p_CACHE: "αποτυχία καθαρισμού προσωρινών αρχείων", p_CHECKS: "δεν ολοκληρώθηκε ο έλεγχος λογαριασμών / προφίλ / Bluetooth", p_WELCOME: "δεν επέστρεψε στην οθόνη καλωσορίσματος",
  p_ACCOUNT_UNCLASSIFIED: "νέος λογαριασμός που δεν αποδείχθηκε του επισκέπτη — ΔΕΝ αφαιρέθηκε· δηλώστε τον στο μητρώο ή αφαιρέστε τον με το χέρι",
  p_ACCOUNT_REMOVAL_UNCLASSIFIED: "ο λογαριασμός δεν αποδείχθηκε του επισκέπτη — δεν αφαιρέθηκε",
  ar_UNCLASSIFIED: "δεν αποδείχθηκε του επισκέπτη — προστατεύτηκε, από το προσωπικό",
  p_CLEANUP_TRIAL_RESULT: "δοκιμή υπό επίβλεψη: ο καθαρισμός δεν είναι ακόμη επιβεβαιωμένος για αυτή την TV — δείτε τα αποτελέσματα και ελέγξτε το δωμάτιο (δεν δηλώνεται ποτέ «καθαρό» από δοκιμή)",
  p_ACCOUNT_REMOVAL_UNSUPPORTED_FIRMWARE: "αφαίρεση λογαριασμού: η αρχική κατάσταση δεν έχει firmware (παλιά έκδοση) ή άλλαξε το firmware — αποθηκεύστε νέα αρχική κατάσταση χωρίς λογαριασμό επισκέπτη",
  m_ACCOUNT_REMOVAL_UNSUPPORTED_FIRMWARE: "αφαίρεση λογαριασμού: χρειάζεται νέα αρχική κατάσταση (firmware)",
  p_ACCOUNT_REMOVAL_FAILED: "ο λογαριασμός του επισκέπτη ΔΕΝ αφαιρέθηκε (η TV σταμάτησε με ασφάλεια) — αφαιρέστε τον από τη TV: Ρυθμίσεις → Λογαριασμοί και σύνδεση",
  p_ACCOUNT_REMOVAL_PARTIAL: "αφαιρέθηκαν μόνο κάποιοι λογαριασμοί επισκέπτη — αφαιρέστε τους υπόλοιπους από τη TV",
  p_ACCOUNT_REMOVAL_INTERRUPTED: "η αφαίρεση λογαριασμού διακόπηκε — νέα προσπάθεια ή αφαίρεση από τη TV",
  p_ACCOUNT_REMOVAL_NOT_AUTHORIZED: "το PMS δεν ενέκρινε την αφαίρεση (π.χ. νέο check-in) — δεν αφαιρέθηκε τίποτα",
  p_ACCOUNT_REMOVAL_BLOCKED_LAST_ACCOUNT: "η TV ζήτησε επαναφορά / εκτός σύνδεσης — ΔΕΝ πατήθηκε· αφαιρέστε τον λογαριασμό με το χέρι",
  p_ACCOUNT_REMOVAL_UNSUPPORTED_UI: "οι οθόνες της TV δεν είναι οι αναμενόμενες — η αυτόματη αφαίρεση σταμάτησε για αυτή την TV",
  p_ACCOUNT_REMOVAL_CAPABILITY_REVOKED: "η αυτόματη αφαίρεση λογαριασμού είναι ανενεργή για αυτή την TV (οθόνες διαφορετικές από τις αναμενόμενες)",
  p_ACCOUNT_REMOVAL_COMPONENT_MISSING: "λείπει το πρόσθετο αφαίρεσης λογαριασμών στην TV",
  a_READY: "ολοκληρώθηκε από την TV",
  p_CLEANUP_TRIAL: "δοκιμή καθαρισμού υπό επίβλεψη σε εξέλιξη (30′) — η TV θα εκτελέσει μόνο αυτόν τον καθαρισμό",
  p_ACCOUNT_REMOVAL_UNAUTHORIZED: "η TV ανέφερε αφαίρεση λογαριασμού που δεν εγκρίθηκε από το PMS — έλεγχος από το προσωπικό",
  p_ACCOUNT_OTHER_TYPE: "υπάρχει λογαριασμός άλλου τύπου (όχι Google) — από το προσωπικό",
  p_ACCOUNT_OTHER_TYPE_UNKNOWN: "δεν διαβάστηκαν οι λογαριασμοί άλλου τύπου — έλεγχος από το προσωπικό",
  p_ACCOUNT_REMOVAL_UNKNOWN: "η TV δεν ανέφερε το αποτέλεσμα αφαίρεσης λογαριασμών — έλεγχος από το προσωπικό",
  p_ACCOUNT_REMOVAL_RELOCK_FAILED: "οι ρυθμίσεις δεν κλειδώθηκαν ξανά μετά την αφαίρεση — έλεγχος τώρα",
  p_GUEST_GOOGLE_ACCOUNT: "υπάρχει λογαριασμός Google επισκέπτη — αφαιρέστε τον από τη TV: Ρυθμίσεις → Λογαριασμοί και σύνδεση (όχι τον λογαριασμό του ξενοδοχείου)",
  p_GUEST_PROFILE: "υπάρχει προφίλ επισκέπτη που δεν αφαιρέθηκε — Ρυθμίσεις → Λογαριασμοί και σύνδεση",
  p_GUEST_BLUETOOTH: "υπάρχει συσκευή Bluetooth επισκέπτη — Ρυθμίσεις → Τηλεχειριστήρια και αξεσουάρ → κατάργηση σύζευξης (όχι το τηλεχειριστήριο)",
  nextTry: "επόμενη προσπάθεια", recheck: "Έλεγχος τώρα", executor: "Εκτέλεση", ex_gateway: "υπολογιστής-gateway", ex_tv_agent: "η ίδια η TV (Corali TV 1.13 ή νεότερη)",
  noBaseline: "χωρίς αρχική κατάσταση", oldApp: "χρειάζεται Corali TV 1.13", ready: "Έτοιμη", pending: "Εκκρεμεί",
  st_cache: "προσωρινά αρχεία", st_accounts: "λογαριασμοί επισκέπτη", st_profiles: "προφίλ επισκέπτη", st_bt: "Bluetooth επισκέπτη", st_welcome: "καλωσόρισμα", st_removed: "αφαιρέθηκαν",
  cs_VERIFIED_CLEAN: "VERIFIED CLEAN — όλα καθαρίστηκαν και επιβεβαιώθηκαν από την TV", cs_PARTIAL_CLEAN: "PARTIAL CLEAN — η TV καθάρισε, μένουν στοιχεία για το προσωπικό",
  cs_MANUAL_ACTION_REQUIRED: "MANUAL ACTION REQUIRED — η TV δεν μπόρεσε να εκτελέσει τον καθαρισμό", cs_UNSUPPORTED: "UNSUPPORTED — ο αυτόματος καθαρισμός δεν είναι διαθέσιμος για αυτή την TV",
  cs_FAILED: "FAILED — ο καθαρισμός απέτυχε", cs_UNKNOWN: "UNKNOWN — χωρίς αποτέλεσμα ακόμα",
  d_title: "Λεπτομέρειες", d_profiles: "Προφίλ επισκέπτη", d_detected: "βρέθηκαν", d_left: "έμειναν", d_accounts: "Λογαριασμοί Google επισκέπτη", d_hotel: "Λογαριασμός ξενοδοχείου",
  d_ambient: "Google Photos / Ambient Mode", d_apps: "Εφαρμογές streaming", d_last: "Τελευταίο αποτέλεσμα", d_missing: "Τι λείπει",
  pr_NONE: "κανένα", pr_DISABLED: "δεν αφαιρούνται (ο διακόπτης του δωματίου είναι κλειστός)", pr_DONE: "αφαιρέθηκαν και επιβεβαιώθηκαν", pr_PARTIAL: "αφαιρέθηκαν μερικώς", pr_FAILED: "η αφαίρεση απέτυχε", pr_UNREADABLE: "δεν διαβάστηκαν", pr_UNPROVEN: "κρατήθηκαν — δεν αποδείχθηκε ότι δημιουργήθηκαν μέσα στη διαμονή", pr_UNKNOWN: "άγνωστο",
  ar_REMOVED_VERIFIED: "αφαιρέθηκαν και επιβεβαιώθηκαν", ar_PARTIAL: "αφαιρέθηκαν μερικώς — οι υπόλοιποι από το προσωπικό", ar_NOT_AUTHORIZED: "δεν εγκρίθηκε από το PMS — από το προσωπικό",
  ar_BLOCKED_LAST_ACCOUNT: "σταμάτησε: η TV θα ζητούσε επαναφορά — από το προσωπικό", ar_UNSUPPORTED_UI: "η οθόνη της TV δεν είναι γνωστή — η λειτουργία κλείστηκε για αυτό το firmware", ar_INTERRUPTED: "διακόπηκε — τίποτα δεν αφαιρέθηκε, οι ρυθμίσεις κλειδώθηκαν ξανά",
  ar_CAPABILITY_REVOKED: "κλειστή για αυτό το firmware", ar_COMPONENT_MISSING: "λείπει το εργαλείο καθαρισμού", ar_UNSUPPORTED_FIRMWARE: "άλλαξε το firmware — χρειάζεται νέα αρχική κατάσταση",
  ar_NO_PROTECTED_ACCOUNT: "δεν υπάρχει λογαριασμός ξενοδοχείου στην αρχική κατάσταση", ar_FOREGROUND_USER_NOT_0: "ενεργό άλλο προφίλ", ar_LOCK_UNREADABLE: "δεν διαβάστηκε το κλείδωμα", ar_UNLOCK_FAILED: "δεν ξεκλείδωσαν οι ρυθμίσεις",
  ar_RELOCK_FAILED: "⚠ οι ρυθμίσεις ΔΕΝ κλειδώθηκαν ξανά", ar_PROTECTED_LOST: "⚠ λείπει λογαριασμός του ξενοδοχείου", ar_UNVERIFIED: "χωρίς επιβεβαίωση", ar_FAILED: "απέτυχε", ar_UNREADABLE: "δεν διαβάστηκαν", ar_ERROR: "σφάλμα", ar_UNKNOWN: "άγνωστο",
  ar_NONE: "κανένας", ar_UNSUPPORTED: "UNSUPPORTED — η TV δεν μπορεί να αφαιρέσει λογαριασμό Google (χωρίς Device Owner, που έχει αποκλειστεί): αφαιρείται από το προσωπικό",
  am_SAME: "✓ ίδια ρύθμιση με την αρχική κατάσταση", am_CHANGED: "✗ άλλαξε", am_UNKNOWN: "? δεν επιβεβαιώθηκε (χρειάζεται νέα αρχική κατάσταση με Corali TV 1.28)",
  ha_PRESENT: "✓ παρών", ha_MISSING: "✗ ΛΕΙΠΕΙ", ha_UNKNOWN: "? άγνωστο",
  m_ACCOUNT_REMOVAL_UNSUPPORTED: "αυτόματη αφαίρεση λογαριασμού Google: UNSUPPORTED", m_PROFILE_REMOVAL_DISABLED: "αφαίρεση προφίλ: κλειστή για το δωμάτιο",
  m_PRIVACY_CLEANUP_NOT_VERIFIED: "η δυνατότητα «privacy_cleanup» δεν έχει επιβεβαιωθεί για αυτό το μοντέλο / firmware (χρειάζεται εγκεκριμένη φυσική δοκιμή) — η TV δεν εκτέλεσε τίποτα",
  p_AMBIENT_CHANGED: "η Ambient Mode (Google Photos) άλλαξε από την αρχική κατάσταση", p_AMBIENT_UNKNOWN: "η Ambient Mode δεν επιβεβαιώθηκε — αποθηκεύστε νέα αρχική κατάσταση (Corali TV 1.28)",
  p_PROFILE_REMOVAL_FAILED: "η αφαίρεση προφίλ επισκέπτη απέτυχε", p_PROFILE_REMOVAL_PARTIAL: "η αφαίρεση προφίλ επισκέπτη έγινε μερικώς", p_PROFILE_REMOVAL_UNREADABLE: "τα προφίλ δεν διαβάστηκαν", p_PROFILE_REMOVAL_UNPROVEN: "προφίλ που δεν αποδείχθηκε ότι δημιουργήθηκε μέσα στη διαμονή — κρατήθηκε, ελέγξτε το", p_PROFILE_REMOVAL_UNKNOWN: "άγνωστο αποτέλεσμα αφαίρεσης προφίλ",
  m_AMBIENT_NOT_CHECKED: "το Ambient Mode δεν επιβεβαιώθηκε (χρειάζεται Corali TV 1.28 και νέα αρχική κατάσταση)",
  acc_title: "Λογαριασμοί της TV (μητρώο)", acc_HOTEL: "ξενοδοχείου — δεν αφαιρείται ποτέ", acc_GUEST: "επισκέπτη — αφαιρείται στο check-out", acc_UNKNOWN: "άγνωστος — προστατεύεται, αποφασίστε",
  pi_title: "Λογαριασμοί Google του ξενοδοχείου — δεν αφαιρούνται ποτέ από καμία TV",
  pi_help: "Γράψτε τη διεύθυνση ενός λογαριασμού του ξενοδοχείου (π.χ. του YouTube της ρεσεψιόν). Η διεύθυνση δεν αποθηκεύεται· κρατιέται μόνο ένα κρυπτογραφικό αποτύπωμα. Οι λογαριασμοί της αρχικής κατάστασης κάθε TV προστίθενται μόνοι τους.",
  pi_email: "Διεύθυνση λογαριασμού", pi_label: "Σημείωση (π.χ. Ρεσεψιόν)", pi_add: "Προστασία", pi_remove: "Αφαίρεση προστασίας", pi_staff: "από το προσωπικό", pi_baseline: "από αρχική κατάσταση TV", pi_none: "Κανένας δηλωμένος λογαριασμός.",
  pi_remove_confirm: "Να αφαιρεθεί η προστασία; Αν ο λογαριασμός είναι του ξενοδοχείου, θα προστατεύεται μόνο αν είναι στην αρχική κατάσταση της TV.",
  acc_hotel: "Είναι του ξενοδοχείου", acc_guest: "Είναι του επισκέπτη", acc_guest_confirm: "Ο λογαριασμός {t} θα ΑΦΑΙΡΕΘΕΙ στο επόμενο check-out. Είστε σίγουροι ότι ΔΕΝ είναι του ξενοδοχείου;",
  ra_label: "αφαίρεση λογαριασμών Google επισκέπτη (δοκιμαστικό)", ra_confirm: "Στο check-out η TV του δωματίου {r} θα ΑΦΑΙΡΕΙ έναν-έναν τους λογαριασμούς Google του επισκέπτη (ποτέ τον λογαριασμό του ξενοδοχείου) και θα το επιβεβαιώνει. Χρειάζεται το εργαλείο καθαρισμού στην TV. Μόνο για εγκεκριμένη δοκιμή με δοκιμαστικούς λογαριασμούς. Συνέχεια;",
  rp_label: "αφαίρεση προφίλ επισκέπτη", needs128: "χρειάζεται Corali TV 1.28", rp_confirm: "Στο check-out η TV του δωματίου {r} θα ΑΦΑΙΡΕΙ τα προφίλ Android που δημιουργήθηκαν μετά την αρχική κατάσταση (ποτέ τον κάτοχο ή προφίλ της αρχικής κατάστασης) και θα το επιβεβαιώνει. Μόνο για εγκεκριμένη δοκιμή. Συνέχεια;", s_RUNNING: "▶ εκτελείται", s_CLEARED_LOCAL_NEEDS_REVIEW: "✓ καθαρίστηκε τοπικά — χρειάζεται έλεγχος", s_PARTIAL: "◐ μερικώς", s_FAILED: "✗ απέτυχε", s_BLOCKED_NEW_GUEST: "⛔ σταμάτησε: νέος επισκέπτης", s_BLOCKED_UNREGISTERED: "⛔ σταμάτησε: η TV/κράτηση άλλαξε", s_BLOCKED_SECURITY: "⛔ σταμάτησε: λάθος συσκευή", s_UNVERIFIED: "? χωρίς επιβεβαίωση", s_DRY_RUN: "δοκιμαστικά (καμία διαγραφή)", s_STAFF_CHECK: "✓ ελέγχθηκε χειροκίνητα (χωρίς αυτόματη εκκαθάριση)",
  uncovered: "Αναχωρήσεις χωρίς εκκαθάριση της TV", uncoveredHelp: "Τελευταία αναχώρηση δωματίων με ενεργή TV για την οποία δεν έγινε αυτόματη εκκαθάριση (π.χ. ο καθαρισμός ενεργοποιήθηκε αργότερα). Ελέγξτε την TV (λογαριασμοί YouTube / Netflix κ.λπ.) και πατήστε «Ελέγχθηκε».",
  a_CLEARED_LOCAL: "καθαρίστηκε", a_NOT_INSTALLED: "δεν υπάρχει", a_FAILED: "απέτυχε", a_BLOCKED_SECURITY: "μπλοκαρίστηκε", a_DRY_RUN: "δοκιμαστικά",
  u_APPROVED: "εγκρίθηκε", u_RUNNING: "εκτελείται", u_REMOVED: "αφαιρέθηκε", u_NOT_INSTALLED: "δεν υπάρχει πια", u_FAILED: "απέτυχε", u_BLOCKED_NEW_GUEST: "σταμάτησε: νέος επισκέπτης", u_BLOCKED_SECURITY: "σταμάτησε: λάθος συσκευή", u_BLOCKED_PROTECTED: "προστατευμένη — δεν αφαιρείται",
  c_volume: "Ένταση / σίγαση", c_powerOn: "Άναμμα από PMS (Power ON)", c_menuLock: "Κλείδωμα μενού", c_channelScanLock: "Κλείδωμα αναζήτησης καναλιών", c_checkoutClearAppData: "Καθαρισμός εφαρμογών στο check-out", c_removeGuestApps: "Αφαίρεση εφαρμογών επισκεπτών", c_hotelGoogleAccountProtected: "Προστασία λογαριασμού Google ξενοδοχείου",
};
const APP: Record<string, string> = { "com.google.android.youtube.tv": "YouTube", "com.netflix.ninja": "Netflix", "com.amazon.amazonvideo.livingroom": "Prime Video", "com.disney.disneyplus": "Disney+", "com.google.android.youtube.tvmusic": "YouTube Music" };

export function PrivacyManager({ lang, canAdmin, canReview, roomId }: { lang: string; canAdmin: boolean; canReview: boolean; roomId?: number }) {
  const T = EL;
  const tx = (k: string) => T[k] ?? k;
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAllJobs, setShowAllJobs] = useState(false);
  const [msg, setMsg] = useState("");
  const [step, setStep] = useState({ password: "", code: "" });
  const [now, setNow] = useState(() => Date.now());
  const load = useCallback(async () => {
    try { const d = await (await fetch("/api/pms/tv-privacy", { cache: "no-store" })).json(); if (d.ok) { setData(d); setNow(Date.now()); } } catch { /* next tick */ }
  }, []);
  useEffect(() => {
    queueMicrotask(() => { void load(); });
    const id = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(id);
  }, [load]);
  async function post(body: unknown) {
    setBusy(true); setMsg("");
    // owner-verified actions carry the step-up (never stored by the page after the call, never in the audit log)
    const sensitive = needsOwner2fa(String((body as { action?: string }).action ?? ""));
    try {
      const d = await (await fetch("/api/pms/tv-privacy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sensitive ? { ...(body as object), stepUp: step } : body) })).json().catch(() => ({}));
      if (d.ok) setData(d); else setMsg(`${T.failed}${d.error ? ` ${T[`e_${d.error}`] ?? `(${d.error})`}` : ""}`);
    } finally { setBusy(false); if (sensitive) setStep({ password: "", code: "" }); }
  }
  const ownerStep = canAdmin ? (
    <p className="inline"><small>{T.o2fa}</small>{" "}
      <input type="password" autoComplete="current-password" value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} placeholder={T.o2faPw} aria-label={T.o2faPw} />
      <input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} placeholder={T.o2faCode} aria-label={T.o2faCode} />
    </p>) : null;
  if (!data) return null;
  const at = (ms: number | null) => (ms ? new Date(ms).toLocaleString(lang === "en" ? "en-GB" : "el-GR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : "—");
  const gwOnline = data.gateway && now - data.gateway.lastSeenAt < 120_000;
  // v162: a TV that clears itself — «pending» until every step is proven; what is missing, and what staff must do.
  const agentStatus = (j: PrivacyJob) => {
    const c = j.checks as { pending?: string[]; cache?: boolean; accounts?: number | null; profiles?: number | null; profilesRemoved?: number; bluetooth?: number | null; welcome?: boolean };
    if (j.status === "READY" && autoReady(j)) return <><span className="credit">{T.readyTitle}</span>{j.ready_at_ms ? <small className="muted"> · {at(j.ready_at_ms)}</small> : null}{details(j)}</>;
    // owner 15/12/2026: a check-out the staff already checked is finished — not «pending» in red; the TV's report stays one
    // click away (review LOW-2: by the same rule as everywhere else, so a re-run in progress is not shown as finished)
    if (staffSettled(j)) return <><span className="credit">{T.settledTitle}</span><details><summary><small className="muted">{T.settledDetails}</small></summary>{details(j)}</details></>;
    if (j.status.startsWith("BLOCKED")) return <span className="debit">{tx(`s_${j.status}`)}</span>;
    return (
      <>
        <span className="debit">⏳ {T.pendingTitle}</span><br />
        <small className="muted">{tx(`a_${j.status}`)}{j.next_retry_ms && j.status !== "RUNNING" ? ` · ${T.nextTry} ${at(j.next_retry_ms)}` : ""}{j.attempt_count ? ` · ${j.attempt_count}×` : ""}</small>
        {j.error_code === "CLEANUP_TRIAL" && <div><small>• {tx("p_CLEANUP_TRIAL")}</small></div>}
        {(c.pending ?? []).map((p) => <div key={p}><small className="debit">• {tx(`p_${p}`)}</small></div>)}
        {c.accounts !== undefined && <div><small className="muted">{T.st_cache}: {c.cache ? "✓" : "✗"} · {T.st_accounts}: {c.accounts ?? "?"} · {T.st_profiles}: {c.profiles ?? "?"}{c.profilesRemoved ? ` (${T.st_removed} ${c.profilesRemoved})` : ""} · {T.st_bt}: {c.bluetooth ?? "?"} · {T.st_welcome}: {c.welcome ? "✓" : "✗"}</small></div>}
        {details(j)}
      </>
    );
  };

  // 1.28 (owner directive 3/12/2026): one honest state + what exactly is missing, profiles / accounts / hotel account / Ambient Mode
  const details = (j: PrivacyJob) => {
    if (j.executor !== "tv_agent") return null;
    const c = j.checks as { profiles?: number | null; profilesDetected?: number | null; profilesRemoved?: number; profileRemoval?: string | null; profileError?: string | null; accounts?: number | null; accountRemoval?: string | null; accountsDetected?: number | null; accountsRemoved?: number; accountError?: string | null; apps?: { package: string; status: string }[]; protected?: { hotelAccount?: string; ambient?: string } };
    const cs = cleanupState(j) as { state: string; missing: string[] };
    const ok = cs.state === "VERIFIED_CLEAN";
    return (
      <div className="privacyDetails">
        <div><small className={ok ? "credit" : "debit"}><b>{tx(`cs_${cs.state}`)}</b></small></div>
        {cs.missing.length > 0 && <div><small className="muted">{T.d_missing}:</small>{cs.missing.map((m) => <div key={m}><small className="debit">• {T[`m_${m}`] ?? T[`p_${m}`] ?? m}</small></div>)}</div>}
        {c.profiles !== undefined && <div><small>{T.d_profiles}: {c.profilesDetected ?? "?"} {T.d_detected} · {c.profilesRemoved ?? 0} {T.st_removed} · {c.profiles ?? "?"} {T.d_left}{c.profileRemoval ? ` — ${tx(`pr_${c.profileRemoval}`)}` : ""}{c.profileError ? ` (${c.profileError})` : ""}</small></div>}
        {c.accounts !== undefined && <div><small>{T.d_accounts}: {c.accountsDetected !== undefined && c.accountsDetected !== null ? `${c.accountsDetected} ${T.d_detected} · ${c.accountsRemoved ?? 0} ${T.st_removed} · ` : ""}{c.accounts ?? "?"}{c.accountsDetected !== undefined && c.accountsDetected !== null ? ` ${T.d_left}` : ""}{c.accountError ? ` (${/LANGUAGE_NOT_PACKED/.test(c.accountError) ? "η γλώσσα της TV δεν υποστηρίζεται — μόνο ελληνικά ή αγγλικά· ο λογαριασμός έμεινε, χρειάζεται έλεγχος προσωπικού" : c.accountError})` : ""}{c.accountRemoval && c.accountRemoval !== "NONE" ? ` — ${tx(`ar_${c.accountRemoval}`)}` : ""}</small></div>}
        {c.protected?.hotelAccount && <div><small>{T.d_hotel}: {tx(`ha_${c.protected.hotelAccount}`)}</small></div>}
        {c.protected && <div><small>{T.d_ambient}: {tx(`am_${c.protected.ambient ?? "UNKNOWN"}`)}</small></div>}
        {Array.isArray(c.apps) && c.apps.length > 0 && <div><small>{T.d_apps}: {c.apps.map((a) => `${APP[a.package] ?? a.package} ${tx(`a_${a.status}`)}`).join(" · ")}</small></div>}
        <div><small className="muted">{T.d_last}: {at(j.ready_at_ms ?? j.finished_at_ms ?? j.created_at_ms)}</small></div>
      </div>
    );
  };
  const allJobs = roomId ? data.jobs.filter((j) => j.room_id === roomId) : data.jobs;
  // owner 15/12/2026: the 5 newest check-outs; the rest (kept as the record) one click away
  // (review MED-4: a check-out still needing action is never hidden, however old)
  const jobs = showAllJobs ? allJobs : allJobs.filter((j, i) => i < 5 || !settled(j));
  // certification gates: the hotel's EXPLICIT PROTECTED IDENTITIES (override every classification, on every TV)
  const protectedTable = (
    <div style={{ marginTop: 8 }}>
      <b>{T.pi_title}</b><br /><small className="muted">{T.pi_help}</small>
      {(data.protectedIds ?? []).length === 0 ? <p className="muted">{T.pi_none}</p> : (data.protectedIds ?? []).map((p) => (
        <div key={p.ident}><small>• {p.label || "—"} · #{p.ident.slice(0, 8)} · {p.source === "staff" ? T.pi_staff : T.pi_baseline} · {at(p.created_at)}</small>
          {canAdmin && <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.pi_remove_confirm)) void post({ action: "unprotectIdentity", ident: p.ident }); }}>{T.pi_remove}</button>}
        </div>))}
      {canAdmin && <form className="inline" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void post({ action: "protectIdentity", email: String(f.get("email") ?? ""), label: String(f.get("label") ?? "") || undefined }); e.currentTarget.reset(); }}>
        <input name="email" type="email" required autoComplete="off" placeholder={T.pi_email} aria-label={T.pi_email} />
        <input name="label" maxLength={40} placeholder={T.pi_label} aria-label={T.pi_label} />
        <button type="submit" disabled={busy}>{T.pi_add}</button>
      </form>}
    </div>
  );
  const roomsTable = (
      <div className="tableWrap"><table>
        <thead><tr><th>{T.room}</th><th>{T.executor}</th><th>{T.status}</th></tr></thead>
        <tbody>{(roomId ? data.rooms.filter((x) => x.room_id === roomId) : data.rooms).map((r) => {
          const last = data.jobs.find((j) => j.room_id === r.room_id);
          // a «ready» from an older install / binding (baseline no longer valid) is history, not today's state
          const idr = data.identity?.screens.find((x) => x.roomId === r.room_id);
          // only a FINISHED automatic result of the TV is history; a staff check or a job running now keeps its own state
          const finished = Boolean(last && (last.ready_at_ms || last.finished_at_ms));
          const stale = Boolean(last && finished && r.executor === "tv_agent" && last.executor === "tv_agent" && !last.staff_checked_at_ms && (!r.baseline_at || (idr && !idr.baselineValid)));
          const ready = last && proven(last) && !stale;
          const pendingNow = last && last.executor === "tv_agent" && !ready && !stale;
          return (
            <tr key={r.room_id}>
              <td><label className="inline"><input type="checkbox" checked={r.enabled} disabled={!canAdmin || busy} onChange={(e) => void post({ action: "room", roomId: r.room_id, enabled: e.target.checked })} /> <b>{r.room_code}</b></label></td>
              <td><select value={r.executor} disabled={!canAdmin || busy} onChange={(e) => void post({ action: "room", roomId: r.room_id, enabled: r.enabled, executor: e.target.value })}>
                <option value="gateway">{T.ex_gateway}</option><option value="tv_agent">{T.ex_tv_agent}</option></select>
                {r.executor === "tv_agent" && (() => { const idr = data.identity?.screens.find((x) => x.roomId === r.room_id); const valid = r.baseline_at && (!idr || idr.baselineValid); return <><br /><small className={valid ? "muted" : "debit"}>{!r.baseline_at ? T.noBaseline : valid ? `✓ ${at(r.baseline_at)}` : `${at(r.baseline_at)} · ${T.idOutdated}`}</small></>; })()}
                {r.executor === "tv_agent" && <>
                  {/* 1.28: removal of the guest's classified profiles — off by default, only for an approved pilot */}
                  <br /><label className="inline"><input type="checkbox" checked={Boolean(r.remove_profiles)} disabled={!canAdmin || busy}
                    onChange={(e) => { if (e.target.checked && !window.confirm(T.rp_confirm.replace("{r}", r.room_code))) return; void post({ action: "removeProfiles", roomId: r.room_id, enabled: e.target.checked }); }} /> <small>{T.rp_label}{r.app_version !== null && r.app_version < 29 ? ` (${T.needs128})` : ""}</small></label>
                  {/* v207: removal of guest Google accounts through the signed cleanup component — off by default, development / approved pilot only */}
                  <br /><label className="inline"><input type="checkbox" checked={Boolean(r.remove_accounts)} disabled={!canAdmin || busy}
                    onChange={(e) => { if (e.target.checked && !window.confirm(T.ra_confirm.replace("{r}", r.room_code))) return; void post({ action: "removeAccounts", roomId: r.room_id, enabled: e.target.checked }); }} /> <small>{T.ra_label}</small></label>
                  {(r.accounts ?? []).length > 0 && <div><small className="muted">{T.acc_title}:</small>{(r.accounts ?? []).map((a) => (
                    <div key={a.tag}><small>• #{a.tag.slice(0, 6)} — {T[`acc_${a.cls}`] ?? a.cls} · {new Date(a.first_seen).toLocaleString("el-GR")}</small>
                      {canAdmin && a.cls !== "HOTEL" && <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "classifyAccount", roomId: r.room_id, tag: a.tag, cls: "HOTEL" })}>{T.acc_hotel}</button>}
                      {canAdmin && a.cls === "UNKNOWN" && <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.acc_guest_confirm.replace("{t}", "#" + a.tag.slice(0, 6)))) void post({ action: "classifyAccount", roomId: r.room_id, tag: a.tag, cls: "GUEST" }); }}>{T.acc_guest}</button>}
                    </div>))}</div>}
                  {(r.app_version === null || r.app_version < 14) && <small className="debit"> · {T.oldApp}</small>}
                  {data.identity && !data.identity.screens.find((x) => x.roomId === r.room_id)?.installShort && <><br /><small className="debit">{T.notEnrolled}</small></>}</>}</td>
              <td>{last && stale ? <small className="debit">{T.staleResult.replace("{d}", at(last.ready_at_ms ?? last.finished_at_ms ?? 0))}</small> : !last ? T.none : ready ? <span className="credit">{autoReady(last) ? T.readyTitle : T.staffChecked}</span> : pendingNow ? <span className="debit">{T.pendingTitle}</span> : <small className="muted">{tx(`s_${last.status}`)}</small>}</td>
            </tr>
          );
        })}</tbody>
      </table></div>
  );
  const jobsTable = (<>
      {!jobs.length ? <p className="muted">{T.noJobs}</p> : (
        <div className="tableWrap"><table>
          <thead><tr><th>{T.room}</th><th>{T.booking}</th><th>{T.checkout}</th><th>{T.status}</th><th>{T.apps}</th><th>{T.guestApps}</th><th>{T.review}</th></tr></thead>
          <tbody>{jobs.map((j) => (
            <tr key={j.id}>
              <td><b>{j.room_code}</b></td>
              <td>{j.booking_ref}</td>
              <td>{at(j.checkout_at_ms)}</td>
              <td>{j.executor === "tv_agent" ? agentStatus(j) : <span className={j.status === "CLEARED_LOCAL_NEEDS_REVIEW" ? "credit" : ["FAILED", "PARTIAL", "UNVERIFIED"].includes(j.status) || j.status.startsWith("BLOCKED") ? "debit" : ""}>{tx(`s_${j.status}`)}</span>}
                {j.executor !== "tv_agent" && j.attempt_count > 0 && <small className="muted"> · {j.attempt_count}×</small>}{j.finished_at_ms ? <small className="muted"> · {at(j.finished_at_ms)}</small> : null}
                {j.executor !== "tv_agent" && j.error_code && !["CLEARED_LOCAL_NEEDS_REVIEW", "ACCOUNT_REVIEW_REQUIRED"].includes(j.error_code) && <><br /><small className="muted">{j.error_code}</small></>}
                {canAdmin && ["FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_SECURITY"].includes(j.status) && <><br /><button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "retry", jobId: j.id })}>{T.retry}</button></>}
                {canAdmin && j.executor === "tv_agent" && ["RETRY_PENDING", "NEEDS_STAFF"].includes(j.status) && <><br /><button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "retry", jobId: j.id })}>{T.recheck}</button></>}</td>
              <td>{j.package_results.length ? <small>{j.package_results.map((r) => `${APP[r.package] ?? r.package}: ${tx(`a_${r.status}`)}`).join(" · ")}</small> : T.none}</td>
              <td>{!j.added_packages.length && !j.uninstalls.length ? T.none : <ul className="plainList">{j.added_packages.map((p) => {
                const u = j.uninstalls.find((x) => x.package === p);
                // Corali TV 1.32: removed by the TV itself at check-out — nothing left for staff
                const auto = ((j.checks as { guestApps?: { package: string; status: string }[] }).guestApps ?? []).find((g) => g.package === p);
                if (!u && auto?.status === "REMOVED") return <li key={p}><code>{p}</code> <small className="credit">{T.autoRemoved}</small></li>;
                return <li key={p}><code>{p}</code> {u ? <small className={u.status === "REMOVED" ? "credit" : u.status.startsWith("BLOCKED") || u.status === "FAILED" ? "debit" : ""}>{tx(`u_${u.status}`)}{u.error_code ? ` · ${u.error_code}` : ""}</small> : canAdmin && <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.removeConfirm.replace("{p}", p).replace("{r}", j.room_code))) void post({ action: "approve_uninstall", jobId: j.id, package: p }); }}>{T.remove}</button>}</li>;
              })}</ul>}</td>
              {/* owner 16/12/2026: a check-out the TV proved clean (VERIFIED CLEAN) asks nothing of staff — no «Ελέγχθηκε» button */}
              <td>{j.staff_checked_at_ms ? <small className="credit">✓ {at(j.staff_checked_at_ms)}{j.staff_checked_by ? ` · ${j.staff_checked_by}` : ""}</small>
                : canReview && !autoReady(j) && ["CLEARED_LOCAL_NEEDS_REVIEW", "FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_NEW_GUEST", "BLOCKED_UNREGISTERED", "BLOCKED_SECURITY", "READY", "QUEUED", "RETRY_PENDING", "NEEDS_STAFF"].includes(j.status) ? <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "review", jobId: j.id })}>{T.markReviewed}</button> : T.none}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {allJobs.length > jobs.length || showAllJobs ? <button type="button" className="secondaryButton" onClick={() => setShowAllJobs((v) => !v)}>{showAllJobs ? T.lessHistory : T.moreHistory.replace("{n}", String(allJobs.length - jobs.length))}</button> : null}
  </>);
  // owner 2/12/2026: inside a room's own TV screen — this room's check-out cleanup setting and its history
  if (roomId) return <div>{ownerStep}{roomsTable}<div style={{ marginTop: 8 }}><b>{T.history}</b></div>{jobsTable}{msg && <p className="notice" role="status">{msg}</p>}</div>;

  return (
    <Fold card title={T.title} anchor="tv-privacy">
      <small>{T.help}</small>
      <small> {T.help2}</small>
      {!data.bridgeConfigured && data.rooms.some((r) => r.enabled && r.executor === "gateway") && <p className="notice">{T.notConfigured}</p>}
      {data.rooms.some((r) => r.executor === "gateway" && r.enabled) && <p><b>{T.gateway}:</b> {!data.gateway ? <span className="debit">{T.gwNever}</span> : gwOnline ? <span className="credit">● {T.gwOnline}</span> : <span className="debit">{T.gwOffline} {at(data.gateway.lastSeenAt)}</span>}
        {data.gateway?.dryRun !== null && data.gateway?.dryRun !== undefined && <small className="muted"> · {data.gateway.dryRun ? T.dry : T.live}</small>}</p>}

      <Fold title={T.rooms} anchor="tv-privacy-rooms" count={data.rooms.filter((r) => r.enabled).length}>
      <small className="muted">{T.roomsHelp}</small>
      {canAdmin && data.rooms.length > 0 && <div className="tvAdminChecks">
        <b>{T.allRooms} ({data.rooms.length}):</b>
        {([[T.allOn, { enabled: true }], [T.allOff, { enabled: false }], [T.allTv, { executor: "tv_agent" }], [T.allGw, { executor: "gateway" }]] as const).map(([label, patch]) => (
          <button key={label} type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.bulkConfirm.replace("{a}", label).replace("{n}", String(data.rooms.length)))) void post({ action: "rooms", roomIds: data.rooms.map((r) => r.room_id), ...patch }); }}>{label}</button>
        ))}
      </div>}
      {ownerStep}
      {roomsTable}
      {protectedTable}
      </Fold>

      {data.identity && <Fold title={T.idTitle} anchor="tv-identity" count={data.identity.screens.filter((x) => x.mismatchAt).length || undefined}>
        <small className="muted">{T.idHelp}</small>
        <div className="tableWrap"><table>
          <thead><tr><th>{T.room}</th><th>{T.idInstall}</th><th>{T.idBinding}</th><th>{T.idBaseline}</th><th>{T.status}</th></tr></thead>
          <tbody>{data.identity.screens.map((x) => (
            <tr key={x.screenId}>
              <td><b>{x.roomCode}</b></td>
              <td>{x.installShort ? <code>{x.installShort}…</code> : <small className="muted">{T.idNone}</small>}{x.appVersion !== null && <small className="muted"> · v{x.appVersion}</small>}
                {!x.installShort && x.bindingVersion === 0 && x.legacy && <div className="tvLegacyPair">
                  {x.legacy.pairedAt ? <small className="credit">{T.lpPaired.replace("{t}", at(x.legacy.pairedAt)).replace("{u}", x.legacy.pairedBy ?? "—")}{x.legacy.seenAt ? ` · ${T.idSeen} ${at(x.legacy.seenAt)}` : ""}</small>
                    : <small className="debit">{T.lpNotPaired}</small>}
                  {x.legacy.pending.length > 0 && <><br /><small className="muted">{T.lpPending.replace("{n}", String(x.legacy.pending.length))}: {x.legacy.pending.slice(0, 3).map((p) => `${at(p.seenAt)} · ${p.ip || "?"} · ${p.userAgent.match(/CoraliTV\/[0-9.]+/)?.[0] ?? T.lpBrowser}`).join(" | ")}</small></>}
                  {canAdmin && <form className="inline" onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; const code = String(new FormData(f).get("code") ?? "").replace(/\s/g, ""); if (/^[0-9]{6}$/.test(code)) void post({ action: "pair_legacy", screenId: x.screenId, code }).then(() => f.reset()); else setMsg(T.lpBadCode); }}>
                    <br /><input name="code" inputMode="numeric" autoComplete="off" maxLength={7} placeholder={T.lpCode} aria-label={T.lpCode} style={{ width: "8em" }} disabled={busy} />{" "}
                    <button type="submit" className="secondaryButton" disabled={busy}>{x.legacy.pairedAt ? T.lpRepair : T.lpPair}</button>
                    {x.legacy.pairedAt && <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.lpUnpairConfirm.replace("{r}", x.roomCode))) void post({ action: "unpair_legacy", screenId: x.screenId }); }}>{T.lpUnpair}</button></>}
                  </form>}
                </div>}</td>
              <td>{x.installShort ? <>{x.bindingVersion}{x.boundAt ? <small className="muted"> · {at(x.boundAt)}</small> : null}
                {canAdmin && (x.installShort?.startsWith("tv2:") ? <><br /><a href="#tv-devices"><small>Corali TV 1.22 → «Τηλεοράσεις»</small></a></> : <><br /><button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.idReleaseConfirm.replace("{r}", x.roomCode))) void post({ action: "release_binding", screenId: x.screenId }); }}>{T.idRelease}</button></>)}</> : T.none}</td>
              <td>{!x.installShort ? T.none : x.baselineValid ? <small className="credit">{T.idValid}</small> : <small className="debit">{T.idOutdated}</small>}</td>
              <td>{x.mismatchAt ? <><span className="debit">{T.idMismatch}</span><br /><small className="muted">{x.mismatchCode} · {at(x.mismatchAt)}{x.mismatchCount > 1 ? ` · ${x.mismatchCount}×` : ""}</small>
                {canReview && <><br /><button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "ack_identity", screenId: x.screenId })}>{T.idAck}</button></>}</> : T.none}</td>
            </tr>
          ))}</tbody>
        </table></div>
        {data.identity.installations.length > 0 && <Fold title={T.idPending} count={data.identity.installations.filter((i) => i.status === "PENDING" || i.requestedRoom).length || undefined}>
          <small className="muted">{T.idTvHint}</small>
          <div className="tableWrap"><table>
            <thead><tr><th>{T.room}</th><th>{T.idInstall}</th><th>{T.status}</th><th>{T.idSeen}</th><th></th></tr></thead>
            <tbody>{data.identity.installations.map((i) => (
              <tr key={i.id}>
                <td><b>{i.roomCode}</b></td>
                <td><code>{i.installShort}…</code>{i.appVersion !== null && <small className="muted"> · v{i.appVersion}</small>}</td>
                <td><small className={i.status === "APPROVED" ? "credit" : i.status === "PENDING" ? "debit" : "muted"}>{tx(`i_${i.status}`)}</small>{i.requestedRoom && <small className="debit"> · {T.idMove} {i.requestedRoom}</small>}{i.code && <small className="muted"> · {i.code}</small>}{i.decidedBy && <small className="muted"> · {i.decidedBy}</small>}</td>
                <td><small>{at(i.lastSeenAt)}</small></td>
                <td>{canAdmin && (i.status === "PENDING" || i.requestedRoom) && <>
                  <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.idApproveConfirm.replace("{i}", i.installShort).replace("{r}", i.requestedRoom ?? i.roomCode))) void post({ action: "approve_install", installationId: i.id }); }}>{T.idApprove}</button>{" "}
                  <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "reject_install", installationId: i.id })}>{T.idReject}</button></>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Fold>}
      </Fold>}

      {(data.uncovered?.length ?? 0) > 0 && <Fold title={T.uncovered} anchor="tv-uncovered" count={data.uncovered!.length}>
        <p className="muted">{T.uncoveredHelp}</p>
        <div className="tableWrap"><table>
          <thead><tr><th>{T.room}</th><th>{T.booking}</th><th>{T.checkout}</th><th>{T.review}</th></tr></thead>
          <tbody>{data.uncovered!.map((d) => (
            <tr key={`${d.booking_id}:${d.room_id}`}><td><b>{d.room_code}</b></td><td>{d.booking_ref}</td><td>{at(d.checkout_at_ms)}</td>
              <td>{canReview ? <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "review_departure", bookingId: d.booking_id, roomId: d.room_id })}>{T.markReviewed}</button> : T.none}</td></tr>
          ))}</tbody>
        </table></div>
      </Fold>}

      <Fold title={T.history} anchor="tv-privacy-history" count={data.jobs.length}>
      {jobsTable}
      </Fold>

      <details>
        <summary><b>{T.caps}</b></summary>
        <ul className="plainList">{Object.entries(TV_CAPABILITIES).map(([k, v]) => <li key={k}><b>{tx(`c_${k}`)}:</b> <code>{v.status}</code> <small className="muted">{v.note}</small></li>)}</ul>
      </details>
      {msg && <p className="notice" role="status">{msg}</p>}
    </Fold>
  );
}

# 01 · Complete Commercial System Audit & Gap Matrix RG-01 – RG-10

**Έκδοση κώδικα:** `75f5950`. Για όλα τα εμπορικά αρχεία είναι ίδιος με το production v206 `1686d79`: το `git diff` στα εμπορικά αρχεία είναι κενό.
**Τύπος:** αξιολόγηση μόνο για ανάγνωση. Δεν άλλαξε κώδικας, βάση, παραγωγή ή συσκευή.

**Τεστ:** `npm test` στο `75f5950` έδωσε **733 τεστ: 732 pass, 0 fail, 1 skipped** (05/12/2026). Τα τεστ αυτά καλύπτουν κυρίως καθαρή λογική. Όπου μια λειτουργία δεν έχει τεστ ή έχει τεστ μόνο για το κείμενο του SQL, δεν χαρακτηρίζεται VERIFIED.

**Κλίμακα:**
- **VERIFIED:** υπάρχει τεστ που ασκεί τη συμπεριφορά (αναφέρεται το όνομά του).
- **PARTIAL:** υλοποιημένο εν μέρει.
- **DEFECTIVE:** υπάρχει κώδικας με συγκεκριμένο σφάλμα, που φαίνεται.
- **MISSING:** δεν υπάρχει.
- **UNKNOWN:** δεν μπορεί να επαληθευτεί από τον κώδικα (π.χ. ρυθμίσεις ή δεδομένα παραγωγής).

Τα κρίσιμα DEFECTIVE ελέγχθηκαν ξανά χειροκίνητα, ένα προς ένα, πάνω στον κώδικα (§12).

---

## 1. Συνοπτική εικόνα

| Τομέας | Συνολική κατάσταση | Κύριο εύρημα |
|---|---|---|
| RG-01 AI Commercial Manager | PARTIAL | Υπάρχει AI σύμβουλος μόνο για τμήματα (bar, εστιατόριο, spa). Κανένας συντονισμός, καμία εκτίμηση κόστους ή οφέλους, καμία μέτρηση αποτυχίας. |
| RG-02 Revenue Management | PARTIAL + 4 DEFECTIVE | **Τέσσερις μηχανές τιμών** που δεν συνεννοούνται. Χωρίς πρόβλεψη ζήτησης. Αυτόματη εγγραφή τιμών σε λειτουργία «auto» χωρίς audit. |
| RG-03 Social & Marketing | PARTIAL | Βλ. [P0-AUDIT-GAP-MATRIX](../social-manager/P0-AUDIT-GAP-MATRIX.md) και [IMPLEMENTATION-PLAN](../social-manager/IMPLEMENTATION-PLAN.md). Ενσωματώνονται αυτούσια. |
| RG-04 Direct Booking Booster | PARTIAL | Η έκπτωση απευθείας κράτησης και τα κουπόνια είναι VERIFIED. Η προέλευση των κρατήσεων χάνεται (UTM), και τα «direct» του site αναμειγνύονται με του προσωπικού. Δεν υπάρχει υπολογισμός εξοικονόμησης προμηθειών OTA. |
| RG-05 Booking Engine Conversion | PARTIAL + DEFECTIVE | **Ο επισκέπτης που πληρώνει επιστρέφει σε κενή φόρμα.** Ένα ακυρωμένο payment δεσμεύει το δωμάτιο για 31′. Δεν υπάρχει μέτρηση σταδίων (funnel). |
| RG-06 AI Sales Assistant | PARTIAL + DEFECTIVE | Υπάρχουν πέντε χωριστοί βοηθοί. Δεν υπάρχει leads, follow-up ή μέτρηση πωλήσεων. Το chat του site δέχεται τιμές από τον browser μέσα στο system prompt. |
| RG-07 Upselling | PARTIAL | Υπάρχουν upgrade, late checkout, transfers και τμήματα. Δεν καταγράφεται κόστος ανά υπηρεσία, άρα δεν βγαίνει καθαρό αποτέλεσμα. Δεν υπάρχουν early check-in ή πακέτα. |
| RG-08 Retention & CRM | PARTIAL + 3 DEFECTIVE | Δεν υπάρχει πίνακας επισκεπτών· η ταυτότητα στηρίζεται μόνο στο email. Το LTV περιλαμβάνει μελλοντικές κρατήσεις. Τα γενέθλια αγνοούν τις διαγραφές από λίστες. Δεν υπάρχουν loyalty, referral ή εργαλεία GDPR (εξαγωγή, διαγραφή). |
| RG-09 Partnerships | PARTIAL + 2 DEFECTIVE | Υπάρχει registry, κατάλογος, παραγγελίες και προμήθεια. Ο κατάλογος του συνεργάτη όμως **δημοσιεύεται χωρίς έγκριση του ξενοδοχείου**. Δεν υπάρχει εκκαθάριση ή ΦΠΑ/τιμολόγηση. |
| RG-10 Analytics & Attribution | DEFECTIVE / MISSING | **Τα «έσοδα δωματίων» περιλαμβάνουν F&B, extras και φόρο διαμονής** όταν έχει αγγιχτεί το folio. Δεν υπάρχει attribution, πειράματα, ad spend ή κόστος AI. |

**Συμπέρασμα:** το PMS έχει ήδη πολλά χρήσιμα εμπορικά δομικά στοιχεία, ποιοτικά και με τεστ. Τρία πράγματα όμως εμποδίζουν σήμερα ένα αξιόπιστο εμπορικό σύστημα:

1. **Λάθος ορισμοί εσόδων.** Ό,τι μετρηθεί πάνω τους θα είναι λάθος.
2. **Χαμένη προέλευση κρατήσεων.** Δεν μπορεί να αποδοθεί καμία κράτηση σε καμία ενέργεια.
3. **Παράλληλες μηχανές τιμών και βοηθοί.** Καθεμία έχει διαφορετικά δεδομένα και κανόνες.

Αυτά τα τρία προηγούνται κάθε νέας λειτουργίας: είναι η φάση C0 στο [04](04-COMMERCIAL-MASTER-PLAN-2027.md).

---

## 2. RG-01 · AI Sales & Revenue Growth Manager

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Καθημερινή εμπορική ανάλυση | PARTIAL (μόνο τμήματα, όχι δωμάτια) | `scripts/sales-advisor-worker.mjs:39-84,114-136`· μοντέλο `claude-opus-5-5` (`department-sales-core.mjs:10`) |
| Προγραμματισμός | **DEFECTIVE** | `advisorDue` εκτελείται μόνο όταν η ώρα είναι 09 **και** το λεπτό ακριβώς 20 (`sales-advisor-worker.mjs:139-142`). Αν χαθεί εκείνο το λεπτό του cron, εκείνη την ημέρα δεν γίνεται ανάλυση. |
| Συντονισμός agents | MISSING | Κανένας δεσμός ανάμεσα σε sales advisor, pricing-ai, pricing-suggestions, auto-pricing και pms-assistant. Το `action-center` δεν έχει εμπορικά στοιχεία. |
| Πρόταση με αιτιολόγηση και αβεβαιότητα | PARTIAL | `sales_suggestions.reasoning/confidence` (schema 2595-2620)· pricing-ai `reasoning/confidence` (`pricing-ai.ts:104-111`). **Πουθενά κόστος ή όφελος.** |
| Παρακολούθηση υλοποίησης | PARTIAL | apply → `guest_announcements`, `status='applied'` (`department-sales.ts:265-277`)· `pricing_suggestion_decisions` |
| Πραγματικά αποτελέσματα | PARTIAL | Μικτά έσοδα ανά ανακοίνωση (`department-sales.ts:235-236`), χωρίς baseline. Για τις τιμές κανένα. |
| Εντοπισμός αποτυχημένων στρατηγικών | MISSING | Τα προηγούμενα αποτελέσματα δεν επιστρέφουν στο prompt (`department-sales-core.mjs:383-396`) |
| Όρια ασφαλείας | VERIFIED | `normalizeAiSuggestions` (έκπτωση ≤ 40%, μόνο υπαρκτά είδη)· 6 εκτελέσεις AI ανά ώρα. Τεστ: department-sales «advisor AI answer is checked against the figures», «advisor run on the real schema…» |

- **API:** `/api/pms/sales-advisor`.
- **Πίνακες:** `sales_advisor_runs` 2585, `sales_suggestions` 2595.
- **Επαναχρησιμοποίηση:** το μοτίβο runs → suggestions → apply → attribution και η επικύρωση της απάντησης AI με αριθμούς.
- **Επικαλύψεις:** δεν υπάρχει κεντρικός μηχανισμός.
- **Προτεραιότητα:** υψηλή, αλλά **μετά** τη διόρθωση των ορισμών (RG-10) και την ενοποίηση των τιμών (RG-02). Ένας Commercial Manager πάνω σε λάθος αριθμούς παράγει λάθος συστάσεις.

## 3. RG-02 · Revenue Management & Dynamic Pricing

### 3.1 Μηχανές τιμών που επικαλύπτονται

| # | Μηχανή | Πού γράφει | Ποιος εγκρίνει |
|---|---|---|---|
| 1 | Auto-pricing (`scripts/auto-pricing-core.mjs`, `-worker.mjs`) | `rate_rules` μίας νύχτας, `source='auto'` | **Κανείς σε λειτουργία «auto»**: αυτόματα κάθε ώρα |
| 2 | Pricing suggestions (`lib/pricing-suggestions*.ts`) | `special_prices` | Manager· ο server ξαναϋπολογίζει την πρόταση (σωστό) |
| 3 | Pricing AI (`lib/pricing-ai*.ts`) | `rate_rules` «AI · …» | Manager· ο server **δεν** ξαναελέγχει την τιμή (βλ. D-02) |
| 4 | Βοηθός PMS `season_price` (`assistant-actions.ts:103-107`) | `rate_rules` | Χρήστης με `pricing.create` |

Οι τέσσερις χρησιμοποιούν με διαφορετικό τρόπο τη ζήτηση, το last-minute και το compset. **Οι κανόνες μίας νύχτας του auto-pricing υπερισχύουν** των εγκεκριμένων κανόνων AI και βοηθού (`seasonRuleFor`). Επιπλέον, τα `special_prices` δεν στέλνονται ποτέ στα OTA (`run-channel-sync.mjs:257-273`). Μια εγκεκριμένη πρόταση αλλάζει επομένως μόνο το site, ενώ οι κανόνες AI αλλάζουν και τα OTA.

### 3.2 Κάλυψη

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Πρόβλεψη πληρότητας / ζήτησης | **MISSING** | Μόνο σημερινό on-the-books |
| Pace / pickup / STLY | VERIFIED (μόνο για προβολή) | `revenue-analytics.ts:53-86`· τεστ «pace compares with the same time last year…». **Δεν τροφοδοτεί καμία μηχανή τιμών.** |
| Lead time (last-minute / early) | VERIFIED | `auto-pricing-core.mjs:60-61`, `pricing-suggestions.ts:12-19`· τεστ auto-pricing, ai-suggestions |
| Εποχικότητα / ιστορικό | PARTIAL | Μόνο το pricing AI βλέπει την πληρότητα πριν από 364 ημέρες |
| Ανταγωνιστές | PARTIAL / UNKNOWN | Χειροκίνητα ή από ρυθμιζόμενο HTTPS API (`rate-shopper-core.mjs:2`: «δεν γίνεται scraping»)· μία τιμή ανά ξενοδοχείο και ημέρα, **χωρίς τύπο δωματίου**. Ο πάροχος και η άδειά του: UNKNOWN. Η έρευνα μέσω web search του pricing AI είναι ενδεικτική, χωρίς επαλήθευση. |
| Τιμή ανά τύπο και ημερομηνία | VERIFIED | `seasonRuleFor`· τεστ season-rates ×5, channel-sync |
| Min / max | VERIFIED μόνο στο auto-pricing | `auto-pricing-core.mjs:69-72`· το pricing AI έχει μόνο ±35% (`ai-guards`)· ο βοηθός και το AI δεν έχουν απόλυτο κατώτατο όριο |
| Min stay / περιορισμοί | VERIFIED | `min-stay.ts`, `computeRestrictions`· τεστ min-stay ×4, channel-sync |
| ADR / RevPAR | **DEFECTIVE** | Βλ. RG-10: το `total_cents` είναι «μολυσμένο» |
| Net RevPAR / περιθώριο | PARTIAL / MISSING | `channelYield` (net ADR) VERIFIED· Net RevPAR και κόστος ανά δωμάτιο δεν υπάρχουν· καμία μηχανή δεν χρησιμοποιεί καθαρή απόδοση |
| Αποτελεσματικότητα προσφορών | MISSING | Μόνο `usage_count` |
| Κίνδυνος εκπτώσεων χωρίς πρόσθετη ζήτηση | MISSING | Εκπτώσεις −10/−12/−15% χωρίς έλεγχο ελαστικότητας ή uplift |
| Audit τιμών | **DEFECTIVE** | Οι εγγραφές του cron auto-pricing δεν καταγράφονται. Το `auto_price_days` σβήνεται σε κάθε εκτέλεση (`auto-pricing-worker.mjs:59-60`): **δεν μένει ιστορικό τιμών**. |

### 3.3 Σφάλματα

| ID | Σφάλμα | Τεκμήριο |
|---|---|---|
| D-02 | Το apply του pricing AI δέχεται οποιοδήποτε `priceCents` 10-5000 € από τον browser, χωρίς να το συγκρίνει με την πρόταση. Το όριο ±35% παρακάμπτεται. | `app/api/pms/pricing-ai/route.ts:6,28` |
| D-03 | Η «τρέχουσα τιμή» υπολογίζεται με SQL που αγνοεί ημέρες εβδομάδας, κανόνες ανά δωμάτιο και προτεραιότητα. Ένας κανόνας για ένα δωμάτιο (`room_type=null`) εφαρμόζεται σε όλους τους τύπους, άρα η βάση σύγκρισης και ο δείκτης compset βγαίνουν λάθος. | `pricing-ai.ts:131`, `pricing-suggestions-db.ts:299`, `reports/revenue/page.tsx:57` |
| D-04 | Οι κρατήσεις χωρίς δωμάτιο (OTA) δεν μετρούν στο pricing AI και στα suggestions, ενώ μετρούν στο auto-pricing. Οι τρεις μηχανές βλέπουν διαφορετική πληρότητα. | `pricing-ai.ts:134`, `pricing-suggestions-db.ts:290` vs `auto-pricing-worker.mjs:35` |
| D-05 | Ο διάμεσος των ανταγωνιστών υπολογίζεται ένας ανά ημερομηνία για όλους τους τύπους, οπότε οι σουίτες «τραβιούνται» προς τιμή standard δωματίου | `auto-pricing-worker.mjs:43-44` |

**Τεστ που λείπουν:** εγγραφές του `runAutoPricing`, οι διαδρομές apply, το SQL του `loadDays` / `openSuggestions`, το `run-rate-shopper`, το SQL των ADR/RevPAR.

## 4. RG-03 · AI Social Media & Marketing Manager

Ενσωματώνεται αυτούσιο:
- **Gap matrix** SM-01 έως SM-30: [P0-AUDIT-GAP-MATRIX](../social-manager/P0-AUDIT-GAP-MATRIX.md).
- **Σχέδιο** S0-S8 με τις 10 αποφάσεις του ιδιοκτήτη και τις απαιτήσεις A-F: [IMPLEMENTATION-PLAN](../social-manager/IMPLEMENTATION-PLAN.md).

Η συνεργασία με τους άλλους τομείς δεν υπάρχει σήμερα:
- οι αναρτήσεις και οι καμπάνιες δεν βλέπουν πληρότητα και τιμές (RG-02);
- οι σύνδεσμοι DM χάνουν το UTM (RG-04/10);
- οι απαντήσεις στα DM είναι κανόνες, ενώ το chat του site είναι LLM (RG-06).

Στο master plan οι φάσεις S0-S8 αντιστοιχίζονται ένα προς ένα σε φάσεις C (§6 του 04).

## 5. RG-04 · Direct Booking Booster

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Καταγραφή προέλευσης | **DEFECTIVE** | `bookings.channel` default `'direct'` (schema 124). Το site γράφει `'direct'` (`booking-fulfillment.ts:41-43`), αλλά και το προσωπικό επιλέγει «direct» (`reservations/route.ts:13`): δεν ξεχωρίζουν. Το `booking_sessions` δεν έχει `booking_id`. **Το UTM χάνεται**: το `booking-form.tsx:31` δεν το διαβάζει και το checkout δεν το αποθηκεύει. |
| Ποσοστό απευθείας κρατήσεων | PARTIAL | `channelYield` (`revenue-analytics.ts:106-119`) VERIFIED· δεν υπάρχει μερίδιο σε κρατήσεις ή νύχτες· το «direct» είναι μικτό |
| Κόστος ανά κανάλι | PARTIAL / DEFECTIVE | `channel_commissions` (1236)· προεπιλογές booking.com 15%, expedia 18%, airbnb 15%, direct 1.5%. Κανάλι χωρίς ρύθμιση μετρά **0%**. Η προμήθεια υπολογίζεται και επάνω σε extras και φόρο διαμονής. |
| Έκπτωση απευθείας κράτησης | VERIFIED | 5% στο `direct_web` (`direct-pricing.ts:3,111-121`)· τεστ direct-pricing |
| Κουπόνια | VERIFIED | `couponProblem`, `priceWithOffers`· τεστ direct-pricing ×4, offers |
| Σύνδεσμοι ημερομηνιών / δωματίων | PARTIAL | Ημερομηνίες, άτομα και γλώσσα ναι· **τύπος δωματίου, πρόγραμμα τιμής, κουπόνι και campaign όχι** |
| Προώθηση χαμηλής πληρότητας | PARTIAL | Last-minute / early offers και auto-pricing· δεν υπάρχει καμπάνια που ξεκινά από χαμηλή πληρότητα |
| Μετατροπή ερωτημάτων σε κρατήσεις | MISSING | Δεν υπάρχει σύνδεση `social_messages` → κράτηση |
| Προσφορές σε προηγούμενους πελάτες | PARTIAL | Καμπάνιες `minStays`· το preset «CORALI10» είναι κείμενο και δεν συνδέεται με κανένα κουπόνι (`campaign-core.mjs`) |
| Εξοικονόμηση προμηθειών OTA | MISSING | — |
| Rate parity / συμβατικοί όροι OTA | MISSING | Το site είναι εκ κατασκευής 5% κάτω από τα OTA, χωρίς μοντέλο συμβατικών όρων και χωρίς προειδοποίηση. Οι όροι των συμβάσεων με τα OTA είναι UNKNOWN. |

## 6. RG-05 · Booking Engine Conversion

Ροή: `app/book/page.tsx` → `booking-form.tsx` (client) → `GET /api/public/availability` → επιλογή δωματίου και πλάνου → στοιχεία, extras, κουπόνι → `POST /api/public/checkout` → Stripe Checkout → webhook → `fulfillBookingSession`.

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Διαθεσιμότητα και τιμή στον server | VERIFIED | Τεστ public-availability-runtime, -sql, public-rate-data |
| Διαφάνεια τελικής τιμής και όρων | PARTIAL / VERIFIED | Υποχρεωτικές χρεώσεις, φόρος διαμονής, «κερδίζετε», όροι ακύρωσης ανά πλάνο, υποχρεωτικό checkbox πολιτικής· τεστ payment-terms, climate-fee. **Καμία αναφορά σε ΦΠΑ.** Η χρέωση κάρτας (surcharge) θέλει νομικό έλεγχο (EU). |
| 6 γλώσσες | VERIFIED | Τεστ booking-i18n «…six languages» |
| **Επιστροφή μετά την πληρωμή** | **DEFECTIVE** | Το Stripe επιστρέφει σε `/book?payment=success\|cancelled` (`checkout/route.ts:39`), αλλά **κανένα αρχείο του `app/book` δεν διαβάζει την παράμετρο `payment`** (επαληθεύτηκε). Ο επισκέπτης που πλήρωσε βλέπει κενή φόρμα αναζήτησης. |
| Ακυρωμένη πληρωμή | **DEFECTIVE** | Το session κρατά το δωμάτιο 31′. Η διαθεσιμότητα και το checkout το εξαιρούν, οπότε ο ίδιος επισκέπτης δεν μπορεί να ξαναπροσπαθήσει. Το webhook αγνοεί `checkout.session.expired` και `async_payment_failed`. |
| Μηνύματα σφάλματος | DEFECTIVE | Μόνο το `COUPON_INVALID` έχει δικό του μήνυμα· το `ROOM_UNAVAILABLE` (409) εμφανίζεται ως γενικό «Checkout failed» |
| Πληρωμή OK, αλλά δωμάτιο μη διαθέσιμο | PARTIAL | 409 → το Stripe ξαναδοκιμάζει· καμία αυτόματη επιστροφή χρημάτων· το πιάνει μόνο το reconciliation |
| Rate limit στο checkout | **MISSING** | Δεν υπάρχει `allowAttempt` στο `checkout/route.ts` (επαληθεύτηκε). Κάθε κλήση δημιουργεί Stripe session ή Customer και κρατά διαθεσιμότητα 31′. |
| Εγκαταλελειμμένες κρατήσεις | MISSING | Οι `booking_recovery_runs` και `recovery_due_at` υπάρχουν στο schema, αλλά δεν τα χρησιμοποιεί κανένας κώδικας. Δεν υπάρχει νόμιμη βάση επικοινωνίας γι' αυτόν τον σκοπό. |
| Funnel / μετρήσεις ανά στάδιο | MISSING | Καταγράφεται μόνο το «πάτησε πληρωμή» (`booking_sessions`). Αναζητήσεις, επιλογές και φόρμες δεν καταγράφονται. |
| A/B tests | MISSING | — |
| Ταχύτητα | PARTIAL | Όλη η φόρμα είναι client component και φορτώνει και τις 6 γλώσσες (~43 KB πηγαίου). Οι φωτογραφίες χρησιμοποιούν `<img loading=lazy>` και μικραίνουν κατά το ανέβασμα. Μετρήσεις σε πραγματικές συσκευές: UNKNOWN. |
| `payment-quote` | Πιθανώς νεκρός κώδικας | Δημόσιο, χωρίς καλούντα |

## 7. RG-06 · AI Sales Assistant

**Υπάρχουν πέντε χωριστοί βοηθοί:**
1. chat του site / booking (`guest-assistant.ts`, LLM χωρίς εργαλεία);
2. απαντήσεις «Η κράτησή μου» (`guest-message-ai.ts`, `-auto.ts`);
3. DM με κανόνες, χωρίς LLM (`dm-availability.ts`, `dm-reply-db.ts`);
4. TV (`tv-assistant.ts`);
5. προσωπικό (`pms-assistant.ts`).

Μοιράζονται εν μέρει το `assistantSystem` και το `hotelCatalog`. Η ανίχνευση γλώσσας υπάρχει δύο φορές.

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Απάντηση σε υποψήφιους πελάτες | PARTIAL | Chat του site· το fallback FAQ είναι VERIFIED (assistant-faq), το AI όχι |
| Κατανόηση αναγκών | PARTIAL | Στα DM `parseStayRequest` (VERIFIED dm-social «…six languages»): μόνο ημερομηνίες και άτομα |
| Πρόταση τύπου δωματίου | PARTIAL | Τα DM δείχνουν τα 3 φθηνότερα δωμάτια, όχι αυτά που ταιριάζουν στις ανάγκες |
| Πραγματική διαθεσιμότητα και τιμή | DM VERIFIED · **site DEFECTIVE** | Στο site οι τιμές έρχονται από τον browser (`context`, έως 4000 χαρακτήρες) και μπαίνουν **στο system prompt** (`guest-assistant.ts:84-87`). Όποιος στείλει ψεύτικες τιμές τις ακούει πίσω από το AI. |
| Εναλλακτικές ημερομηνίες | MISSING | — |
| Σύνδεσμος κράτησης | DM VERIFIED (με UTM που χάνεται) · site PARTIAL | — |
| Προσφορά προς έγκριση | PARTIAL | Πρόχειρο στα `social_messages.suggested_reply`· δεν υπάρχει οντότητα προσφοράς |
| Leads και εξέλιξή τους | MISSING | Δεν υπάρχει πίνακας leads· οι συνομιλίες του site δεν αποθηκεύονται |
| Follow-up | MISSING | — |
| Παραπομπή σε προσωπικό | PARTIAL | Push για DM, WhatsApp και e-mail· το chat του site δεν παραπέμπει |
| Μέτρηση πωλήσεων | MISSING | — |
| Όρια κόστους AI | **MISSING** | Δεν καταγράφονται tokens ή κόστος, δεν υπάρχει συνολικό όριο. Το δημόσιο chat τρέχει σε Opus. Το POST του `manage-booking` δεν έχει rate limit, και κάθε μήνυμα καλεί Claude όταν είναι ενεργό το `ai_auto_reply`. |
| Προστασία από prompt injection | PARTIAL / VERIFIED | Guards για αυτόματη απάντηση (ai-guards «auto-reply guard…»), επιβεβαίωση στην TV, εγκρίσεις στο PMS. Αδύναμο σημείο: το `context` του site. |

## 8. RG-07 · Upselling & Cross-Selling

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Πρόταση extras | VERIFIED (καθαρή λογική) | `recommendExtras`· dm-social «upsell ranks extras…» |
| Extras στο booking | PARTIAL | Ο πίνακας `extras` δεν έχει απόθεμα ή χωρητικότητα |
| Room upgrade | PARTIAL | Live διαθεσιμότητα και κλείδωμα κατά την επιβεβαίωση (`guest-orders.ts:52-61,127-138`)· δεν υπάρχει τεστ για την επιβεβαίωση |
| Late checkout | PARTIAL / **DEFECTIVE** | Ελέγχεται η επόμενη κράτηση όταν γίνεται η προσφορά, **όχι ξανά όταν επιβεβαιώνεται** (`guest-orders.ts:119-146`) |
| Early check-in | MISSING | — |
| Ειδικές περιστάσεις, πακέτα | MISSING | — |
| Μεταφορές | PARTIAL | `transferQuote` VERIFIED (arrival «transfer quotes…»)· δεν υπάρχει πρόγραμμα ή διαθεσιμότητα οχημάτων |
| Υπηρεσίες τμημάτων / POS | PARTIAL (καλό) | Ώρες λειτουργίας και χωρητικότητα ραντεβού VERIFIED (guest-portal)· η χρέωση στο folio γίνεται **πριν** επιβεβαιώσει το τμήμα (`guest-portal.ts:191`) |
| Στοχευμένες προσφορές τμημάτων | VERIFIED | Sales advisor με έγκριση manager· το `pos_sales.announcement_id` δεν γράφεται ποτέ, άρα οι πωλήσεις POS από προσφορές δεν αποδίδονται |
| Έσοδα / κόστος / προμήθεια / καθαρό | **MISSING** | Καμία στήλη κόστους σε extras, department items, POS ή guest orders. Δεν υπάρχει διαχωρισμός ΦΠΑ. |

## 9. RG-08 · Guest Retention & Loyalty

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Προφίλ επισκέπτη | PARTIAL | Δεν υπάρχει πίνακας guests· `lib/guest-crm.ts:10-25` ομαδοποιεί τις κρατήσεις με `lower(guest_email)` |
| Επαναλαμβανόμενοι επισκέπτες | **DEFECTIVE** | Ταυτότητα μόνο με email. Τα relay emails των OTA (ένα ανά διαμονή) χωρίζουν το ίδιο πρόσωπο σε πολλά προφίλ. Η λίστα των καμπανιών χρησιμοποιεί άλλο κλειδί (email του check-in). |
| Lifetime value | **DEFECTIVE** | `sum(total_cents)` περιλαμβάνει μελλοντικές κρατήσεις, extras και φόρους (`guest-crm.ts:18`) |
| Γενέθλια | **DEFECTIVE** (λογική VERIFIED) | Δεν ελέγχει τα `marketing_unsubscribes` (επαληθεύτηκε, 0 αναφορές στο `run-birthday-automation.mjs`). Το `consent=1` φιλτράρεται **πριν** από το `DISTINCT ON … ORDER BY submitted_at DESC`, οπότε μια παλιά συγκατάθεση υπερισχύει μιας νεότερης άρνησης (`:45-50`). |
| Επέτειοι, loyalty, referral | MISSING | — |
| Αποτελεσματικότητα προσφορών | PARTIAL | Μόνο αποσταλμένα / αποτυχημένα / διαγραφές· τα έσοδα ανά κουπόνι μόνο από booking engine |
| Συγκαταθέσεις | PARTIAL + σφάλμα | Το `max(consent)` σε όλες τις διαμονές σημαίνει ότι μια νεότερη διαμονή χωρίς συγκατάθεση δεν ακυρώνει την παλαιότερη. Το `email_marketing_opt_in` του booking engine δεν χρησιμοποιείται για καμπάνιες. Τα tokens διαγραφής από λίστα είναι VERIFIED. |
| Διατήρηση / διαγραφή | PARTIAL (VERIFIED για ό,τι καλύπτει) | Ημερομηνία γέννησης και αριθμός ταυτότητας διαγράφονται μετά από 3 χρόνια (retention-birthday)· όλα τα υπόλοιπα μένουν για πάντα |
| Εξαγωγή / διαγραφή GDPR | MISSING | — |

## 10. RG-09 · External Services & Partnerships

| Λειτουργία | Κατάσταση | Τεκμήριο |
|---|---|---|
| Partner registry | PARTIAL | `partners` (1994)· δεν υπάρχει σύμβαση, διάρκεια ή ΑΦΜ |
| Κατάλογος και τιμές | PARTIAL / **DEFECTIVE** | Τιμολόγηση από τον server VERIFIED (partners «priceOrder…»). **Ο συνεργάτης αλλάζει κατάλογο και τιμές και αυτά εμφανίζονται αμέσως στους επισκέπτες, χωρίς έγκριση** (`public/partner/route.ts:58` → `partners.ts:81-90`). |
| Διαθεσιμότητα | MISSING | Δεν υπάρχει απόθεμα ή slots |
| Αιτήματα και επιβεβαιώσεις | PARTIAL / VERIFIED | Ροή καταστάσεων VERIFIED («nextStatuses…») |
| Προμήθειες | PARTIAL | % αποθηκευμένο στην παραγγελία (0-50). Ποσά και ολοκλήρωση **τα δηλώνει μόνο ο συνεργάτης**. |
| Πληρωμές / εκκαθάριση | MISSING | Δεν υπάρχει πίνακας εκκαθάρισης· η είσπραξη της προμήθειας δεν παρακολουθείται |
| Ακυρώσεις / επιστροφές | PARTIAL / MISSING | — |
| Απόδοση συνεργάτη | PARTIAL | `commissionReport` χωρίς τεστ, ομαδοποιεί με `created_at` αντί για ημερομηνία ολοκλήρωσης |
| Εμπορικό μοντέλο / ΦΠΑ / τιμολόγηση | MISSING | Το μοντέλο είναι referral με προμήθεια (schema 1990-1993)· δεν υπάρχει τιμολόγηση προμηθειών ή myDATA. Το myDATA **δεν αγγίζεται**· μόνο καταγράφεται ως απαίτηση για νομικό/λογιστικό έλεγχο. |
| Έγκριση προσφορών | VERIFIED | `decideOffer`· partners ×5 |
| **Βοηθός TV** | **DEFECTIVE** | Βάζει συνεργάτες στο prompt όποτε είναι ενεργοί (`tv-assistant.ts:139`) και αγνοεί το `show_on_tv`, που το `tvPartners` σέβεται (`partners.ts:173-174`). Η διόρθωση γίνεται στον server, στο `lib`, χωρίς αλλαγή στην εφαρμογή TV. |

## 11. RG-10 · Marketing Analytics & Revenue Attribution

### 11.1 Κεντρικό σφάλμα εσόδων (D-01)

Η `recalcBooking` γράφει `bookings.total_cents = folio.summary.charges` (`lib/folio-db.ts:43-47`, επαληθεύτηκε). Οι χρεώσεις του folio περιλαμβάνουν διαμονή, extras, φόρους, προσαρμογές και εκπτώσεις. Η `recalcBooking` καλείται μετά από:
- χρέωση POS στο δωμάτιο;
- guest orders;
- portal;
- open API;
- Stripe και folio.

Όλα τα «έσοδα δωματίων», το ADR και το RevPAR μοιράζουν το `total_cents` ανά νύχτα (`reports/page.tsx:30-72`, export, `revenue-analytics.ts:44`, `guest-crm.ts:18`). Αποτέλεσμα: **οι κρατήσεις των οποίων το folio αγγίχτηκε μετρούν F&B, extras και φόρο διαμονής ως έσοδο δωματίου, ενώ οι υπόλοιπες όχι.**

Επιπλέον:
- **Διπλομέτρηση:** μια πώληση POS που χρεώνεται στο δωμάτιο μετρά στο `pos_sales` και στο `total_cents`.
- Το channel sync μπορεί να ξαναγράψει το `total_cents` με το σύνολο του OTA (`run-channel-sync.mjs:95`), και τότε χάνονται τα extras.
- Οι χρεώσεις ακύρωσης και no-show εξαιρούνται τελείως από τα έσοδα.
- Δεν υπάρχει διαχωρισμός ΦΠΑ, εκτός από το myDATA.

**Η σωστή πηγή υπάρχει:** `booking_nightly_rates` (schema 928) και folio με `category='accommodation'`.

### 11.2 Δείκτες

| KPI | Κατάσταση | Σημείωση |
|---|---|---|
| Total Revenue | PARTIAL | Μείγμα· VERIFIED μόνο ο επιμερισμός νυχτών (reports-sql) |
| Room Revenue | **DEFECTIVE** | D-01 |
| Additional Services Revenue | PARTIAL | POS VERIFIED (department-sales-db)· guest orders χωρίς αναφορά· προμήθειες συνεργατών χωρίς τεστ |
| Direct Booking Share | PARTIAL | Το «direct» είναι μικτό (RG-04) |
| Occupancy | PARTIAL | **Δύο ορισμοί που διαφέρουν**: το `occupancy.ts` χάνει τις κρατήσεις OTA χωρίς δωμάτιο |
| ADR / RevPAR | DEFECTIVE | D-01 |
| Net RevPAR | PARTIAL | Υπάρχουν τα στοιχεία· ο δείκτης δεν υπολογίζεται· UNKNOWN αν το σύνολο του OTA είναι μικτό ή καθαρό |
| Booking Conversion Rate | PARTIAL (μόνο δεδομένα) | Μόνο το τελευταίο στάδιο |
| Lead-to-Booking | MISSING | — |
| CAC / ROAS | MISSING | Δεν υπάρχει πίνακας διαφημιστικής δαπάνης |
| Repeat Guest Rate | PARTIAL | Με το σφάλμα ταυτότητας του RG-08 |
| Upselling Conversion | PARTIAL | Μόνο αριθμητής· το `ai_upsell_logs` δεν γράφεται ποτέ |
| Revenue per Guest | PARTIAL | Μόνο ανά διαμονή |
| Net Incremental Contribution | MISSING | — |
| Attribution (UTM, campaign) | **MISSING** | Δημιουργείται μόνο σε DM links και δεν αποθηκεύεται πουθενά |
| Πειράματα / holdout | MISSING | — |
| Κόστος AI | MISSING | — |

**Ιστορικά οικονομικά δεδομένα στο αποθετήριο:** κανένα. Οι εκτιμήσεις ROI χρειάζονται εξαγωγή από την παραγωγή (απόφαση στο 05).

---

## 12. Τρέχουσα αρχιτεκτονική

**Δυνατά σημεία (επαναχρησιμοποίηση):**
- πολυεπίπεδη αξιοπιστία: leases με fencing, write-ahead, κατάσταση `uncertain`, reconciliation, alerts, Sentinel;
- κρυπτογράφηση secrets, `audited()`, RBAC;
- καθαρά `*-core` modules με τεστ σε PGlite;
- σωστή τιμολόγηση στον server στο booking engine.

**Αδύναμα σημεία:**
1. **Δεν υπάρχει ενιαίο επίπεδο δεδομένων:** κάθε module γράφει δικό του SQL για πληρότητα, τιμή και έσοδα (D-01, D-03, D-04, δύο ορισμοί πληρότητας).
2. **Τέσσερις μηχανές τιμών και πέντε βοηθοί** χωρίς κοινό AI gateway, κοινό κόστος ή κοινό audit.
3. **Δεν υπάρχει κοινό Approval Center:** κάθε τομέας έχει δικό του τρόπο έγκρισης, και η καμπάνια καθόλου.
4. **Δεν υπάρχει κοινό αναγνωριστικό εμπορικής ενέργειας** (campaign / offer / lead ID), που να ακολουθεί την κράτηση.
5. Τα crons στηρίζονται σε συγκεκριμένο λεπτό εκτέλεσης (D-06).

## 13. Αξιολόγηση συνεργασίας (end-to-end)

Το σενάριο των 11 βημάτων της εντολής, πάνω στον σημερινό κώδικα:

| Βήμα | Σήμερα | Κατάσταση |
|---|---|---|
| 1. Ο Revenue Manager βλέπει χαμηλή **προβλεπόμενη** πληρότητα | Μόνο on-the-books, χωρίς πρόβλεψη | PARTIAL |
| 2. Ο Commercial Manager αξιολογεί ενέργειες | Δεν υπάρχει | MISSING |
| 3. Ο Social Manager ετοιμάζει στοχευμένη καμπάνια | Χειροκίνητα, χωρίς σύνδεση με την πληρότητα | PARTIAL |
| 4. Το Approval Center δείχνει κόστος, στόχο, αποτέλεσμα | Δεν υπάρχει· οι καμπάνιες δεν χρειάζονται έγκριση | MISSING / DEFECTIVE |
| 5. Έγκριση από τον ιδιοκτήτη | Μόνο για posts (και admin) | PARTIAL |
| 6. Η καμπάνια οδηγεί στο booking engine | Σύνδεσμος χωρίς δωμάτιο ή campaign· το UTM χάνεται | DEFECTIVE |
| 7. Ο Sales Assistant εξυπηρετεί | Πέντε βοηθοί, χωρίς leads | PARTIAL |
| 8. Κράτηση | Λειτουργεί· η επιστροφή από την πληρωμή είναι λάθος | DEFECTIVE |
| 9. Upselling | Λειτουργεί για extras, upgrade, late checkout | PARTIAL |
| 10. Αξιολόγηση οικονομικού αποτελέσματος | Λάθος έσοδα, καμία απόδοση | DEFECTIVE |
| 11. Βελτίωση της επόμενης ενέργειας | Δεν υπάρχει | MISSING |

**Αρνητικά σενάρια σήμερα:**

| Σενάριο | Συμπεριφορά |
|---|---|
| Μη διαθέσιμο δωμάτιο στο κλικ | Η αναζήτηση δείχνει τα διαθέσιμα (OK). Στα DM ο σύνδεσμος δεν ελέγχεται ξανά κατά την αποστολή. |
| Αλλαγή τιμής | Ο server ξαναϋπολογίζει (OK) |
| Ληγμένη προσφορά | Το κουπόνι απορρίπτεται (OK)· το «CORALI10» της καμπάνιας δεν συνδέεται με κουπόνι |
| Ακύρωση | Εξαιρείται από τα έσοδα, χωρίς τέλη |
| Διπλή αποστολή | Πιθανή στις καμπάνιες (R2 του P0)· προστατεύεται στα posts |
| Αποτυχία API | Posts: `uncertain` (OK)· καμπάνιες: επανάληψη |
| Υπέρβαση budget | Δεν υπάρχει budget |
| Αποτυχία επικοινωνίας μεταξύ modules | Δεν υπάρχει κοινό μοτίβο· τα alerts υπάρχουν |

## 14. Σφάλματα που επαληθεύτηκαν χειροκίνητα στο `75f5950`

| ID | Σύνοψη | Σημείο |
|---|---|---|
| D-01 | `total_cents` = όλες οι χρεώσεις του folio → λάθος έσοδα δωματίων, ADR, RevPAR, LTV | `lib/folio-db.ts:46` |
| D-02 | Το apply του pricing AI εμπιστεύεται την τιμή που στέλνει ο browser | `app/api/pms/pricing-ai/route.ts:6,28` |
| D-03 | Λάθος υπολογισμός της «τρέχουσας τιμής» | `pricing-ai.ts:131` κ.ά. |
| D-04 | Διαφορετική πληρότητα στις μηχανές τιμών | `pricing-ai.ts:134` |
| D-05 | Ένας διάμεσος compset για όλους τους τύπους δωματίων | `auto-pricing-worker.mjs:43-44` |
| D-06 | Ο sales advisor εκτελείται μόνο στις 09:20 ακριβώς | `sales-advisor-worker.mjs:139-142` |
| D-07 | Η επιστροφή από Stripe (`payment=`) δεν διαβάζεται | `checkout/route.ts:39`· κανένας αναγνώστης στο `app/book` |
| D-08 | Η ακυρωμένη πληρωμή κρατά το δωμάτιο 31′ | `checkout/route.ts`, `public-rate.ts:44` |
| D-09 | Δεν υπάρχει rate limit στο checkout | `app/api/public/checkout/route.ts` |
| D-10 | Τιμές από τον browser μέσα στο system prompt του chat | `lib/guest-assistant.ts:84-87` |
| D-11 | Ο κατάλογος του συνεργάτη δημοσιεύεται χωρίς έγκριση | `lib/partners.ts:81-90` |
| D-12 | Ο βοηθός TV αγνοεί το `show_on_tv` | `lib/tv-assistant.ts:139` |
| D-13 | Τα γενέθλια αγνοούν τις διαγραφές και την πιο πρόσφατη άρνηση συγκατάθεσης | `scripts/run-birthday-automation.mjs:45-50` |
| D-14 | Η ταυτότητα επισκέπτη στηρίζεται μόνο στο email· LTV με μελλοντικές κρατήσεις | `lib/guest-crm.ts:10-25,18` |
| D-15 | Late checkout χωρίς νέο έλεγχο κατά την επιβεβαίωση | `lib/guest-orders.ts:119-146` |
| D-16 | Η έγκριση τιμών δεν καταγράφεται και το ιστορικό τιμών χάνεται | `auto-pricing-worker.mjs:59-60` |
| P0 R1-R9 | Καμπάνιες, διπλές αποστολές, review gating κ.λπ. | [P0 §5](../social-manager/P0-AUDIT-GAP-MATRIX.md) |

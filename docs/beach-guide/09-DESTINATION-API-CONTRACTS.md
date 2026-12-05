# 09 · DESTINATION-API-CONTRACTS

**Φάση:** B0 (σχέδιο) → υλοποίηση B1-B4. **Spec:** §28 (endpoints), §22 (ιδιωτικότητα), §27 (ασφάλεια).

---

## 1. Τι υπάρχει ήδη

| Στοιχείο | Αρχείο | Χρήση στον οδηγό |
|---|---|---|
| Δημόσια API χωρίς σύνδεση | `app/api/public/*` (`nearby`, `tv`, `tv2`, `assistant`, …) | Ίδιο μοτίβο για τα νέα δημόσια endpoints |
| API PMS με σύνδεση | `app/api/pms/*` + `lib/auth.ts` (ρόλοι `owner/admin/reception/housekeeping/readonly/staff`, `can()`) | Διαχείριση παραλιών |
| Rate limit | `lib/request-limit.ts` (`allowAttempt`, πίνακας `public_request_limits`, IP από `proxy.ts`/Cloudflare, καταγραφή στο Κέντρο ασφαλείας) | Ίδιο για τα δημόσια endpoints |
| Επικύρωση | `zod` 4 (`package.json`) | Σχήματα αιτημάτων/απαντήσεων |
| Audit | `recordAudit` | Κάθε αλλαγή επιμελητή |

**Λείπει:** κάθε endpoint προορισμού. Τα endpoints του spec §28 (`/api/destination/...`) προσαρμόζονται στις υπάρχουσες ζώνες `public` και `pms`.

## 2. Αντιστοίχιση spec §28 → διαδρομές

### 2.1 Δημόσια (επισκέπτης, κινητό, TV) — μόνο ανάγνωση

| Spec §28 | Διαδρομή | Σημείωση |
|---|---|---|
| `GET /destination/current` | `GET /api/public/destination/summary?h=&l=&day=` | Καιρός προορισμού, προειδοποιήσεις, top-3 |
| `GET /destination/beaches` | `GET /api/public/destination/beaches?h=&l=` | Κατάλογος παραλιών του ξενοδοχείου (δημοσιευμένες) |
| `GET /destination/beaches/{id}` | `GET /api/public/destination/beaches/{beachId}?h=&l=` | Στατικά στοιχεία |
| `GET /destination/beaches/{id}/forecast` | `GET /api/public/destination/beaches/{beachId}/forecast?h=&day=` | Ωριαία εκτίμηση (έγγραφο 05) |
| `GET /destination/recommendations` | `POST /api/public/destination/recommendations` | POST γιατί δέχεται προτιμήσεις (σώμα) |
| `GET /destination/warnings` | `GET /api/public/destination/warnings?l=` | Επίσημες, αυτούσιες |
| `GET /destination/sources` | `GET /api/public/destination/sources` | Πάροχοι, attribution, ώρες run/λήψης |
| — | `GET /api/public/tv/[token]/destination?l=` | Περίληψη ≤ 4 KB για TV (έγγραφο 07). Το token TV επικυρώνεται όπως στο υπάρχον `/api/public/tv/[token]` |

### 2.2 PMS (επιμελητής/διαχειριστής) — με σύνδεση

| Spec §28 | Διαδρομή | Δικαίωμα |
|---|---|---|
| `POST /destination/admin/beaches` | `POST /api/pms/destination/beaches` | `destination.curate` |
| `PATCH /destination/admin/beaches/{id}` | `PATCH /api/pms/destination/beaches/{beachId}` | `destination.curate` |
| `POST /destination/admin/beaches/{id}/verify` | `POST /api/pms/destination/beaches/{beachId}/verify` | `destination.verify` (ρόλος owner ή επιμελητής, **όχι** ο ίδιος που έκανε την αλλαγή — έγγραφο 10) |
| `POST /destination/feedback` | `POST /api/public/destination/feedback` | Δημόσιο, ανώνυμο, rate-limited, πάει σε ουρά ελέγχου |
| — | `GET/PATCH /api/pms/destination/hotel` | `settings.manage`: διακόπτης ανά ξενοδοχείο, presets, ποιες παραλίες, διαδρομές |
| — | `GET /api/pms/destination/review-queue` | `destination.curate`: παρατηρήσεις, feedback, λήξεις |
| — | `GET /api/pms/destination/health` | `settings.manage`: κατάσταση παρόχων (και για το Sentinel) |

Νέα δικαιώματα `destination.curate`, `destination.verify` στο υπάρχον σύστημα `can()` (`lib/auth.ts`). Προεπιλογή: μόνο `owner`.

## 3. Κοινά πεδία κάθε απάντησης

```ts
const Envelope = z.object({
  apiVersion: z.literal("1"),
  generatedAt: z.number().int(),          // ms UTC
  expiresAt: z.number().int(),            // μετά: ο client δείχνει «δεν είναι διαθέσιμη επικαιροποιημένη εκτίμηση»
  destinationId: z.string(),              // "paros"
  lang: z.enum(["el","en","fr","de","it","es"]),
  sources: z.array(z.object({
    provider: z.string(),                 // "open-meteo", "meteoalarm"
    model: z.string().nullable(),         // "icon_eu", "ecmwf_wam"
    runAt: z.number().int().nullable(),
    fetchedAt: z.number().int(),
    attribution: z.string(),
  })),
  dataQuality: z.enum(["GOOD","LIMITED","POOR"]),
  safety: z.object({
    state: z.enum(["WARNING","CAUTION","NO_ACTIVE_WARNING","UNKNOWN"]),
    checkedAt: z.number().int().nullable(),
    warnings: z.array(Warning),           // αυτούσιο κείμενο πηγής
  }),
  disclaimerId: z.string(),               // κείμενο από destination_translations
});
```

Κανόνας: **καμία απάντηση χωρίς `sources`, `generatedAt`, `expiresAt`, `safety`.** Τα τεστ συμβολαίου το ελέγχουν.

## 4. Σχήματα (κύρια)

```ts
const Warning = z.object({
  id: z.string(), issuer: z.string(),     // "HNMS via METEOALARM"
  level: z.enum(["yellow","orange","red"]), type: z.string(),
  onset: z.number().int(), expires: z.number().int(),
  headline: z.string(), description: z.string(), lang: z.string(), url: z.string().url(),
});

const BeachCard = z.object({
  beachId: z.string(),                    // "paros.logaras"
  name: z.string(), photo: Photo.nullable(),
  travel: z.object({ minutes: z.number().int().nullable(), km: z.number().nullable(), mode: z.enum(["walk","car","bus","boat"]) }),
  suitability: z.number().int().min(0).max(100).nullable(),  // null όταν POOR
  window: z.object({ start: z.number().int(), end: z.number().int() }).nullable(),
  levels: z.object({ wind: WindLevel, sea: SeaLevel, flags: z.array(z.enum(["GUSTY","SWELL","OFFSHORE_WIND"])) }),
  reasons: z.array(z.object({ code: z.string(), text: z.string() })),     // από λεξιλόγιο, όχι ελεύθερο κείμενο AI
  unknowns: z.array(z.string()),
  dataQuality: z.enum(["GOOD","LIMITED","POOR"]),
});

const RecommendationRequest = z.object({
  h: z.string().max(32), day: z.enum(["today","tomorrow","day_after"]),
  lang: Lang, prefs: z.record(PrefKey, z.enum(["MUST","PREFER","AVOID"])).optional(),
  preset: z.string().max(32).optional(),
}).strict();

const RecommendationResponse = Envelope.extend({
  recommendationId: z.string(),           // ίδιο σε TV, κινητό, βοηθό (έγγραφο 06)
  day: z.string(), results: z.array(BeachCard).max(5),
  excluded: z.array(z.object({ beachId: z.string(), reason: z.string() })),
  noReliableWindow: z.boolean(),
});

const FeedbackRequest = z.object({
  h: z.string().max(32), beachId: z.string().max(64),
  kind: z.enum(["conditions_matched","conditions_worse","conditions_better","info_wrong","closed","other"]),
  note: z.string().max(500).optional(),   // ελεύθερο κείμενο: ποτέ αυτόματα δημόσιο
  recommendationId: z.string().optional(),
}).strict();
```

`.strict()` σε κάθε σώμα αιτήματος: άγνωστα πεδία απορρίπτονται (π.χ. `room`, `email`).

## 5. Εκδόσεις (versioning)

- `apiVersion` στο σώμα. Αλλαγή που σπάει πελάτη → νέα διαδρομή `/v2/`. Προσθήκη πεδίων → ίδια έκδοση.
- Η σελίδα TV ζει στον server (έγγραφο 02), οπότε TV και API αλλάζουν μαζί· **δεν** χρειάζεται νέο APK.

## 6. Cache και ενημέρωση

| Endpoint | Cache server | Cache client |
|---|---|---|
| summary, recommendations | Αποτέλεσμα ανά (ξενοδοχείο, ημέρα, preset, γλώσσα) έως την επόμενη εκτίμηση ή 15′ | `Cache-Control: no-store` |
| beaches, beach detail | Έως αλλαγή δημοσίευσης | `max-age=300` |
| warnings | Ανά έλεγχο feed (≤ 10′) | `no-store` |
| TV destination | Όπως summary | `no-store` |

Οι πάροχοι **δεν** καλούνται ποτέ από αίτημα επισκέπτη. Μόνο το cron (έγγραφο 04) γράφει πρόγνωση· τα endpoints διαβάζουν τη βάση.

## 7. Rate limits (με `allowAttempt`)

| Endpoint | Όριο ανά IP |
|---|---|
| Δημόσια GET | 120 / 10′ |
| `POST recommendations` | 30 / 10′ |
| `POST feedback` | 5 / ώρα, 20 / ημέρα |
| TV destination | 60 / 10′ ανά token |
| PMS | Χωρίς νέο όριο (υπάρχουσα σύνδεση) |

Υπέρβαση → `429` + καταγραφή `rate_limited` στο Κέντρο ασφαλείας (υπάρχει ήδη).

## 8. Εξουσιοδότηση και απομόνωση

- `h` = `hotel_destination.public_id` (τυχαίο, όχι μυστικό, όχι `owner_id`). Το API βρίσκει το ξενοδοχείο από αυτό και επιστρέφει **μόνο** τις δημοσιευμένες παραλίες του και τα κοινά δεδομένα.
- Ιδιωτικοί πίνακες (`hotel_*`, `beach_feedback`, `beach_recommendation_runs`) φιλτράρονται πάντα με `owner_id` στον server· ποτέ από παράμετρο του client.
- Κανένα endpoint δεν δέχεται ή επιστρέφει όνομα, δωμάτιο, κράτηση, email, τηλέφωνο, token TV σε URL QR.

## 9. Σφάλματα

`{ error: { code, message } }` με κωδικούς: `BAD_REQUEST` (400), `NOT_FOUND` (404), `RATE_LIMITED` (429), `STALE` (200 με `dataQuality: "POOR"` και `results` κενά — ο client δείχνει μήνυμα), `DISABLED` (404 όταν ο διακόπτης του ξενοδοχείου είναι κλειστός). Ποτέ stack trace.

## 10. Αρχεία

| Αρχείο | Αλλαγή |
|---|---|
| `lib/destination/schemas.ts` (νέο) | Όλα τα σχήματα zod (κοινά σε server και client) |
| `app/api/public/destination/**/route.ts` (νέα) | Δημόσια endpoints |
| `app/api/public/tv/[token]/destination/route.ts` (νέο) | TV |
| `app/api/pms/destination/**/route.ts` (νέα) | Διαχείριση |
| `lib/permissions*` / `lib/auth.ts` | Δικαιώματα `destination.curate`, `destination.verify` |
| `scripts/sentinel-core.mjs` | Έλεγχος `/api/pms/destination/health` |

## 11. Εξαρτήσεις και κόστος

Χωρίς νέα βιβλιοθήκη (zod υπάρχει). Χωρίς επιπλέον κόστος παρόχων: τα endpoints διαβάζουν μόνο τη βάση. Φόρτος βάσης μικρός (cache).

## 12. Κίνδυνοι

| # | Κίνδυνος | Μέτρο |
|---|---|---|
| A1 | Διαρροή δεδομένων άλλου ξενοδοχείου | `owner_id` μόνο από server, τεστ cross-tenant (έγγραφο 11) |
| A2 | Κατάχρηση feedback (spam, δηλητηρίαση) | Rate limit, ουρά ελέγχου, ποτέ αυτόματη δημοσίευση (έγγραφο 10) |
| A3 | Ασυμφωνία σχήματος server/client | Κοινό `schemas.ts`, τεστ συμβολαίου |
| A4 | Παλιά δεδομένα εμφανίζονται ως νέα | `expiresAt` υποχρεωτικό, ο client το σέβεται |

## 13. Δοκιμές

Τεστ συμβολαίου (κάθε απάντηση περνά από το zod schema) · άγνωστο πεδίο → 400 · `h` άλλου ξενοδοχείου → μόνο τα δικά του · διακόπτης κλειστός → 404 · rate limit → 429 · ληγμένη πρόγνωση → `POOR` χωρίς βαθμούς · κανένα προσωπικό πεδίο σε αίτημα/απάντηση (αυτόματος έλεγχος ονομάτων πεδίων) · PMS χωρίς δικαίωμα → 403 · ο ίδιος χρήστης δεν μπορεί να κάνει `verify` τη δική του αλλαγή.

## 14. PASS / FAIL

**PASS:** όλα τα §13 πράσινα· `sources`/`expiresAt`/`safety` σε 100% των απαντήσεων.
**FAIL:** οποιαδήποτε διαρροή μεταξύ ξενοδοχείων, προσωπικό στοιχείο σε δημόσιο endpoint, κλήση παρόχου από αίτημα επισκέπτη.

## 15. Θέματα προς έγκριση ιδιοκτήτη

1. Ποιος έχει δικαίωμα «επιμελητή» (`destination.curate`) και ποιος «επιβεβαίωσης» (`destination.verify`). Πρόταση: μόνο owner στην αρχή.
2. Δημόσιο feedback επισκεπτών: ναι (με έλεγχο) ή όχι στη φάση 1.

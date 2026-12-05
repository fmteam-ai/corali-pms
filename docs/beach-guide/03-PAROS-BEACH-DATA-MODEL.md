# 03 · PAROS-BEACH-DATA-MODEL

**Φάση:** B0 (σχέδιο) → υλοποίηση στη B1 (γνώση παραλιών) και B2 (καιρός/θάλασσα).
**Βάση:** PostgreSQL του PMS (`server/postgres-schema.sql`, `scripts/init-postgres.mjs`). **Χωρίς PostGIS** (spec §27): δεν έχει επιβεβαιωθεί ότι το cPanel το προσφέρει.

---

## 1. Τι υπάρχει ήδη

- Παραλίες ως JSON στο `tv_settings.settings_json` (ανά ξενοδοχείο), 9 πεδία (`lib/tv-beaches.ts:21`).
- Αποστάσεις από Google Routes με το κλειδί του ξενοδοχείου (`lib/beach-distances.ts`).
- Κάθε πίνακας έχει `owner_id`. Δεν υπάρχει έννοια δεδομένων **κοινών** σε πολλά ξενοδοχεία.

## 2. Αρχές σχεδίου

1. **Δύο επίπεδα** (spec §29):
   - **Κοινά δεδομένα προορισμού** (παραλίες, χαρακτηριστικά, φωτογραφίες, πρόγνωση, προειδοποιήσεις): **χωρίς** `owner_id`, ένα αντίγραφο για όλα τα ξενοδοχεία της Πάρου.
   - **Ιδιωτικά ξενοδοχείου** (θέση, διαδρομές, ποιες παραλίες δείχνει, εκτελέσεις προτάσεων, feedback, στατιστικά, δικαιώματα): **με** `owner_id`, πάντα φιλτραρισμένα.
2. **Σταθερά IDs κειμένου** για παραλίες και segments (π.χ. `paros.logaras`, `paros.chrysi-akti.north`). Ίδια σε όλες τις γλώσσες, σε URL, QR, TV και κινητό.
3. **Ελεγχόμενες τιμές** (spec §3.2): `CHECK (value IN (…))` στη βάση και ίδιος κατάλογος σε TypeScript (`lib/destination/vocab.ts`). Ποτέ ελεύθερο κείμενο για ιδιότητα.
4. **Κάθε γεγονός έχει απόδειξη**: `status`, `source_id`, `verified_at`, `valid_until`. Άγνωστο ≠ «όχι».
5. **Όλοι οι χρόνοι σε UTC** (`bigint` ms, όπως το υπόλοιπο σχήμα). Μετατροπή σε Europe/Athens μόνο στην εμφάνιση.
6. **Μονάδες SI** εσωτερικά (m/s, μοίρες 0-360 «από», m, s, °C).
7. **Μόνο προσθήκες στο σχήμα.** Κανένας υπάρχων πίνακας δεν αλλάζει ή διαγράφεται. Το `tv_settings.settings_json` μένει ανέγγιχτο μέχρι ρητή έγκριση.

## 3. Κατάσταση πεδίου (κοινή για χαρακτηριστικά, παροχές, υπηρεσίες)

| status | Σημασία | Εμφανίζεται στον επισκέπτη | Ικανοποιεί MUST_HAVE |
|---|---|---|---|
| `VERIFIED` | Επιβεβαιώθηκε από επιμελητή με απόδειξη, εντός `valid_until` | ναι | **ναι** |
| `REPORTED` | Από συνεργάτη/προσωπικό, όχι ακόμα επαληθευμένο | ναι, με «αναφορά, μη επιβεβαιωμένο» | όχι |
| `UNVERIFIED` | Από αρχικό κατάλογο ή ανοιχτή πηγή | όχι (μόνο στο PMS) | όχι |
| `UNKNOWN` | Δεν ξέρουμε | «άγνωστο» | όχι |
| `EXPIRED` | Πέρασε το `valid_until` (υπολογίζεται, όχι αποθηκευμένο) | «χρειάζεται επανέλεγχο» | όχι |

Για **ναυαγοσώστη, προσβασιμότητα, τιμές**: μόνο `VERIFIED` εμφανίζεται ως γεγονός (spec §3.3).

## 4. Πίνακες

### 4.1 Κοινά δεδομένα προορισμού (χωρίς `owner_id`)

| Πίνακας | Κύρια πεδία | Σημειώσεις |
|---|---|---|
| `destinations` | `id` (π.χ. `paros`), `name_el`, `country`, `tz` (`Europe/Athens`), `bbox` (4 αριθμοί), `status` | Ένας για αρχή |
| `beaches` | `id`, `destination_id`, `name_el`, `name_intl`, `aliases` (jsonb λίστα), `lat`, `lon`, `outline` (GeoJSON jsonb, προαιρετικό), `publish_status` (`DRAFT`/`REVIEW`/`PUBLISHED`/`HIDDEN`), `last_reviewed_at`, `curator` | `lat/lon` μέσα στο `bbox`· test |
| `beach_segments` | `id`, `beach_id`, `name_el`, `lat`, `lon`, `facing_deg` (κάθετη προς τη θάλασσα, «προς»), `is_default` | Κάθε παραλία έχει ≥ 1 segment (το default) |
| `beach_attributes` | `segment_id`, `attr` (coast_type, seabed, depth_profile, natural_shade, organization, atmosphere, typical_crowd, music, family, activities), `value`, `status`, `source_id`, `verified_at`, `valid_until` | PK (`segment_id`,`attr`,`value`) για πολλαπλές τιμές (activities) |
| `beach_amenities` | `segment_id`, `amenity` (sunbeds, umbrellas, wc, shower, beach_bar, restaurant, cafe, shop, watersports, lifeguard, accessible_access, parking, bus_stop, hiking_access, boat_transfer), `state` (`YES`/`NO`/`PARTIAL`), `status`, `source_id`, `verified_at`, `valid_until`, `season_from`, `season_to` (MM-DD), `details` (jsonb, π.χ. συγκεκριμένη υποδομή ΑμεΑ) | Δεν επιτρέπεται γενικό «προσβάσιμη»: `accessible_access` απαιτεί `details.features` (λίστα από ελεγχόμενες τιμές: ράμπα, seatrac, WC ΑμεΑ…) |
| `beach_services` | `segment_id`, `service` (lifeguard_hours, sunbed_price, bus_schedule), `value` (jsonb δομημένο), `status`, `source_id`, `verified_at`, `valid_until` | Τιμές και ωράρια: μόνο `VERIFIED` στον επισκέπτη |
| `beach_local_knowledge` | `segment_id`, `topic` (north_wind_behavior, south_wind_behavior, sheltered_side, local_wind_acceleration, segment_difference, crowd_pattern, service_season, staff_note), `text_el`, `reliability` (`HIGH`/`MEDIUM`/`LOW`), `source_id`, `observed_at` | Δεν υπερισχύει προειδοποιήσεων (spec §3.4) |
| `beach_exposure` | `segment_id`, `sector` (0-15: N…NNW), `shore_wind` (0-1), `sea_exposure` (0-1), `offshore` (bool), `acceleration` (0-1), `confidence` (`HIGH`/`MEDIUM`/`LOW`), `source_id`, `revised_at` | 16 γραμμές ανά segment (έγγραφο 05) |
| `beach_source_evidence` | `id`, `kind` (`SITE_VISIT`/`STAFF`/`PARTNER`/`OFFICIAL`/`MAP`/`PHOTO`/`WEB`), `title`, `url`, `captured_at`, `captured_by`, `notes`, `file_ref` | Μία απόδειξη για πολλά πεδία |
| `beach_photos` | `id`, `beach_id`, `segment_id?`, `file_ref`, `width`, `height`, `taken_at`, `author`, `licence` (`OWNED`/`LICENSED`/`CC_BY`/`CC_BY_SA`), `licence_until`, `attribution_text`, `approved_by`, `approved_at`, `variants` (jsonb: tv-1280, mobile-800, thumb-320) | Χωρίς άδεια → δεν δημοσιεύεται |
| `destination_translations` | `entity` (`beach`/`segment`/`vocab`/`local_knowledge`), `entity_id`, `field`, `lang` (el/en/fr/de/it/es), `text`, `status` (`MACHINE`/`REVIEWED`), `source_hash` | `source_hash` = hash του ελληνικού κειμένου· αλλαγή ελληνικού → η μετάφραση γίνεται `stale` |
| `beach_change_log` | `id`, `entity`, `entity_id`, `field`, `before`, `after`, `by`, `at`, `reason` | Ιστορικό (spec §25) |
| `beach_observations` | `id`, `segment_id`, `observed_at`, `wind_obs` (`CALM`/`LIGHT`/`MODERATE`/`STRONG`), `wind_dir_obs` (sector ή null), `sea_obs` (`FLAT`/`RIPPLES`/`SMALL_WAVES`/`WAVES`/`ROUGH`), `photo_ref`, `notes`, `observer_owner_id`, `observer_user_id`, `method` (`VISUAL`/`ANEMOMETER`/`PHOTO`), `verification` (`PENDING`/`ACCEPTED`/`REJECTED`) | Μόνο εξουσιοδοτημένοι· ποτέ ανώνυμοι επισκέπτες (spec §26, έγγραφο 10) |

### 4.2 Καιρός, θάλασσα, προειδοποιήσεις (κοινά)

| Πίνακας | Κύρια πεδία | Σημειώσεις |
|---|---|---|
| `forecast_points` | `id`, `destination_id`, `kind` (`WEATHER`/`MARINE`), `provider`, `model`, `lat`, `lon` (ζητούμενο), `cell_lat`, `cell_lon` (επιστρεφόμενο), `resolution_km` | Πολλές παραλίες μοιράζονται σημείο → λιγότερες κλήσεις |
| `beach_forecast_points` | `segment_id`, `point_id`, `distance_km` | Απόσταση κελιού από την παραλία (spec §6) |
| `weather_provider_runs` / `marine_provider_runs` | `id`, `point_id`, `provider`, `model`, `model_run_at`, `available_at`, `fetched_at`, `horizon_h`, `status` (`OK`/`PARTIAL`/`FAILED`), `error`, `raw_sha256`, `http_status`, `duration_ms` | Ένα run = μία λήψη ενός σημείου |
| `hourly_forecasts` | `run_id`, `valid_at`, και τα πεδία του spec §8 (`air_temperature_c`, `apparent_temperature_c`, `wind_speed_ms`, `wind_direction_deg`, `wind_gust_ms`, `cloud_cover_pct`, `precip_prob_pct`, `precip_mm`, `uv_index`, `sunshine_s`, `sea_temperature_c`, `wave_height_m`, `wave_direction_deg`, `wave_period_s`, `wind_wave_*`, `swell_height_m`, `swell_direction_deg`, `swell_period_s`), `quality_flags` (text[]) | NULL = δεν δόθηκε· **ποτέ 0 στη θέση του άγνωστου** |
| `official_warnings` | `id` (CAP identifier), `issuer` (π.χ. `HNMS`), `source` (`METEOALARM`), `area_codes`, `area_names`, `hazard`, `severity` (`MINOR`/`MODERATE`/`SEVERE`/`EXTREME`), `onset_at`, `expires_at`, `headline` (jsonb ανά γλώσσα όπως δόθηκε), `source_url`, `issued_at`, `first_seen_at`, `last_checked_at`, `status` (`ACTIVE`/`EXPIRED`/`CANCELLED`) | Αυτούσιο κείμενο· ποτέ αναδιατύπωση από AI |
| `warning_feed_checks` | `source`, `checked_at`, `ok`, `error`, `active_count` | Για UNKNOWN όταν ο feed δεν απαντά |

**Διατήρηση:** `hourly_forecasts` 30 ημέρες ολόκληρα· μετά μόνο οι τιμές κοντά στις παρατηρήσεις (για το έγγραφο 11 §Field validation). Runs 180 ημέρες.

### 4.3 Υπολογισμοί (κοινά)

| Πίνακας | Κύρια πεδία |
|---|---|
| `beach_condition_assessments` | `id`, `segment_id`, `valid_at`, `weather_run_id`, `marine_run_id`, `engine_version`, `shore_wind` (0-1 + επίπεδο), `sea_state`, `swell`, `offshore_risk`, `safety_status` (`WARNING`/`CAUTION`/`NO_ACTIVE_WARNING`/`UNKNOWN`), `flags` (text[]), `data_quality` (`GOOD`/`LIMITED`/`POOR`), `computed_at` |

Ένα assessment δεν εξαρτάται από το ξενοδοχείο ή τον επισκέπτη, άρα είναι κοινό.

### 4.4 Ιδιωτικά ξενοδοχείου (με `owner_id`)

| Πίνακας | Κύρια πεδία | Σημειώσεις |
|---|---|---|
| `hotel_destination` | `owner_id`, `destination_id`, `origin_lat`, `origin_lon`, `public_id` (τυχαίο, μη μυστικό, για QR), `enabled`, `attribution_ok` | `public_id` ≠ `owner_id` (έγγραφο 10) |
| `hotel_beaches` | `owner_id`, `beach_id`, `shown` (bool), `sort_hint`, `staff_note_el` | Ποιες δημοσιευμένες παραλίες δείχνει το ξενοδοχείο |
| `hotel_beach_routes` | `owner_id`, `segment_id`, `drive_min`, `walk_min`, `km`, `source` (`GOOGLE_ROUTES`/`MANUAL`), `computed_at` | Μία φορά· επανυπολογισμός μόνο αν αλλάξει η αφετηρία |
| `beach_recommendation_runs` | `id` (UUID, κοινό σε TV και κινητό), `owner_id`, `channel` (`TV`/`MOBILE`/`ASSISTANT`), `prefs` (jsonb ελεγχόμενων τιμών), `day`, `engine_version`, `assessment_ids`, `result` (jsonb), `created_at` | **Χωρίς** στοιχεία επισκέπτη, δωματίου, κράτησης |
| `beach_feedback` | `owner_id`, `recommendation_id`, `beach_id`, `rating` (`GOOD`/`OK`/`BAD`), `reason` (ελεγχόμενο), `created_at` | Ανώνυμο |
| `destination_usage_daily` | `owner_id`, `day`, `channel`, `views`, `recommendations`, `qr_scans`, `assistant_questions` | Μόνο αθροιστικά |

**Προτιμήσεις επισκέπτη:** **δεν** αποθηκεύονται ανά άτομο. Στο κινητό μένουν στον browser (localStorage). Στον server φτάνουν μόνο μέσα στο αίτημα και γράφονται ανώνυμα στο `beach_recommendation_runs.prefs`.

## 5. Δεδομένα που απαιτούνται για τις 20 παραλίες (spec §4)

Κατάλογος του spec: Πίσω Λιβάδι, Λογαράς, Πούντα (ανατ.), Χρυσή Ακτή, Νέα Χρυσή Ακτή, Δρυός, Λολαντώνης, Γλυφά, Τρυπητή, Μώλος, Καλόγερος, Σάντα Μαρία, Κολυμπήθρες, Μοναστήρι, Αλυκή, Φάραγγας, Λιβάδια Παροικιάς, Κριός, Μαρτσέλο, Παρασπόρος.

Διαφορές με τον σημερινό κατάλογο (`lib/tv-beaches.ts`): σήμερα «Δρυός / Λολαντώνης» και «Αλυκή / Πίσω Αλυκή» είναι μία εγγραφή· στο νέο μοντέλο είναι **χωριστές παραλίες**. Αμπελάς, Πιπέρι, Αγία Ειρήνη, Πούντα (δυτική) υπάρχουν σήμερα αλλά όχι στο spec: μένουν `DRAFT` μέχρι απόφαση.

**Προτεραιότητα B1 (κοντά στο ξενοδοχείο, spec §4):** Πίσω Λιβάδι, Λογαράς, Πούντα, Μώλος, Καλόγερος, Χρυσή Ακτή, Νέα Χρυσή Ακτή, Δρυός, Γλυφά, Τρυπητή, Λολαντώνης.

**Ανά παραλία, πριν τη δημοσίευση (spec §4 «Υποχρεωτική επαλήθευση»):**

| Στοιχείο | Ελάχιστο για `PUBLISHED` |
|---|---|
| Θέση | lat/lon επιβεβαιωμένα σε χάρτη + `facing_deg` |
| Βασικά χαρακτηριστικά | coast_type, depth_profile, organization: `VERIFIED` |
| Exposure | 16 τομείς με confidence ≥ `LOW` και πηγή |
| Φωτογραφία | ≥ 1 με άδεια |
| Παροχές | Κάθε παροχή είτε `VERIFIED` είτε ρητά `UNKNOWN` |
| Πρόσβαση | διαδρομή από το ξενοδοχείο (Google ή χειροκίνητη) |
| Μεταφράσεις | όνομα και χαρακτηριστικά από λεξιλόγιο: αυτόματα· ελεύθερα κείμενα: `REVIEWED` στα en· οι υπόλοιπες `MACHINE` με ένδειξη |
| Έγκριση | Επιμελητής ≠ αυτός που έκανε την τελευταία αλλαγή (όταν υπάρχουν ≥ 2 χρήστες) |

## 6. Μετάπτωση από τα σημερινά δεδομένα

1. Script **μόνο ανάγνωσης** διαβάζει `tv_settings.settings_json.beaches` και δημιουργεί `DRAFT` παραλίες + segments.
2. Τα 8 «sheltered» γίνονται αρχικό exposure 16 τομέων με confidence `LOW`, source = «αρχικός κατάλογος PMS».
3. `note` → `beach_local_knowledge` (`staff_note`, `reliability=LOW`).
4. `km/minutes/walkMin` → `hotel_beach_routes` (source `GOOGLE_ROUTES` αν `found`, αλλιώς `MANUAL`).
5. Το JSON **δεν** αλλάζει. Η TV συνεχίζει να το χρησιμοποιεί μέχρι να ενεργοποιηθεί ο νέος οδηγός (διακόπτης ανά ξενοδοχείο).

## 7. Αρχεία που επηρεάζονται (B1/B2)

| Αρχείο | Αλλαγή |
|---|---|
| `server/postgres-schema.sql` | Νέοι πίνακες (μόνο `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`) |
| `lib/destination/vocab.ts` | Ελεγχόμενες τιμές, κοινές με τα `CHECK` |
| `lib/destination/db.ts` | Ανάγνωση/εγγραφή, πάντα με `owner_id` στα ιδιωτικά |
| `scripts/migrate-beaches-from-tv-settings.mjs` | Μετάπτωση §6 (ξαναεκτελέσιμη, δεν διπλασιάζει) |
| `tests/destination-schema.test.ts` | Tests σχήματος (PGlite, όπως τα υπάρχοντα) |

## 8. Εξαρτήσεις

- PostgreSQL ≥ έκδοση του cPanel (jsonb, `CHECK`, `text[]`: ήδη σε χρήση).
- Αποθήκευση φωτογραφιών: ο υπάρχων μηχανισμός αρχείων του PMS (`room-photos`). Επιβεβαίωση χώρου δίσκου.
- Καμία PostGIS. Αποστάσεις με haversine στον κώδικα. Για AvliOS (πολλοί προορισμοί): επανεξέταση PostGIS στον δικό του server.

## 9. Κόστος

- Αποθήκευση: ~20 παραλίες × 3 φωτογραφίες × 3 μεγέθη ≈ < 50 MB. Προγνώσεις 30 ημερών: ~30 σημεία × 24 × 30 × 2 ≈ 43.000 γραμμές/μήνα (μικρό).
- Εργασία επιμέλειας (ο μεγαλύτερος «κόστος»): εκτίμηση 1-2 ώρες ανά παραλία για πρώτη επαλήθευση με επίσκεψη.

## 10. Κίνδυνοι

| # | Κίνδυνος | Μέτρο |
|---|---|---|
| D1 | Λάθος δεδομένα δημοσιεύονται | `PUBLISHED` μόνο με τα ελάχιστα §5 + έγκριση |
| D2 | Ληγμένα δεδομένα (τιμές, ναυαγοσώστης) | `EXPIRED` υπολογίζεται· αναφορά ληγμένων στο PMS· δεν ικανοποιούν MUST_HAVE |
| D3 | Κοινοί πίνακες χωρίς `owner_id`: ένα ξενοδοχείο αλλάζει τα δεδομένα άλλου | Εγγραφή μόνο από ρόλο «επιμελητής προορισμού» (έγγραφο 10) |
| D4 | Φωτογραφία χωρίς δικαιώματα | Δημοσίευση μόνο με `licence` + `approved_by` |
| D5 | Migration | Μόνο προσθήκες· test εφαρμογής σε αντίγραφο (όπως Φ0-Γ) |

## 11. Δοκιμές

Schema validation · λείπουν πεδία · άκυρες συντεταγμένες (εκτός bbox) · διπλά IDs · ληγμένη απόδειξη · `CHECK` απορρίπτει τιμή εκτός λεξιλογίου · NULL ≠ 0 · μετάπτωση ξαναεκτελέσιμη · ιδιωτικά δεδομένα ξενοδοχείου Α αόρατα στο Β (tenant isolation).

## 12. PASS / FAIL (Gate B1: «Verified Content PASS»)

**PASS:** οι 11 κοντινές παραλίες `PUBLISHED` με τα ελάχιστα §5· όλα τα tests §11 περνούν· καμία αλλαγή σε υπάρχοντα πίνακα.
**FAIL:** δημοσιευμένη παραλία με MUST πεδίο `UNVERIFIED`· φωτογραφία χωρίς άδεια· αλλαγή στο `tv_settings`.

## 13. Θέματα προς έγκριση ιδιοκτήτη

1. Ποιος είναι **επιμελητής** των δεδομένων (ιδιοκτήτης, υπάλληλος, εξωτερικός)· ποιος εγκρίνει.
2. Φωτογραφίες: από ποιον, με ποια άδεια.
3. Τι γίνεται με Αμπελά, Πιπέρι, Αγία Ειρήνη, δυτική Πούντα (εκτός spec).
4. Χρόνος για επισκέψεις στις παραλίες (επαλήθευση πεδίου).

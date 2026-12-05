# 04 · WEATHER-MARINE-PROVIDERS-RESEARCH

**Φάση:** B0 · **Ημερομηνία έρευνας:** 5/12/2026 · **Σημείο:** Πίσω Λιβάδι, Πάρος (37.04 N, 25.26 E)

Κάθε ισχυρισμός έχει πηγή. **ΑΝΕΠΙΒΕΒΑΙΩΤΟ** σημαίνει ότι δεν βρέθηκε επίσημη σελίδα που να το λέει. Οι όροι και οι τιμές πρέπει να ξαναελεγχθούν την ημέρα της υπογραφής συνδρομής (αλλάζουν).

---

## 1. Τι υπάρχει ήδη

- Δωρεάν Open-Meteo Forecast και Marine, χωρίς κλειδί, από `lib/tv.ts` και `lib/tv-assistant.ts` (βλ. 02 §1.1).
- Κανένας άλλος πάροχος. Καμία προειδοποίηση. Καμία αναφορά πηγής (attribution) στην οθόνη.

## 2. Πίνακας παρόχων (spec §30)

| Πάροχος | Μεταβλητές | Ανάλυση κοντά στην Πάρο | Βήμα · ορίζοντας · ενημέρωση | Πρόσβαση · όρια | Εμπορική άδεια | Αναφορά πηγής | Cache / αναδιανομή | Κόστος / μήνα | Γνωστά όρια | Εφεδρικός |
|---|---|---|---|---|---|---|---|---|---|---|
| **Open-Meteo Forecast** | temperature_2m, apparent_temperature, wind_speed/direction/gusts_10m, cloud_cover, precipitation(_probability), uv_index, sunshine_duration | best_match: ICON-EU 6.5 km + IFS 9 km / GFS / ICON. ICON-D2 και AROME **δεν** καλύπτουν Ελλάδα | Ωριαίο · έως 16 ημ. · ICON-EU ανά 3 ώρες, IFS ανά 6 ώρες | REST/JSON. Δωρεάν: χωρίς κλειδί. Επί πληρωμή: `customer-api.open-meteo.com` + `apikey`, 1M κλήσεις/μήνα | **Δωρεάν = μόνο μη εμπορική.** Εμπορική: **API Standard** | Σύνδεσμος «Weather data by Open-Meteo.com» δίπλα στα δεδομένα + αναφορά DWD, ECMWF, NOAA, Météo-France | Δεδομένα CC BY 4.0 · κλειδί όχι σε τρίτους | **29 USD** (API Standard) | Πιθανότητα βροχής από ensembles ~25 km· ριπές ECMWF = max 3 ωρών | Ίδιο API με `models=ecmwf_ifs` |
| **Open-Meteo Marine** | wave_height/direction/period, wind_wave_*, swell_wave_* (1ο, 2ο, 3ο), sea_surface_temperature, ocean_current_* | MFWAM 0.08° (~8 km), EWAM 0.05°, ECMWF WAM 9 km | MFWAM 3ωρο, 10 ημ., ανά 12 ώρες · EWAM ωριαίο, 78 ώρες · SST 6ωρο, ανά 24 ώρες | Ίδια με Forecast (`marine-api.open-meteo.com`), `cell_selection=sea` | Ίδια συνδρομή (περιλαμβάνεται) | Open-Meteo + κάθε μοντέλο | ίδια | (στα 29 USD) | «Accuracy at coastal areas is limited … not suitable for coastal navigation» | Copernicus MEDSEA |
| **Copernicus Marine** MEDSEA_ANALYSISFORECAST_WAV_006_017 | VHM0, VMDR, VTM10, VTPK, wind-wave, swell 1 και 2 | **1/24° (~4.2 km)**, παραγωγή ΕΛΚΕΘΕ, με αφομοίωση δορυφόρου | Ωριαίο · 10 ημ. · 2 κύκλοι / ημέρα | Δωρεάν λογαριασμός. Python toolbox `copernicusmarine` (NetCDF/Zarr). **Χωρίς απλό REST/JSON** | **Δωρεάν και για εμπορική χρήση** (παράγωγα έργα «for any purpose») | «Generated using E.U. Copernicus Marine Service Information» + DOI, ορατό στη σελίδα | Καταγραφή χρήσης | 0 € (+ υπολογιστικό κόστος) | Διαθεσιμότητα portal 97%/έτος · χρηματοδότηση έως 30/6/2028 | Open-Meteo Marine |
| **METEOALARM** (Ελλάδα) | Προειδοποιήσεις CAP 1.2 της ΕΜΥ | Περιοχές CAP | Πραγματικός χρόνος· μόνο ενεργές | Atom `feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-greece`, WebSub | Ισοδύναμο CC BY 4.0 με πρόσθετους όρους· εμπορική χρήση δεν απαγορεύεται | Όνομα ΕΜΥ, ώρα έκδοσης, σύνδεσμος meteoalarm.org, **υποχρεωτική δήλωση καθυστέρησης** | Καθυστέρηση **μέσο < 5′, ποτέ > 10′**· τροποποιημένα δίπλα στα αυθεντικά | 0 € | Χωρίς SLA | Σύνδεσμος emy.gr |
| **ΕΜΥ (emy.gr)** | Προειδοποιήσεις καιρού και θάλασσας | — | — | **Δεν βρέθηκε API/RSS/CAP** (ΑΝΕΠΙΒΕΒΑΙΩΤΟ ότι δεν υπάρχει) | «Αναπαραγωγή με αναφορά πηγής»· εμπορική χρήση δεν αναφέρεται ρητά (ΑΝΕΠΙΒΕΒΑΙΩΤΟ) | Όνομα πηγής | — | 0 € | Χωρίς εγγύηση | — |
| **Πολιτική Προστασία** (κίνδυνος πυρκαγιάς) | Κατηγορίες 1-5 | Χάρτης | Ημερήσια, εποχικά | **Μόνο εικόνα JPG**· δεν βρέθηκε feed· 112: δεν βρέθηκε feed (ΑΝΕΠΙΒΕΒΑΙΩΤΟ) | Δεν βρέθηκαν όροι | — | — | — | Όχι αυτόματη ανάλυση | Σύνδεσμος στον χάρτη |
| **POSEIDON (ΕΛΚΕΘΕ)** | WAM 1/30° Αιγαίο | ~3.7 km | 5 ημ. | API μόνο για παρατηρήσεις, με αίτηση | **«Commercial or any other use … prohibited without the permission of HCMR»** | — | — | — | — | **Δεν χρησιμοποιείται** χωρίς γραπτή άδεια |
| **UV** | Open-Meteo `uv_index`, `uv_index_clear_sky`· Air-Quality `uv_index` (CAMS) | CAMS Europe 0.1° | έως 7 ημ., ανά 24 ώρες | Open-Meteo | Στη συνδρομή | CAMS + Open-Meteo | ίδια | (στα 29 USD) | — | Air-Quality API |

**Πηγές:** [Open-Meteo docs](https://open-meteo.com/en/docs) · [DWD](https://open-meteo.com/en/docs/dwd-api) · [ECMWF](https://open-meteo.com/en/docs/ecmwf-api) · [Marine](https://open-meteo.com/en/docs/marine-weather-api) · [Air quality](https://open-meteo.com/en/docs/air-quality-api) · [Terms](https://open-meteo.com/en/terms) · [Pricing](https://open-meteo.com/en/pricing) · [Licence](https://open-meteo.com/en/licence) · [Model updates](https://open-meteo.com/en/docs/model-updates) · [Copernicus product](https://data.marine.copernicus.eu/product/MEDSEA_ANALYSISFORECAST_WAV_006_017/description) · [Copernicus PUM](https://documentation.marine.copernicus.eu/PUM/CMEMS-MED-PUM-006-017.pdf) · [Copernicus licence/SLA](https://marine.copernicus.eu/user-corner/service-commitments-and-licence) · [Copernicus toolbox](https://help.marine.copernicus.eu/en/articles/7949409-copernicus-marine-toolbox-introduction) · [METEOALARM feeds](https://feeds.meteoalarm.org/) · [METEOALARM T&C](https://meteoalarm.org/en/live/page/terms-and-conditions) · [METEOALARM redistribution](https://meteoalarm.org/en/live/page/redistribution-hub) · [ΕΜΥ όροι](https://www.emy.gr/en/terms-of-use) · [ΕΜΥ προειδοποιήσεις](https://www.emy.gr/en/warnings?tab=sea-regions) · [Πολιτική Προστασία](https://civilprotection.gov.gr/en/xartis) · [POSEIDON όροι](https://poseidon.hcmr.gr/terms-use-disclaimer)

## 3. Συμβάσεις διεύθυνσης (spec §11: «απαγορεύονται σφάλματα 180°»)

| Μέγεθος | Σύμβαση | Πηγή |
|---|---|---|
| Κύματα Open-Meteo (wave, wind-wave, swell) | **από** πού έρχονται· 0° = από βορρά | Marine docs |
| Ρεύματα Open-Meteo | **προς** τα πού πάνε· 0° = προς βορρά | Marine docs |
| Copernicus VMDR, swell, wind-wave | **από** (standard names `…_from_direction`) | Product, PUM |
| Άνεμος Open-Meteo `wind_direction_10m` | Μετεωρολογικό πρότυπο = **από**. Η τεκμηρίωση **δεν** το γράφει ρητά (ΑΝΕΠΙΒΕΒΑΙΩΤΟ) | ECMWF docs |

**Κανόνας υλοποίησης:** εσωτερικά **κάθε** διεύθυνση αποθηκεύεται ως «**από**». Τα ρεύματα μετατρέπονται (+180°) στη λήψη, με test. Ο άνεμος επαληθεύεται στην B2 με σύγκριση από U/V συνιστώσες (test με γνωστή μέρα μελτεμιού: βοριάς → ~0°).

## 4. Χρόνοι και model run

- `timezone=Europe/Athens` δίνει **ένα σταθερό offset** για όλο το διάστημα· αγνοεί αλλαγή θερινής ώρας μέσα στο διάστημα. **Απόφαση:** λήψη με `timeformat=unixtime` → αποθήκευση UTC → μετατροπή σε Europe/Athens μόνο στην εμφάνιση.
- `generationtime_ms` **δεν** είναι model run.
- Model run: `…/data/<model>/static/meta.json` → `last_run_initialisation_time`, `last_run_availability_time`, `update_interval_seconds`. Δεν μετρά στα όρια. Πρόταση Open-Meteo: αναμονή 10′ μετά τη διαθεσιμότητα.
- Με `best_match` **δεν** φαίνεται ποιο μοντέλο έδωσε κάθε τιμή. **Απόφαση:** καρφωμένα μοντέλα (`models=icon_eu,ecmwf_ifs` για καιρό· `meteofrance_wave,ecmwf_wam` για θάλασσα) ώστε κάθε γραμμή να έχει provider, model και run. Το `best_match` μόνο για σύγκριση στην B2.

## 5. Ακρίβεια κοντά στην ακτή (spec §6)

- Το κελί κύματος 8 km (MFWAM) ή 4.2 km (Copernicus) **δεν** είναι η θάλασσα μέσα σε κόλπο. Αποθηκεύονται: συντεταγμένες κελιού, απόσταση από την παραλία, ανάλυση, model run, ορίζοντας, quality flags.
- Το UI γράφει «**περιφερειακή πρόγνωση ανοιχτής θάλασσας**», όχι «κύμα στην παραλία». Η μετάφραση σε κατάσταση ακτής γίνεται από το exposure profile (έγγραφο 05) με δηλωμένη εμπιστοσύνη.

## 6. Πρόταση πηγών

| Δεδομένο | Κύρια | Εφεδρική / έλεγχος |
|---|---|---|
| Αέρας, άνεμος, ριπές, σύννεφα, βροχή, ηλιοφάνεια | Open-Meteo Forecast, `icon_eu` (επί πληρωμή) | ίδιο API, `ecmwf_ifs` |
| Κύμα, swell | Open-Meteo Marine, `meteofrance_wave` | `ecmwf_wam`· φάση 2: Copernicus MEDSEA (batch 2×/ημέρα) |
| Θερμοκρασία θάλασσας | Open-Meteo Marine SST | Copernicus Med physics (ΑΝΕΠΙΒΕΒΑΙΩΤΟ, μη ερευνημένο) |
| UV | Open-Meteo `uv_index` | Air-Quality `uv_index` (CAMS) |
| Επίσημες προειδοποιήσεις | METEOALARM Ελλάδα (Atom/CAP + WebSub) | Σύνδεσμος emy.gr |
| Κίνδυνος πυρκαγιάς | Μόνο σύνδεσμος στον χάρτη της Πολιτικής Προστασίας | — |
| **Όχι** | POSEIDON (χωρίς γραπτή άδεια) | — |

**Copernicus στη φάση 1;** Όχι. Θέλει Python toolbox και NetCDF στο cPanel (άγνωστο αν επιτρέπεται, ~80 MB ανά αρχείο). Προτείνεται ως δοκιμή στη B2 μόνο αν η σύγκριση πεδίου (έγγραφο 11) δείξει ότι το 8 km δεν αρκεί.

## 7. Λειτουργικό κόστος

| Στοιχείο | Φάση 1 (1 ξενοδοχείο) | Σημείωση |
|---|---|---|
| Open-Meteo API Standard | **29 USD/μήνα** | 1M κλήσεις. Εκτίμηση χρήσης: 20 παραλίες × 2 σημεία grid (πολλές μοιράζονται κελί) × 2 μοντέλα × 24 λήψεις/ημέρα ≈ **< 60.000/μήνα** |
| METEOALARM | 0 | Polling ανά 2-5′ ή WebSub |
| Copernicus (αν χρειαστεί) | 0 + CPU | Batch 2×/ημέρα |
| Anthropic (βοηθός) | Υπάρχον κόστος, ανά ερώτηση | Βλ. 06 §7 |
| Google Routes (διαδρομές) | Υπάρχον κλειδί, υπολογίζεται **μία φορά** ανά παραλία/ξενοδοχείο | Βλ. 03 |

## 8. Κίνδυνοι

| # | Κίνδυνος | Μέτρο |
|---|---|---|
| P1 | **Σημερινή δωρεάν χρήση Open-Meteo από ξενοδοχείο = εμπορική** | Συνδρομή πριν από οποιαδήποτε νέα λειτουργία (απόφαση ιδιοκτήτη) |
| P2 | Ένα κλειδί για πολλά ξενοδοχεία (AvliOS) | Ερώτηση στο info@open-meteo.com πριν από 2ο ξενοδοχείο |
| P3 | Καθυστέρηση προειδοποιήσεων > 10′ (όρος METEOALARM) | Polling ≤ 5′, παρακολούθηση ηλικίας, «UNKNOWN» αν ο feed δεν απαντά |
| P4 | Πάροχος εκτός λειτουργίας | Εφεδρικό μοντέλο· αλλιώς «δεν υπάρχει τρέχουσα πρόγνωση», ποτέ η παλιά ως σημερινή |
| P5 | Ευθύνη | Δήλωση «ενδεικτική εκτίμηση, όχι για ναυσιπλοΐα ή ασφάλεια κολύμβησης» σε TV και κινητό |
| P6 | Copernicus χρηματοδότηση έως 6/2028 | Μόνο εφεδρικός |

## 9. Δοκιμές (B2)

- Σύμβαση διεύθυνσης ανέμου (U/V) και κυμάτων· ρεύματα «προς» → «από».
- Σύγκριση `best_match` με καρφωμένα μοντέλα στο σημείο του ξενοδοχείου.
- `forecast_days` Marine: η τεκμηρίωση λέει 0-8 στον πίνακα και έως 16 στο κείμενο. Δοκιμή.
- Ποιο κελί επιστρέφεται για κάθε παραλία (`cell_selection=sea`), απόσταση.
- Χρόνος από έκδοση προειδοποίησης στο METEOALARM έως εμφάνιση (< 10′).

## 10. PASS / FAIL

**PASS:** κάθε πάροχος παραγωγής έχει εμπορική άδεια σε ισχύ, attribution σε TV και κινητό, εφεδρικό, παρακολούθηση.
**FAIL:** οποιαδήποτε κλήση σε δωρεάν μη εμπορικό API από την παραγωγή· προειδοποίηση με καθυστέρηση > 10′ χωρίς ένδειξη· POSEIDON χωρίς άδεια.

## 11. Θέματα προς έγκριση ιδιοκτήτη

1. **Συνδρομή Open-Meteo API Standard, 29 USD/μήνα** (καλύπτει και τη σημερινή TV).
2. Αναφορά πηγών στην οθόνη TV και στο κινητό (μικρή γραμμή στο κάτω μέρος).
3. Δήλωση «ενδεικτική εκτίμηση, όχι πιστοποίηση ασφάλειας».
4. Δωρεάν λογαριασμός Copernicus Marine (μόνο αν χρειαστεί στη B2).
5. Ερωτήσεις προς Open-Meteo (πολλά ξενοδοχεία, σύμβαση ανέμου) και ΕΜΥ (feed, εμπορική χρήση). Ποιος τις στέλνει.

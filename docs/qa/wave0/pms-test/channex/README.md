# Channex staging στο pms-test (Β3 / προετοιμασία M2b)

| Βήμα | Αποτέλεσμα | Απόδειξη |
|---|---|---|
| Ρυθμίσεις: Channex, environment **staging**, pushRates no, κλειδί αποθηκευμένο (όχι στο chat) | ✅ | `1-pms-channex-settings-staging.png` |
| Έλεγχος σύνδεσης πριν την αντιστοίχιση: staging.channex.io OK, 1 τύπος δωματίου | ✅ (χωρίς αντιστοίχιση) | `2-connection-check-before-mapping.png` |
| Αντιστοίχιση «test» → «test» | ✅ | — |
| Rate plan: με το πακέτο `55608c4a` ο έλεγχος έλεγε «δεν ανήκει σε αυτόν τον τύπο» — σφάλμα κώδικα (Channex δίνει τον τύπο στο `relationships.room_type`), διορθώθηκε στο 3a94d7c | ✅ με το πακέτο `9c246d3f`: «test»: περιορισμοί → rate plan «Standard» | `3-check-after-rateplan-fix-9c246d3f.png` (8/12/2026) |
| Διαθεσιμότητα 14 ημερών PMS ↔ Channex | ❌ πριν την πρώτη αποστολή (Channex 0, PMS 1–3) | `3-…` |
| «Πλήρης συγχρονισμός» + μία χειροκίνητη εκτέλεση ως corali (8/12/2026): «Channel sync: 14 availability range(s) sent, 0 beyond the horizon, 26 past, 501 restriction day(s), 0 rate day(s), 0 OTA revision(s) imported.» | ✅ | κείμενο Terminal του ιδιοκτήτη στο chat |
| Νέος έλεγχος: όλα ✅ — «Η διαθεσιμότητα στο Channex ταιριάζει με το PMS για τις επόμενες 14 ημέρες», καμία κράτηση OTA σε αναμονή, «Τελευταία επιτυχής εκτέλεση πριν 1′»· ουρά 0 σε αναμονή · 14 εστάλησαν · 0 αποτυχίες | ✅ | `4-check-all-green-after-first-sync.png` |

| Cron στο cPanel (8/12/2026): `* * * * *` `cd /home/corali/apps-test/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-channel-sync.mjs >/dev/null 2>&1` — μόνο **apps-test**· τα 6 cron της παραγωγής (`apps`, wp-cron) αμετάβλητα, η παραγωγή **δεν** έχει channel-sync | ✅ | `5-cpanel-cron-apps-test-channel-sync.png` |
| Έλεγχος μετά το cron: όλα ✅, «Τελευταία επιτυχής εκτέλεση πριν 1′» (το cron τρέχει μόνο του) | ✅ | `6-check-cron-running.png` |
| **Προϋποθέσεις ενεργοποίησης (500 ημέρες)**, 8/12/2026 3:10:08 μ.μ.: ✅ «Επαληθευμένη αντιστοίχιση τύπων δωματίων και rate plans με το Channex — 2 αντιστοιχίσεις τύπων / rate plans επαληθεύτηκαν» · ✅ «Αρχική πλήρης σύγκριση διαθεσιμότητας PMS ↔ Channex χωρίς διαφορές — ταιριάζει για τις επόμενες 500 ημέρες»· κατάσταση ακόμη TESTING, το κουμπί «Ενεργοποίηση» ενεργό | ✅ | `7-activation-prerequisites-500d-ok.png` |
Επόμενα αρχικά (μόνο προς staging, δοκιμαστικό property — καμία πραγματική OTA): «Πλήρης συγχρονισμός» (μόνο βάζει στην ουρά) → μία χειροκίνητη εκτέλεση του cron ως χρήστης corali → νέος έλεγχος → cron κάθε λεπτό. «Ενεργοποίηση» **όχι** ακόμη.

## SHA-256

```
8ff80840c8f53723f95455153057dc391799edbf9741d7a72792ba98381b794f  1-pms-channex-settings-staging.png
f47282bfea7899972dc351c9a9e0335920094f62f1a58bf10920492e66aeb576  2-connection-check-before-mapping.png
619fbe06528663c8676e8da4963a530c1eb0e05ff5417ce6f726d1a9311d95d0  3-check-after-rateplan-fix-9c246d3f.png
928772b1fbd0560f066941abe765cfd3c0ee927ecf37332acd387f939d2ae55c  4-check-all-green-after-first-sync.png
bafa0eeaf9aaa74c688e8703533356074e62ad1c3b857060d90fd187ec3dac0e  5-cpanel-cron-apps-test-channel-sync.png
7e0e0aee7277e349f2d108f9678dcc26bf95cabde9069592aa7b3f7261279f2b  6-check-cron-running.png
233327ca5a895fc31fdc1943ac7f0edacd40e587fecd0967117daf32d3963db7  7-activation-prerequisites-500d-ok.png
```

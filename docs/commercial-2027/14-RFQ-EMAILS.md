# RFQ — three emails ready to send (Directive 2027 §6)

Status: **DRAFTS. Not sent.** Sending, any trial, sign-up, subscription or spend needs the owner's separate written approval.
Prepared: 6 December 2026. Questions: `13-RFQ-OTA-PRICE-DATA.md` (sections A–E) — attach that list (without this page) or paste it under the email.

## Σύντομα (για τον ιδιοκτήτη)

- Τρία έτοιμα email: **Hotelchamp (RateBeat)**, **AboutHotelier** (στα ελληνικά), **The Hotels Network / Lighthouse Direct**.
- Πριν σταλούν, συμπληρώστε μόνο τα πεδία σε [αγκύλες]: το email του ξενοδοχείου, το όνομα υπογραφής, και (αν διαφέρει) τον αριθμό δωματίων και τους μήνες λειτουργίας.
- Ζητάμε **μόνο προσφορά**. Γράφουμε ρητά: καμία δοκιμή, καμία συνδρομή, κανένα script στο site, κανένα προσωπικό δεδομένο επισκεπτών.
- Ζητάμε τιμή σε **4 κλίμακες κλήσεων API** (5.000 / 20.000 / 50.000 / 100.000 τον μήνα), **παύση εκτός σεζόν**, και αν γίνεται αργότερα **δεύτερο ξενοδοχείο** ή χρήση από άλλα ξενοδοχεία μέσω του PMS μας.
- Στέλνεται από το email του ξενοδοχείου, ένα μήνυμα ανά εταιρεία, **χωρίς** συνημμένα με στοιχεία πελατών ή κρατήσεων.

## Hotel details used in all three (please check)

| Field | Value | Source |
|---|---|---|
| Hotel | Hotel Corali, small family hotel | PMS (guest assistant text) |
| Location | Piso Livadi, Paros, Cyclades, Greece | PMS |
| Website / own booking engine | https://www.hotelcorali.gr · https://booking.hotelcorali.gr | PMS configuration |
| Rooms | **30** — [confirm] | Plan documents (12-PRICE-COMPARISON-PROVIDERS) |
| Season | about **May–October** — [confirm exact months] | to be confirmed by the owner |
| Main OTAs | Booking.com, Expedia (others if listed) — [confirm] | PMS channels |
| Reply to | [hotel email] | owner fills in |
| Signature | [name, Hotel Corali] | owner fills in |

---

## Email 1 — Hotelchamp (RateBeat)

**To:** [sales contact from hotelchamp.com — the owner picks the address on the site]
**Subject:** Request for quote — API-only OTA rate data for Hotel Corali (Paros, 30 rooms)

Dear Hotelchamp team,

We are Hotel Corali, a 30-room family hotel in Piso Livadi, Paros (Greece), open about May–October. Our own website (www.hotelcorali.gr) uses our own booking engine (booking.hotelcorali.gr), built into our PMS.

We would like a written quote for **API-only access to OTA rate data** (RateBeat or equivalent), which our server would call and show inside **our own** booking widget next to our direct price.

To be clear about what we are not asking for:
- no hosted widget or JavaScript tag on our site, and no visitor tracking or personal data sent to you;
- no trial, sign-up or subscription at this stage — a written answer and quote only.

Please answer the attached questions (sections A–E) in writing. The most important for us:
1. **Data source and rights** (A1–A4): how you obtain each OTA price, and whether you hold a licence that allows a hotel to display it on its own website.
2. **Comparability and age** (A5–A9): same dates, guests, room, board, cancellation policy, taxes; a timestamp per price.
3. **API cost bands** (C6–C7): price for up to 5 000, 20 000, 50 000 and 100 000 calls per month, and what one "call" costs you to serve.
4. **Season** (E1–E3): seasonal pricing, or pausing the subscription in the closed months without new set-up fees.
5. **Future use** (E4–E5): price for a second property, and whether your API may be used inside a PMS that serves other small hotels.

Thank you — we will compare the written answers with two other providers and reply either way.

Kind regards,
[name]
Hotel Corali · Piso Livadi, Paros · www.hotelcorali.gr
[hotel email]

---

## Email 2 — AboutHotelier (στα ελληνικά)

**Προς:** [email πωλήσεων από το abouthotelier.com — το επιλέγει ο ιδιοκτήτης]
**Θέμα:** Αίτημα προσφοράς — τιμές OTA μόνο μέσω API για το Hotel Corali (Πάρος, 30 δωμάτια)

Καλημέρα σας,

Είμαστε το Hotel Corali, οικογενειακό ξενοδοχείο 30 δωματίων στο Πίσω Λιβάδι της Πάρου, ανοιχτό περίπου Μάιο–Οκτώβριο. Στο site μας (www.hotelcorali.gr) έχουμε δική μας μηχανή κρατήσεων (booking.hotelcorali.gr), μέσα στο PMS μας.

Θα θέλαμε γραπτή προσφορά για **πρόσβαση μόνο μέσω API σε τιμές OTA** (π.χ. Ratestrip / Auto Price Tracking), τις οποίες θα καλεί ο server μας και θα δείχνει **το δικό μας** widget δίπλα στην απευθείας τιμή μας.

Για να είμαστε σαφείς:
- δεν θέλουμε δικό σας widget ή script στο site μας, ούτε αποστολή προσωπικών δεδομένων επισκεπτών·
- σε αυτό το στάδιο **δεν** ξεκινάμε δοκιμή, εγγραφή ή συνδρομή — μόνο γραπτή απάντηση και προσφορά.

Παρακαλούμε απαντήστε γραπτά στις συνημμένες ερωτήσεις (ενότητες A–E). Τα πιο σημαντικά για εμάς:
1. **Πηγή και δικαιώματα** (A1–A4): πώς παίρνετε κάθε τιμή OTA και αν έχετε άδεια που επιτρέπει σε ξενοδοχείο να τη δείχνει στο δικό του site.
2. **Συγκρισιμότητα και φρεσκάδα** (A5–A9): ίδιες ημερομηνίες, άτομα, δωμάτιο, διατροφή, πολιτική ακύρωσης, φόροι· ώρα λήψης ανά τιμή.
3. **Κόστος ανά κλίμακα κλήσεων API** (C6–C7): έως 5.000, 20.000, 50.000 και 100.000 κλήσεις τον μήνα, και πώς χρεώνεται μία κλήση.
4. **Σεζόν** (E1–E3): εποχική τιμή ή παύση της συνδρομής τους κλειστούς μήνες χωρίς νέο κόστος ενεργοποίησης.
5. **Μελλοντική χρήση** (E4–E5): τιμή για δεύτερο κατάλυμα, και αν επιτρέπεται χρήση του API σας μέσα σε PMS που εξυπηρετεί άλλα μικρά ξενοδοχεία.

Σας ευχαριστούμε. Θα συγκρίνουμε τις γραπτές απαντήσεις με δύο ακόμη παρόχους και θα σας απαντήσουμε σε κάθε περίπτωση.

Με εκτίμηση,
[όνομα]
Hotel Corali · Πίσω Λιβάδι, Πάρος · www.hotelcorali.gr
[email ξενοδοχείου]

---

## Email 3 — The Hotels Network / Lighthouse Direct

**To:** [sales contact from thehotelsnetwork.com or mylighthouse.com — the owner picks the address on the site]
**Subject:** Request for quote — API-only OTA rate data for Hotel Corali (Paros, 30 rooms)

Dear team,

We are Hotel Corali, a 30-room family hotel in Piso Livadi, Paros (Greece), open about May–October, with our own booking engine (booking.hotelcorali.gr) built into our PMS.

We would like a written quote for **API-only access to OTA rate data** from your price-comparison / disparity product, which our server would call and show inside **our own** booking widget next to our direct price.

We are not asking for a hosted widget, a JavaScript tag, visitor tracking or personalisation, and we will not start a trial or subscription at this stage — a written answer and quote only.

Please answer the attached questions (sections A–E) in writing. In particular:
1. **Data source and rights** (A1–A4): whether the widget data comes from licensed OTA feeds or from page collection, and whether a hotel may display it on its own website under your licence.
2. **Comparability and age** (A5–A9), including the timestamp and evidence (e.g. capture) per price.
3. **API cost bands** (C6–C7): up to 5 000, 20 000, 50 000 and 100 000 calls per month, and what counts as one charged call.
4. **Season** (E1–E3): seasonal pricing, or pausing during the closed months without a new set-up fee.
5. **Future use** (E4–E5): a second property, and use of the API inside a PMS that serves other small hotels.

Thank you — we will compare the written answers with two other providers and reply either way.

Kind regards,
[name]
Hotel Corali · Piso Livadi, Paros · www.hotelcorali.gr
[hotel email]

---

## After sending (only with approval)

1. Save each answer under `docs/commercial-2027/rfq-answers/<provider>.md` (no prices invented — "not stated" stays "not stated").
2. Score in the table of `13-RFQ-OTA-PRICE-DATA.md`. The gate (documented lawful source) comes first.
3. Lawyer review of the written answers before any OTA price is shown.
4. Selection, contract, trial and spend: separate owner decisions.

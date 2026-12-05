# Σύγκριση τιμής «απευθείας vs OTA» στο site του ξενοδοχείου — Έρευνα παρόχων

Ημερομηνία έρευνας: 5 Δεκεμβρίου 2026. Μόνο δημόσιες πηγές στο διαδίκτυο. Δεν κάναμε εγγραφή, δεν ζητήσαμε δοκιμή, δεν μιλήσαμε με κανέναν πάροχο.

Σημάδια στο κείμενο:
- **[ΠΗΓΗ]**: το λέει ο ίδιος ο πάροχος ή επίσημο έγγραφο (ο σύνδεσμος υπάρχει στο τέλος κάθε ενότητας ή στο Παράρτημα).
- **[ΑΝΕΠΙΒΕΒΑΙΩΤΟ]**: δεν το βρήκαμε γραμμένο σε επίσημη πηγή. Πρέπει να το ρωτήσουμε.

---

## 1. Η σύντομη απάντηση

1. **Κανένας πάροχος δεν γράφει δημόσια ότι παίρνει τις τιμές του Booking.com ή της Expedia με άδεια από αυτές.**
2. Ο μεγαλύτερος πάροχος (Triptease) γράφει ανοιχτά ότι παίρνει τις τιμές με **«real-time scraping»**, δηλαδή διαβάζει αυτόματα τις σελίδες των OTA. [ΠΗΓΗ: triptease.com/price-match, ενότητα FAQ]
3. Η Lighthouse (που αγόρασε το The Hotels Network) γράφει ότι «σαρώνει» πάνω από 200 εκατομμύρια σελίδες τη μέρα. [ΠΗΓΗ: mylighthouse.com]
4. Το Booking.com, στους κανόνες του API του, **απαγορεύει** την αποθήκευση (cache) τιμών και την προώθηση των δεδομένων σε τρίτους. [ΠΗΓΗ: legacy.developers.booking.com, Usage Rules]
5. Άρα ο κανόνας σας «μόνο από εξουσιοδοτημένο/αδειοδοτημένο πάροχο» **δεν ικανοποιείται σήμερα από κανέναν, με βάση όσα λένε δημόσια.** Πρέπει να το ζητήσουμε γραπτώς από τον καθένα. Αν κανείς δεν το δώσει γραπτώς, η σωστή επιλογή είναι να **μη δείξουμε τιμές OTA**.
6. Η Google **δεν** δίνει τιμές OTA ανά αναζήτηση. Δίνει μόνο συνολικές αναφορές («ήσασταν φθηνότεροι ή όχι») στο Hotel Center. Δεν κάνει για widget. [ΠΗΓΗ: support.google.com/hotelprices]

---

## 2. Οι πάροχοι ένας-ένας (απλά)

### Triptease — Price Check / Price Match
- **Τι κάνει:** Δείχνει στον επισκέπτη την τιμή σας δίπλα στις τιμές των OTA. Αν μια OTA είναι φθηνότερη, μπορεί να του δώσει έκπτωση (κωδικό) για να ισοφαρίσει. [ΠΗΓΗ]
- **Από πού παίρνει τιμές:** «real-time scraping» (γράφεται στο FAQ τους). **Όχι άδεια.** [ΠΗΓΗ]
- **Φρεσκάδα:** «σε πραγματικό χρόνο». Δεν γράφουν αν κρατούν cache και για πόσο. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Σύγκριση ίδιων πραγμάτων (δωμάτιο, άτομα, ακύρωση, διατροφή, φόροι):** Δεν το γράφουν αναλυτικά. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Τιμή:** Μόνο με προσφορά. Το Price Match θέλει και το πακέτο «Messages + DMP». [ΠΗΓΗ]
- **Για 30 δωμάτια:** Μάλλον ακριβό και μεγάλο πακέτο. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Κίνδυνος:** Το 2015 το Booking.com απείλησε με νομικά μέτρα την Triptease για αυτό το widget (αναφέρεται σε άρθρο του 2016). [ΠΗΓΗ: hospitalitynet.org]

### The Hotels Network (THN) — σήμερα μέρος της Lighthouse («Lighthouse Direct»)
- **Τι κάνει:** Widget σύγκρισης τιμών στο site σας, με δυνατότητα αυτόματης έκπτωσης (Price Match). Παρακολουθεί και τις διαφορές τιμών «με screenshots». [ΠΗΓΗ]
- **Από πού παίρνει τιμές:** Δεν το γράφουν. Η μητρική Lighthouse λέει ότι σαρώνει 200+ εκατ. σελίδες/ημέρα. Πιθανότατα scraping. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ για το widget]
- **Φρεσκάδα:** «σε πραγματικό χρόνο». Ισχυρίζονται «100% ακρίβεια τιμής». [ΠΗΓΗ — ισχυρισμός μάρκετινγκ]
- **Σύγκριση ίδιων πραγμάτων:** Δεν το γράφουν αναλυτικά. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Τιμή:** Μόνο με προσφορά. Υπάρχει δωρεάν δοκιμή 30 ημερών (θέλει δική σας έγκριση). [ΠΗΓΗ]

### Hotelchamp — RateBeat
- **Τι κάνει:** Widget που ελέγχει τιμές OTA «σε πραγματικό χρόνο» και δίνει κωδικό ισοφάρισης. Από Φεβρουάριο 2026 πωλείται και μόνο του. [ΠΗΓΗ]
- **Από πού παίρνει τιμές:** Δεν το γράφουν. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Σύγκριση ίδιων πραγμάτων:** Είναι ο **μόνος** που γράφει ρητά ότι ελέγχει «για το ίδιο πλαίσιο αναζήτησης (ημερομηνίες, άτομα, φόροι και πολιτικές)». Δεν αναφέρει τύπο δωματίου ή διατροφή. [ΠΗΓΗ]
- **Τιμή:** Δωρεάν 2 μήνες, χωρίς κάρτα. Μετά άγνωστη. Το ευρύτερο πακέτο (Convert) αναφέρεται «από $200/μήνα» σε site σύγκρισης. [ΠΗΓΗ: hoteltechreport.com — όχι επίσημη τιμή]
- **Για 30 δωμάτια:** Το πιο «ελαφρύ» και φθηνό να δοκιμαστεί.

### Mirai — «Price comparison & Parity»
- **Τι κάνει:** Ενότητα μέσα στη **δική τους** μηχανή κρατήσεων. Δουλεύει μόνο αν χρησιμοποιείτε Mirai. [ΠΗΓΗ]
- **Από πού παίρνει τιμές:** Δεν λένε. Λένε ότι ελέγχουν πάντα την **έκδοση κινητού** της OTA και από τη **χώρα του πελάτη**. Αυτό μοιάζει με αυτόματη ανάγνωση σελίδων. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Φρεσκάδα:** Γράφουν ρητά «σε πραγματικό χρόνο, δεν δείχνουμε cache». [ΠΗΓΗ] Αυτό ταιριάζει με τον κανόνα σας.
- **Σύγκριση:** Λαμβάνουν υπόψη νόμισμα και φόρους. [ΠΗΓΗ] Δωμάτιο/διατροφή/ακύρωση: δεν το γράφουν. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Προσοχή:** Δείχνουν **μόνο** OTA που είναι ίδιες ή ακριβότερες. Δεν δείχνουν ποτέ φθηνότερη OTA. [ΠΗΓΗ] Αυτό μπορεί να θεωρηθεί επιλεκτική (μη ειλικρινής) σύγκριση.
- **Για εσάς:** Μόνο αν αλλάξετε μηχανή κρατήσεων. Μεγάλο έργο.

### Bookassist, RateGain, SiteMinder
- **Bookassist:** Το HotelTechReport γράφει ότι η μηχανή κρατήσεων έχει «widget σύγκρισης τιμών». Στο site τους δεν βρήκαμε περιγραφή. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **RateGain:** Πουλάει εργαλεία παρακολούθησης ισοτιμίας (parity) για το ξενοδοχείο, όχι widget για τον πελάτη. Το HotelTechReport αναφέρει widget στη μηχανή κρατήσεών τους. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **SiteMinder:** Έχει αναφορές «οι τιμές σας vs OTA» για εσάς (εσωτερικά). Το Demand Plus είναι διαφήμιση σε Google/Trivago/Tripadvisor με χρέωση ανά διαμονή, **όχι** σύγκριση τιμών στο site. [ΠΗΓΗ] Η SiteMinder συνεργάζεται με την Triptease για widget. [ΠΗΓΗ]

### Ελληνικές επιλογές
- **AboutHotelier (Ratestrip):** Ελληνική εταιρεία, πακέτα ανά αριθμό δωματίων (υπάρχει πακέτο 11–39 δωμάτια) με «Auto Price Tracking» και «Parity Alert». Δεν δείχνουν τιμές ευρώ στη σελίδα ούτε πώς παίρνουν τις τιμές OTA. [ΠΗΓΗ για πακέτα, ΑΝΕΠΙΒΕΒΑΙΩΤΟ για τα υπόλοιπα]
- **Everyglobe + WebHotelier:** Το 2016 υπήρχε widget αποκλειστικά για τη μηχανή WebHotelier. Δεν ξέρουμε αν υπάρχει ακόμα. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]

### Makcorps και Xotelo (API για προγραμματιστές)
- **Makcorps:** Δίνει τιμές από «200+ OTA». Στο δικό τους άρθρο λένε ότι είναι τρόπος να πάρεις τιμές **«χωρίς να είσαι επίσημος συνεργάτης»** του Booking/Expedia. Δηλαδή **όχι άδεια**. [ΠΗΓΗ] **Δεν το προτείνουμε.**
- **Xotelo:** Δωρεάν API «βασισμένο στο TripAdvisor». Δίνει μία τιμή ανά νύχτα ανά OTA, χωρίς τύπο δωματίου, διατροφή ή ακύρωση. [ΠΗΓΗ] **Αποτυγχάνει στον κανόνα «ίδια πράγματα». Δεν το προτείνουμε.**

### Google (Hotel Center / Δωρεάν σύνδεσμοι κρατήσεων)
- Η Google **δεν** σας δίνει τιμές OTA για κάθε αναζήτηση.
- Δίνει μόνο αναφορά: «η τιμή σας ήταν η χαμηλότερη / ισοβαθμούσε / δεν ήταν», και ποσοστό διαφοράς, με φόρους. [ΠΗΓΗ] Χρήσιμο για εσάς, **όχι** για widget.

### Το ίδιο το Booking.com (Demand API)
- Είναι ο μόνος **νόμιμος δρόμος** να πάρετε τιμή του Booking.com. Θέλει να γίνετε «Managed Affiliate Partner» με σύμβαση. [ΠΗΓΗ]
- Κανόνες: **καμία αποθήκευση τιμών**, καμία αλλαγή στην τιμή, **κανένα δόσιμο δεδομένων σε τρίτους**. Για «σύγκριση τιμών» δεν επιτρέπεται να χρησιμοποιήσετε το δικό τους περιεχόμενο (φωτογραφίες, περιγραφές). [ΠΗΓΗ]
- Δεν ξέρουμε αν το Booking.com δέχεται ένα ξενοδοχείο ως affiliate για να δείχνει τη δική του τιμή δίπλα στην απευθείας. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ] Αν ναι, καλύπτει **μόνο** το Booking.com.

---

## 3. Νομικά και όροι OTA (απλά)

- **Επιτρέπεται να έχετε φθηνότερη τιμή στο site σας;** Ναι. Από 14/11/2024 το Booking.com υπάγεται στον κανονισμό DMA της ΕΕ. Απαγορεύονται οι ρήτρες «ίδιας τιμής» (parity). [ΠΗΓΗ: ec.europa.eu]
- **Επιτρέπεται να δείχνετε την τιμή του Booking.com;** Αυτό είναι άλλο θέμα. Οι όροι του Booking.com απαγορεύουν το scraping (αναφέρεται σε δικαστικό έγγραφο Ryanair κατά Booking, 2020). [ΠΗΓΗ] Αν ο πάροχος κάνει scraping, ο κίνδυνος υπάρχει, ακόμα κι αν δεν το κάνετε εσείς.
- **Η τιμή που βλέπει ο πελάτης στην OTA αλλάζει** ανάλογα με τη χώρα, τη συσκευή, τα cookies και κρυφά κουπόνια. Ένα άρθρο-δοκιμή έδειξε 5 διαφορετικές τιμές για την ίδια διαμονή. [ΠΗΓΗ: directyourbookings.com, 2019] Άρα κανένα widget δεν μπορεί να εγγυηθεί ότι δείχνει «την» τιμή που θα δει ο πελάτης.
- **GDPR:** Τα widget αυτά διαβάζουν IP/χώρα και βάζουν cookies. Χρειάζεται σύμβαση επεξεργασίας δεδομένων (DPA) και συναίνεση cookies. Δεν ελέγξαμε τις συμβάσεις τους. [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]
- **Παραπλανητική σύγκριση:** Η σύγκριση πρέπει να είναι «ίδιο με ίδιο». Αν δείξουμε φθηνότερο δωμάτιο χωρίς πρωινό απέναντι σε ακριβότερο με πρωινό, είναι παραπλανητικό. Αυτό το ζητάτε ήδη στον κανόνα 3. (Δεν κάναμε νομική έρευνα για ελληνικό/ευρωπαϊκό δίκαιο καταναλωτή.) [ΑΝΕΠΙΒΕΒΑΙΩΤΟ]

---

## 4. Πίνακας με μια ματιά

| Πάροχος | Άδεια από OTA; | Ζωντανή τιμή; | Ίδιο δωμάτιο/διατροφή/ακύρωση/φόροι; | Widget | Τιμή | Για 30 δωμάτια |
|---|---|---|---|---|---|---|
| Triptease | **Όχι — scraping (το λένε)** | Ναι (λένε) | Δεν το λένε | Ναι | Προσφορά | Μάλλον ακριβό |
| THN / Lighthouse | Δεν το λένε (πιθανό scraping) | Ναι (λένε) | Δεν το λένε | Ναι | Προσφορά, δοκιμή 30 ημ. | Πιθανό |
| Hotelchamp RateBeat | Δεν το λένε | Ναι (λένε) | Ημερ., άτομα, φόροι, πολιτικές (λένε) | Ναι | Δωρεάν 2 μήνες, μετά άγνωστο | Καλό |
| Mirai | Δεν το λένε | Ναι, χωρίς cache (λένε) | Νόμισμα, φόροι | Μόνο με μηχανή Mirai | Προσφορά | Μόνο με αλλαγή μηχανής |
| AboutHotelier | Δεν το λένε | Άγνωστο | Άγνωστο | Ναι | Ανά δωμάτια, χωρίς ποσά | Ελληνικό, πιθανό |
| Makcorps | **Όχι (λένε «χωρίς συνεργασία»)** | Ναι | Μερικώς | Όχι, API | Μετρητής κλήσεων | Όχι |
| Xotelo | Όχι | Ναι | **Όχι** | Όχι, API | Δωρεάν | Όχι |
| Google | — | Όχι για widget | Συνολικά, με φόρους | Όχι | Δωρεάν | Μόνο για αναφορές |
| Booking.com Demand API | **Ναι (επίσημο)** | Ναι, απαγορεύεται cache | Ναι (δίνει πλήρη στοιχεία τιμής) | Όχι, API | Σύμβαση affiliate | Μόνο Booking, αβέβαιη επιλεξιμότητα |

---

## 5. Σύσταση

### Ποιους να ρωτήσουμε για προσφορά (2–3)
1. **Hotelchamp (RateBeat)** — Μικρό, φτιαγμένο για widget, και το μόνο που γράφει ότι ταιριάζει ημερομηνίες, άτομα, φόρους και πολιτικές.
2. **The Hotels Network / Lighthouse Direct** — Μεγάλος πάροχος, έχει και αναφορές για διαφορές τιμών με screenshots.
3. **Triptease** — Μόνο για σύγκριση. Ήδη λένε ότι κάνουν scraping, άρα **πιθανότατα αποκλείεται** από τον κανόνα 1. Αξίζει μόνο αν απαντήσουν γραπτώς με κάτι διαφορετικό.

(Αν η μηχανή κρατήσεών σας είναι WebHotelier, ρωτήστε και τη WebHotelier αν έχει ενσωματωμένο εργαλείο. Δεν το ελέγξαμε.)

### Ερωτήσεις για ΚΑΘΕ πάροχο (γραπτώς)
1. Από πού παίρνετε τις τιμές του Booking.com και της Expedia; Έχετε **γραπτή άδεια/σύμβαση** με αυτές; Μπορείτε να τη δείξετε ή να τη βεβαιώσετε στη σύμβαση μαζί μας;
2. Κάνετε scraping; Αν ναι, ποιος έχει την ευθύνη αν μια OTA διαμαρτυρηθεί ή κινηθεί νομικά; Θα μας αποζημιώσετε (indemnity);
3. Κάθε τιμή OTA ανακτάται **τη στιγμή της αναζήτησης**; Αν υπάρχει cache, πόσο παλιό μπορεί να είναι; Μπορούμε να ορίσουμε όριο (15 λεπτά, έως 60); Το widget δείχνει την ώρα ανάκτησης;
4. Πώς ταιριάζετε τον **ίδιο τύπο δωματίου** ανάμεσα σε εμάς και την OTA; Με χειροκίνητη αντιστοίχιση ή αυτόματα;
5. Ταιριάζετε **διατροφή** (π.χ. με πρωινό), **πολιτική ακύρωσης** (δωρεάν/μη επιστρέψιμο), **αριθμό ατόμων και παιδιών**, **νόμισμα**, και **φόρους/τέλη** (π.χ. ελληνικό τέλος ανθεκτικότητας στην κλιματική κρίση);
6. Τι κάνει το widget αν **δεν** βρει ακριβώς ίδια προσφορά; Μπορούμε να ορίσουμε να **μη δείχνει τίποτα**;
7. Δείχνετε και την OTA όταν είναι **φθηνότερη** από εμάς; (Θέλουμε ειλικρινή σύγκριση.)
8. Πού φιλοξενούνται τα δεδομένα; Ποιοι υπεργολάβοι; Μας δίνετε DPA κατά GDPR; Τι cookies βάζει το widget;
9. Ποια είναι η ακριβής τιμή για 30 δωμάτια, ετήσια, με όλα τα έξοδα; Υπάρχει δέσμευση; Πώς ακυρώνεται;
10. Χρειάζεται αλλαγή στη μηχανή κρατήσεών μας; Ποια μηχανή υποστηρίζετε;
11. (Μόνο Hotelchamp) Μετά τους 2 δωρεάν μήνες, ανανεώνεται αυτόματα με χρέωση;

### Τι πρέπει να ισχύει ΠΡΙΝ δείξουμε οτιδήποτε στο site
1. Γραπτή δήλωση του παρόχου για **νόμιμη πηγή** των τιμών OTA, που να καλύπτει τον κανόνα 1. Χωρίς αυτήν: **καμία τιμή OTA στο site.**
2. Κάθε τιμή OTA έχει **ώρα ανάκτησης** και δεν είναι παλαιότερη από το όριο που ορίσατε (προεπιλογή 15 λεπτά, μέγιστο 60). Αν είναι παλαιότερη, **δεν εμφανίζεται**.
3. Εμφανίζεται **μόνο** αν ταιριάζουν όλα: ημερομηνίες, άτομα (ενήλικες/παιδιά), τύπος δωματίου, διατροφή, ακύρωση, νόμισμα, φόροι/τέλη. Αν λείπει έστω ένα, **δεν εμφανίζεται**.
4. Δείχνουμε και τις περιπτώσεις που η OTA είναι φθηνότερη (ή δεν δείχνουμε καθόλου σύγκριση).
5. Υπογεγραμμένη DPA, ενημέρωση της πολιτικής απορρήτου και του banner cookies.
6. Δοκιμή σε 10–20 πραγματικές αναζητήσεις, όπου κάποιος ελέγχει με το χέρι την OTA, πριν ανοίξει στο κοινό.
7. Ξεχωριστή έγκριση από εσάς για κάθε συνδρομή ή δωρεάν δοκιμή (ακόμα και η δοκιμή θέλει εγγραφή και δέσμευση όρων).

---
---

# Technical Appendix (English)

## A. Sources and verbatim evidence

| # | Claim | Source |
|---|---|---|
| 1 | Triptease FAQ: "On-site Price Match can match against OTAs Triptease monitors via **real-time scraping**"; "Triptease monitors OTA rates in real time"; On-site Price Match "requires DMP + Messages"; requires promo-code configuration in booking engine | https://www.triptease.com/price-match |
| 2 | HotelTechReport: Triptease "Geo-located rate checks… Pulls the rates sent to OTAs to compare intended vs. displayed prices"; pricing quote-only | https://hoteltechreport.com/revenue-management/hotel-rate-parity/triptease-price-match |
| 3 | 2016 article: Triptease "boast 99.5% accuracy"; "recent controversy with Booking.com" (Booking.com threatened legal action, 2015); Hotelchamp toolset from €229/mo (2016); Everyglobe widget exclusive to WebHotelier (2016) | https://www.hospitalitynet.org/opinion/4076544/price-check-widgets-a-transparent-way-to-drive-direct-bookings |
| 4 | THN: "Price Comparison widget with 100% price accuracy"; real-time Price Match; disparity monitoring "down to the exact user query (with screenshots!)"; 30-day free trial; page authored by Lighthouse Intelligence Ltd | https://info.thehotelsnetwork.com/en/hotel-price-widget |
| 5 | Lighthouse acquired THN; product now "Lighthouse Direct" | https://www.hotelmanagement-network.com/news/lighthouse-acquires-the-hotels-network/ ; https://hoteltechreport.com/marketing/direct-booking-tools/the-hotels-network |
| 6 | Lighthouse: "200 million+ sites crawled daily"; HQ Ghent, Belgium | https://www.mylighthouse.com/resources/blog/how-lighthouse-stacks-up-against-alternatives ; https://www.hotelminder.com/partner=Lighthouse |
| 7 | Lighthouse parity: "Shops are randomized across days and times… updated daily" (parity product, not the widget) | https://www.mylighthouse.com/resources/blog/how-to-get-the-most-out-of-parity-insight |
| 8 | Hotelchamp RateBeat: "checks OTA rates in real time for the same search context (dates, guests, taxes and policies)"; promo-code price match; free 2 months, no card | https://www.hotelchamp.com/product/ratebeat ; https://www.hotelchamp.com/blog/press-release-ratebeat-free-trials (25 Feb 2026) |
| 9 | Hotelchamp Convert "starts at $200 per month" (third-party listing); "€59/feature/month" (another third-party listing) | https://hoteltechreport.com/compare/hotel-intelligence-rate-match-vs-hotelchamp ; https://www.softwareadvice.com/hotel-management/hotelchamp-profile/ |
| 10 | Mirai: "comparisons in real time, i.e. we will not show cached data"; "only show OTAs that have the same or worse price"; queries from customer's market; "always consult their mobile version"; currency/tax-aware; native to Mirai booking engine; activation via account manager (post dated 28/06/2022) | https://www.mirai.com/blog/discover-our-new-price-comparison-and-parity-module-in-the-mirai-booking-engine/ |
| 11 | SiteMinder Demand Plus = managed metasearch (Google Hotel Ads, Trivago, Tripadvisor), fee per completed stay; Insights = internal rate/parity reporting "like-for-like"; GDPR/PCI claim | https://www.siteminder.com/hotel-metasearch-demand-plus/ ; https://www.siteminder.com/hotel-business-intelligence/ ; https://www.siteminder.com/hotel-booking-engine/ |
| 12 | SiteMinder partner listing for Triptease Price Check | https://www.siteminder.com/partner/triptease/ |
| 13 | RateGain: parity monitoring software (hotel-facing) | https://rategain.com/hotel-softwares/rate-parity/ |
| 14 | Bookassist / RateGain booking engines list "Price comparison widget" (third-party listing only) | https://hoteltechreport.com/marketing/hotel-booking-engine/bookassist ; https://hoteltechreport.com/marketing/hotel-booking-engine/rategain-booking-engine |
| 15 | AboutHotelier (Greek, +30 phone): plans by room band incl. 11–39 rooms; "Auto Price Tracking", "Parity Alert"; no prices shown | https://abouthotelier.com/en/price-check-widget/ |
| 16 | Hotel Price Reporter: "live price checks… using the same technology from the rate shopping platform" (page dated 2020) | https://www.hotelpricereporter.com/price-check-widget/ |
| 17 | Makcorps: blog "How to Access Hotel Pricing Data **Without Being an Official OTA Partner**"; offers Booking.com and Expedia price endpoints "without going through their official programs"; also states Booking.com "bans caching prices… blocks using their data for comparison sites" | https://www.makcorps.com/blog/access-hotel-pricing-data-without-ota-partnership/ ; https://www.makcorps.com/documentation/ |
| 18 | Xotelo: "Free Hotel Prices API… based on TripAdvisor"; returns one `rate` per OTA "per room per night", params: dates, rooms, adults, children ages, currency; response has `timestamp` | https://xotelo.com |
| 19 | Booking.com Demand API usage rules: "Partners are not allowed to cache availability or prices"; "No Data Forwarding"; "No Changing Prices"; price-comparison affiliates may not use Booking.com content | https://legacy.developers.booking.com/api/commercial/index.html?version=2.3&page_url=permitted-use |
| 20 | Demand API prerequisite: registered Booking.com **Managed Affiliate Partner** with contract | https://developers.booking.com/demand/docs/getting-started/prerequisites |
| 21 | Demand API price object: `book` price = display price incl. legally required charges; `extra_charges` (included/excluded/conditional); prices vary by booker country | https://developers.booking.com/demand/docs/accommodations/prices-accommodations ; https://developers.booking.com/demand/docs/accommodations/display-prices |
| 22 | Google Hotel Center: booking-link report has "price bucket" and "price difference percent", computed on total price incl. taxes & fees; not all impressions logged | https://support.google.com/hotelprices/answer/10474165?hl=en ; https://support.google.com/hotelprices/answer/13732358?hl=en |
| 23 | DMA: Booking.com designated; parity clauses banned since 14 Nov 2024 | https://digital-strategy.ec.europa.eu/en/news/booking-must-now-comply-digital-markets-act ; https://digital-markets-act.ec.europa.eu/factsheet-how-dma-ensures-businesses-using-bookingcom-are-free-set-their-prices-and-bookingcom-2026-09-28_en |
| 24 | Booking.com website T&Cs prohibit screen scraping (cited in Ryanair v. Booking complaint, 2020) | https://files.lbr.cloud/public/2020-09/Ryanair%20v%20Booking%20screen%20scraping.pdf |
| 25 | Field test: price-check widget vs actual OTA checkout differed by geo, channel (Tripadvisor vs Google vs direct), hidden coupons (Agoda), Expedia SHPM; "4 channels, 5 searches, 5 different rates" (2019) | https://www.directyourbookings.com/blog/distribution/price-comparison-widgets-how-otas-make-them-useless-and-dangerous/ |

## B. Compliance matrix against owner rules

| Provider | R1 licensed source | R2 ≤15 min freshness | R3 full comparability | Notes |
|---|---|---|---|---|
| Triptease | **Fails (self-declared scraping)** | Claimed real-time; cache TTL unstated | Not documented | Booking.com legal dispute history |
| THN / Lighthouse Direct | Unstated; parent crawls | Claimed real-time | Not documented | Ask for screenshot-audit log export |
| Hotelchamp RateBeat | Unstated | Claimed real-time | Partially documented (dates, guests, taxes, policies); room type & board not stated | Best candidate on paper |
| Mirai | Unstated (mobile/geo querying suggests scraping) | **Explicit: no cache** | Currency + tax documented | Selective display (only same/worse OTAs); engine lock-in |
| AboutHotelier | Unstated | Unknown | Unknown | Local; little public detail |
| Makcorps | **Fails (positions itself as non-partner access)** | Live per call | Partial (room-type API exists; board/cancellation unverified) | Do not use |
| Xotelo | **Fails (no licence claimed; Tripadvisor-derived)** | Live per call w/ timestamp | **Fails** (no room/board/cancellation) | Do not use |
| Google Hotel Center | N/A | N/A | Aggregate only | Not a per-search data source |
| Booking.com Demand API | **Passes (first-party)** | **Passes (cache forbidden)** | Rich price breakdown; room/board/cancellation fields expected but not verified here | Eligibility of a hotel as affiliate unverified; Booking.com only; "no data forwarding" means hotel must call it itself; content-use limits for price comparison |

## C. Implementation guardrails (if any provider is approved)

- Store per OTA quote: `source`, `fetched_at` (UTC), `query_hash` (check-in, check-out, adults, child ages, rooms), `room_type_mapping_id`, `board_code`, `cancellation_policy_code`, `currency`, `taxes_included` flags, `total_price`.
- Render rule: show only if `now - fetched_at <= max_age` (default 900 s, configurable, hard cap 3600 s) AND every comparability attribute equals the direct offer's attributes. Otherwise render nothing (not "N/A" prices).
- Greek specifics to normalise: VAT and the Climate Crisis Resilience Fee (per room per night) — OTAs may show them included or excluded; require vendor to state which. [UNVERIFIED how each vendor handles it]
- Show the fetch time in the widget ("checked 4 min ago").
- Do not alter OTA prices; do not use OTA photos/descriptions (Booking.com rule #19).
- GDPR: vendor as processor; DPA; widget loads only after consent if it sets non-essential cookies; record sub-processors and data location. [Vendors' DPAs not reviewed]

## D. Unverified items / gaps

- No vendor publicly documents a licence with Booking.com or Expedia for widget display. Only Triptease states its method (scraping) explicitly.
- Cache TTL, room-type matching method, board/cancellation matching: undocumented for all vendors except partial statements by Hotelchamp and Mirai.
- Company domiciles/data locations other than Lighthouse (Ghent) and AboutHotelier (Greece) were not verified from primary sources in this research.
- Expedia Rapid API terms were not reviewed.
- Current status of WebHotelier/Everyglobe widget not verified.
- Public pricing exists only for Hotelchamp trial terms and third-party estimates; all others are quote-only.
- EU/Greek consumer-protection rules on comparative price claims were not researched.

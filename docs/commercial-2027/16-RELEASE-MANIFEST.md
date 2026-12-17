# 16 — Release manifest: pms-test package (Directive 2027 «Implementation Review & Next Delivery»)

**Status:** a test package for **pms-test only**. **Not** for production. Production v206 and HORIZON 112 are untouched.
The Corali TV, air conditioners and myDATA are untouched. Wave 0 stays **IMPLEMENTED, not CERTIFIED** until T1–T28 and
M2b-1..5 pass on pms-test (guide: `15-PMS-TEST-CERTIFICATION-GUIDE.md`).

| | |
|---|---|
| Package | `corali-pms-cpanel-v207-root.tar.gz` |
| SHA-256 | `1666a2210248ef5c9041b74370507a9128e6e3e1c468a4da764c82b51ca7a2d3` (commit f065238, 13/12/2026; προηγούμενο `c2e7dae0` / 6ba849f) |
| Source commit | the commit that adds this manifest (`git log -1 -- docs/commercial-2027/16-RELEASE-MANIFEST.md`); the package's own `RELEASE-MANIFEST.json` carries the exact commit it was built from |
| Previous test packages | `55608c4a9bfb0ed63d4fa28e59105f501134c2117d5c63b6fd21c9811cd7dd3d` (commit 9da2a97, installed 6/12/2026) · `fb81658d07afb4e290223b124af0a477c432d7d6466fc45eb73deb5c15e3eb8e` (commit ffca57e) |
| Base for this review | f9eb4ca (3b74719 is **not** used for certification) |
| Install helper | `deploy/corali-v207-test-install.sh` (pins the SHA above; refuses any other file) |
| Install guide | `docs/V207-TEST-ENV-INSTALL.md` + `15-PMS-TEST-CERTIFICATION-GUIDE.md` |

## 1. What changed since f9eb4ca (exact list)

| Commit | Change |
|---|---|
| 4b02d26 | One «room free» definition for every booking path; read-backs / D-21 gate cover 400 days |
| d83cb0d | Booking Economics Engine + Financial Intelligence page (read-only) |
| e3e084e | Unified Approval Center + Unified AI Gateway & cost control |
| 3b7720e | RFQ draft (not sent) + OTA Data Provider Adapter (null provider) |
| e7b225e, 8b0ee0c | Register / M2b staging plan; OTA price max age 60′ |
| 9317af4, ffca57e | Staging safety: a TEST environment accepts only Stripe test keys |
| 609cee1 | AI Gateway v2 (reservation before sending, per-feature caps, 50/80/100 % alerts, €, invoice check), M-AICALL grounding, Approval Center decisions |
| 751e490 | Booking Economics: seven measures, dated commission / cost versions, immutable snapshots, reconciliation, dashboard |
| 19c74b5 | Payment result page `/book/result` (thank-you / not charged), 6 languages; Stripe success/cancel URLs point to it |
| 3a94d7c | Channex: rate plan room type read from JSON:API `relationships`; lists up to 100; mapping selects show saved values |
| d1ca4ac | «Environment» label names myDATA demo/live and Channex staging/production |
| 9da2a97 (55608c4a) | Independent-review fixes (below); Guest Identity v1 (CRM §7 Γ+ 1); staging credential check; PG 10 static check; RFQ questions + 3 draft e-mails; certification guide; this manifest |

### Independent review of f9eb4ca..HEAD — findings and fixes

| # | Finding | Fix | Test |
|---|---|---|---|
| 1 | A refused AI call (worst case over the cap) sent no «cap reached» alert; page showed «warn» | Refusal records 402/403; first refusal → 100 % alert + notification; one notice per feature cap; page «blocked» until the cap changes or a call goes through | ai-gateway «review §5-1» |
| 2 | Error answers (429/5xx/529) counted at the full worst case | An answered error counts 0; only «no answer / unknown» keeps the reservation | ai-gateway «review §5-2» |
| 3 | Partner offer: a center decision could reverse/repeat a decision made on the partners page | The center decides only a still-pending offer (`NOT_PENDING` otherwise) | approval-center |
| 4 | Snapshot reproduction ignored Collected / Outstanding | Reproduction also compares the stored seven measures (`totalsChanges`) | economics-ledger snapshot test |
| 5 | Negative room revenue → negative commission | Commission on `max(0, room)` | economics-ledger «review §8-5/§8-8» |
| 6 | A claim stuck in «executing» could never be decided again | `finish` retried; owner/admin «Release» after 10′, decided by the module's own status | approval-center «review §8-6» |
| 7 | Back-dated version could slip past a concurrent month lock | Per-owner advisory lock; every economics save in one transaction | code + route |
| 8 | Channel with later versions fell back to the assumed rate | Falls back to the configured single rate first | economics-ledger |
| 9 | Month boundaries were UTC | Hotel time (Europe/Athens) for payments, refunds, booking dates | economics-ledger «review §8-9» |
| 12 | Grounding missed «120 per night» / «120-150€» | Both are now checked | ai-grounding «review §8-12» |
| 10, 11 | Booking with no folio and no balance at a past month end; lock-order deadlock (aborts, no corruption) | Recorded in the register as low-risk observations; no path found that produces #10 | — |

Snapshots are insert-only by code; any change to a stored snapshot is detected by its sha256 (`integrity: false`).

## 2. Database changes (all additive; nothing dropped, renamed or rewritten)

New tables: `ai_usage`, `ai_budget`, `ai_reservations`, `ai_feature_budget`, `ai_budget_alerts`, `ai_invoices`,
`approval_decisions`, `channel_commission_versions`, `economics_cost_versions`, `ota_invoices`, `economics_snapshots`,
`guest_identity_decisions` (+ `partner_change_requests`, `price_change_log` from C0).
New columns: `ai_budget.eur_per_usd NUMERIC(8,4)`, `ai_budget.eur_rate_set_at BIGINT` (`ADD COLUMN IF NOT EXISTS`).
New indexes: `CREATE [UNIQUE] INDEX IF NOT EXISTS` only (one partial unique index on `approval_decisions`).

**ai_usage / ai_budget safety.** Both are `CREATE TABLE IF NOT EXISTS`: on a database that already has them (pms-test
from an earlier v207 package) nothing is recreated or emptied; the two new `ai_budget` columns are added with
`IF NOT EXISTS` and are nullable (no rewrite of existing rows, no default backfill). `ai_usage.status` keeps its CHECK
list; a refusal is still `status='blocked'`, now with `http_status` 402 / 403 (an existing nullable column).

Guarded by `tests/v207-migration-compat.test.ts` (34 statements in the C0 block, only additive forms allowed) and by
the installer's transaction-safe migration runner (RT-02): the whole migration commits or nothing does.

## 3. PostgreSQL 10.23 compatibility

- Static check `tests/pg10-compat.test.ts` over the schema and the new SQL: no generated columns, `INCLUDE`,
  procedures / `CALL`, `NULLS NOT DISTINCT`, `MERGE`, SQL/JSON path or constructors, `WITH TIES`, `MATERIALIZED`
  CTEs, `gen_random_uuid()`, window `GROUPS`/`EXCLUDE`, `ADD COLUMN … DEFAULT … NOT NULL` (fast default, 11),
  hash/default partitions, or 14+ functions. Features used: `ADD COLUMN IF NOT EXISTS` (9.6+), `FILTER` (9.4+), partial unique index, `ON CONFLICT … DO
  NOTHING` without a target (9.5+), `pg_advisory_xact_lock` (8.2+), `NUMERIC`.
- **Live confirmation** is the pms-test install itself (same server, PostgreSQL 10.23) and the upgrade rehearsal the
  installer runs first on a private copy. This container has no PostgreSQL 10, so «PG 10 PASS» is recorded only after
  that install — not from this build.
- **Recorded 6/12/2026 11:43 UTC:** installed on pms-test (PostgreSQL 10.23) with this exact package — rehearsal,
  migrations and post-install checks «ΟΛΑ ΕΝΤΑΞΕΙ»; production stayed v206. PG 10.23 migration: **PASS**.
- **Recorded 8/12/2026 10:53 UTC:** package `9c246d3f` installed on pms-test by the owner with the pinned helper — post-install
  checks 9/9 OK, «ΟΛΑ ΕΝΤΑΞΕΙ — v207 στο test, η παραγωγή παραμένει v206»; production pms/booking stayed v206; no app process as
  root; production has no `PUBLIC_BOOKING_MODE=open`. Log: `/root/corali-v207-test-install-20261208T105302Z.log` (on the server).

## 4. Regression results (this build)

`node --experimental-strip-types --test tests/*.test.ts` — 888 tests: 887 pass, 0 fail, 1 skipped (Java↔Node TV identity interop: needs the Android build jar, run in the Android CI); the package script's own full run on the built tree + rehearsal acceptance 36 PASS / 0 FAIL; RELEASE HASH OK (archive = .sha256 = QA report).
`npx tsc --noEmit` — 0 errors. `eslint` on every changed file — 0 problems. `next build` — PASS (inside the package
script). `scripts/verify-package.sh` — PASS (file list, SHA, no secrets, no `corali-web-installer-*`).

## 5. Install on pms-test, backup and rollback

Follow `docs/V207-TEST-ENV-INSTALL.md` with the helper `deploy/corali-v207-test-install.sh`. In short:
1. The helper checks the package SHA-256 above, refuses production paths and production credentials, and checks
   `runtime.env` (`node scripts/test-env-check.mjs envfile|database|credentials`).
2. **Backup first** (automatic): `pg_dump` of the test database + a copy of the current release directory, both with
   SHA-256, before anything changes.
3. Rehearsal: the migration runs on a private copy of the test database; any error stops the install, nothing changed.
4. Install: migrations in one transaction, then the new release is switched in atomically.
5. **Rollback** (automatic on any failed step; by hand with the exact «Rollback command» line the installer prints
   and writes to its log): the previous release directory is switched back and the database is restored from the
   backup taken in step 2 (backups in `/home/corali/backups-test`).

Nothing in this package installs on production, connects a real OTA, makes a real payment, sends e-mail to anyone,
or touches the TVs, air conditioners or myDATA.


### Πακέτο 44512392 (17/12/2026, commit 761e092)

**Εγκαταστάθηκε στην ΠΑΡΑΓΩΓΗ** (pms.hotelcorali.gr + booking.hotelcorali.gr) 17/12/2026 20:49 UTC με έγκριση ιδιοκτήτη, βοηθός `deploy/corali-v207-prod-install.sh` (SHA ac2f6685…): πρόβα σε αντίγραφο της βάσης PASS, pg_dump, εγκατάσταση, έλεγχοι μετά 7/7 OK (log /root/corali-v207-prod-install-20261217T204927Z.log). PUBLIC_BOOKING_MODE=open· Channex και myDATA ανενεργά· δοκιμές με Stripe sandbox.

- Αντικαθιστά το `3f57679a` (εγκατεστημένο στο pms-test 17/12 08:43 UTC).
- Αλλαγές από `f6c042c` (`git log f6c042c..761e092`): η TV δείχνει επισκέπτη (καλωσόρισμα, γλώσσα, όνομα, αιτήματα, απαντήσεις, μηνύματα «μέχρι το check-out») **μόνο για κράτηση σε check-in**· την ημέρα αναχώρησης μέχρι το `checkOutTime` (προεπιλογή 11:00) — ένας κανόνας στα `lib/tv-core.ts` / `lib/tv-stay.ts`, μία ανάγνωση ρολογιού ανά αίτημα. «Μην ενοχλείτε» με ιδιοκτήτη κράτηση (`tv_screens.dnd_booking_id`): σβήνει στο check-in / μετακίνηση του επόμενου επισκέπτη, ο αναχωρών που φεύγει από κοινό δωμάτιο σβήνει μόνο το δικό του, κάθε ανάγνωση το «τακτοποιεί» πρώτα, η TV και το κινητό το γράφουν μόνο όσο ο επισκέπτης είναι σε check-in.
- Ανεξάρτητος έλεγχος κώδικα: 10 γύροι· ο τελευταίος CLEAN (και CLEAN για τη διόρθωση δοκιμής 761e092). Απορρίψεις με αιτιολόγηση: λήξη 23:59 μηνύματος σε άδειο δωμάτιο· DND OFF σβήνει ανεξαρτήτως ιδιοκτήτη (μία πινακίδα ανά δωμάτιο)· θόρυβος log PGlite.
- Βάση: `ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS dnd_booking_id BIGINT` (μόνο προσθήκη, PG 10).
- Τεστ (στο `761e092f`): 1743 · pass 1743 · fail 0 · cancelled 0 · skipped 0 (με `CORALI_ANDROID_JAR`) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 + input-guard 9/9 · `tsc` 0 · `eslint` 0 σφάλματα · rehearsal 36 PASS / 0 FAIL · RELEASE HASH OK.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι τη φυσική δοκιμή στην TV 112 και τον ανεξάρτητο έλεγχο του ιδιοκτήτη.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `78fb148d6e48be45bdd20e67c61c82bb7ee36c7981979db0a091e37502dc47f9` — αλλαγή μόνο στο `PKG_SHA`.
- Εγκαταστάθηκε στο pms-test 17/12/2026 12:43 UTC (log `/root/corali-v207-test-install-20261217T124348Z.log`): «ΟΛΑ ΕΝΤΑΞΕΙ» 9/9, παραγωγή v206 ανέγγιχτη.


### Πακέτο 3f57679a (17/12/2026, commit f6c042c)

- Αντικαθιστά το `568bbb0c` (εγκατεστημένο στο pms-test 17/12 07:08 UTC).
- Αλλαγές από `40e54eb` (`git log 40e54eb..f6c042c`): λογαριασμός που μπαίνει στα πρώτα λεπτά μετά το check-in αποδεικνύεται του επισκέπτη (η τελευταία αναφορά χωρίς αυτόν ≤7′ πριν το check-in, πρώτη αναφορά μετά το check-in· προσωπικό στο δωμάτιο ή ξεκλείδωμα εξακολουθούν να τον προστατεύουν)· αποδεκτός υπόλοιπος κίνδυνος καταγεγραμμένος στον κώδικα και στα έγγραφα πιστοποίησης.
- Ανεξάρτητος έλεγχος κώδικα: 4 γύροι· ο τελευταίος CLEAN· απορρίψεις με αιτιολόγηση αποδεκτές από τον ελεγκτή (δοκιμή move-in καλύπτεται στο room-move-privacy-2· η ριζική λύση «η TV διαβάζει λογαριασμούς στο check-in» θέλει νέα έκδοση TV).
- Βάση: **καμία αλλαγή σχήματος**.
- Τεστ: 1723 · pass 1723 · fail 0 · cancelled 0 · skipped 0 (με `CORALI_ANDROID_JAR`, στο `8ff3066b`· μετά μόνο έγγραφα) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 + input-guard 9/9 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · QA PASS (24/24) · rehearsal 36 PASS / 0 FAIL · RELEASE HASH OK.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι τον ανεξάρτητο έλεγχο του ιδιοκτήτη και τις δοκιμές Stripe (test mode) στο pms-test.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `6f547851b23c681588d087f91a7cacee030a8aee1a1638f974a1fffb37f27a7e` — αλλαγή μόνο στο `PKG_SHA`.
- Εγκαταστάθηκε στο pms-test 17/12/2026 08:43 UTC (log `/root/corali-v207-test-install-20261217T084314Z.log`): «ΟΛΑ ΕΝΤΑΞΕΙ» 9/9, παραγωγή v206 ανέγγιχτη.


### Πακέτο 568bbb0c (16/12/2026, commit 40e54eb)

- Αντικαθιστά το `415e1558` (εγκατεστημένο στο pms-test 16/12 16:02 UTC).
- Αλλαγές από `0ab16d7` (`git log 0ab16d7..40e54eb`, 30 commits): (1) η αφαίρεση λογαριασμού επισκέπτη περιμένει ώσπου να τελειώσει η αυτόματη αλλαγή γλώσσας της TV (≤15′)· (2) ίδιος λογαριασμός επισκέπτη που ξαναμπαίνει σε επόμενη διαμονή αφαιρείται ξανά αυτόματα στο check-out (σημάδι «αφαιρέθηκε» μετά από επιβεβαιωμένη αφαίρεση· ο λογαριασμός ξανακρίνεται από την αρχή)· (3) όλες οι αναγνώσεις `before_json/after_json::jsonb` προστατεύονται με `LIKE '{%}'` (σημείωση του ανεξάρτητου ελέγχου)· (4) οδηγίες/πακέτο `accountcleanup` c5 για το νέο firmware της HORIZON 112· (5) διατυπώσεις κάρτας TV.
- Ανεξάρτητος έλεγχος κώδικα: 3 γύροι στο `0ab16d7..40e54eb`· ο τελευταίος CLEAN· 2 αιτιολογημένες απορρίψεις (NIT) αποδεκτές από τον ελεγκτή.
- Βάση: **καμία αλλαγή σχήματος**.
- Τεστ: 1721 · pass 1721 · fail 0 · cancelled 0 · skipped 0 (με `CORALI_ANDROID_JAR`) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 + input-guard 9/9 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · rehearsal 36 PASS / 0 FAIL.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι τον ανεξάρτητο έλεγχο του ιδιοκτήτη και τις δοκιμές Stripe (test mode) στο pms-test.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `bf28017ea4257cbe81a7a8b417ec07f7d28efa5641d2ba67749fcdc24e384201` — αλλαγή μόνο στο `PKG_SHA`.
- Εγκαταστάθηκε στο pms-test 17/12/2026 07:08 UTC (log `/root/corali-v207-test-install-20261217T070841Z.log`): «ΟΛΑ ΕΝΤΑΞΕΙ» 9/9, παραγωγή v206 ανέγγιχτη.


### Πακέτο 415e1558 (16/12/2026, commit 0ab16d7)

- Αντικαθιστά το `84d6d815` (εγκατεστημένο στο pms-test 15/12).
- Αλλαγές από `84d6d815` (`git log 2d43ad6..0ab16d7`, 107 commits): αλλαγή δωματίου επισκέπτη με check-in — το κενό δωμάτιο ακάθαρτο με καθαρισμό αναχώρησης, εκκαθάριση της TV του, το «Καλώς ήρθατε» ακολουθεί τον επισκέπτη (μόνο ο δικός του, με έκδοση/CAS, χωρίς νυχτερινό άναμμα οθόνης)· πλάνο δωματίων ανά επίπεδο· καρτέλες/ανακοινώσεις TV σε 6 γλώσσες· καθαρισμός λογαριασμού TV fr/de/it/es μέσω Αγγλικών· ιστορικό εκκαθάρισης 5 πιο πρόσφατα· Corali TV 1.32 (αφαίρεση εφαρμογών επισκέπτη στο check-out — εγκαθίσταται χωριστά, μετά από υπογραφή)· διαδρομή επισκέπτη: ειλικρινή κείμενα βήματος μηνυμάτων, «Επανάληψη» μόνο για ενεργά μηνύματα χωρίς αντίγραφο σε αποστολή· Release QA F08 με ενεργό αυτοματισμό· tests: tv-setup-window κλείνει κάθε βάση PGlite (μνήμη 9,5 GB → 1,2 GB).
- Ανεξάρτητος έλεγχος κώδικα: γύροι 2–79· ο 79ος CLEAN (2 NIT διορθώθηκαν)· ξεχωριστοί καθαροί έλεγχοι για τη διόρθωση του QA F08 και των tests μνήμης.
- Βάση: **μόνο προσθετικές** αλλαγές — `tv_messages.to_all BIGINT`, `tv_messages.booking_id BIGINT` (nullable, χωρίς DEFAULT/trigger, στο μπλοκ C0).
- Τεστ: 1713 · pass 1712 · fail 0 · cancelled 0 · skipped 1 (με `CORALI_ANDROID_JAR`) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 + input-guard 9/9 (στο `fb64844d`· μετά μόνο αρχεία δοκιμών/QA) · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · QA PASS (24/24) · rehearsal 36 PASS / 0 FAIL · RELEASE HASH OK.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι τον ανεξάρτητο έλεγχο του ιδιοκτήτη και τις δοκιμές Stripe (test mode) στο pms-test.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `03162a4d9885923b9331ff27106828f5cbda2fc04310f1f8f2c31bcc828350a3` — αλλαγή μόνο στο `PKG_SHA`.
- Ανεξάρτητος έλεγχος του ιδιοκτήτη 16/12/2026 (`af5f14f0..ba08c3a9`): κανένα σφάλμα· σημείωση για `before_json::jsonb` χωρίς CASE guard στα νέα queries move-out → στο επόμενο πακέτο.
- Εγκαταστάθηκε στο pms-test 16/12/2026 16:02 UTC (log `/root/corali-v207-test-install-20261216T160248Z.log`): «ΟΛΑ ΕΝΤΑΞΕΙ» 9/9, παραγωγή v206 ανέγγιχτη.

### Πακέτο 84d6d815 (15/12/2026, commit 2d43ad6)

- Αντικαθιστά το `9d8926d3`.
- Αλλαγές από `9d8926d3` (`git log c0a77e4..2d43ad6`, 30 commits): γλώσσα TV ανά επισκέπτη — η TV και η οθόνη καλωσορίσματος ακολουθούν τη χώρα της κράτησης (el/en/fr/de/it/es)· check-out, αλλαγή δωματίου (το παλιό δωμάτιο) και ακύρωση check-in → Αγγλικά· επιλογή προσωπικού υπερισχύει· `languageAutoPlan` (`scripts/tv2.mjs`) με σειρά γεγονότων, χρόνο ανάθεσης δωματίου και παλιά κλειδιά· η TV αναφέρει τη γλώσσα Android (`system_locale`) και η κάρτα δωματίου δείχνει «🌐»· οι αρνήσεις στην παράδοση εντολής (CAPABILITY_NOT_VERIFIED, PILOT_NOT_AVAILABLE, UPDATE_TARGET_UNKNOWN) δεν μετρούν ως «παραδόθηκε»· το μητρώο λογαριασμών αγνοεί ξεκλείδωμα που έληξε χωρίς παράδοση· τηλέφωνο/ποσά μόνο αριθμοί. Κώδικας Corali TV 1.31 (`android-tv/`, versionCode 32) στο repository, **όχι** στο πακέτο· το APK υπογράφηκε με έγκριση του ιδιοκτήτη (run 49617621170, SHA-256 `89a6b13b97e94a2078703d216994f77c06e9262dcca79b428dc1e30a2ff233d8`, ίδιο πιστοποιητικό ξενοδοχείου).
- Ανεξάρτητος έλεγχος κώδικα: γύροι 10–17· ο 17ος CLEAN.
- Βάση: **μόνο προσθετικές** αλλαγές — `tv_screens.system_locale TEXT`, `tv_screens.system_locale_at BIGINT`, `bookings.room_assigned_at BIGINT` (όλες nullable, χωρίς DEFAULT/trigger). Το `room_assigned_at` γράφεται από τον κώδικα της εφαρμογής. Cron: κανένα νέο.
- Τεστ: 1562 · pass 1562 · fail 0 · cancelled 0 (με `CORALI_ANDROID_JAR`) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 + input-guard 9/9 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · QA PASS · rehearsal 36 PASS / 0 FAIL · RELEASE HASH OK. Μέγεθος 74.684.481 bytes.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι να γίνουν οι δοκιμές Stripe (test mode) στο pms-test.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `297c663610be0d15c76f3ea155f899cd79b4ffa19235d678d0fc79f85ed65de9` — αλλαγή μόνο στο `PKG_SHA`.
- Εγκαταστάθηκε στο pms-test 15/12/2026 20:09 UTC (log `/root/corali-v207-test-install-20261215T200912Z.log`): «ΟΛΑ ΕΝΤΑΞΕΙ» 9/9, παραγωγή v206 ανέγγιχτη.

### Πακέτο 9d8926d3 (15/12/2026, commit c0a77e4)

- Αντικαθιστά το `e11cc66d`, που **αποσύρθηκε πριν εγκατασταθεί** (ο εξωτερικός έλεγχος της 14/12 βρήκε το κενό της οθόνης ρύθμισης της TV· ο ιδιοκτήτης ενημερώθηκε να μην το εγκαταστήσει).
- Αλλαγές από `e11cc66d` (`git log 3d213a0..c0a77e4`, 13 commits): διόρθωση του εξωτερικού ελέγχου 14/12 για την TV — HIGH: η οθόνη ρύθμισης ανοίγει μόνο σε παράθυρο που ανοίγει ο ιδιοκτήτης από το PMS (νέες ενέργειες `setup_window` με 2FA / `setup_window_close`, κουμπιά στην κάρτα δωματίου, κλείσιμο στο check-in και σε αλλαγή δωματίου / αναβάθμιση επισκέπτη με check-in, παράθυρο συντήρησης χωρίς επαναφορά/ρυθμίσεις Android σε δωμάτιο με επισκέπτη)· LOW: η σελίδα της TV μιλά με την εφαρμογή μέσω καναλιού μόνο για την προέλευση του ξενοδοχείου (με εναλλακτική για 1.29)· LOW: αφαίρεση καναλιού που παίζει δεν «κολλάει» τα πλήκτρα. Ο κώδικας της εφαρμογής Corali TV 1.30 (`android-tv/`, versionCode 31) περιλαμβάνεται στο repository αλλά **όχι** στο πακέτο· η υπογραφή του APK θέλει χωριστή έγκριση. Πρώτα εγκαθίσταται αυτό το πακέτο και μετά η 1.30.
- Ανεξάρτητος έλεγχος κώδικα: 7 γύροι + επιβεβαίωση· ο 7ος CLEAN, και οι 2 παρατηρήσεις του (NIT) διορθώθηκαν και επιβεβαιώθηκαν CLEAN.
- Βάση: **καμία αλλαγή** (`server/`, `scripts/migrate-core.mjs` ίδια με `bb7b18d`). Cron: κανένα νέο.
- Τεστ: 1536 · pass 1536 · fail 0 · cancelled 0 · skipped 0 (μαζί το Java↔Node interop, με `CORALI_ANDROID_JAR`) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · JVM τεστ Android (GuardTest κ.ά.) ALL OK · QA 24/24 PASS · rehearsal 36 PASS / 0 FAIL · RELEASE HASH OK. Δεν ελέγχθηκε σε πραγματική TV.
- Αποδοχή για παραγωγή: **NOT ACCEPTED** μέχρι να γίνουν οι δοκιμές πληρωμών Stripe (test mode) στο pms-test.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `e5ab930714b98df5fcd2bfe97b82d8b0cb6858acbc3f73b2a60b2ec0788beb3b` — αλλαγή μόνο στο `PKG_SHA`.

### Πακέτο e11cc66d (14/12/2026, commit bb7b18d) — ΑΠΟΣΥΡΘΗΚΕ

- Αντικαθιστά το `44379ab2`, που **αποσύρθηκε** (εξωτερικός έλεγχος βρήκε σφάλματα πληρωμών· ο ιδιοκτήτης ενημερώθηκε να μην το εγκαταστήσει).
- Αλλαγές από `44379ab2` (`git log 374c905..bb7b18d`, 63 commits): διορθώσεις πληρωμών — δέσμευση χρημάτων ανά διαμονή (`booking_session_id`: άγνωστη χρέωση, ανοιχτή εξουσιοδότηση, χρέωση σε εξέλιξη ή ανοιχτή σελίδα πληρωμής μπλοκάρουν αυτόματη χρέωση, συνδέσμους, check-in πληρωμή, αυτόματη ακύρωση), capture με `capture_sent_at` και σταθερό idempotency key, παλιές σελίδες υπολοίπου ελέγχονται στο Stripe πριν απελευθερωθούν (`scripts/payment-progress-core.mjs`, `scripts/balance-collection-db.mjs`), δεύτερη σελίδα/σύνδεσμος μπλοκάρεται όσο μία είναι σε εξέλιξη, αλλαγή ημερομηνιών από τον επισκέπτη με κλείσιμο της παλιάς σελίδας μετά το commit, webhook (ολοκληρωμένη αλλά απλήρωτη σελίδα κατά την κατάσταση του PI), νέες ενέργειες προσωπικού στο πάνελ Stripe (π.χ. «Αποδέσμευση συνδέσμου πληρωμής»), τέλος κλιματικής κρίσης (πίστωση νυχτών ανά τιμή, όριο ανά πληρωτή, εποχές ανά νύχτα στη δημόσια τιμή, θέματα ονομάτων χωρίς να πιάνει κλιματιστικό), συμφωνία folio/Stripe (ημερήσια εκτέλεση ανά είδος μετά τις 04:00, επανάληψη ανά ώρα μετά από σφάλμα, μη χρήση Stripe → «δεν ελέγχεται», διαφορές χρημάτων μένουν και δεν στέλνουν ψεύτικο «αποκατάσταση», ίδιος κανόνας κλειδιού για πίνακα, cron και «Έλεγχος τώρα»), διαγνωστικό διαθεσιμότητας με τον κανόνα ισχύος της μηχανής τιμών.
- Ανεξάρτητος έλεγχος κώδικα: γύροι 17–25 (με επιβεβαιωτικούς ελέγχους των διορθώσεων)· ο 24 και ο 25 CLEAN, και όλες οι παρατηρήσεις τους (LOW/NIT) εφαρμόστηκαν με τεστ που αποτυγχάνουν χωρίς τη διόρθωση.
- Βάση: **μόνο προσθετικές** αλλαγές — `pms_staff_users.totp_last_step BIGINT`, `booking_sessions.room_prices_json TEXT`, `bookings.booking_session_id BIGINT`, `payment_transactions.capture_sent_at BIGINT` (όλες nullable, χωρίς DEFAULT/CHECK) και `idx_bookings_session` (partial). `migrate-core.mjs`: τα μοτίβα της εφάπαξ μετονομασίας `init:charge-brand-names` (εγκαταστάσεις με δεδομένα την καταγράφουν ως baseline και δεν την τρέχουν). Cron: **κανένα νέο**.
- Τεστ: 1467 · pass 1466 · fail 0 · cancelled 0 · skipped 1 (Java↔Node interop) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings) · `next build` PASS · `verify-package.sh` OK · QA 24/24 PASS · πρόβα αναβάθμισης 36 PASS / 0 FAIL · RELEASE HASH OK (archive = .sha256 = QA report). Μέγεθος 74.631.858 bytes. «Αποδοχή έκδοσης» για παραγωγή: NOT ACCEPTED μέχρι να τρέξουν οι δοκιμές Stripe test στο pms-test (όπως πριν).
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `2206c72dc880371202c63612969485ad08bcff9ccd0066f14934ff67f42bcdf0` — αλλαγή μόνο στο `PKG_SHA`.

### Πακέτο 44379ab2 (13/12/2026, commit f6ad634) — ΑΠΟΣΥΡΘΗΚΕ

- Αλλαγές από `1666a221` (`git log f065238..f6ad634`): κατάσταση κάρτας TV (`app/pms/tv/room-status.ts`, `room-tv-simple.tsx`) — ένας αυτόματος έλεγχος που άφησε μια λειτουργία χωρίς αποτέλεσμα δεν γράφει ποτέ «✓ Όλα εντάξει» (αναφορά ιδιοκτήτη: 112, γλώσσα)· κάθε μη επαληθευμένη λειτουργία με τον λόγο της (χωρίς άδεια, FAIL, άγνωστο μοντέλο, παλιά εφαρμογή, στενά όρια έντασης)· γλώσσα επιβεβαιώνεται μόνο από το βήμα «Ελληνικά» (ποτέ μόνο από το English)· CAPABILITY_CHANGED/FAILED/REVOKED δεν μετρούν ως αποτυχία της TV· αναβάθμιση εφαρμογής διακόπτει τον έλεγχο· σωστή ακύρωση του επανακλειδώματος· μερική επιβεβαίωση φαίνεται ως μερική. `scripts/tv2.mjs` (`selfCheckCoverage`, `autoCoverage`, `incomplete`/`repeatIncomplete`/`repeatWhy`), `lib/tv2-admin.ts` (`autoCover`).
- Ανεξάρτητος έλεγχος κώδικα: 5 γύροι, ο 5ος CLEAN (και οι 2 προαιρετικές παρατηρήσεις εφαρμόστηκαν).
- Βάση: **καμία αλλαγή** (`server/`, `migrate-core.mjs` ίδια με `f065238`). Cron: κανένα νέο.
- Τεστ: 1165 · pass 1164 · fail 0 · skipped 1 (Java↔Node interop) · `E2E_REQUIRED=1 npm run test:e2e` 4/4 · `tsc` 0 · `eslint` 0 σφάλματα (35 warnings σε αρχεία που δεν άλλαξαν· 0 στα αλλαγμένα) · `next build` PASS · `verify-package.sh` OK · QA 24/24 PASS · πρόβα αναβάθμισης 36 PASS / 0 FAIL · RELEASE HASH OK.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `661f29d5d93f0da6169fed1abb73a5026ee3527d49ccba143acc8c3ad933445d` — αλλαγή μόνο στο `PKG_SHA`.

### Πακέτο 1666a221 (13/12/2026, commit f065238)

- Αλλαγές από `c2e7dae0` (`git log 6ba849f..f065238`): σελίδα Corali TV ως σύντομη λίστα δωματίων (20–60 δωμάτια) με μαζικές ενέργειες, ελάχιστη ένταση ανά δωμάτιο + ρυθμίσεις «Ένταση» (ελάχιστη/μέγιστη, `lib/tv-sound-input.ts`: σειρά min ≤ default ≤ max, αλλιώς INVALID_INPUT), το `tv-profiles` επιστρέφει τα αποτελέσματα αυτόματου ελέγχου (έδειχνε «0 από 0»), διορθώσεις ξεκλειδώματος έκτακτης ανάγκης / review (occupancy, όρια ήχου, N1–N4, SET_VOLUME που παραδόθηκε μένει η αναμενόμενη ένταση), κείμενα για κάθε κωδικό λάθους TV, Marketing/Social: σελίδες ευθυγραμμισμένες με τις απαντήσεις των routes + contract tests, browser e2e (`npm run test:e2e`, playwright devDependency — όχι στο πακέτο). Καμία διόρθωση στο build αυτού του πακέτου.
- Βάση: **μία μόνο προσθετική** αλλαγή — `ALTER TABLE tv_sound_policies ADD COLUMN IF NOT EXISTS min_volume INTEGER` (nullable, χωρίς DEFAULT / CHECK). `tests/v207-migration-compat.test.ts`: 116 εντολές στο μπλοκ C0 (ενημερώθηκε στο 13dd05b). Αναβάθμιση από το σχήμα του `c2e7dae0`: εκτός από την κανονική πρόβα (βάση v204), έτρεξε η ίδια αποδοχή πρόβας στο τελικό αρχείο με «παραγωγή» στο ακριβές σχήμα του `6ba849f` (245 πίνακες, `marketing_transcripts` υπάρχει, `min_volume` λείπει) → 36 PASS / 0 FAIL, σχήμα μετά την αναβάθμιση = καθαρή εγκατάσταση (σύγκριση ανά αντικείμενο).
- Τεστ: 1150 · pass 1149 · fail 0 · skipped 1 (Java↔Node interop) — κανένα flaky (τα τεστ job-control πέρασαν με την πρώτη). `E2E_REQUIRED=1 npm run test:e2e` 4/4 · `tsc` 0 σφάλματα · `eslint` 0 σφάλματα (35 warnings) · `pnpm audit --audit-level high` OK (2 moderate) · `next build` PASS · schema 245 πίνακες OK · backup OK · `verify-package.sh` OK · QA 24/24 PASS · installer/rollback acceptance PASS · πρόβα αναβάθμισης στο τελικό αρχείο 36 PASS / 0 FAIL · RELEASE HASH OK (archive = .sha256 = QA report). Μέγεθος 74.468.471 bytes (6682 αρχεία στο αποδεικτικό QA· ffmpeg/ffprobe μόνο linux-x64, το `outputFileTracingExcludes` ισχύει). Στο αρχείο: `lib/tv-sound-input.ts` μεταγλωττισμένο στο route `api/pms/tv/sound`, `min_volume` στο `server/postgres-schema.sql`, τα scripts των cron (`run-video-render`, `run-marketing-cycle`, `run-social-publisher`, …), `ffmpeg-static/index.js` βρίσκει το ffmpeg (6.0) και το ffprobe (4.0.2) τρέχει.
- Cron: **κανένα νέο** από το `c2e7dae0` (οι οδηγίες του test στο `docs/V207-TEST-ENV-INSTALL.md` μένουν ίδιες).
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `9d94281c3d01e3565790915d616e93b0585b4731b00b17ffb312989ccc0bebed` — αλλαγή μόνο στο `PKG_SHA`.

### Πακέτο c2e7dae0 (13/12/2026, commit 6ba849f)

- Αλλαγές από `6f40be6f` (`git log 7a3d2fd..6ba849f`): Social Manager S2–S7 (βιβλιοθήκη υλικού και δικαιώματα, revenue intelligence, Meta Ads με εγκρίσεις/όρια/αυτόματη παύση, Social Inbox, AI Content Studio + ημερολόγιο, analytics + εβδομαδιαία αξιολόγηση), επεξεργασία βίντεο / Reels στον server (ffmpeg, worker `scripts/run-video-render.mjs`), αυτόματοι υπότιτλοι (κλειστοί από προεπιλογή), γλώσσα TV από την εθνικότητα του επισκέπτη, απλή σελίδα Corali TV + αυτόματος έλεγχος + ξεκλείδωμα έκτακτης ανάγκης από τον ιδιοκτήτη + διορθώσεις review, αλλαγή workflow λήψης. Διορθώσεις στο build: lint (`social-publish-core.d.mts`, af7e5b7), όριο χρόνου του F11 στο `release-qa.mjs` 600″ → 1500″ (cb543c8: 1102 τεστ ≈ 580″· το QA κοβόταν στο 1069/1102 — κανένα τεστ δεν άλλαξε), `outputFileTracingExcludes` στο `next.config.ts` + `ffmpeg-static/index.js` στο πακέτο (6ba849f: το tracing των διαδρομών marketing αντέγραφε όλο το project και το ffprobe όλων των πλατφορμών → αρχείο 1,3 GB· τώρα 74 MB με ffmpeg/ffprobe μόνο linux-x64).
- Βάση: **μόνο προσθετικές** αλλαγές — 31 νέοι πίνακες (`marketing_assets`, `asset_versions`, `marketing_settings`, `marketing_offers`, `ads_settings`, `ad_campaigns`, `ad_campaign_events`, `ad_approval_requests`, `ad_spend_daily`, `marketing_leads`, `marketing_lead_events`, `inbox_suggestions`, `inbox_outbox`, `inbox_settings`, `marketing_review_drafts`, `ugc_mentions`, `brand_profiles`, `content_items`, `marketing_kill_switches`, `social_publish_log`, `marketing_analytics_settings`, `marketing_ab_tests`, `marketing_proposals`, `marketing_weekly_reports`, `marketing_media_files`, `marketing_asset_sources`, `video_upload_sessions`, `video_recipes`, `video_render_jobs`, `marketing_transcribe_settings`, `marketing_transcripts`), 27 στήλες `ADD COLUMN IF NOT EXISTS` χωρίς DEFAULT / NOT NULL (UTM σε `booking_sessions`/`bookings`, `social_posts`, `social_messages`), indexes `IF NOT EXISTS`. Καμία γραμμή του σχήματος δεν αφαιρέθηκε. `tests/v207-migration-compat.test.ts`: 115 εντολές στο μπλοκ C0 (ενημερώθηκε ήδη στα commits των S2–S7 / βίντεο / υποτίτλων· όχι σε αυτό το πακέτο). Το `marketing_assets` δεν υπάρχει στη βάση του test, άρα δημιουργείται με το `'audio'` και η χειροκίνητη SQL του `VIDEO-REELS-EL.md` **δεν** χρειάζεται.
- Τεστ: 1102 · pass 1101 · fail 0 · skipped 1 (Java↔Node interop). `tsc` 0 σφάλματα · `eslint` 0 σφάλματα · `pnpm audit --audit-level high` OK (2 moderate, minimatch) · `next build` PASS · schema 245 πίνακες OK (`server/postgres-schema.sql`· στη βάση 246 = + `migration_runs` του `scripts/migrate-core.mjs`, όπως τους μετρά το QA F01 — ίδιο σχήμα) · backup OK · `verify-package.sh` OK · QA 24/24 PASS · πρόβα αναβάθμισης στο τελικό αρχείο 36 PASS / 0 FAIL · installer/rollback acceptance PASS · RELEASE HASH OK (archive = .sha256 = QA report). Μέγεθος 74.425.353 bytes.
- Νέα cron (μόνο apps-test, οδηγίες στο `docs/V207-TEST-ENV-INSTALL.md`): `run-video-render.mjs` κάθε λεπτό, `run-marketing-cycle.mjs ads` ωριαία, `run-marketing-cycle.mjs weekly` Δευτέρα 07:40, `run-social-publisher.mjs` ανά 5′ (αν λείπει). Οι υπότιτλοι δεν έχουν cron.
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `6a96e2fdc4c41f4f709aa3af1e7c8dbd792ba84ce0f619d413d7065400e506aa` — νέο: γράφει `MARKETING_MEDIA_DIR=/home/corali/corali-marketing-media-test` στο `runtime.env` του PMS του test (μόνο αν λείπει).

### Πακέτο 6f40be6f (12/12/2026, commit 7a3d2fd)

- Αλλαγές από `71ec1d09`: `app/api/pms/tv/route.ts` (SCREEN_ON/OFF → 409 NOT_ANDROID_AGENT αν η μέθοδος ≠ android_agent), `app/pms/tv/room-tv-cards.tsx` (μήνυμα + εικονίδια 🔆/🌙), `app/pms/tv-messages/tv-messages.tsx` (εικονίδιο), `app/pms/housekeeping/board.tsx` («＋ Καθαρισμός» για dirty δωμάτιο χωρίς εργασία), τεστ `tv-screen-command-method`, `hk-orphan-dirty`. Καμία αλλαγή βάσης/μεταναστεύσεων.
- Τεστ: 891 · pass 890 · fail 0 · skipped 1. Πρόβα αναβάθμισης στο τελικό αρχείο: 36 PASS / 0 FAIL. RELEASE HASH OK (archive = .sha256 = QA report).
- Helper `deploy/corali-v207-test-install.sh` SHA-256 `47b25158b3e11b504d108a5a7fc247768e3e06750ee5b3c9dd99c2e101d2e92a`.
- **Recorded 12/12/2026 17:37 UTC:** package `6f40be6f` installed on pms-test by the owner with the pinned helper (`47b25158…`) — 4/4 checks: 9/9 OK (pms-test/booking-test v207, production pms/booking v206 untouched, no app process as root, production without PUBLIC_BOOKING_MODE=open). Log `/root/corali-v207-test-install-20261212T173730Z.log`.

### Πακέτο 71ec1d09 (12/12/2026, commit b857d4d)

- Αλλαγή κώδικα από το 9c246d3f: μόνο `scripts/tv2.mjs` (προφίλ TV «Expressluck / HORIZON 4K TV», μετρημένο με ADB στην 112, χωρίς αποδείξεις) + `tests/tv2.test.ts`. Καμία αλλαγή βάσης/σχήματος.
- Έλεγχοι: 889 τεστ — 888 pass, 0 fail, 1 skipped · RELEASE HASH OK · πρόβα αναβάθμισης στο τελικό αρχείο 36 PASS / 0 FAIL · `RELEASE HASH OK` στο τέλος.
- Σημείωση: το `finalize` του build διακόπηκε επειδή μετακίνησα (stash) την αναφορά QA κατά τη διάρκεια του build· ξανατρέχτηκε χειροκίνητα πάνω στο ίδιο αρχείο με την αναφορά του build (commit b857d4d) → `RELEASE HASH OK`, και μετά τα υπόλοιπα βήματα (QA evidence, diagnostics, watchdog, πρόβα στο τελικό αρχείο, check).
- Helper `deploy/corali-v207-test-install.sh` SHA-256: `993da5862bc678dd0e47947061e5a2a2027c163479cac17be7544fc860116b45`.
- **Recorded 12/12/2026 15:33 UTC:** package `71ec1d09` installed on pms-test by the owner with the pinned helper (`993da586…`) —
  post-install 9/9 OK (pms-test/booking-test v207, production pms/booking v206 untouched, new endpoints test-only, no root process,
  production not PUBLIC_BOOKING_MODE=open). Log: `/root/corali-v207-test-install-20261212T153316Z.log`.

- **Recorded 13/12/2026 16:52 UTC:** package `c2e7dae0` (commit `6ba849f`) installed on pms-test by the owner with the
  helper (`6a96e2fd…`): post-install checks 9/9 OK, production stays v206. Log: `/root/corali-v207-test-install-20261213T165200Z.log`.
  The apps-test cron lines for video/marketing are not added yet.

- **Recorded 13/12/2026 20:09 UTC:** package `1666a221` (commit `f065238`) installed on pms-test by the owner with the
  helper (`9d94281c…`): post-install checks 9/9 OK, production stays v206. Log: `/root/corali-v207-test-install-20261213T200943Z.log`.

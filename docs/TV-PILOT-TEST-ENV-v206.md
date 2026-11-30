# Isolated PMS v206 test environment for the Corali TV 1.21 pilot: plan for approval

> **HISTORICAL: the packages and install commands below are SUPERSEDED.** Do not use `8cceb488…`, `89e39db9…` or the folder `/home/corali/release-v206h-test`; the current installer refuses a release under the user's home. For the test environment use the current package and command in `docs/GO-NO-GO-v206.md` §6 B.

**Status: PROPOSED.** Nothing has been created, installed or changed. Each step below runs only after your explicit approval.

> **Approval (29/11/2026):** the owner accepted this plan («Next priority: complete the isolated PMS v206 test environment»). Creating R1–R10 is approved. **Still needs separate authorization when we get there:** taking room 113 out of service in production, and switching TV 113 to the test PMS.
> **Package:** `corali-pms-cpanel-v206-root.tar.gz`, SHA-256 `8cceb488a1068c77f8af34f629bca490dfd0988ec2df10eb2847e8319b2cfadc` (build «g», 23/23 flows, 580 tests). Since that build only docs have changed.

### Upgrade of the test environment with the maintenance-unlock amendment (build «h», 29/11/2026)
- Package `corali-pms-cpanel-v206-root.tar.gz`, SHA-256 `89e39db9779e9d332f97cb76b82cb23b50bf47406ae8f4b79665a96f527402a1`: release QA **23/23 PASS**, 581 tests. It **replaces** `8cceb488…`.
- Install (root, WHM Terminal): extract into the new folder `/home/corali/release-v206h-test`, then:
  ```bash
  export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH && cd /home/corali/release-v206h-test && sha256sum -c corali-pms-cpanel-v206-root.tar.gz.sha256 && bash INSTALL-CPANEL.sh --pms-root /home/corali/apps-test/corali-pms --booking-root /home/corali/apps-test/corali-booking --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr --backup-dir /home/corali/backups-test --accept-uncertified-providers
  ```
  The installer keeps each root's `runtime.env` and backs up the test DB and the old roots under `apps-test` / `backups-test`. Production paths are never named.

- **Installed on the test environment on 29/11/2026 at 21:26 UTC.** All 9 steps passed: package and post-install OK, 6157 files identical to the tested package, test DB backup, idempotent migrations, smoke tests v206, atomic swap. The backups and the rollback manifest are under `apps-test` / `backups-test`. The new archives had first been uploaded by mistake into the old `release-v206-test` folder; they were moved and extracted cleanly into `release-v206h-test`. The old folder is no longer used.

### Progress log
- **29/11/2026, R4–R6 and the installation done.**
  - cPanel created `corali_pmstest` as a NOLOGIN owner group. The login user is **`corali_ustest`**, a member of `corali_pmstest` only, with no access to production `corali_pms`. Its password was set by root with `\password`.
  - The Terminal is WHM's root Terminal; the cPanel account has no Terminal. Node 22 comes from `/opt/cpanel/ea-nodejs22/bin`; the default `node` is v10.
  - `INSTALL-TEST-ENV.sh` ran as root and printed `[1/8]` … `[8/8]`:
    - test DB empty, backed up, schema created, marker recorded;
    - post-install and loopback smoke tests OK (v206);
    - permissions set to `corali`;
    - **production files, roots, backups and crontab unchanged**; no cron jobs.
  - The WARN on sandbox providers is expected: the test environment has no integrations.
  - **R7 / R8** registered in cPanel **Application Manager** (Passenger): `corali-pms-test` and `corali-booking-test`. Live health: `corali-pms v206` and `corali-booking v206`.
  - Test owner `testowner` created with `scripts/create-admin.sh` and a new password; sign-in works. **2FA skipped by the owner** for the test environment (test data only); to enable at the end or when the test environment is deleted.
  - Rooms **113** and **T999** created (type `test`).
  - **Authorization A, given:** production room 113 is out of order through a maintenance notice (severity «Εκτός λειτουργίας», reported by George, 29/11 20:22). This blocks new bookings and moves into 113. **At the end:** a different staff user resolves the notice («Επίλυση»), as the PMS requires a second person.
  - **Next, needs authorization B:** switch TV 113 to the test PMS (B1, starting with the restoration drill).
- **29/11/2026, R1–R3 done.**
  - Subdomains `pms-test` and `booking-test` created in cPanel, with default document roots outside the app roots.
  - Cloudflare A records added: proxied, same origin as production.
  - Let's Encrypt certificates issued by HTTP validation. The records were set to DNS-only for the issue, because Cloudflare's HTTPS redirect otherwise met the self-signed origin (526); they are proxied again.
  - `https://pms-test.hotelcorali.gr` answers through Cloudflare with no 526.
  - Production domains untouched; their Let's Encrypt certificates show «expire soon», with auto-renewal expected.

## 1. Goal and principles

- Install a **completely separate** PMS v206 (PMS and booking roles) on the same cPanel account:
  - its own subdomains, database, directories, secrets and owner id;
  - **no** cron jobs;
  - **no** external integrations.
- Production PMS and Booking v204 stay exactly as they are: no files, database, cron jobs, tokens or settings change.
- Only TV 113 connects to the test PMS, and only after Part A of `TV-113-PILOT-v206.md` passes (the 1.20 → 1.21 upgrade against production v204) and its original configuration is recorded.
- `TV_APP_LATEST` stays 1.20. Automatic TV updates stay off and browser cleanup stays disabled.
- Excluded: power outage, LPS / standby and Device Owner.

## 2. Resources that will be CREATED (and nothing else)

| # | Resource | Name / value | Where |
|---|---|---|---|
| R1 | Subdomain | `pms-test.hotelcorali.gr`, document root cPanel's default `/home/corali/pms-test.hotelcorali.gr`, **outside** the app root, so the app root stays empty for the first install (the installer refuses a non-empty root). The Node.js app (R7) serves it. | cPanel → Domains |
| R2 | Subdomain | `booking-test.hotelcorali.gr`, document root `/home/corali/booking-test.hotelcorali.gr` (default, outside the app root) | cPanel → Domains |
| R3 | TLS certificates | AutoSSL for R1 and R2 (the TV requires `https://`) | cPanel → SSL/TLS Status |
| R4 | PostgreSQL database | `corali_pmstest` | cPanel → PostgreSQL Databases |
| R5 | PostgreSQL user | `corali_pmstest`, new password, privileges **only** on `corali_pmstest` | cPanel → PostgreSQL Databases |
| R6 | Directories | `/home/corali/apps-test/{corali-pms,corali-booking}`, `/home/corali/backups-test`, `/home/corali/logs-test` (mode 700) | File Manager / SSH |
| R7 | Node.js app | PMS role: root `/home/corali/apps-test/corali-pms`, URL R1, `APP_ROLE=pms` | cPanel → Setup Node.js App |
| R8 | Node.js app | Booking role: root `/home/corali/apps-test/corali-booking`, URL R2, `APP_ROLE=booking` | cPanel → Setup Node.js App |
| R9 | `runtime.env` (mode 600) in R7 and R8 | see §3 | the two app roots |
| R10 | Test data in R4 only | owner account (new password and 2FA); rooms **113** and **T999** (isolation tests); test bookings; test guest names | the test PMS UI |

**Not created:**
- no cron jobs;
- no webhooks (Stripe, Meta, WhatsApp, Channex);
- no DNS changes to the production names;
- no Fly.io watchdog target;
- no gateway token.

## 3. Isolation safeguards

1. **Database.** R4 and R5 are new. R5 has no privilege on the production database. `DATABASE_URL` in R9 names only `corali_pmstest`. The installer's `init-postgres.mjs` and backup run against that URL only.
2. **Secrets.** Freshly generated:
   - `SESSION_SECRET`, `PMS_DOCUMENT_KEY` and `CRON_SECRET`;
   - `PMS_OWNER_ID=hotel-corali-test`;
   - `PMS_ORIGIN=https://pms-test.hotelcorali.gr` and `BOOKING_ORIGIN=https://booking-test.hotelcorali.gr`.
   No production secret, session, TV token or setup code is reused.
3. **No external integrations.** In R9, leave empty or unset:
   - `STRIPE_*`, `VIVA_*`, `SMTP_*`, `WHATSAPP_*`;
   - `CHANNEL_MANAGER_API_KEY`, `MYDATA_PROVIDER_TOKEN`, `RATE_SHOPPER_TOKEN`;
   - `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `TV_PRIVACY_BRIDGE_TOKEN`.
   The new database has no provider connections. So the test PMS cannot charge cards, send e-mails or WhatsApp messages, change OTA availability, issue myDATA documents, post to social media or switch Shelly plugs.
   - The TV assistant stays off; there's no AI key.
   - Alerts are only shown in the test PMS; with no SMTP they are never e-mailed.
4. **No cron jobs and no queues.** Nothing from `DEPLOY-CPANEL.md`'s cron list is added for the test apps. The test PMS's privacy jobs are handed out only through the TV's own 20-second check.
5. **Separate installer state.** The test install uses:
   - its own roots, which also make its lock file and release directories separate;
   - its own URLs and its own backup directory.
   It does **not** use the web installer.
6. **Search engines and guests.** The pages are `noindex`, and the test URLs are not linked anywhere. Test bookings use invented names only.
7. **Only TV 113.** The test PMS has a TV link only for its rooms 113 and T999. No other TV knows these links or the test server address. TV 113 is switched over by hand on its set-up screen (§5).
8. **Room 113 in production during the pilot.** The TV shows test content, so room 113 must **not be sold or occupied** in production while it is connected to the test PMS. This is a normal front-office action (out of service / not sold). It is **your decision**: it is the only production-side operational change, no code or settings.
   - Production PMS → Corali TV will show TV 113 as offline during the pilot. That is expected.

## 4. Deployment steps (after approval)

The production installer `INSTALL-CPANEL.sh` is **not** used. It upgrades existing roots and needs their `app.js` / `runtime.env`, and its safeguards stay unchanged. The first installation into the empty test roots uses the separate **`INSTALL-TEST-ENV.sh`** from the same release archive. Clean-install test report: `docs/qa/TEST-ENV-INSTALL-REPORT-v206.md`.

**What `INSTALL-TEST-ENV.sh` refuses (fail closed, before writing anything)**
- Paths:
  - a test root or backup directory inside, or containing, the production application directory, the production backups or `public_html`;
  - a path name without «test»;
  - a test root that already exists and is not empty (first installs only).
- Database:
  - a database URL that is not in the environment variable `CORALI_TEST_DATABASE_URL` (never on the command line);
  - a database name without «test»;
  - the **production** database (same host, port and name);
  - the **production database user**;
  - a non-empty test database that is not marked as a Corali TEST environment of this owner.
- Origins and owner:
  - an origin that is not `https://`, has no «test» in its host, or equals a production origin;
  - an owner id without «test» or equal to production's.
- Production `runtime.env`: it is only **read** to compare these values; it is never copied.

**What it does**
1. Stages the release under the test parent.
2. Writes both `runtime.env` files (mode 600) with **fresh** secrets, the test database, owner and origins, and **no** integration keys. It checks they contain no integration key and no production secret.
3. Verifies the package.
4. Validates the test database, then backs it up into the test backup directory.
5. Applies the schema and records a `corali_test_environment` marker in the **test database only**.
6. Runs the post-install checks and loopback health tests.
7. Activates the roots and touches their `tmp/restart.txt`.

At the end it compares checksums of the production files, roots, backups and the cPanel user's crontab before and after. **If anything changed, it stops with an error.** It never creates a cron job.

**Steps**
1. **Build.** Build the v206 package from this branch. Release QA must pass, including F22 and F23. Check the archive's `.sha256`.
2. **Create resources.** Create R1–R6 in cPanel. The database user R5 owns only `corali_pmstest`. Wait for AutoSSL to issue R3.
3. **Unpack.** Extract the archive into a new directory outside `/home/corali/apps`, e.g. `/home/corali/release-v206-test`.
4. **Install.** Run as `corali`. The database URL is typed at a hidden prompt, so it stays out of shell history:
   ```bash
   cd /home/corali/release-v206-test && read -rsp "TEST database URL: " CORALI_TEST_DATABASE_URL && export CORALI_TEST_DATABASE_URL && echo && bash INSTALL-TEST-ENV.sh --test-root /home/corali/apps-test --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr
   ```
   Compare the printed paths with §2 and type `INSTALL TEST` only if they match. It prints `[1/8] … [8/8]`, ends with «production files, roots, backups and crontab: unchanged», and writes a manifest in `/home/corali/backups-test`.
5. **Register the apps.** Register R7 and R8 in Setup Node.js App, using the roots the script printed and the test URLs. Start them.
6. **Health checks.** Expect `version: "v206"` and `ok: true`:
   ```bash
   curl -s https://pms-test.hotelcorali.gr/api/health
   ```
   ```bash
   curl -s https://booking-test.hotelcorali.gr/api/health
   ```
7. **Owner account.** Create the owner account (new password and 2FA) and rooms 113 and T999, then a test booking.
8. **Isolation check before any TV connects:**
   - `crontab -l` shows no entry with `apps-test`;
   - `curl -s https://booking.hotelcorali.gr/api/health` still reports `v204` (and `https://pms.hotelcorali.gr/api/health` too);
   - `/home/corali/apps` and its `runtime.env` files are unchanged.
9. **Later upgrades of the test environment** use `INSTALL-CPANEL.sh` with explicit test roots and URLs (`--pms-root /home/corali/apps-test/corali-pms --booking-root /home/corali/apps-test/corali-booking --pms-url … --booking-url … --backup-dir /home/corali/backups-test --accept-uncertified-providers`).

## 5. TV 113: record, switch, restore (compatible with production v204, no change on production)

**How the restore works.** Corali TV 1.21 keeps the link it used before a switch: room, server and screen token, in its private storage. After a switch, its set-up screen shows «Επαναφορά προηγούμενης σύνδεσης: δωμάτιο 113 · https://booking.hotelcorali.gr · αποτύπωμα xxxxxxxx». One press reconnects the TV with **exactly the original link** (the same token), with no new code and no action in production PMS v204. Pressing it again switches back. The set-up screen shows the link's fingerprint, the first 8 characters of a hash and never the token, so you can compare before and after.

- JVM test: `android-tv/test/LinkHistoryTest.java`.
- **Fallback, also v204-compatible:** production v204 does support the 6-digit TV code (PMS → Corali TV → «Κωδικός εφαρμογής»). Redeeming it returns the room's **existing** token unchanged (v204 `lib/tv.ts` `redeemSetupCode`, checked at the v204 commit: it clears only the code; the token is never rotated). The fingerprint after such a restore is therefore also identical.

**Record (Part A §A1)**
- Photograph the set-up screen: room, server, link fingerprint, Self-ADB, installation id.
- Save the `adb` outputs: version, number of accounts, Device Admin, `low_power_standby_enabled`, Wi-Fi.
- Note the sound policy and lock state shown in production PMS → Corali TV.

**Restoration drill, before the pilot starts (Part B §B1, steps 1–4)**
1. Switch TV 113 to the test PMS with a test code.
2. Press «Επαναφορά προηγούμενης σύνδεσης» at once and check:
   - the link fingerprint equals the one recorded in A1;
   - production PMS → Corali TV shows 113 online again within about a minute, with the same room;
   - the welcome page works.
3. Press it once more to switch back to the test PMS. The test link and its binding come back.
4. Only if the drill passes does the pilot continue.

**Restore at the end (or any time)**
1. Press «Επαναφορά προηγούμενης σύνδεσης» on TV 113 (fallback: a production 6-digit code).
2. Compare with A1: fingerprint, accounts, Device Admin, Wi-Fi, sound policy and lock state.
3. Reception puts room 113 back into service.

**If the TV misbehaves**
- Stop the app with `adb shell am force-stop gr.hotelcorali.tv`. The TV's own settings and HDMI inputs keep working.
- The 1.20 APK is not reinstalled over 1.21 (Android refuses downgrades); any fix is a roll-forward after approval.

## 6. Backup and rollback of the test environment

- **Backup:** the installer takes a `pg_dump` of `corali_pmstest` into `/home/corali/backups-test` before migrating. Production backups are untouched.
- **Rollback / removal after the pilot:**
  1. Restore TV 113 (§5).
  2. Stop and delete apps R7 and R8.
  3. Drop database R4 and user R5.
  4. Delete R1, R2 and R6.
  5. AutoSSL removes R3 by itself.
  6. Keep an export of the QA evidence first.
- **Production rollback:** nothing to roll back, because production is not changed. If room 113 was set out of service for the pilot, reception puts it back into service.

## 7. What the pilot then verifies

`TV-113-PILOT-v206.md` Part B:
- enrollment and room binding;
- guest-page security on the real TV and a copied link;
- two complete checkout cycles with test accounts;
- hotel account, room configuration, Wi-Fi, sound policy, settings lock and Device Admin unchanged;
- manual staff recovery;
- every mandatory security scenario.

The evidence goes into the final QA report, with the production-readiness verdict. It stays **NOT VERIFIED** until every criterion passes.

## 8. Decisions needed from you

1. Approve R1–R10 (names can change: tell me which).
2. Approve putting room 113 out of service in production for the pilot.
3. Confirm who runs the cPanel steps and the APK build. I have no access to the hotel cPanel, TV or keystore; I prepare commands and checks and review the evidence.

## 9. Verified before requesting approval

- **Clean installation of the test environment:** `tests/install-test-env.integration.sh`, using the real release archive and a real PostgreSQL with separate «production» and «test» databases and users. Report: `docs/qa/TEST-ENV-INSTALL-REPORT-v206.md`.
- **Restore logic:** `LinkHistoryTest` (JVM). The on-device restoration drill is the first step of Part B.

### 30/11/2026: bell notifications for the action list (build d1d98f9d…, installed 08:13 UTC)
- Health: pms-test v206.
- The automation cron stays off in the test env, so `runActionNotifications` was run by hand with the test `runtime.env` (it only touches `pms_action_alerts` and `pms_notifications`).
  - Run 1: `{ told: 2, resolved: 0, failed: [] }`. The bell showed «🟠 TV 113: αποσυνδέθηκε από το PMS · τελευταία επαφή 09:22» and «🟠 TV T999: … 20:36» at 10:14 (TV 113 is back on production since B6; T999 is the stray test screen). The same items appear in «Ενέργειες σήμερα».
  - Run 2, unchanged: `{ told: 0, resolved: 0, failed: [] }`, so there was no duplicate.
  - T999 screen deactivated in the test DB only (`UPDATE 1`). Run 3: `{ told: 0, resolved: 1, failed: [] }`.
- Not exercised live: the «unlocked menu» notification, because it would need TV 113 re-pointed to the test PMS (a TV setting change). It is covered by tests/action-center.test.ts.

# Isolated PMS v206 test environment for the Corali TV 1.21 pilot: plan for approval

**Status: PROPOSED.** Nothing has been created, installed or changed. Each step below runs only after your explicit approval.

## 1. Goal and principles

- Install a **completely separate** PMS v206 (PMS and booking roles) on the same cPanel account:
  - its own subdomains, database, directories, secrets and owner id;
  - **no** cron jobs;
  - **no** external integrations.
- Production PMS v205 stays exactly as it is: no files, database, cron jobs, tokens or settings change.
- Only TV 113 connects to the test PMS, and only after Part A of `TV-113-PILOT-v206.md` passes (the 1.20 → 1.21 upgrade against production v205) and its original configuration is recorded.
- `TV_APP_LATEST` stays 1.20. Automatic TV updates stay off and browser cleanup stays disabled.
- Excluded: power outage, LPS / standby and Device Owner.

## 2. Resources that will be CREATED (and nothing else)

| # | Resource | Name / value | Where |
|---|---|---|---|
| R1 | Subdomain | `pms-test.hotelcorali.gr` → `/home/corali/apps-test/corali-pms/public` | cPanel → Domains |
| R2 | Subdomain | `booking-test.hotelcorali.gr` → `/home/corali/apps-test/corali-booking/public` | cPanel → Domains |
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

1. **Build.** Build the v206 package from commit `dcde79b` or later. Release QA must pass, including F22 (identity) and F23 (HTTP device security). Check the archive's `.sha256`.
2. **Create resources.** Create R1–R6 in cPanel. Wait for AutoSSL to issue R3.
3. **Unpack.** Extract the archive into a staging directory under `/home/corali/apps-test/`, never under `/home/corali/apps/`.
4. **Configure.** Write R9 for both roles with the values in §3 (mode 600, owner `corali`). Never copy the production `runtime.env`.
5. **Install.** Run the shell installer with explicit test roots:
   ```bash
   bash INSTALL-CPANEL.sh --pms-root /home/corali/apps-test/corali-pms --booking-root /home/corali/apps-test/corali-booking --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr --backup-dir /home/corali/backups-test --accept-uncertified-providers
   ```
   - `--accept-uncertified-providers` is needed because the sandbox provider tests (Stripe, Viva, Channex, WhatsApp) are NOT RUN. That is acceptable only here, since this environment has no providers at all.
   - Never use it for production.
   - **Before running it, compare the printed paths with the table above.** Answer «no» at the confirmation if any production path appears.
6. **Register the apps.** Register R7 and R8 in Setup Node.js App and start them.
7. **Health checks.** Expect `version: "v206"` and `ok: true`:
   ```bash
   curl -s https://pms-test.hotelcorali.gr/api/health
   ```
   ```bash
   curl -s https://booking-test.hotelcorali.gr/api/health
   ```
8. **Owner account.** Create the owner account (new password and 2FA) and rooms 113 and T999, then a test booking.
9. **Isolation check before any TV connects:**
   - `crontab -l` shows no test entries;
   - the production health check is still `v205`;
   - the production database shows no new rows from the test (only R4 receives data).

## 5. TV 113: record, switch, restore

**Record (before switching)**
- Photograph the Corali TV set-up screen (room, server, Self-ADB, installation id, binding).
- Save the `adb` outputs listed in `TV-113-PILOT-v206.md` Part A §A1:
  - version;
  - number of accounts;
  - Device Admin;
  - `low_power_standby_enabled`;
  - Wi-Fi network;
  - sound policy and lock state as shown in production PMS → Corali TV.

**Switch**
1. On TV 113's set-up screen, set the server to `https://booking-test.hotelcorali.gr`.
2. Enter the 6-digit code from the **test** PMS for room 113.

The TV's Wi-Fi, accounts, Device Admin and Self-ADB key are not touched.

**Restore (any time, including mid-pilot)**
1. On TV 113's set-up screen, set the server back to `https://booking.hotelcorali.gr`.
2. Enter a new 6-digit code from the **production** PMS for room 113.

The TV then runs 1.21 against production v205. That combination was verified in Part A: the welcome page, messages, sound and commands work, and there is no automatic cleanup, as before.

Lock state and sound policy follow the production PMS again. Compare them with the recorded values and send Lock / sound settings from production only if they differ.

**If the TV misbehaves**
- Corali TV can be reached by `adb` on the hotel network. Stop the app with `adb shell am force-stop gr.hotelcorali.tv`.
- The TV's own settings and HDMI inputs keep working.
- The 1.20 APK is not reinstalled over 1.21: Android refuses downgrades. Roll forward with a corrected 1.22 only after approval.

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

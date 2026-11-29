## INSTALL-TEST-ENV.sh clean-install test — 2026-11-29T09:43:55Z

Archive: corali-pms-cpanel-v206-root.tar.gz · sha256 8cceb488a1068c77…
PostgreSQL: postgres (PostgreSQL) 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) (temporary cluster: production DB corali_pms + test DB corali_pmstest, separate users)

### Refusals (nothing may be written)
PASS  test root inside the production apps directory
PASS  test root containing the production apps directory
PASS  test root name without «test»
PASS  backup directory = production backups
PASS  test DATABASE_URL = production database
PASS  test database user = production user
PASS  test database name without «test»
PASS  no test database URL in the environment
PASS  origin = production booking origin
PASS  origin host without «test»
PASS  plain http origin
PASS  owner id = production owner
PASS  test root not empty
PASS  test database not empty and not a marked TEST environment
PASS  after all refusals: production files and database unchanged, no test roots written

### First installation into empty roots
PASS  full installation (real package, real PostgreSQL)
      preflight OK — test database «corali_pmstest» (user «corali_pmstest», host 127.0.0.1:41357), origins pms-test.hotelcorali.gr / booking-test.hotelcorali.gr, owner hotel-corali-test
      [1/8] Staging the release into the test parent...
      [2/8] Writing fresh TEST runtime.env (no integration keys, secrets generated here)...
      runtime.env OK — fresh secrets, no integration keys (.corali-pms-stage-20261129T094404Z-14954/runtime.env)
      runtime.env OK — fresh secrets, no integration keys (.corali-booking-stage-20261129T094404Z-14954/runtime.env)
      [3/8] Verifying installed-file layout...
      [4/8] Validating the TEST database (empty, or an existing Corali TEST environment of hotel-corali-test)...
      test database OK — «corali_pmstest» as «corali_pmstest», empty (first install)
      [5/8] Creating the schema in the TEST database and marking it as a TEST environment...
      test marker recorded in «corali_pmstest»
      [6/8] Runtime health tests (loopback only)...
      [7/8] Activating the TEST roots...
      [8/8] Isolation report...
        production files, roots, backups and crontab: unchanged (checksums identical)
        cron jobs for the test environment: none
      then check https://…/api/health on both. Do not add cron jobs. Only TV 113 is ever pointed at https://booking-test.hotelcorali.gr.
PASS  both runtime.env: mode 600, test database, test owner, test origins, correct roles, fresh secrets, no integration keys
PASS  test database: full v206 schema (185 tables) and the TEST marker (owner hotel-corali-test)
PASS  production files, backups, public_html and production database byte-identical before / after
PASS  no cron job for the test environment
PASS  installed booking app starts from its root and reports {"ok":true,"service":"corali-booking","version":"v206"}

### Second run on the installed roots
PASS  a second first-install over existing roots is refused (upgrades use INSTALL-CPANEL.sh with --pms-root/--booking-root)

RESULT: PASS

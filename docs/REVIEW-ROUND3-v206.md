# v206 — independent review round 3 (package 41a023cd, WITHDRAWN)

Date: 30-11-2026 · Reviewed: commit 3da0ea4 / package `41a023cd4165ab58…` · Verdict: **NO-GO — package withdrawn**.
Three independent reviewers: (A) installer + rollback, (B) upgrade rehearsal, (C) artifact + full test suite.

## C — artifact and tests: PASS (except documentation)
SHA = .sha256 = QA report; evidence check PASS and tamper detected; no secrets / access file in the archive;
TV_APP_LATEST 1.20; no browser cleanup; 599/599 tests, tsc 0, eslint 0 errors.
Stale: GO-NO-GO, RT Stage 1 report, DEPLOY-CPANEL.md (extraction under /home, rollback from the app folder,
manifest in ~/backups). Web installer (PHP) incompatible with the root-only installer → withdrawn for v206.
Low: added files are ignored by the evidence check; "6162 files" counts files behind symlinks twice.

## A — installer / rollback
| # | Severity | Finding (verified by running unless noted) |
|---|---|---|
| A1 | BLOCKER | Root runs node with `--env-file` = the app user's runtime.env → `PG_DUMP_BIN` / `NODE_OPTIONS` run code as root. |
| A2 | BLOCKER | Stage on another filesystem → `mv` copies; ENOSPC mid-copy leaves PMS half-copied, Booking old, no manifest. |
| A3 | BLOCKER | Ownership gate checks only the release folder, not its parents; DEPLOY doc puts it under /home/corali; logical `pwd`. |
| A4 | should-fix (read) | Root follows user symlinks: backups dir chmod, predictable dump path, restart.txt touch, `grep -R`. |
| A5 | should-fix (read) | Automatic rollback flag-based (flags set after mv), no journal/manifest before swap, no final version check. |
| A6 | should-fix | Install integration test runs on the pre-evidence archive; negative cases don't check the cause; no hostile-user / cross-fs cases. |
| A7 | should-fix (read) | Rollback exit 4 ambiguous; `restart_both` unguarded in recovery; verification only via public URLs. |
| A8 | nit | ERR trap re-runs inside `$(…)` subshells. |
| A9 | nit | Lock taken before traps; lock glob/mkdir not atomic; `version_of` reads through user symlink; `/home2`; header comment. |

## B — rehearsal
| # | Severity | Finding |
|---|---|---|
| B1 | BLOCKER (reproduced) | Production query output used in bash arithmetic → command execution as root via a custom operator / search_path. |
| B2 | BLOCKER on TIOCSTI kernels (read) | `runuser` keeps root's terminal; app-user code can inject keystrokes. |
| B3 | should-fix (reproduced) | SIGTERM waits for the foreground step (pg_dump has no lock-wait timeout). |
| B4 | should-fix | Root `install`s files into the user-controlled scratch folder. |
| B5 | should-fix | Lock file in world-writable /run/lock. |
| B6 | should-fix | `--expect-sha256` optional; first archive picked; extracted evidence not compared with the archive's. |
| B7 | should-fix | "PASS, PASS" breaks once production has migration_runs rows. |
| B8 | should-fix | Copy migrated as superuser (privilege problems not rehearsed). |
| B9 | should-fix | Value compare joins on primary key only — changed/deleted keys not detected. |
| B10 | should-fix | Shape compare misses typmod, views/enums/domains, tgenabled/indisvalid, function return/volatility/secdef. |
| B11 | nits | Added files, `--as-user` any user, pg_dump fallback hides error, READY window, locale, SIGKILL leftovers, raw DB text on terminal, large-DB cost. |
PostgreSQL 10: script SQL judged PG10-compatible (high confidence, by reading); PG10 round trip itself is only proven by the server rehearsal.

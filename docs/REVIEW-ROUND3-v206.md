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

# Round 4 — package 7ae138f4 (WITHDRAWN): findings and fixes

| # | Finding | Fix |
|---|---|---|
| A-B1 | Procedure checked the archive against the cPanel user's own `.sha256` | Archive copied as the user (`runuser … cat`), checked against the full SHA given out of band |
| A-B2 / B-B1 | User processes inherited root's terminal (could read later keystrokes) | All user-process output goes through pipes to root (`2> >(cat)`, `| cat` / `clean`) |
| A-S1 | Closed terminal (HUP) aborted the undo (set -e in the trap) | `set +e` in the exit handlers, HUP/PIPE ignored there, outcome written to `/var/lib/corali-rollback/*.result`; real HUP/TERM tested |
| A-S2 | An interrupted rollback's journal did not block a new install | Any journal blocks install and other rollbacks; install refuses a split live pair |
| A-S3 | Install accepted roots the rollback refuses | Same `/home*/USER/apps(-test)` rule in both |
| A-S4 | "Nothing left to undo" with a split pair returned 0 | Exit 5 |
| A-nits | Manifest/journal order, stale install journal, `.env`/`tmp` in a release, manifest location, node ownership, option parsing | Fixed |
| B-S1 | `--prod-env` path with linked components; root re-read it | Canonical path inside the owner's home; read once as the owner |
| B-S2 | DB / client text unfiltered | Validated before printing; all client output through `clean` |
| B-S3 | Some long steps not interruptible | All long steps via `run` (files instead of `$(…)`) |
| B-S4 | The copy ran as the cPanel user (could tamper with it) | Throw-away system user per rehearsal, all its processes killed and the user deleted at the end; pinned search_path for the comparison sessions |
| B-S5 | Shape compare missed objects | + identity, collation, persistence, RLS/policies, inheritance/partitions, sequence parameters, operators, casts, function language/strict/config/defaults, other schemas |
| B-nits | Number format, field separator, migration-time wording, locale error text | Fixed |

# Round 5 — package e4a0d210 (WITHDRAWN): findings and fixes

| Finding | Fix |
|---|---|
| Doc copy command (`runuser … cat`) gave the user root's terminal | `setsid -w runuser … </dev/null 2>/dev/null \| head -c 300000000 >` |
| Undo not idempotent; manual fix could take Booking offline; stage removed after an incomplete undo | «undone» journal records, signals ignored during the undo, stage kept, "do not move folders by hand" |
| User step could hang root; lock held by root's helper | time limits (timeout), background + wait, session kill, `9>&-`/`8>&-` on root's helpers; stderr filter no longer holds the output pipe |
| Final-window races; stale journal led to a real rollback | signals ignored at the end; stale journal removed and the run stops |
| C1 control characters | filtered (UTF-8 C1 too) |
| Rehearsal: PG10 dump has plpgsql extension entries a non-superuser cannot restore | restore list filtered (as in the earlier server run); tested with a dump that contains them |
| Rehearsal: casts/operators of production evaluated by the cluster superuser | comparisons as the non-superuser «app»; own casts/operators/base types refused |
| Rehearsal: kill / leftovers / disk | atomic kill -1 as the user, /tmp /var/tmp /dev/shm and IPC cleanup, `--cleanup`, local PostgreSQL :5432 only, dump size limit |
| Docs: rehearsal user, exit codes, failure messages, test-env command, TV 113 note, Greek punctuation | rewritten |

# Round 6 — package 6032eeac (WITHDRAWN): findings and fixes

| Finding | Fix |
|---|---|
| C1 filter bypass (one-pass sed); raw 8-bit C1 | looping sed + `iconv -c` (valid UTF-8 only), everywhere |
| A user process in its own session escaped the time limit / held root's output | user-step output via FIFOs; root waits only for the step; readers stopped after a short grace |
| Signal at the start of a user `mv` could split the pair unrecoverably | the in-flight step is stopped and waited for before the undo looks at the folders |
| Session kill could hit a reused PID of another owner | `pkill -u <app user> -s <sid>`, per step |
| Pre-switch failures exited with the step's own code | mapped to 1 (130 kept for interrupts) |
| Rehearsal: pg_dump messages (quoting names the login chose) reached the terminal raw | all production-client stderr filtered; test with ESC/BEL in a FORCE-RLS table name |
| Rehearsal: second signal cut cleanup; ::1 takeover; no timeouts on runtime.env read and pg_dump; other extensions / database comment | signals ignored in cleanup; 127.0.0.1 only; timeouts; clear refusal / filtered entry; orphan SysV IPC of deleted temp users removed |
| Docs: rollback health check likely blocked by ModSecurity; post-install checks differed; stale TV-pilot doc; exit-5 wording; PATH; disk; Greek | `--confirm-in-browser` by default; one checklist; doc marked superseded; consistent wording; notes added |
| Package: duplicate public/public | removed |

# Round 7 — package 743a2a6f (WITHDRAWN): findings and fixes

| Finding | Fix |
|---|---|
| `iconv` buffers all input: a user step could make a root reader eat memory; output not streamed | perl filter: streaming, 4 KB per line, 4 MB in all, valid UTF-8 only, C0/C1/DEL and invisible direction/zero-width characters removed (all three scripts) |
| ROLLBACK could be blocked by a ptrace'd user process holding its pipe | ROLLBACK runs user steps like INSTALL: FIFOs, bounded readers, time limit, session kill |
| Steps started in a subshell not covered when root stops | all recorded sessions killed and every root job waited for before the undo |
| Rehearsal: leftover cleanup aborted under set -e after a hard kill (copy and password file left) | cleanup can no longer abort; SIGKILL + `--cleanup` tested (user, processes, copy, password file, shared memory) |
| Rehearsal: PG10 tools need an enterable working folder; root's environment passed to the user's `cat` | `cd /`; `env -i` (also in the documented copy command); QUIT/PIPE trapped |
| Docs: test-env drill (already v206 there, test backup folder), browser confirmation wording, rollback outcomes, typing ROLLBACK, exit code display, disk | rewritten |

# Round 8 — package 55c27a3b (WITHDRAWN): findings and fixes

| Finding | Fix |
|---|---|
| BLOCKER: ROLLBACK undid while a user `mv` was still in flight (signal) → PMS without a folder, journal deleted, exit 1 | `rb_stop` stops and waits for the in-flight step and kills all recorded sessions before the undo; after the undo both versions are compared → exit 5 if they differ |
| SIGQUIT not ignored during the undo / at the end | QUIT in every ignore/reset list |
| Filters of subshell steps could outlive root and print a false «COMPLETE» | the perl filter exits (prints nothing more) once the script that started it has ended (`CLEAN_ROOT`) |
| `wait` with no arguments could hang | bounded per-job wait, then SIGKILL |
| Perl filter: some invisible characters kept; output cap counted input bytes | U+00AD, U+061C, U+2028/2029, U+2060–2064, tags removed; output bytes capped |
| Rehearsal: pg_dump (and other `run` steps) inherited the lock fd → `--cleanup` refused after a SIGKILL | fd 9 closed for `run` and `prod` |
| Rollback could be refused for a root-owned file only when needed | the installer checks the live applications' ownership before anything |
| Docs: Latin capitals for INSTALL/ROLLBACK/OK, «last INSTALLATION line» + exit code, drill step 3, «Πρώτος owner» section, exit codes 129/143/5, stale readiness doc | fixed |

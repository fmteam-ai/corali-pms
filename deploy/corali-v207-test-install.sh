#!/usr/bin/env bash
# Corali PMS v207 — ONE-COMMAND installation into the TEST environment ONLY (apps-test).
#
# Run as root in WHM → Terminal, through the one command in docs/V207-TEST-ENV-INSTALL.md (it checks this script's
# SHA-256 first). It never names a production path as a target: it only READS production (health, and the production
# runtime.env files to prove the test settings differ from them).
#
#   1. checks before: production is v206 and healthy · the test environment uses the TEST database and its own
#      settings · no application process runs as root
#   2. copies the package as user corali, checks its SHA-256, extracts it into a root-owned release folder
#   3. shows where it installs and asks for ΝΑΙ / INSTALL, then runs the hardened INSTALL-CPANEL.sh (--yes) with
#      apps-test paths only
#   4. checks after: test = v207, production still v206, new endpoints on test only, no process as root
# Everything is also written to /root/corali-v207-test-install-<time>.log
set -uo pipefail

PKG="corali-pms-cpanel-v207-root.tar.gz"
PKG_SHA="415e15585bdb37cfcd523896f3507508f2a3f98649ba6d8a134c4b5b4d9249cf"
REL="/opt/corali-release/v207-${PKG_SHA:0:8}"
TEST_PMS="/home/corali/apps-test/corali-pms"
TEST_BOOKING="/home/corali/apps-test/corali-booking"
PROD_PMS_ENV="/home/corali/apps/corali-pms/runtime.env"
PROD_BOOKING_ENV="/home/corali/apps/corali-booking/runtime.env"
NODE_BIN="/opt/cpanel/ea-nodejs22/bin"
LOG="/root/corali-v207-test-install-$(date -u +%Y%m%dT%H%M%SZ).log"
export PATH="$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
umask 022

exec > >(tee -a "$LOG") 2>&1
say()  { printf '\n=== %s ===\n' "$*"; }
ok()   { printf 'OK    %s\n' "$*"; }
stop() { printf '\nΣΤΟΠ: %s\nΔεν άλλαξε τίποτα στην παραγωγή. Στείλτε μου το αρχείο %s\n' "$*" "$LOG"; exit 1; }
health() { curl -s -m 20 -A "Mozilla/5.0" "https://$1.hotelcorali.gr/api/health" || true; }
as_corali() { setsid -w runuser -u corali -- env -i PATH="$NODE_BIN:/usr/bin:/bin" "$@" </dev/null; }
# cPanel starts the account's cron jobs through «jailshell (corali)», listed as root while the job itself runs as corali:
# that wrapper is not the application running as root, so it is not counted.
root_procs() { ps -eo user=,pid=,args= | awk '$1=="root" && /next-server|apps-test\/|apps\/corali/' | grep -v -e awk -e corali-v207-test-install | grep -Ev '^root +[0-9]+ jailshell \(corali\) ' || true; }

[[ "$(id -u)" == 0 ]] || stop "πρέπει να τρέξει ως root (WHM → Terminal)"
[[ "$PKG_SHA" =~ ^[0-9a-f]{64}$ ]] || stop "λάθος έκδοση του script"
echo "Corali v207 — εγκατάσταση ΜΟΝΟ στο περιβάλλον δοκιμών · $(date -u) · log: $LOG"

# ── 1. checks before ────────────────────────────────────────────────────────────────────────────────────────────
say "1/4 Έλεγχοι πριν"
for h in pms booking; do
  r="$(health "$h")"; [[ "$r" == *'"ok":true'* && "$r" == *'"version":"v206"'* ]] || stop "η παραγωγή $h δεν απαντά v206 / υγιής: ${r:0:200}"
  ok "παραγωγή $h = v206, υγιής"
done
r="$(health pms-test)"; [[ "$r" == *'"version":"v20'* ]] || stop "το pms-test δεν απαντά: ${r:0:200}"
ok "pms-test απαντά (${r:0:80})"
[[ -f "$TEST_PMS/runtime.env" && -f "$TEST_BOOKING/runtime.env" && -f "$TEST_PMS/scripts/test-env-check.mjs" ]] || stop "δεν βρέθηκε το περιβάλλον δοκιμών στο /home/corali/apps-test"
out="$(as_corali node --env-file="$TEST_PMS/runtime.env" "$TEST_PMS/scripts/test-env-check.mjs" database 2>&1)" || stop "έλεγχος βάσης δοκιμών: $out"
[[ "$out" == *"already a Corali TEST environment"* ]] || stop "η βάση δεν είναι σημειωμένη ως βάση δοκιμών: $out"
ok "βάση δοκιμών: $out"
for f in "$TEST_PMS/runtime.env" "$TEST_BOOKING/runtime.env"; do
  out="$(as_corali node "$TEST_PMS/scripts/test-env-check.mjs" envfile "$f" "$PROD_PMS_ENV" "$PROD_BOOKING_ENV" 2>&1)" || stop "ρυθμίσεις $f: $out"
  ok "ρυθμίσεις test ≠ παραγωγής, χωρίς integrations: $f"
done
p="$(root_procs)"; [[ -z "$p" ]] || stop "υπάρχουν διεργασίες της εφαρμογής ως root:
$p"
ok "καμία διεργασία της εφαρμογής ως root"

# ── 2. package ──────────────────────────────────────────────────────────────────────────────────────────────────
say "2/4 Πακέτο"
[[ -f "/home/corali/$PKG" ]] || stop "δεν βρέθηκε το /home/corali/$PKG — ανεβάστε το με τον File Manager"
rm -rf "$REL" && mkdir -p -m 755 "$REL" || stop "δεν δημιουργήθηκε ο φάκελος $REL"
setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat "/home/corali/$PKG" </dev/null 2>/dev/null | head -c 300000000 > "$REL/$PKG"
echo "$PKG_SHA  $REL/$PKG" | sha256sum -c - >/dev/null 2>&1 || stop "το SHA-256 του πακέτου δεν ταιριάζει — άλλο αρχείο ανέβηκε"
echo "$PKG_SHA  $PKG" > "$REL/$PKG.sha256"
ok "SHA-256 πακέτου = $PKG_SHA"
tar --no-same-owner -xzf "$REL/$PKG" -C "$REL" && chown -R root:root "$REL" && chmod -R go-w "$REL" || stop "η αποσυμπίεση απέτυχε"
[[ "$(cat "$REL/DEPLOY_VERSION.txt" 2>/dev/null)" == "v207" ]] || stop "το πακέτο δεν είναι v207"
ok "αποσυμπιέστηκε στο $REL"

# ── 2b. booking engine open in the TEST environment only (Wave 0, D-21) ──────────────────────────────────────────
# Since Wave 0 the PMS booking engine is closed unless shared availability with Channex is proven or
# PUBLIC_BOOKING_MODE=open is set. T1–T8 (Stripe test mode) need it open — set ONLY in the two apps-test files.
# The installer keeps the existing runtime.env, so this survives the install. Production files are never written.
say "2b/4 Κρατήσεις ανοιχτές μόνο στο test (PUBLIC_BOOKING_MODE=open)"
for f in "$TEST_PMS/runtime.env" "$TEST_BOOKING/runtime.env"; do
  [[ "$f" == /home/corali/apps-test/* ]] || stop "λάθος διαδρομή $f"
  if grep -q '^PUBLIC_BOOKING_MODE=' "$f"; then as_corali sed -i 's/^PUBLIC_BOOKING_MODE=.*/PUBLIC_BOOKING_MODE=open/' "$f"
  else as_corali sh -c 'printf "\nPUBLIC_BOOKING_MODE=open\n" >> "$1"' sh "$f"; fi
  [[ "$(grep -c '^PUBLIC_BOOKING_MODE=open$' "$f")" == 1 ]] || stop "δεν γράφτηκε PUBLIC_BOOKING_MODE στο $f"
  ok "PUBLIC_BOOKING_MODE=open στο $f"
done
# Video editor files of the TEST environment in their own folder (never the default ~/corali-marketing-media that a
# future production install would use). Written only if the test PMS runtime.env does not set it already.
f="$TEST_PMS/runtime.env"
grep -q '^MARKETING_MEDIA_DIR=' "$f" || as_corali sh -c 'printf "\nMARKETING_MEDIA_DIR=/home/corali/corali-marketing-media-test\n" >> "$1"' sh "$f"
ok "φάκελος βίντεο του test: $(grep '^MARKETING_MEDIA_DIR=' "$f" | tail -1)"

# ── 3. install (apps-test only) ─────────────────────────────────────────────────────────────────────────────────
say "3/4 Εγκατάσταση στο apps-test"
cat <<SUMMARY
Θα εγκατασταθεί η v207 ΜΟΝΟ εδώ:
  PMS:      $TEST_PMS   (https://pms-test.hotelcorali.gr)
  Booking:  $TEST_BOOKING   (https://booking-test.hotelcorali.gr)
  Backups:  /home/corali/backups-test
Η παραγωγή (/home/corali/apps) δεν αγγίζεται.
SUMMARY
# our own confirmation (the web terminal may add invisible characters, which made the installer's own prompt cancel):
# trimmed of spaces / CR, any case, Latin or Greek letters
read -r -p "Για να συνεχίσετε γράψτε ΝΑΙ (ή INSTALL) και Enter — για ακύρωση σκέτο Enter: " ans || ans=""
printf 'απάντηση (hex): %s\n' "$(printf %s "$ans" | od -An -tx1 | tr -d ' \n')"
# Latin letters only (stray bytes of a Greek keyboard layout, e.g. 0xCE before «INSTALL», are dropped), or Greek ΝΑΙ
latin="$(printf %s "$ans" | LC_ALL=C tr -cd 'A-Za-z' | tr 'a-z' 'A-Z')"
if [[ "$latin" == "INSTALL" || "$latin" == "NAI" || "$latin" == "YES" ]] || printf %s "$ans" | grep -qE 'ΝΑΙ|ναι|Ναι|ΝΑΊ|ναί|Ναί'; then
  :
else
  stop "ακυρώθηκε (δεν δόθηκε ΝΑΙ / INSTALL)"
fi
bash "$REL/INSTALL-CPANEL.sh" --yes --pms-root "$TEST_PMS" --booking-root "$TEST_BOOKING" \
  --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr \
  --backup-dir /home/corali/backups-test --accept-uncertified-providers
rc=$?
[[ $rc == 0 ]] || stop "ο installer σταμάτησε (κωδικός $rc). Ο installer αναιρεί μόνος του ό,τι άρχισε στο test"

# ── 4. checks after ─────────────────────────────────────────────────────────────────────────────────────────────
say "4/4 Έλεγχοι μετά"
fails=0
chk() { if eval "$2"; then ok "$1"; else printf 'ΛΑΘΟΣ %s\n' "$1"; fails=$((fails + 1)); fi; }
sleep 5
chk "pms-test = v207"      '[[ "$(health pms-test)" == *"\"version\":\"v207\""* ]]'
chk "booking-test = v207"  '[[ "$(health booking-test)" == *"\"version\":\"v207\""* ]]'
chk "παραγωγή pms = v206 (ανέγγιχτη)"     '[[ "$(health pms)" == *"\"version\":\"v206\""* ]]'
chk "παραγωγή booking = v206 (ανέγγιχτη)" '[[ "$(health booking)" == *"\"version\":\"v206\""* ]]'
u="api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa"
chk "νέο endpoint στο test: challenge εγγραφής" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking-test.hotelcorali.gr/$u&purpose=register")" == *"\"nonce\""* ]]'
chk "νέο endpoint στο test: άγνωστη συσκευή → NOT_FOUND" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking-test.hotelcorali.gr/$u&purpose=session")" == *NOT_FOUND* ]]'
chk "στην παραγωγή το endpoint ΔΕΝ υπάρχει (404)" '[[ "$(curl -s -o /dev/null -w "%{http_code}" -m 20 -A "Mozilla/5.0" "https://booking.hotelcorali.gr/$u&purpose=session")" == 404 ]]'
chk "καμία διεργασία της εφαρμογής ως root" '[[ -z "$(root_procs)" ]]'
chk "η παραγωγή ΔΕΝ έχει PUBLIC_BOOKING_MODE=open" '! grep -qs "^PUBLIC_BOOKING_MODE=open" "$PROD_PMS_ENV" "$PROD_BOOKING_ENV"'

echo
if [[ $fails == 0 ]]; then
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΟΛΑ ΕΝΤΑΞΕΙ — v207 στο test, η παραγωγή παραμένει v206."
else
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΠΡΟΣΟΧΗ — $fails έλεγχοι απέτυχαν. Μην κάνετε τίποτα άλλο· στείλτε μου το $LOG"
fi
echo "Η εντολή rollback του test είναι πιο πάνω (γραμμή «Rollback command»). Στείλτε μου το αρχείο: $LOG"
echo "Επόμενο (στο browser, pms-test): Corali TV → ενότητα «Τηλεοράσεις δωματίων» → ανοίγει· κράτηση + folio ανοίγουν."
exit $((fails > 0))

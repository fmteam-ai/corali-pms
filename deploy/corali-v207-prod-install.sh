#!/usr/bin/env bash
# Corali PMS v207 — ONE-COMMAND installation into PRODUCTION (pms.hotelcorali.gr + booking.hotelcorali.gr).
#
# Owner approval: 17/12/2026 («ναι» to installing v207 in the normal PMS; it has never been used with real guests;
# Channex and myDATA are not active; payments are tested with the Stripe sandbox).
#
# The package is the SAME one that passed every gate and has been running on pms-test since 17/12/2026 12:43 UTC
# (package 44512392, commit 761e092f). Run as root in WHM → Terminal, through the one command in
# docs/V207-PROD-INSTALL.md (it checks this script's SHA-256 first).
#
#   1. checks before: production is v206 and healthy · pms-test already runs v207 · no application process as root
#   2. copies the package as user corali, checks its SHA-256, extracts it into a root-owned release folder
#   3. rehearsal on a COPY of the production database (production is only read) — stops here if it does not PASS
#   4. shows what will happen and asks for ΝΑΙ / INSTALL; opens the booking engine (PUBLIC_BOOKING_MODE=open) and runs
#      the hardened INSTALL-CPANEL.sh: database backup (pg_dump) first, automatic return to v206 if any step fails
#   5. checks after: pms + booking = v207, pms-test still v207, new endpoints answer, no process as root
# Everything is also written to /root/corali-v207-prod-install-<time>.log
set -uo pipefail

PKG="corali-pms-cpanel-v207-root.tar.gz"
PKG_SHA="445123921a6320349aa6c7fcf0e23c5ce51437de976e00a4f053e49763c737c0"
REL="/opt/corali-release/v207-${PKG_SHA:0:8}"
PROD_PMS="/home/corali/apps/corali-pms"
PROD_BOOKING="/home/corali/apps/corali-booking"
BACKUPS="/home/corali/backups"
NODE_BIN="/opt/cpanel/ea-nodejs22/bin"
LOG="/root/corali-v207-prod-install-$(date -u +%Y%m%dT%H%M%SZ).log"
export PATH="$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
umask 022

exec > >(tee -a "$LOG") 2>&1
say()  { printf '\n=== %s ===\n' "$*"; }
ok()   { printf 'OK    %s\n' "$*"; }
stop() { printf '\nΣΤΟΠ: %s\nΗ παραγωγή έμεινε στη v206. Στείλτε μου το αρχείο %s\n' "$*" "$LOG"; exit 1; }
health() { curl -s -m 20 -A "Mozilla/5.0" "https://$1.hotelcorali.gr/api/health" || true; }
as_corali() { setsid -w runuser -u corali -- env -i PATH="$NODE_BIN:/usr/bin:/bin" "$@" </dev/null; }
# cPanel starts the account's cron jobs through «jailshell (corali)», listed as root while the job runs as corali.
root_procs() { ps -eo user=,pid=,args= | awk '$1=="root" && /next-server|apps-test\/|apps\/corali/' | grep -v -e awk -e corali-v207-prod-install | grep -Ev '^root +[0-9]+ jailshell \(corali\) ' || true; }

[[ "$(id -u)" == 0 ]] || stop "πρέπει να τρέξει ως root (WHM → Terminal)"
[[ "$PKG_SHA" =~ ^[0-9a-f]{64}$ ]] || stop "λάθος έκδοση του script"
echo "Corali v207 — εγκατάσταση στο ΚΑΝΟΝΙΚΟ PMS · $(date -u) · log: $LOG"

# ── 1. checks before ────────────────────────────────────────────────────────────────────────────────────────────
say "1/5 Έλεγχοι πριν"
for h in pms booking; do
  r="$(health "$h")"; [[ "$r" == *'"ok":true'* && "$r" == *'"version":"v206"'* ]] || stop "η παραγωγή $h δεν απαντά v206 / υγιής: ${r:0:200}"
  ok "παραγωγή $h = v206, υγιής"
done
r="$(health pms-test)"; [[ "$r" == *'"version":"v207"'* ]] || stop "το pms-test δεν τρέχει v207: ${r:0:200}"
ok "pms-test = v207 (το ίδιο πακέτο τρέχει ήδη εκεί)"
[[ -f "$PROD_PMS/runtime.env" && -f "$PROD_BOOKING/runtime.env" ]] || stop "δεν βρέθηκαν τα runtime.env της παραγωγής"
p="$(root_procs)"; [[ -z "$p" ]] || stop "υπάρχουν διεργασίες της εφαρμογής ως root:
$p"
ok "καμία διεργασία της εφαρμογής ως root"

# ── 2. package ──────────────────────────────────────────────────────────────────────────────────────────────────
say "2/5 Πακέτο"
[[ -f "/home/corali/$PKG" ]] || stop "δεν βρέθηκε το /home/corali/$PKG — ανεβάστε το με τον File Manager"
rm -rf "$REL" && mkdir -p -m 755 "$REL" || stop "δεν δημιουργήθηκε ο φάκελος $REL"
setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat "/home/corali/$PKG" </dev/null 2>/dev/null | head -c 300000000 > "$REL/$PKG"
echo "$PKG_SHA  $REL/$PKG" | sha256sum -c - >/dev/null 2>&1 || stop "το SHA-256 του πακέτου δεν ταιριάζει — άλλο αρχείο ανέβηκε"
echo "$PKG_SHA  $PKG" > "$REL/$PKG.sha256"
ok "SHA-256 πακέτου = $PKG_SHA"
tar --no-same-owner -xzf "$REL/$PKG" -C "$REL" && chown -R root:root "$REL" && chmod -R go-w "$REL" || stop "η αποσυμπίεση απέτυχε"
[[ "$(cat "$REL/DEPLOY_VERSION.txt" 2>/dev/null)" == "v207" ]] || stop "το πακέτο δεν είναι v207"
ok "αποσυμπιέστηκε στο $REL"

# ── 3. rehearsal on a copy of the production database (production only read) ───────────────────────────────────
say "3/5 Πρόβα σε αντίγραφο της βάσης (η παραγωγή μόνο διαβάζεται, λίγα λεπτά)"
bash "$REL/scripts/rehearse-upgrade.sh" --prod-env "$PROD_PMS/runtime.env" --expect-sha256 "$PKG_SHA"
rc=$?
[[ $rc == 0 ]] || stop "η πρόβα δεν πέρασε (κωδικός $rc) — δεν εγκαταστάθηκε τίποτα"
ok "πρόβα PASS"

# ── 4. install (production) ─────────────────────────────────────────────────────────────────────────────────────
say "4/5 Εγκατάσταση στο κανονικό PMS"
cat <<SUMMARY
Θα εγκατασταθεί η v207 στο ΚΑΝΟΝΙΚΟ σύστημα:
  PMS:      $PROD_PMS   (https://pms.hotelcorali.gr)
  Booking:  $PROD_BOOKING   (https://booking.hotelcorali.gr)
  Αντίγραφο βάσης πριν από την αλλαγή: $BACKUPS
  Ανοίγουν οι online κρατήσεις (PUBLIC_BOOKING_MODE=open) — το Channex είναι ανενεργό.
Αν κάποιο βήμα αποτύχει, επιστρέφει μόνο του στη v206.
SUMMARY
read -r -p "Για να συνεχίσετε γράψτε ΝΑΙ (ή INSTALL) και Enter — για ακύρωση σκέτο Enter: " ans || ans=""
printf 'απάντηση (hex): %s\n' "$(printf %s "$ans" | od -An -tx1 | tr -d ' \n')"
latin="$(printf %s "$ans" | LC_ALL=C tr -cd 'A-Za-z' | tr 'a-z' 'A-Z')"
if [[ "$latin" == "INSTALL" || "$latin" == "NAI" || "$latin" == "YES" ]] || printf %s "$ans" | grep -qE 'ΝΑΙ|ναι|Ναι|ΝΑΊ|ναί|Ναί'; then
  :
else
  stop "ακυρώθηκε (δεν δόθηκε ΝΑΙ / INSTALL)"
fi
# Booking engine open (D-21): without Channex the PMS is the only seller of the rooms. The installer keeps runtime.env.
for f in "$PROD_PMS/runtime.env" "$PROD_BOOKING/runtime.env"; do
  [[ "$f" == /home/corali/apps/* ]] || stop "λάθος διαδρομή $f"
  if grep -q '^PUBLIC_BOOKING_MODE=' "$f"; then as_corali sed -i 's/^PUBLIC_BOOKING_MODE=.*/PUBLIC_BOOKING_MODE=open/' "$f"
  else as_corali sh -c 'printf "\nPUBLIC_BOOKING_MODE=open\n" >> "$1"' sh "$f"; fi
  [[ "$(grep -c '^PUBLIC_BOOKING_MODE=open$' "$f")" == 1 ]] || stop "δεν γράφτηκε PUBLIC_BOOKING_MODE στο $f"
  ok "PUBLIC_BOOKING_MODE=open στο $f"
done
bash "$REL/INSTALL-CPANEL.sh" --yes --pms-root "$PROD_PMS" --booking-root "$PROD_BOOKING" \
  --pms-url https://pms.hotelcorali.gr --booking-url https://booking.hotelcorali.gr \
  --backup-dir "$BACKUPS" --accept-uncertified-providers
rc=$?
if [[ $rc == 5 ]]; then
  # INSTALL-CPANEL.sh exit 5: the automatic undo did not finish (or PMS and Booking ended on different releases).
  printf '\nΣΤΟΠ: ο installer σταμάτησε και η αυτόματη επιστροφή ΔΕΝ ολοκληρώθηκε (κωδικός 5).\n'
  printf 'Μην κάνετε τίποτα άλλο. Στείλτε μου αμέσως το αρχείο %s — η εντολή επιστροφής (Rollback command) είναι πιο πάνω.\n' "$LOG"
  exit 5
fi
[[ $rc == 0 ]] || stop "ο installer σταμάτησε (κωδικός $rc) και επανέφερε μόνος του τη v206"

# ── 5. checks after ─────────────────────────────────────────────────────────────────────────────────────────────
say "5/5 Έλεγχοι μετά"
fails=0
chk() { if eval "$2"; then ok "$1"; else printf 'ΛΑΘΟΣ %s\n' "$1"; fails=$((fails + 1)); fi; }
sleep 5
chk "pms = v207, υγιές"     'r="$(health pms)"; [[ "$r" == *"\"ok\":true"* && "$r" == *"\"version\":\"v207\""* ]]'
chk "booking = v207, υγιές" 'r="$(health booking)"; [[ "$r" == *"\"ok\":true"* && "$r" == *"\"version\":\"v207\""* ]]'
chk "pms-test = v207 (ανέγγιχτο)" '[[ "$(health pms-test)" == *"\"version\":\"v207\""* ]]'
u="api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa"
chk "νέο endpoint: challenge εγγραφής" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking.hotelcorali.gr/$u&purpose=register")" == *"\"nonce\""* ]]'
chk "νέο endpoint: άγνωστη συσκευή → NOT_FOUND" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking.hotelcorali.gr/$u&purpose=session")" == *NOT_FOUND* ]]'
chk "καμία διεργασία της εφαρμογής ως root" '[[ -z "$(root_procs)" ]]'
chk "online κρατήσεις ανοιχτές (PUBLIC_BOOKING_MODE=open)" '[[ "$(cat "$PROD_PMS/runtime.env" "$PROD_BOOKING/runtime.env" | grep -c "^PUBLIC_BOOKING_MODE=open$")" == 2 ]]'

echo
if [[ $fails == 0 ]]; then
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΟΛΑ ΕΝΤΑΞΕΙ — το κανονικό PMS τρέχει v207."
else
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΠΡΟΣΟΧΗ — $fails έλεγχοι απέτυχαν. Μην κάνετε τίποτα άλλο· στείλτε μου το $LOG"
fi
echo "Η εντολή επιστροφής στη v206 είναι πιο πάνω (γραμμή «Rollback command»). Στείλτε μου το αρχείο: $LOG"
exit $((fails > 0))

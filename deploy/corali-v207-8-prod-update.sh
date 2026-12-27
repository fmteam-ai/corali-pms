#!/usr/bin/env bash
# Corali PMS v207.8 — ONE-COMMAND update of PRODUCTION (pms.hotelcorali.gr + booking.hotelcorali.gr), v207.7 → v207.8.
#
# v207.8 (commit 4bc48267, package 03ea56fc) = v207.7 + the fixes of the Phase A production tests (26/12/2026):
# hotel e-mail / WhatsApp alerts for new, changed and cancelled bookings; guest message on a date change; reminder for an
# unpaid booking; closed periods (no bookings when the hotel is closed); reception booking priced automatically; guest
# pays the balance from «Η κράτησή μου»; Stripe refunds (from the PMS and from the Stripe Dashboard) reach the folio;
# booking history (who changed what, when); one-night surcharge label; extras in the e-mail; Stripe wait message;
# Tuya smart-lock door codes (inactive until the hotel enters its Tuya keys). Additive schema only.
# Gates: tsc 0, eslint 0, 1941 tests 0 fail, e2e 13/13, QA 24/24 PASS, rehearsal 37/37, chunks 1473/1473,
# independent reviews in 3 rounds (all findings fixed, last round re-checked). Needs the owner's explicit approval first.
# Run as root in WHM → Terminal, through the one command in docs/V207-7-PROD-UPDATE.md (it checks this script's SHA-256).
#
#   1. checks before: production is v207 and healthy · no application process as root
#   2. copies the package as user corali, checks its SHA-256, extracts it into a root-owned release folder
#   3. rehearsal on a COPY of the production database (production is only read) — stops here if it does not PASS
#   4. shows what will happen and asks for ΝΑΙ / INSTALL; keeps the booking engine open (PUBLIC_BOOKING_MODE=open) and
#      runs the hardened INSTALL-CPANEL.sh: database backup (pg_dump) first, automatic return to the running v207.7 if any
#      step fails
#   5. checks after: pms + booking = v207 and healthy, every server chunk present (no 500 on /pms/marketing), endpoints
#      answer, no process as root
# Everything is also written to /root/corali-v207-8-prod-update-<time>.log
set -uo pipefail

PKG="corali-pms-cpanel-v207-root.tar.gz"
PKG_SHA="03ea56fcdffeffa50b3bc1e8f3a53e3334bdb37894932f72f967c563c06f15e6"
REL="/opt/corali-release/v207-${PKG_SHA:0:8}"
PROD_PMS="/home/corali/apps/corali-pms"
PROD_BOOKING="/home/corali/apps/corali-booking"
BACKUPS="/home/corali/backups"
NODE_BIN="/opt/cpanel/ea-nodejs22/bin"
LOG="/root/corali-v207-8-prod-update-$(date -u +%Y%m%dT%H%M%SZ).log"
export PATH="$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
umask 022

exec > >(tee -a "$LOG") 2>&1
say()  { printf '\n=== %s ===\n' "$*"; }
ok()   { printf 'OK    %s\n' "$*"; }
stop() { printf '\nΣΤΟΠ: %s\nΗ παραγωγή έμεινε στην έκδοση που έτρεχε (v207). Στείλτε μου το αρχείο %s\n' "$*" "$LOG"; exit 1; }
health() { curl -s -m 20 -A "Mozilla/5.0" "https://$1.hotelcorali.gr/api/health" || true; }
as_corali() { setsid -w runuser -u corali -- env -i PATH="$NODE_BIN:/usr/bin:/bin" "$@" </dev/null; }
# cPanel starts the account's cron jobs through «jailshell (corali)», listed as root while the job runs as corali.
root_procs() { ps -eo user=,pid=,args= | awk '$1=="root" && /next-server|apps-test\/|apps\/corali/' | grep -v -e awk -e corali-v207-8-prod-update | grep -Ev '^root +[0-9]+ jailshell \(corali\) ' || true; }

[[ "$(id -u)" == 0 ]] || stop "πρέπει να τρέξει ως root (WHM → Terminal)"
[[ "$PKG_SHA" =~ ^[0-9a-f]{64}$ ]] || stop "λάθος έκδοση του script"
echo "Corali v207.8 — ενημέρωση του ΚΑΝΟΝΙΚΟΥ PMS · $(date -u) · log: $LOG"

# ── 1. checks before ────────────────────────────────────────────────────────────────────────────────────────────
say "1/5 Έλεγχοι πριν"
for h in pms booking; do
  r="$(health "$h")"; [[ "$r" == *'"ok":true'* && "$r" == *'"version":"v207"'* ]] || stop "η παραγωγή $h δεν απαντά v207 / υγιής: ${r:0:200}"
  ok "παραγωγή $h = v207, υγιής"
done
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
Θα ενημερωθεί το ΚΑΝΟΝΙΚΟ σύστημα στη v207.8:
  PMS:      $PROD_PMS   (https://pms.hotelcorali.gr)
  Booking:  $PROD_BOOKING   (https://booking.hotelcorali.gr)
  Αντίγραφο βάσης πριν από την αλλαγή: $BACKUPS
  Οι online κρατήσεις μένουν ανοιχτές (PUBLIC_BOOKING_MODE=open) — το Channex είναι ανενεργό.
Αν κάποιο βήμα αποτύχει, επιστρέφει μόνο του στην έκδοση που τρέχει τώρα.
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
[[ $rc == 0 ]] || stop "ο installer σταμάτησε (κωδικός $rc) και επανέφερε μόνος του την προηγούμενη έκδοση"

# ── 5. checks after ─────────────────────────────────────────────────────────────────────────────────────────────
say "5/5 Έλεγχοι μετά"
fails=0
chk() { if eval "$2"; then ok "$1"; else printf 'ΛΑΘΟΣ %s\n' "$1"; fails=$((fails + 1)); fi; }
sleep 5
chk "pms = v207, υγιές"     'r="$(health pms)"; [[ "$r" == *"\"ok\":true"* && "$r" == *"\"version\":\"v207\""* ]]'
chk "booking = v207, υγιές" 'r="$(health booking)"; [[ "$r" == *"\"ok\":true"* && "$r" == *"\"version\":\"v207\""* ]]'
for root in "$PROD_PMS" "$PROD_BOOKING"; do
  chk "όλα τα αρχεία σελίδων στο $root (καμία σελίδα «Internal Server Error»)" 'as_corali node "$root/scripts/complete-server-chunks.mjs" - "$root/.next" --check >/dev/null'
done
u="api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa"
chk "νέο endpoint: challenge εγγραφής" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking.hotelcorali.gr/$u&purpose=register")" == *"\"nonce\""* ]]'
chk "νέο endpoint: άγνωστη συσκευή → NOT_FOUND" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" "https://booking.hotelcorali.gr/$u&purpose=session")" == *NOT_FOUND* ]]'
# v207.7: the scheduled-messages route exists and refuses an unsigned call (only the signed cron may start it).
chk "νέο endpoint: προγραμματισμένα μηνύματα (χωρίς υπογραφή → UNAUTHORIZED)" '[[ "$(curl -s -m 20 -A "Mozilla/5.0" -X POST -d "{}" "https://pms.hotelcorali.gr/api/pms/announcements/deliver")" == *UNAUTHORIZED* ]]'
# (v207.2 install: one transient hit right after the restart; checked again for ~30″ and the process is printed)
root_settled() { local i p; for i in 1 2 3 4 5 6 7; do p="$(root_procs)"; [[ -z "$p" ]] && return 0; sleep 5; done; printf 'διεργασία ως root:\n%s\n' "$p"; return 1; }
chk "καμία διεργασία της εφαρμογής ως root" 'root_settled'
chk "online κρατήσεις ανοιχτές (PUBLIC_BOOKING_MODE=open)" '[[ "$(cat "$PROD_PMS/runtime.env" "$PROD_BOOKING/runtime.env" | grep -c "^PUBLIC_BOOKING_MODE=open$")" == 2 ]]'

echo
if [[ $fails == 0 ]]; then
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΟΛΑ ΕΝΤΑΞΕΙ — το κανονικό PMS τρέχει v207.8."
else
  echo "ΑΠΟΤΕΛΕΣΜΑ: ΠΡΟΣΟΧΗ — $fails έλεγχοι απέτυχαν. Μην κάνετε τίποτα άλλο· στείλτε μου το $LOG"
fi
echo "Η εντολή επιστροφής στην προηγούμενη έκδοση είναι πιο πάνω (γραμμή «Rollback command»). Στείλτε μου το αρχείο: $LOG"
exit $((fails > 0))

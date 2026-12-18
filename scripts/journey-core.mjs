// v187 Guest Journey Orchestrator (pure; unit tested). Each step looks at the real state of a stay and returns its
// result — succeeded / failed / unconfirmed / pending / skipped — what to do to recover (an action the worker
// performs), when to look again, and whether staff must be alerted. The worker (journey-worker.mjs) keeps the rows
// and the history; the PMS shows them and lets staff retry or confirm by hand.
export const JOURNEY_STEPS = ["hk_ready", "msg_instructions", "climate_comfort", "tv_welcome"];
export const STEP_LABELS = {
  hk_ready: { el: "Housekeeping · επιβεβαίωση ετοιμότητας", en: "Housekeeping · room ready" },
  msg_instructions: { el: "Μηνύματα · οδηγίες άφιξης", en: "Messaging · arrival instructions" },
  climate_comfort: { el: "Κλιματισμός · έλεγχος άνεσης", en: "Climate · comfort check" },
  tv_welcome: { el: "Corali TV · προσωπικό καλωσόρισμα", en: "Corali TV · personal welcome" },
};
export const FINAL = ["succeeded", "skipped"];
/**
 * 34th/35th review: a delivery (alias `d`) that is the pre-arrival message of a stay whose arrival instructions staff
 * confirmed by hand (e.g. the guest was phoned) — never claimed or queued again by anyone, staff's own retry by id
 * included; waiting or failed ones are stopped at the next cron run. Only one already being sent at the moment of the
 * confirmation can still go (36th review NIT-3).
 * The online check-in invitation («checkin») is not the instructions and still goes.
 */
export const confirmedArrivalSql = (d) => `(${d}.event_key='pre_arrival' AND EXISTS (SELECT 1 FROM journey_actions j WHERE j.owner_id=${d}.owner_id AND j.booking_id=${d}.booking_id AND j.step='msg_instructions' AND j.confirmed_by IS NOT NULL AND j.status IN ('succeeded','skipped')))`;
/** 40th–42nd review: a message left waiting too long by older code is marked with this code in last_error — a stable
 * marker, never shown and never to be changed (rows already marked rely on it); never sent on its own (cron, journey) */
export const STALE_QUEUE = "STALE_QUEUE";
/** what staff read for it */
export const STALE_QUEUE_NOTE = "Έμεινε κολλημένο στην ουρά 3 ημέρες ή περισσότερο και δεν στάλθηκε. Ελέγξτε αν χρειάζεται ακόμη πριν το στείλετε.";
export const CONFIRMED_SKIP_NOTE = "Επιβεβαιώθηκε χειροκίνητα (Ταξίδι πελάτη) — δεν στέλνεται";
export const COMFORT = { min: 20, max: 26 };
const MIN = 60_000;
/** 23:00–08:00 hotel time: the welcome is silent and reception is not alerted (17th/19th review). */
export const quietHour = (ms) => { const h = Number(hhmm(ms).slice(0, 2)); return h >= 23 || h < 8; };
const hhmm = (ms) => new Intl.DateTimeFormat("el-GR", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

/**
 * Which steps apply to a stay now. Instructions from two days before arrival; readiness and comfort on the arrival
 * day until check-in; the TV welcome once the guest has checked in.
 */
export function stepsFor(b, today) {
  const out = [];
  const arrivalDay = b.checkIn === today, upcoming = b.checkIn >= today;
  if (b.status === "confirmed" && upcoming) out.push("msg_instructions");
  if (arrivalDay && (b.status === "confirmed" || b.status === "checked_in")) out.push("hk_ready", "climate_comfort");
  if (b.status === "checked_in" && b.checkOut > today) out.push("tv_welcome");
  return out;
}

/** Housekeeping: is the room ready — or will it be — by the check-in time? */
export function evalHkReady(c) {
  const { booking: b, now, checkInMs, room } = c;
  if (b.status === "checked_in") return { status: "succeeded", detail: "Ο πελάτης έκανε check-in σε έτοιμο δωμάτιο.", next: null };
  if (!b.roomId) return { status: "failed", detail: "Δεν έχει δοθεί δωμάτιο στην κράτηση.", next: now + 10 * MIN, alert: "reception" };
  if (!room) return { status: "failed", detail: "Το δωμάτιο δεν βρέθηκε.", next: now + 10 * MIN, alert: "reception" };
  if (room.state === "ready") return { status: "succeeded", detail: `Το δωμάτιο ${room.code} είναι έτοιμο και εγκεκριμένο.`, next: now + 15 * MIN };
  if (room.state === "out_of_service") return { status: "failed", detail: `Το δωμάτιο ${room.code} είναι εκτός λειτουργίας — χρειάζεται άλλο δωμάτιο.`, next: now + 10 * MIN, alert: "reception" };
  if (room.eta && room.eta <= checkInMs) return { status: "pending", detail: `Σε προετοιμασία· αναμένεται έτοιμο στις ${hhmm(room.eta)} (check-in ${hhmm(checkInMs)}).`, next: now + 5 * MIN };
  if (room.eta) return { status: "failed", detail: `Θα είναι έτοιμο στις ${hhmm(room.eta)}, μετά την ώρα check-in (${hhmm(checkInMs)}).`, next: now + 5 * MIN, alert: "housekeeping" };
  if (now < checkInMs - 3 * 60 * MIN) return { status: "pending", detail: "Σε αναμονή καθαρισμού (δεν έχει οριστεί ώρα ετοιμότητας ακόμη).", next: now + 10 * MIN };
  return { status: "failed", detail: `Δεν είναι έτοιμο και δεν έχει οριστεί ώρα ετοιμότητας (check-in ${hhmm(checkInMs)}).`, next: now + 5 * MIN, alert: "housekeeping" };
}

/** 65th review NIT-1: why a copy was skipped, as far as is known now — with the message switched off the sender skips it */
const skipWhy = (on) => (on ? "δεν πληρούνταν οι προϋποθέσεις" : "το αυτόματο μήνυμά τους είναι απενεργοποιημένο");

/** 45th review LOW-1: what is known of the arrival instructions next to a stuck check-in invitation — said as it is */
function arrivalTail(pre, late, preOn = true) {
  // (46th review LOW-1: every channel's copy — one whose result is unknown may have reached the guest)
  if (pre.some((d) => d.status === "uncertain")) return " Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης — δείτε τη σελίδα «Αξιοπιστία».";
  // (47th review LOW-2: said as it stands now, with the reason — no promise either way)
  if (pre.length && pre.every((d) => d.status === "skipped")) return ` Η αποστολή των οδηγιών άφιξης παραλείφθηκε (${skipWhy(preOn)}).`;
  if (pre.length) return ""; // (guard: sent, failed and on-its-way rows have returned before this branch)
  // (46th review LOW-2: no queued message is no promise — it may never be created, e.g. a booking made inside the window)
  return late ? " Οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in." : " Για τις οδηγίες άφιξης δεν υπάρχει μήνυμα στην ουρά — ελέγξτε αν χρειάζεται να σταλούν χειροκίνητα.";
}

/** 52nd review LOW-1: a stuck invitation whose other copy has an unknown result — when reception may confirm the step.
 * Confirming stops the arrival instructions not yet being sent, so it is held back only while they may still be needed. */
function invitationConfirmTail(pre, late, autoOn) {
  if (pre.some((d) => d.status === "uncertain")) return " Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης — ελέγξτε κι αυτές στη σελίδα «Αξιοπιστία» (ή ρωτήστε τον πελάτη) πριν επιβεβαιώσετε το βήμα.";
  if (pre.length && pre.every((d) => d.status === "skipped")) return ` Η αποστολή των οδηγιών άφιξης παραλείφθηκε (${skipWhy(autoOn)})· όταν ο πελάτης έχει την πρόσκληση, επιβεβαιώστε το βήμα.`;
  if (pre.length) return ""; // (guard: sent, failed and on-its-way rows have returned before this branch)
  // (53rd–55th review: nothing queued. With automation off none can come. Otherwise it is not known whether one will
  // (switched off per message, due time passed or before the settings were saved, no usable channel; or a late copy if
  // staff add a contact), so nothing is promised and no one waits for it: a manual send is followed at once by the
  // confirmation, which skips an automatic copy — the only chance of a second copy is one due in between. Always an exit.)
  const close = "· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση.";
  const send = "στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά (η επιβεβαίωση ακυρώνει τυχόν αυτόματη αποστολή)";
  if (!autoOn) return ` Το αυτόματο μήνυμα με τις οδηγίες άφιξης είναι απενεργοποιημένο· δεν θα σταλούν αυτόματα. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το βήμα${close}`;
  if (late) return ` Οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in· αν ο πελάτης τις χρειάζεται, ${send}${close}`;
  return ` Για τις οδηγίες άφιξης δεν υπάρχει μήνυμα στην ουρά και δεν είναι βέβαιο ότι θα σταλούν αυτόματα. Αν ο πελάτης τις χρειάζεται, ${send}${close}`;
}

/** 62nd review HIGH-1/LOW-1/LOW-3: past check-in time — every copy whose result is unknown named (the invitation carries
 * the check-in instructions, so an unknown one may have reached the guest), never «not sent» over it; always a way out */
function lateText(preUnsure, invUnsure) {
  const exit = "Αν ο πελάτης τις έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.";
  const ask = "— ρωτήστε τον πελάτη ή δείτε τη σελίδα «Αξιοπιστία».";
  // (63rd review LOW-2: the invitation carries the instructions — a guest who got either is settled)
  if (preUnsure && invUnsure) return `Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης και η πρόσκληση για online check-in ${ask} Αν ο πελάτης έλαβε τις οδηγίες ή την πρόσκληση, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.`;
  if (preUnsure) return `Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης ${ask} ${exit}`;
  if (invUnsure) return `Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκε η πρόσκληση για online check-in (που περιέχει τις οδηγίες) ${ask} Αν ο πελάτης την έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.`;
  return "Δεν στάλθηκαν οδηγίες άφιξης πριν την ώρα check-in. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το βήμα.";
}

/** Messaging: did the arrival instructions (pre-arrival / check-in message) reach the guest? */
export function evalInstructions(c) {
  const { booking: b, now, checkInMs, deliveries = [], arrivalAutomationOn, prev } = c;
  // (56th review LOW-3: the arrival instructions' own switch; older callers pass only the overall flag)
  const preArrivalOn = c.preArrivalAutomationOn ?? arrivalAutomationOn;
  // (64th review MED-3: each message's own switch — the sender skips a copy of a message switched off; older callers pass
  // only the overall flag)
  const on = (e) => Boolean(arrivalAutomationOn) && (e === "checkin" ? (c.checkinAutomationOn ?? true) : Boolean(preArrivalOn));
  // (64th review MED-2: a failed copy the message cron claims again by itself — not stuck, tries left, message on)
  const autoRetry = (d) => d.status === "failed" && d.error !== STALE_QUEUE && d.attempts != null && Number(d.attempts) < 5 && on(d.event);
  const queuedRow = (d) => d.status === "pending" || d.status === "processing";
  if (!b.email && !b.phone) return { status: "skipped", detail: "Η κράτηση δεν έχει email ή τηλέφωνο.", next: null };
  const mine = deliveries.filter((d) => d.event === "pre_arrival" || d.event === "checkin");
  // (53rd review NIT-4: the first copy sent, email before WhatsApp on a tie — not whichever row came first. Key: (sentAt or
  // +∞, is WhatsApp); two unknown times give NaN, which is falsy, so the channel decides — keep that fall-through)
  const byFirst = (a, b) => (Number(a.sentAt) || Infinity) - (Number(b.sentAt) || Infinity) || (a.channel === "whatsapp") - (b.channel === "whatsapp");
  const sentRows = mine.filter((d) => d.status === "sent").sort(byFirst);
  const via = (d) => `${d.channel === "whatsapp" ? "WhatsApp" : "email"}${d.sentAt ? `, ${hhmm(d.sentAt)}` : ""}`;
  // (59th review MED-1: an instructions copy sent is shown first, whatever the switch says now — never «not sent» then)
  const sentPre = sentRows.find((d) => d.event === "pre_arrival");
  if (sentPre) return { status: "succeeded", detail: `Στάλθηκαν (${via(sentPre)}).`, next: null };
  const sent = sentRows[0];
  const late = b.checkIn < c.today || (b.checkIn === c.today && now > checkInMs);
  // (58th/59th review: with the instructions switched off, a sent invitation is said as what it is — as of this check —
  // with what reception can do)
  // (61st review MED-1/MED-2/LOW-3: a sent invitation settles the step — it carries the check-in instructions — whatever
  // the other rows say; the rest of this function never sees a sent row. What is known of the instructions' own copy is
  // said as of this check: never «send them by hand» over a copy queued or unknown, never «not scheduled» over a skipped one)
  if (sent) {
    const pre = mine.filter((d) => d.event === "pre_arrival");
    const has = (...st) => pre.some((d) => st.includes(d.status));
    const head = `Στάλθηκε η πρόσκληση για online check-in (${via(sent)})`;
    const manual = "στείλτε τις οδηγίες χειροκίνητα αν χρειάζονται.";
    let detail;
    // (62nd review LOW-2/LOW-4/NIT-1/MED-1: each case says where a later change shows, and the invitation is never called
    // «the instructions». 63rd review MED-1/MED-2/LOW-1: while the instructions' automatic message is on and its copy is
    // queued or not created yet, the step stays open — no final «send by hand» while an automatic copy may still go out;
    // with it off, a queued or resent copy is skipped by the sender, so neither «they will show» nor «Επανάληψη» is offered)
    // (64th review MED-1/MED-2/LOW-2: a copy that may still go out — queued, being sent, or failed and claimed again by the
    // cron — keeps the step open whatever else is known, so no final «send by hand» stands over it; a queued copy of a
    // message switched off is skipped by the next run, which closes the step then)
    if (pre.some((d) => queuedRow(d) || autoRetry(d))) {
      const what = pre.some(queuedRow)
        ? (on("pre_arrival") || pre.some((d) => d.status === "processing") ? "οι οδηγίες άφιξης είναι στην ουρά αποστολής." : "οι οδηγίες άφιξης είναι ακόμη στην ουρά, αν και το αυτόματο μήνυμά τους είναι απενεργοποιημένο — θα ελεγχθεί ξανά.")
        : "το μήνυμα με τις οδηγίες άφιξης απέτυχε και θα ξαναδοκιμαστεί αυτόματα.";
      return { status: "pending", detail: `${head}· ${what}${has("uncertain") ? " Ένα άλλο αντίγραφό τους έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία»." : ""}`, next: now + 10 * MIN };
    }
    if (has("uncertain")) detail = `${head}· δεν είναι γνωστό αν στάλθηκαν και οι οδηγίες άφιξης — δείτε τη σελίδα «Αξιοπιστία»· αν δεν εμφανίζονται εκεί, ρωτήστε τον πελάτη και, αν δεν τις έλαβε, στείλτε τις οδηγίες χειροκίνητα.`;
    else if (has("failed")) detail = `${head}· το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε — ${on("pre_arrival") ? "πατήστε «Επανάληψη» στη σελίδα «Αξιοπιστία» ή " : ""}${manual}`;
    else if (pre.length) detail = `${head}· η αποστολή των οδηγιών άφιξης παραλείφθηκε (${skipWhy(on("pre_arrival"))}) — ${manual}`;
    else if (preArrivalOn && !late) return { status: "pending", detail: `${head}· οι οδηγίες άφιξης δεν έχουν μπει ακόμη στην ουρά αποστολής — ο έλεγχος θα επαναληφθεί.`, next: now + 30 * MIN };
    else if (preArrivalOn) detail = `${head}· οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in — ${manual}`;
    else detail = `${head}· οι οδηγίες άφιξης δεν είχαν προγραμματιστεί να σταλούν αυτόματα — ${manual}`;
    return { status: "succeeded", detail, next: null };
  }
  // (41st review LOW-1: a message left waiting for days by older code is not retried here — reception decides)
  const failed = mine.filter((d) => d.status === "failed" && d.error !== STALE_QUEUE);
  const stale = mine.filter((d) => d.status === "failed" && d.error === STALE_QUEUE);
  const retries = Number(prev?.result?.retries ?? 0);
  if (failed.length) {
    // (48th–51st review: one sentence per failed message — both are resent — with each channel's own error; the other
    // channel's copy (one per channel) said; the advice per message: wait for a copy on its way, «if the guest did not get
    // it» for a copy with an unknown result, else send by hand)
    const evs = ["pre_arrival", "checkin"].filter((e) => failed.some((f) => f.event === e));
    const order = (c) => (c === "whatsapp" ? 1 : 0);
    const label = (c) => (c === "whatsapp" ? "WhatsApp" : "email");
    // (63rd review MED-3: with automation off — or only the instructions failed and their message is off — a resend is
    // skipped by the sender: no automatic retry and no «Επανάληψη»; reception is alerted and told to send by hand)
    // (64th review MED-3/LOW-1: per message — the part of a message switched off is told to send by hand, always)
    const retryable = evs.some(on);
    const spent = retries >= 2 || !retryable;
    // (65th review LOW-3: a copy being sent goes out whatever the switch says now — a run reads the settings at its start)
    const onWayOf = (e) => mine.some((d) => d.event === e && (d.status === "processing" || (on(e) && d.status === "pending")));
    const autoEv = (e) => on(e) && failed.some((f) => f.event === e && autoRetry(f));
    // (67th review LOW-4: how many journey retries really included each message — kept by the worker; a result saved by
    // older code has no count: then every message switched on is taken as retried, as before)
    const counts = prev?.result?.retriedCounts && typeof prev.result.retriedCounts === "object" && !Array.isArray(prev.result.retriedCounts) ? prev.result.retriedCounts : null;
    const triedText = (e, evOn) => {
      const n = counts ? Number(counts[e] ?? 0) : retries >= 2 && evOn ? 2 : 0;
      return n >= 2 ? " ούτε μετά από 2 επαναλήψεις" : n === 1 ? " ούτε μετά από 1 επανάληψη" : "";
    };
    const parts = evs.map((e) => {
      const inv = e === "checkin";
      const rows = failed.filter((f) => f.event === e).sort((a, b) => order(a.channel) - order(b.channel));
      const why = rows.map((f) => `${label(f.channel)}: ${f.error || "σφάλμα"}`).join("· ");
      // (63rd review MED-3: a copy queued while its message is switched off is skipped by the sender — not «wait for it»)
      const evOn = on(e);
      const onWay = onWayOf(e);
      // (64th review MED-2: journey retries spent, the cron's own not yet — wait for it, no manual send over it)
      const auto = spent && evOn && rows.some(autoRetry);
      const unknown = mine.some((d) => d.event === e && d.status === "uncertain");
      const of = inv ? "της πρόσκλησης" : "των οδηγιών άφιξης";
      const it = inv ? "την πρόσκληση" : "τις οδηγίες";
      let t = `${inv ? "Η πρόσκληση για online check-in" : "Το μήνυμα με τις οδηγίες άφιξης"} δεν στάλθηκε${triedText(e, evOn)} (${why}).`;
      const unk = ` Ένα άλλο αντίγραφο ${of} έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία»`;
      if (onWay) t += ` Ένα άλλο αντίγραφο ${of} βρίσκεται ακόμη σε αποστολή${spent || !evOn ? " — περιμένετε να ολοκληρωθεί" : ""}.`;
      else if (!evOn) t += unknown ? `${unk}· αν ο πελάτης δεν το έλαβε, στείλτε ${it} χειροκίνητα.` : ` Στείλτε ${it} χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο).`;
      // (65th review MED-1/LOW-2/LOW-1: the cron still resends it — no manual send over it, an unknown copy only named;
      // past check-in time the way out is said once, below)
      else if (auto) t += ` Θα ξαναδοκιμαστεί αυτόματα${late ? "" : ` — περιμένετε πριν ${inv ? "τη" : "το"} στείλετε χειροκίνητα`}.${unknown ? `${unk}.` : ""}`;
      else if (unknown) t += `${unk}${spent ? `· αν ο πελάτης δεν το έλαβε, στείλτε ${it} χειροκίνητα` : ""}.`;
      else if (spent) t += ` Στείλτε ${it} χειροκίνητα.`;
      return t;
    });
    // (65th review MED-2: only the copies of a message switched on are queued again — the sender skips the others, which
    // would vanish from the step and from «Αξιοπιστία»; a failed message switched off alerts reception at once)
    // (66th review LOW-4: a message switched off whose other copy is being sent is waited for — reception is alerted once
    // it settles, then with the manual advice)
    const offFailed = evs.some((e) => !on(e) && !onWayOf(e));
    if (!spent) {
      const retryEvs = evs.filter(on);
      const action = { type: "retry_deliveries", events: retryEvs };
      // (66th review LOW-3 NIT, 67th review NIT-5: whenever not every failed message is retried, the retried one is named)
      const detail = `${parts.join(" ")} Νέα προσπάθεια ${retries + 1}/2${retryEvs.length < evs.length ? ` για ${retryEvs.map((e) => (e === "checkin" ? "την πρόσκληση" : "τις οδηγίες άφιξης")).join(" και ")}` : ""}.`;
      return offFailed ? { status: "failed", detail, next: now + 15 * MIN, action, alert: "reception" } : { status: "pending", detail, next: now + 15 * MIN, action };
    }
    // (65th review LOW-1: past check-in time the guest may be at the desk — reception is alerted, with a way out.
    // 66th review MED-1/MED-2: never over an instructions copy being sent (confirming does not stop it), and «confirming
    // stops it» only for the instructions — an invitation goes on being retried)
    // (67th review LOW-3: a queued instructions copy too — the cron claims it within a minute)
    const preInFlight = onWayOf("pre_arrival");
    let lateTail = "";
    // (70th review LOW-1/NIT-A: «Επανάληψη» is an alternative only to the manual send the first tail advises — and then
    // the step is not confirmed: the confirmation stops the queued instructions)
    const lateManual = late && !preInFlight && autoEv("pre_arrival");
    if (lateManual) lateTail = ` Η ώρα check-in πέρασε: ρωτήστε τον πελάτη· αν έλαβε τις οδηγίες, επιβεβαιώστε το βήμα· αν τις χρειάζεται τώρα, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά (η επιβεβαίωση σταματά την αυτόματη αποστολή των οδηγιών${autoEv("checkin") ? ", όχι της πρόσκλησης" : ""}).`;
    else if (late && !preInFlight && autoEv("checkin")) lateTail = " Η ώρα check-in πέρασε: ρωτήστε τον πελάτη· αν έλαβε τις οδηγίες, επιβεβαιώστε το βήμα· αν τις χρειάζεται τώρα, δώστε του τις οδηγίες στη ρεσεψιόν και επιβεβαιώστε το βήμα (η πρόσκληση θα συνεχίσει να ξαναδοκιμάζεται αυτόματα).";
    // (66th review LOW-4: every failed message is on its way or retried by the cron — nothing for reception to do yet)
    if (!lateTail && evs.every((e) => onWayOf(e) || autoEv(e))) return { status: "pending", detail: parts.join(" "), next: now + 15 * MIN };
    // (71st review LOW-1/LOW-2/LOW-3, NIT-4: «Επανάληψη» resends only the messages switched on — named when not all; it is
    // an alternative to the manual send of those messages, never both (the guest would get it twice); no «Επανάληψη» after
    // the desk hand-over past check-in time — the confirmation hides it and a resend would duplicate the instructions)
    // (72nd review LOW-1: a message whose other copy is still being sent is waited for, as its part says — not offered)
    const retryEvs = evs.filter((e) => on(e) && !onWayOf(e));
    const manualOn = retryEvs.filter((e) => !autoEv(e));
    // (73rd review MED-1/LOW-1/NIT-1/NIT-2: one plain footer — what «Επανάληψη» resends is listed (every message switched
    // on), «not both for the same message» always said beside a manual send, the «if the guest did not get it» condition
    // left to each message's own sentence; past check-in time, after «Επανάληψη» the step is not confirmed)
    const resend = retryEvs;
    const nameNom = (e) => (e === "checkin" ? "η πρόσκληση" : "οι οδηγίες άφιξης");
    const nameAcc = (e) => (e === "checkin" ? "την πρόσκληση" : "τις οδηγίες άφιξης");
    const what = ` θα ${resend.length === 1 && resend[0] === "checkin" ? "ξανασταλεί" : "ξανασταλούν"} ${resend.map(nameNom).join(" και ")}`;
    // (74th review LOW-2/NIT-1/NIT-2: the manual send it replaces is named — a message switched off still goes by hand;
    // the button is this step's own; the resend list only when it differs from that name; one plain late sentence)
    const instead = [...new Set([...(lateManual ? ["pre_arrival"] : []), ...manualOn])].filter((e) => retryEvs.includes(e));
    const same = instead.length === resend.length;
    // (76th review LOW/NIT: two messages resent — no mix of a manual send and «Επανάληψη»; a manual send advised only «if the
    // guest did not get it» keeps that condition; the step completes once the messages are sent)
    const two = resend.length > 1;
    // (78th review LOW: a message the cron still retries is never «sent by hand» — only the ones the text advised)
    const missing = same ? "όποιο λείπει" : `${instead.map(nameAcc).join(" και ")}, αν λείπ${instead.length === 1 && instead[0] === "checkin" ? "ει" : "ουν"}`;
    // (77th review LOW: the condition on the message it belongs to; with two, «already has one» counts like «sent one»)
    const unc = (e) => mine.some((d) => d.event === e && d.status === "uncertain");
    const insteadName = (e) => `${nameAcc(e)}${unc(e) ? ` (μόνο αν ο πελάτης δεν ${e === "checkin" ? "την" : "τις"} έλαβε)` : ""}`;
    let footer = "";
    if (retryEvs.length && !(lateTail && !lateManual)) {
      footer = instead.length
        ? ` Αντί να στείλετε χειροκίνητα ${instead.map(insteadName).join(" και ")}, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα${same ? "" : ` —${what}`}.${two ? ` Η «Επανάληψη» ξαναστέλνει και τα δύο μηνύματα· αν ο πελάτης έχει ήδη κάποιο από αυτά ή το στείλατε χειροκίνητα, μην την πατήσετε — στείλτε χειροκίνητα μόνο ${missing} (αλλιώς ο πελάτης θα λάμβανε δύο φορές όποιο έχει ήδη).` : " Μην κάνετε και τα δύο για το ίδιο μήνυμα· ο πελάτης θα το λάμβανε δύο φορές."}`
        : ` Μπορείτε επίσης να πατήσετε «Επανάληψη» σε αυτό το βήμα —${what}.`;
      // (72nd review NIT-2: confirming stops only the instructions; 75th review LOW-1/NIT-3: «if you press «Επανάληψη»» — never
      // read as the manual send, which is confirmed at once)
      if (lateManual) footer += ` Αν πατήσετε «Επανάληψη», μην επιβεβαιώσετε το βήμα (η επιβεβαίωση θα σταματούσε την αποστολή των οδηγιών)· θα ολοκληρωθεί αυτόματα μόλις σταλούν οι οδηγίες.`;
    }
    return { status: "failed", detail: `${parts.join(" ")}${lateTail}${footer}`, next: now + 30 * MIN, alert: "reception" };
  }

  // (64th review LOW-4: a queued copy of a message switched off is skipped by the next run — not «scheduled»)
  // (66th review NIT-6: a copy being sent goes out whatever the switch says now)
  if (mine.some(queuedRow)) return { status: "pending", detail: mine.some((d) => d.status === "processing" || (queuedRow(d) && on(d.event))) ? "Προγραμματισμένα για αποστολή." : "Βρίσκονται ακόμη στην ουρά, αλλά το αυτόματο μήνυμα είναι απενεργοποιημένο — θα ελεγχθεί ξανά.", next: now + 10 * MIN };
  // (42nd review LOW-2: only when nothing else is on its way — a resent one waiting means it is being handled)
  // (42nd–44th review: only when nothing else is on its way. Reception is told which message is stuck — the check-in
  // invitation or the arrival instructions — and decides; no guess about messages not created yet. Rows from older code only)
  // (47th review MED-1: a copy of the same message on another channel with an unknown result may have reached the guest —
  // reception settles that first on «Αξιοπιστία»; «Επανάληψη» does not send it over it)
  // (63rd review MED-3: with a message switched off its resend is skipped by the sender — a manual send is advised instead)
  const named = stale.some((d) => d.event === "pre_arrival") ? "pre_arrival" : "checkin";
  // (66th review LOW-5: the instructions switched off are sent by hand — a stuck invitation is named too, and «Επανάληψη»
  // (which then picks it) offered when its message is on)
  // (67th review MED-1: with a copy of the invitation of unknown result «Επανάληψη» sends nothing — that copy is said instead)
  const invUnknown = mine.some((d) => d.event === "checkin" && d.status === "uncertain");
  // (68th review LOW-1: beside advice to confirm the step, «Επανάληψη» comes first — a confirmed step no longer shows it)
  const staleInv = () => !on("pre_arrival") && stale.some((d) => d.event === "checkin")
    ? (invUnknown ? " Η πρόσκληση για online check-in έμεινε επίσης κολλημένη σε ένα κανάλι, ενώ σε άλλο κανάλι δεν είναι γνωστό αν στάλθηκε — δείτε τη σελίδα «Αξιοπιστία»· αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα."
      : ` Η πρόσκληση για online check-in έμεινε επίσης κολλημένη· ${on("checkin") ? "αν χρειάζεται ακόμη, πατήστε «Επανάληψη»." : "αν χρειάζεται ακόμη, στείλτε τη χειροκίνητα."}`)
    : "";
  const staleInvToo = staleInv();
  // (69th review LOW-1: beside choices on «Αξιοπιστία» or a confirmation — after which «Επανάληψη» is gone or sends
  // nothing — the stuck invitation's «Επανάληψη» is advised first)
  const invFirst = !on("pre_arrival") && on("checkin") && !invUnknown && stale.some((d) => d.event === "checkin");
  const staleInvFirst = invFirst ? "Η πρόσκληση για online check-in έμεινε κολλημένη στην ουρά· αν χρειάζεται ακόμη, πατήστε πρώτα «Επανάληψη» για να σταλεί (μετά τις παρακάτω ενέργειες το κουμπί δεν θα τη στέλνει). " : "";
  // (69th review LOW-2: a message switched off — «νέα αποστολή» would be skipped by the sender, so a manual send instead)
  if (stale.length && mine.some((d) => d.event === named && d.status === "uncertain")) return { status: "failed", detail: `${named === "pre_arrival" ? staleInvFirst : ""}${named === "pre_arrival" ? "Το μήνυμα με τις οδηγίες άφιξης έμεινε κολλημένο" : "Η πρόσκληση για online check-in έμεινε κολλημένη"} στην ουρά 3 ημέρες ή περισσότερο σε ένα κανάλι, ενώ σε άλλο κανάλι δεν είναι γνωστό αν στάλθηκε. ${on(named) ? "Ρωτήστε τον πελάτη και στη σελίδα «Αξιοπιστία» επιλέξτε «Το έλαβε — σημείωση ως σταλμένο» ή «Δεν το έλαβε — νέα αποστολή»" : `Ρωτήστε τον πελάτη· αν το έλαβε, στη σελίδα «Αξιοπιστία» επιλέξτε «Το έλαβε — σημείωση ως σταλμένο»· αν δεν το έλαβε, στείλτε ${named === "pre_arrival" ? "τις οδηγίες χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο) και μετά επιβεβαιώστε το βήμα" : "την πρόσκληση χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο)"}`}· αν το μήνυμα δεν εμφανίζεται εκεί: ${named === "pre_arrival" ? `αν ο πελάτης το έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε το χειροκίνητα και μετά επιβεβαιώστε το.${invFirst ? "" : staleInvToo}` : `αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα.${invitationConfirmTail(mine.filter((d) => d.event === "pre_arrival"), b.checkIn === c.today && now > checkInMs, preArrivalOn)}`}`, next: now + 30 * MIN, alert: "reception" };
  if (stale.length) return named === "pre_arrival"
    ? { status: "failed", detail: "Το μήνυμα με τις οδηγίες άφιξης έμεινε κολλημένο στην ουρά 3 ημέρες ή περισσότερο και δεν στάλθηκε. Ελέγξτε αν χρειάζεται ακόμη· αν ναι, " + (on("pre_arrival") ? "πατήστε «Επανάληψη» ή στείλτε τις οδηγίες χειροκίνητα." : "στείλτε τις οδηγίες χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο).") + staleInvToo, next: now + 30 * MIN, alert: "reception" }
    : { status: "failed", detail: `Η πρόσκληση για online check-in έμεινε κολλημένη στην ουρά 3 ημέρες ή περισσότερο και δεν στάλθηκε. Ελέγξτε αν χρειάζεται ακόμη· αν ναι, ${on("checkin") ? "πατήστε «Επανάληψη»." : "στείλτε τη χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο)."}${arrivalTail(mine.filter((d) => d.event === "pre_arrival"), b.checkIn === c.today && now > checkInMs, on("pre_arrival"))}`, next: now + 30 * MIN, alert: "reception" };
  const preUnsure = mine.some((d) => d.event === "pre_arrival" && d.status === "uncertain");
  const invUnsure = mine.some((d) => d.event === "checkin" && d.status === "uncertain");
  // (61st review LOW-2: with automation off, a copy with an unknown result is still named — below — not hidden)
  if (!arrivalAutomationOn && !preUnsure && !invUnsure) return { status: "unconfirmed", detail: "Τα αυτόματα μηνύματα άφιξης είναι απενεργοποιημένα — δεν υπάρχει επιβεβαίωση ότι ο πελάτης έλαβε οδηγίες.", next: now + 60 * MIN };
  // (60th review MED-3, 61st review LOW-1: past check-in reception is told — truthfully, when a copy may have arrived —
  // with an exit. Not with automation off: that case never alerted)
  if (arrivalAutomationOn && b.checkIn === c.today && now > checkInMs) return { status: "failed", detail: lateText(preUnsure, invUnsure), next: now + 30 * MIN, alert: "reception" };
  // (57th review LOW-3: only the invitation is sent automatically — the instructions are not promised)
  // (58th review LOW-1: no promise of an invitation either — it may never be queued, e.g. online check-in already done)
  // (59th review LOW-3: a copy with an unknown result may have reached the guest — settled first, never resent over it)
  // (60th review MED-2/LOW-1/LOW-2: the instructions first, both when both; never a manual send over an unknown copy;
  // an exit when the message no longer shows on «Αξιοπιστία»; for an unknown invitation alone, what is known of the
  // instructions and when the step may be confirmed)
  // (61st review LOW-4: both unknown — the invitation's own exit too)
  if (preUnsure) return { status: "unconfirmed", detail: `${invUnsure ? "Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης και η πρόσκληση για online check-in" : "Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης"} — δείτε τη σελίδα «Αξιοπιστία» (ή ρωτήστε τον πελάτη). Αν οι οδηγίες δεν εμφανίζονται εκεί: αν ο πελάτης τις έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το.${invUnsure ? " Για την πρόσκληση: αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα." : ""}`, next: now + 30 * MIN };
  if (invUnsure) return { status: "unconfirmed", detail: `Δεν είναι γνωστό αν στάλθηκε η πρόσκληση για online check-in — δείτε τη σελίδα «Αξιοπιστία» (ή ρωτήστε τον πελάτη).${invitationConfirmTail(mine.filter((d) => d.event === "pre_arrival"), b.checkIn === c.today && now > checkInMs, preArrivalOn)}`, next: now + 30 * MIN };
  if (!preArrivalOn) return { status: "pending", detail: "Οι οδηγίες άφιξης δεν στέλνονται αυτόματα (το μήνυμα είναι απενεργοποιημένο στα «Αυτόματα μηνύματα») — στείλτε τις χειροκίνητα αν χρειάζονται.", next: now + 30 * MIN };
  return { status: "pending", detail: "Θα σταλούν από τα αυτόματα μηνύματα.", next: now + 30 * MIN };
}

/** Climate: is the room comfortable for the arrival (sensor reading), and if not, pre-condition it with the A/C. */
export function evalClimate(c) {
  const { booking: b, now, checkInMs, climate, ac, prev } = c;
  if (b.status === "checked_in") return prev && prev.status !== "pending" ? { status: prev.status, detail: prev.detail, next: null } : { status: "unconfirmed", detail: "Ο πελάτης έκανε check-in πριν ολοκληρωθεί ο έλεγχος άνεσης.", next: null };
  if (now < checkInMs - 90 * MIN) return { status: "pending", detail: `Ο έλεγχος γίνεται από τις ${hhmm(checkInMs - 90 * MIN)}.`, next: checkInMs - 90 * MIN };
  if (!climate) return { status: "unconfirmed", detail: "Χωρίς αισθητήρα θερμοκρασίας στο δωμάτιο — δεν υπάρχει μέτρηση.", next: now + 60 * MIN };
  if (!climate.readAt || now - climate.readAt > 45 * MIN || climate.temp === null) return { status: "unconfirmed", detail: "Η τελευταία μέτρηση του αισθητήρα είναι παλιά (>45′).", next: now + 15 * MIN };
  const t = Number(climate.temp), ok = t >= COMFORT.min && t <= COMFORT.max;
  if (ok) return { status: "succeeded", detail: `${t.toFixed(1)} °C — εντός ορίων άνεσης (${COMFORT.min}–${COMFORT.max} °C).`, next: now + 30 * MIN };
  const startedAt = Number(prev?.result?.acStartedAt ?? 0);
  if (ac?.device && ac.enabled && !ac.occupied && !startedAt) return { status: "pending", detail: `${t.toFixed(1)} °C — ενεργοποίηση κλιματισμού για προετοιμασία του δωματίου.`, next: now + 15 * MIN, action: { type: "ac_precondition", until: checkInMs + 2 * 60 * MIN } };
  if (startedAt && now - startedAt < 45 * MIN) return { status: "pending", detail: `${t.toFixed(1)} °C — ο κλιματισμός λειτουργεί από τις ${hhmm(startedAt)}, αναμονή.`, next: now + 10 * MIN };
  return { status: "failed", detail: `${t.toFixed(1)} °C — εκτός ορίων άνεσης${startedAt ? " και μετά από 45′ κλιματισμού" : ac?.device ? " (ο αυτόματος κλιματισμός είναι απενεργοποιημένος)" : " (χωρίς αυτόματο κλιματισμό)"}. Ελέγξτε το δωμάτιο.`, next: now + 15 * MIN, alert: "reception" };
}

/** Corali TV: a personal welcome on the room TV, confirmed when the TV reports that it was shown. */
export function evalTvWelcome(c) {
  const { now, tv, prev, booking: b } = c;
  // 16th review: checked again hourly — a guest moved into a room with a TV is welcomed there
  if (!tv) return { status: "skipped", detail: "Δεν υπάρχει Corali TV στο δωμάτιο.", next: now + 60 * MIN };
  const r = prev?.result ?? {};
  if (!r.messageId) return { status: "pending", detail: `Αποστολή προσωπικού καλωσορίσματος (${firstName(b.guestName) || "πελάτης"}).`, next: now + 5 * MIN, action: { type: "tv_send" } };
  if (tv.seenAt) return { status: "succeeded", detail: `Προβλήθηκε στην τηλεόραση στις ${hhmm(tv.seenAt)}.`, next: null };
  const online = tv.lastSeenAt && now - tv.lastSeenAt < 10 * MIN;
  if (!online) {
    // 19th review: the screen is never woken for the welcome — a wake could light the screen up at night or pull the
    // guest out of what they watch. The welcome waits on the TV and appears when it is turned on (TV 112, 15/12/2026).
    // Reception is told once if the TV stays disconnected; at night (23:00–08:00) not before the morning.
    if (now - Number(r.sentAt ?? now) < 30 * MIN) return { status: "pending", detail: "Στάλθηκε· θα εμφανιστεί μόλις ανοίξει η τηλεόραση.", next: now + 10 * MIN };
    if (quietHour(now) && prev?.status !== "failed") return { status: "pending", detail: "Στάλθηκε· η τηλεόραση είναι κλειστή — θα εμφανιστεί μόλις ανοίξει.", next: now + 30 * MIN };
    return { status: "failed", detail: `Η τηλεόραση δεν είναι συνδεδεμένη${tv.lastSeenAt ? ` (τελευταία επαφή ${hhmm(tv.lastSeenAt)})` : ""}.`, next: now + 15 * MIN, alert: "reception" };
  }
  if (now - Number(r.sentAt ?? now) > 4 * 60 * MIN) return { status: "unconfirmed", detail: "Η τηλεόραση είναι συνδεδεμένη αλλά δεν ανέφερε προβολή του καλωσορίσματος.", next: now + 60 * MIN };
  return { status: "pending", detail: "Στάλθηκε· αναμονή επιβεβαίωσης από την τηλεόραση.", next: now + 5 * MIN };
}

export const evaluators = { hk_ready: evalHkReady, msg_instructions: evalInstructions, climate_comfort: evalClimate, tv_welcome: evalTvWelcome };
export const firstName = (n) => String(n ?? "").trim().split(/\s+/)[0] ?? "";

/** The welcome text on the TV (guest language; Greek / English fall-back). */
export function welcomeBody(name, lang) {
  const n = firstName(name);
  const t = {
    el: `Καλώς ήρθατε${n ? `, ${n}` : ""}! Σας ευχόμαστε υπέροχη διαμονή στο Hotel Corali.`,
    en: `Welcome${n ? `, ${n}` : ""}! We wish you a wonderful stay at Hotel Corali.`,
    fr: `Bienvenue${n ? `, ${n}` : ""} ! Nous vous souhaitons un excellent séjour à l'Hotel Corali.`,
    de: `Willkommen${n ? `, ${n}` : ""}! Wir wünschen Ihnen einen wunderschönen Aufenthalt im Hotel Corali.`,
    it: `Benvenuti${n ? `, ${n}` : ""}! Vi auguriamo un soggiorno meraviglioso all'Hotel Corali.`,
    es: `¡Bienvenidos${n ? `, ${n}` : ""}! Les deseamos una estancia maravillosa en el Hotel Corali.`,
  };
  // owner 18/12/2026: every language — the TV shows the one it is set to (its language can follow the guest's country,
  // not the booking's language), so the text always matches the title (lang kept for callers)
  void lang;
  return t;
}

/** One line per stay for the PMS: worst status first. */
export function journeySummary(actions) {
  const order = ["failed", "unconfirmed", "pending", "succeeded", "skipped"];
  return [...actions].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0]?.status ?? "pending";
}

/** Cron step health: alert after 3 failures in a row (once, until it succeeds again). */
export function automationAlert(row) {
  return row.consecutive_failures >= 3 && !row.alerted_at;
}

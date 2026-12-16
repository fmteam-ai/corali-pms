import { STALE_QUEUE_NOTE } from "../scripts/journey-core.mjs";

/** A message's state code in words, with what staff can do (automations history). 45th review LOW-3: testable. */
export const deliveryReasons: Record<string, string> = {
 STALE_PAYMENT_LINK:"Σε αναμονή: σελίδα πληρωμής υπολοίπου που έληξε χωρίς επιβεβαίωση από το Stripe — «Αποδέσμευση συνδέσμου πληρωμής» στην κράτηση · Waiting: a stale balance payment page Stripe has not confirmed expired — «Release payment link» on the reservation",
 PAYMENT_IN_PROGRESS:"Σε αναμονή: πληρωμή σε εξέλιξη (σελίδα πληρωμής ανοιχτή ή τραπεζική πληρωμή σε επεξεργασία) — στέλνεται όταν ολοκληρωθεί ή αποτύχει · Waiting: payment in progress (payment page open or bank payment processing) — sent once it completes or fails",
 STALE_QUEUE:`${STALE_QUEUE_NOTE} · Left stuck in the queue for 3+ days and not sent — check it is still needed before sending`,
 UNKNOWN_CARD_CHARGE:"Σε αναμονή: χρέωση κάρτας με άγνωστο αποτέλεσμα — ελέγξτε την κράτηση · Waiting: card charge with an unknown result — check the reservation",
};

export function deliveryReason(code: string | null | undefined): string {
  return code ? deliveryReasons[code] ?? code : "—";
}
